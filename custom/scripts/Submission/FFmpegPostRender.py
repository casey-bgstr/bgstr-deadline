# FFmpegPostRender.py  (custom/scripts/Submission)
# Standalone Deadline Monitor submitter: encode image sequences to movie files.
#
# Sources: drag and drop folders/files onto the list, or use Add folder / Add
# files. Folders are scanned recursively; every image sequence found is added.
# The Jobs right-click shim calls run(jobs) to pre-load the selected jobs'
# sequences (unfinished jobs become JobDependencies).
#
#   FFmpeg presets (H264, ProRes, HAP) -> Plugin=FFmpeg,      Pool=ffmpeg
#   NotchLC                            -> Plugin=CommandLine, Pool=notch
#
# Environment: Deadline 10.1 Monitor, Python 3, PyQt5 (bundled). Plain ASCII.

import json
import os
import re
import time
import traceback

from Deadline.Scripting import ClientUtils, RepositoryUtils

from PyQt5.QtCore import Qt
from PyQt5.QtWidgets import (QDialog, QVBoxLayout, QHBoxLayout, QGridLayout, QGroupBox,
                             QLabel, QPushButton, QTableWidget, QTableWidgetItem, QHeaderView,
                             QAbstractItemView, QComboBox, QSpinBox, QLineEdit, QCheckBox,
                             QFileDialog, QMessageBox)

SCRIPT_NAME      = "FFmpeg Post-Render"
FFMPEG_POOL      = "ffmpeg"
NOTCH_POOL       = "notch"
NOTCHLC_EXE      = "C:\\Program Files\\BitFoundry\\Notch\\NotchLCProcessor.exe"
MAX_ENCODE_SLOTS = 5
RES_LABELS       = ("Full", "Half", "Third", "Quarter")
FPS_CHOICES      = ("23.976", "24", "25", "29.97", "30", "48", "59.94", "60")
DEFAULT_FPS      = "29.97"
DEFAULT_PRESET   = "ProRes422HQ"
DEFAULT_PRIORITY = 50
SETTINGS_FILE    = "FFmpegPostRender_settings.json"
IMAGE_EXTS       = ("exr", "png", "tif", "tiff", "jpg", "jpeg", "dpx", "tga", "bmp")

STATUS_COLORS = {"idle": "#999999", "running": "#6699ff", "success": "#33cc66", "error": "#ff4d4d"}

# -- Encode presets (parameters match AE_Deadline_Submitter v1.99) -------------
ENCODE_PRESETS = [
    {"label": "H264", "engine": "ffmpeg", "ext": "mp4", "metadata": "",
     "codecArgs": "-c:v libx264 -preset medium -crf 25 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +faststart"},
    {"label": "ProRes422 Proxy", "engine": "ffmpeg", "ext": "mov", "metadata": "Apple ProRes 422 Proxy",
     "codecArgs": "-c:v prores_ks -profile:v 0 -pix_fmt yuv422p10le -vendor apl0 -q:v 9 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709"},
    {"label": "ProRes422HQ", "engine": "ffmpeg", "ext": "mov", "metadata": "Apple ProRes 422 HQ",
     "codecArgs": "-c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le -vendor apl0 -q:v 7 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709"},
    {"label": "ProRes4444", "engine": "ffmpeg", "ext": "mov", "metadata": "Apple ProRes 4444",
     "codecArgs": "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -q:v 6 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709"},
    {"label": "ProRes4444 XQ", "engine": "ffmpeg", "ext": "mov", "metadata": "Apple ProRes 4444 XQ",
     "codecArgs": "-c:v prores_ks -profile:v 5 -pix_fmt yuva444p10le -vendor apl0 -q:v 6 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709"},
    {"label": "NotchLC", "engine": "notchlc", "ext": "mov", "quality": 700},
    {"label": "HAPQ", "engine": "ffmpeg", "ext": "mov", "metadata": "",
     "codecArgs": "-c:v hap -format hap_q -pix_fmt rgba"},
    {"label": "HAP Alpha", "engine": "ffmpeg", "ext": "mov", "metadata": "",
     "codecArgs": "-c:v hap -format hap_alpha -pix_fmt rgba"},
]


# -- Helpers ----------------------------------------------------------------------

def get_preset(label):
    for p in ENCODE_PRESETS:
        if p["label"] == label:
            return p
    return get_preset(DEFAULT_PRESET)

def fmt_num(x):
    return ("%.3f" % x).rstrip("0").rstrip(".")

def canonicalize_fps(fps):
    # Rational strings so ffmpeg doesn't drift on 23.976 / 29.97 / 59.94
    f = float(fps)
    table = ((23.976, "24000/1001"), (24, "24"), (25, "25"), (29.97, "30000/1001"),
             (30, "30"), (47.952, "48000/1001"), (48, "48"), (59.94, "60000/1001"), (60, "60"))
    for val, s in table:
        if abs(f - val) < 0.01:
            return s
    return fmt_num(round(f * 1000) / 1000)

def fps_to_decimal(fps_str):
    # NotchLC wants -fps 29.97, not 30000/1001
    if "/" in fps_str:
        num, den = fps_str.split("/")
        return fmt_num(round(float(num) / float(den) * 1000) / 1000)
    return fps_str

def encode_scale_vf(div):
    # Even dims for yuv420p/yuv422p; no spaces so it survives as one argv token
    if div <= 1:
        return ""
    return "-vf scale=trunc(iw/%d/2)*2:trunc(ih/%d/2)*2 " % (div, div)

def fwd(p):
    return p.replace("\\", "/")

def make_local_dir(path):
    try:
        local = RepositoryUtils.CheckPathMapping(path)
        if not os.path.isdir(local):
            os.makedirs(local)
        return True
    except Exception:
        return False

def write_lines(path, lines):
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


# -- Settings persistence (per user) ---------------------------------------------

def settings_path():
    try:
        d = ClientUtils.GetUsersSettingsDirectory()
    except Exception:
        d = os.path.expanduser("~")
    return os.path.join(d, SETTINGS_FILE)

def load_settings():
    try:
        with open(settings_path(), "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}   # missing or corrupt -> defaults

def save_settings(data):
    try:
        with open(settings_path(), "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
    except Exception:
        pass


# -- Sequence discovery -------------------------------------------------------------
# A source is a dict:
#   dir, prefix, pad, ext   -> dir/prefix + %0{pad}d + ext
#   start, end, missing     -> frame range on disk (or from the job if pending)
#   depIds, batch           -> only for sources loaded from Deadline jobs

SEQ_RX = re.compile(r"^(.*?)(\d+)(\.[A-Za-z0-9]+)$")

def scan_dir(d):
    # One listing per folder; groups files into sequences by prefix + extension
    groups = {}
    try:
        names = os.listdir(d)
    except Exception:
        return []
    for name in names:
        m = SEQ_RX.match(name)
        if not m or m.group(3)[1:].lower() not in IMAGE_EXTS:
            continue
        prefix, digits, ext = m.groups()
        g = groups.setdefault((prefix, ext.lower()), {"ext": ext, "frames": [], "widths": []})
        g["frames"].append(int(digits))
        g["widths"].append(len(digits))

    seqs = []
    for (prefix, _), g in groups.items():
        if len(g["frames"]) < 2:   # a single image is not a sequence
            continue
        frames = sorted(set(g["frames"]))
        seqs.append({
            "dir": fwd(d), "prefix": prefix, "pad": min(g["widths"]), "ext": g["ext"],
            "start": frames[0], "end": frames[-1],
            "missing": (frames[-1] - frames[0] + 1) - len(frames),
            "depIds": [], "batch": "",
        })
    return seqs

def scan_folder(root):
    seqs = []
    for d, subdirs, files in os.walk(root):
        subdirs.sort()
        seqs += scan_dir(d)
    return seqs

def scan_file(path):
    m = SEQ_RX.match(os.path.basename(path))
    if not m:
        return []
    return [s for s in scan_dir(os.path.dirname(path))
            if s["prefix"] == m.group(1) and s["ext"].lower() == m.group(3).lower()]

def seq_key(s):
    return (s["dir"].lower(), s["prefix"], s["ext"].lower())

def seq_display(s):
    return s["dir"] + "/" + s["prefix"] + "#" * max(s["pad"], 1) + s["ext"]

# -- Deadline job sources -------------------------------------------------------

def plugin_value(job, key):
    try:
        return job.GetJobPluginInfoKeyValue(key) or ""
    except Exception:
        return ""

def extra_value(job, key):
    try:
        return job.GetJobExtraInfoKeyValue(key) or ""
    except Exception:
        return ""

def is_absolute(p):
    return p.startswith("\\\\") or p.startswith("/") or (len(p) > 1 and p[1] == ":")

def job_frame_range(job):
    # AE multi-machine jobs use task numbers as Frames, so prefer the real range
    s, e = plugin_value(job, "MultiMachineStartFrame"), plugin_value(job, "MultiMachineEndFrame")
    if s and e:
        return int(s), int(e)
    m = re.match(r"^\s*(\d+)\s*-\s*(\d+)\s*$", extra_value(job, "FrameRangeOverride"))
    if m:
        return int(m.group(1)), int(m.group(2))
    frames = list(job.JobFramesList)
    return min(frames), max(frames)

def job_sources(job):
    dirs  = list(job.JobOutputDirectories) if job.JobOutputDirectories else []
    files = list(job.JobOutputFileNames) if job.JobOutputFileNames else []
    done  = (job.JobStatus == "Completed")
    out = []
    for i, f in enumerate(files):
        if not f:
            continue
        if not is_absolute(f) and i < len(dirs) and dirs[i]:
            f = dirs[i].rstrip("/\\") + "/" + f
        f = fwd(RepositoryUtils.CheckPathMapping(f))
        f = re.sub(r"%0?(\d+)d", lambda m: "#" * int(m.group(1)), f)   # %04d -> ####
        m = re.match(r"^(.*)/([^/]*?)(#+)([^/#]*)$", f)
        if not m:
            continue   # movie or unpadded output
        d, prefix, hashes, ext = m.groups()
        if done:
            # Rendered: trust the disk
            found = [s for s in scan_dir(d) if s["prefix"] == prefix and s["ext"].lower() == ext.lower()]
            if not found:
                continue
            s = found[0]
        else:
            start, end = job_frame_range(job)
            s = {"dir": d, "prefix": prefix, "pad": len(hashes), "ext": ext,
                 "start": start, "end": end, "missing": 0, "depIds": [job.JobId], "batch": ""}
        s["batch"] = job.JobBatchName or job.JobName
        out.append(s)
    return out


# -- Job writing ------------------------------------------------------------------------

def build_output_path(src, preset, output_dir, suffix, create_folder):
    base = src["prefix"].rstrip("_.- ") or os.path.basename(src["dir"]) or "output"
    if suffix:
        base += suffix
    # Default: one level above the sequence folder (matches the AE submitter)
    up = src["dir"].rfind("/")
    default_dir = src["dir"][:up] if up > 0 else src["dir"]
    out_dir = fwd(output_dir if output_dir else default_dir).rstrip("/")
    if create_folder:
        out_dir += "/" + create_folder
    return out_dir + "/" + base + "." + preset["ext"]

def write_encode_job(temp, tag, src, slot, fps, priority, batch):
    preset = get_preset(slot["preset"])
    notch  = preset["engine"] == "notchlc"
    div    = 1 if notch else slot["scaleDiv"]   # NotchLC -resize needs source dims; Full only
    out    = build_output_path(src, preset, slot["outputPath"], slot["customSuffix"], slot["createFolder"])
    ls     = out.rfind("/")
    out_dir, out_file = out[:ls], out[ls + 1:]
    dir_ok = make_local_dir(out_dir)

    name = os.path.splitext(out_file)[0] + " - " + preset["label"]
    if div > 1:
        name += " " + RES_LABELS[div - 1]

    ji = [
        "Plugin=" + ("CommandLine" if notch else "FFmpeg"),
        "Name=" + name,
        "BatchName=" + (src["batch"] or batch),
        "Group=none",
        "Pool=" + (NOTCH_POOL if notch else FFMPEG_POOL),
        "Priority=%d" % priority,
        "Frames=0",
        "ChunkSize=1",
        "MachineLimit=1",
        "ConcurrentTasks=1",
        "OnJobComplete=Nothing",
        "OutputDirectory0=" + out_dir,
        "OutputFilename0=" + out_file,
        "ExtraInfo0=%d-%d" % (src["start"], src["end"]),   # progress for FFmpeg.py / CommandLine.py
    ]
    if src["depIds"]:
        ji.append("JobDependencies=" + ",".join(src["depIds"]))

    if notch:
        first = src["dir"] + "/" + src["prefix"] + str(src["start"]).zfill(src["pad"]) + src["ext"]
        # EXR: AE writes display-referred EXRs; tag rec709 so NotchLC doesn't treat as linear
        color = " -metacolorprofile rec709" if src["ext"].lower() == ".exr" else ""
        args = ("-fps " + fps_to_decimal(canonicalize_fps(fps)) + color
                + " -quality %d -alpha -benchmark" % preset["quality"]
                + ' -is "%s" %d %d "%s"' % (first, src["start"], src["end"], out))
        pi = ["Executable=" + NOTCHLC_EXE, "Arguments=" + args,
              "StartupDirectory=", "Shell=default", "ShellExecute=False"]
    else:
        cfps = canonicalize_fps(fps)
        meta = ' -metadata:s:v encoder="%s"' % preset["metadata"] if preset["metadata"] else ""
        pi = [
            "InputFile0=" + src["dir"] + "/" + src["prefix"] + "%0" + str(src["pad"]) + "d" + src["ext"],
            "InputArgs0=-framerate %s -start_number %d" % (cfps, src["start"]),
            "ReplacePadding0=false",
            "OutputFile=" + out,
            "OutputArgs=-r " + cfps + " " + encode_scale_vf(div) + preset["codecArgs"] + meta,
        ]

    ji_path = os.path.join(temp, "ffpr_ji_%s.job" % tag)
    pi_path = os.path.join(temp, "ffpr_pi_%s.job" % tag)
    write_lines(ji_path, ji)
    write_lines(pi_path, pi)
    return ji_path, pi_path, dir_ok


# -- UI -----------------------------------------------------------------------------------

class SourceTable(QTableWidget):
    # Accepts dropped folders/files from Explorer/Finder
    def __init__(self, on_drop):
        QTableWidget.__init__(self, 0, 3)
        self.on_drop = on_drop
        self.setAcceptDrops(True)
        self.setHorizontalHeaderLabels(["Sequence", "Frames", "Status"])
        hdr = self.horizontalHeader()
        hdr.setSectionResizeMode(0, QHeaderView.Stretch)
        hdr.setSectionResizeMode(1, QHeaderView.ResizeToContents)
        hdr.setSectionResizeMode(2, QHeaderView.ResizeToContents)
        self.verticalHeader().setVisible(False)
        self.setSelectionBehavior(QAbstractItemView.SelectRows)
        self.setSelectionMode(QAbstractItemView.ExtendedSelection)
        self.setEditTriggers(QAbstractItemView.NoEditTriggers)
        self.setToolTip("Drop folders or image files here. Folders are scanned recursively.")

    def dragEnterEvent(self, e):
        if e.mimeData().hasUrls():
            e.acceptProposedAction()

    def dragMoveEvent(self, e):
        if e.mimeData().hasUrls():
            e.acceptProposedAction()

    def dropEvent(self, e):
        paths = [u.toLocalFile() for u in e.mimeData().urls() if u.toLocalFile()]
        e.acceptProposedAction()
        self.on_drop(paths)


class EncodeDialog(QDialog):
    def __init__(self, jobs):
        QDialog.__init__(self)
        self.setWindowTitle(SCRIPT_NAME)
        self.resize(960, 620)
        self.sources = []
        self.rows = []

        root = QVBoxLayout(self)
        root.setSpacing(8)
        root.setContentsMargins(12, 12, 12, 12)

        # Sources
        grp_src = QGroupBox("Sources")
        lay_src = QVBoxLayout(grp_src)
        self.table = SourceTable(self.add_paths)
        lay_src.addWidget(self.table)
        btns = QHBoxLayout()
        for text, fn, tip in (("Add folder\u2026", self.browse_folder, "Scan a folder (recursively) for image sequences."),
                              ("Add files\u2026", self.browse_files, "Pick one frame from each sequence to add."),
                              ("Remove", self.remove_selected, "Remove the selected sequences."),
                              ("Clear", self.clear_sources, "Remove all sequences.")):
            b = QPushButton(text)
            b.setToolTip(tip)
            b.clicked.connect(fn)
            btns.addWidget(b)
        btns.addStretch(1)
        lay_src.addLayout(btns)
        root.addWidget(grp_src, 1)

        # Job settings
        grp_job = QGroupBox("Job")
        lay_job = QHBoxLayout(grp_job)
        lay_job.addWidget(QLabel("Frame rate"))
        self.dd_fps = QComboBox()
        self.dd_fps.addItems(FPS_CHOICES)
        self.dd_fps.setCurrentText(DEFAULT_FPS)
        self.dd_fps.setToolTip("Frame rate for all sequences.")
        lay_job.addWidget(self.dd_fps)
        lay_job.addSpacing(16)
        lay_job.addWidget(QLabel("Priority"))
        self.sp_priority = QSpinBox()
        self.sp_priority.setRange(0, 100)
        self.sp_priority.setValue(int(jobs[0].JobPriority) if jobs else DEFAULT_PRIORITY)
        lay_job.addWidget(self.sp_priority)
        lay_job.addSpacing(16)
        lay_job.addWidget(QLabel("Batch name"))
        self.et_batch = QLineEdit()
        self.et_batch.setPlaceholderText("Defaults to the first sequence name")
        self.et_batch.setToolTip("Groups the encode jobs in the Monitor. Job-loaded sources keep their job's batch.")
        lay_job.addWidget(self.et_batch, 1)
        root.addWidget(grp_job)

        # Encodes
        grp_enc = QGroupBox("Encodes")
        grid = QGridLayout(grp_enc)
        grid.setHorizontalSpacing(8)
        for c, h in enumerate(("", "Codec", "Resolution", "Add suffix", "Create folder", "Output location", "")):
            grid.addWidget(QLabel(h), 0, c)
        labels = [p["label"] for p in ENCODE_PRESETS]
        for i in range(MAX_ENCODE_SLOTS):
            r = i + 1
            row = {
                "cb":     QCheckBox(str(i + 1)),
                "codec":  QComboBox(),
                "res":    QComboBox(),
                "suffix": QLineEdit(),
                "folder": QLineEdit(),
                "dest":   QLineEdit(),
                "browse": QPushButton("\u2026"),
            }
            row["cb"].setChecked(i == 0)
            row["cb"].setToolTip("Enable this encode.")
            row["codec"].addItems(labels)
            row["codec"].setCurrentText(DEFAULT_PRESET)
            row["res"].addItems(RES_LABELS)
            row["res"].setToolTip("Downscale for proxies/previews (FFmpeg codecs only).")
            row["suffix"].setToolTip("Appended to the output filename before the extension (e.g. _v02).")
            row["folder"].setToolTip("Optional subfolder created inside the output location.")
            row["dest"].setPlaceholderText("Next to source")
            row["dest"].setToolTip("Base folder for encodes. Empty = one level above the sequence folder.")
            row["browse"].setFixedWidth(30)
            row["browse"].clicked.connect(lambda _=False, rw=row: self.browse_dest(rw))
            row["cb"].toggled.connect(lambda _=False, rw=row: self.update_row(rw))
            row["codec"].currentTextChanged.connect(lambda _="", rw=row: self.update_row(rw))
            for c, key in enumerate(("cb", "codec", "res", "suffix", "folder", "dest", "browse")):
                grid.addWidget(row[key], r, c)
            self.rows.append(row)
            self.update_row(row)
        grid.setColumnStretch(5, 1)
        root.addWidget(grp_enc)

        # Action + status
        self.btn_submit = QPushButton("Submit encodes")
        self.btn_submit.setMinimumHeight(30)
        self.btn_submit.clicked.connect(self.submit)
        root.addWidget(self.btn_submit)
        self.st_status = QLabel("")
        self.st_status.setAlignment(Qt.AlignCenter)
        root.addWidget(self.st_status)

        self.apply_settings(load_settings(), bool(jobs))
        self.finished.connect(self.save_current)   # close button, X or Esc

        for job in jobs:
            self.add_sources(job_sources(job))
        self.refresh_status()

    # -- Status
    def set_status(self, msg, state):
        self.st_status.setText(msg)
        self.st_status.setStyleSheet("color: %s;" % STATUS_COLORS[state])

    def refresh_status(self):
        if self.sources:
            self.set_status("%d sequence(s) loaded." % len(self.sources), "idle")
        else:
            self.set_status("Drop folders or image files to begin.", "idle")

    # -- Sources
    def add_sources(self, seqs):
        known = set(seq_key(s) for s in self.sources)
        added = 0
        for s in seqs:
            k = seq_key(s)
            if k in known:
                continue
            known.add(k)
            self.sources.append(s)
            added += 1
            if s["depIds"]:
                status = "Waits on render"
            elif s["missing"]:
                status = "%d missing frame(s)" % s["missing"]   # image2 stops at the first gap
            else:
                status = "Ready"
            r = self.table.rowCount()
            self.table.insertRow(r)
            self.table.setItem(r, 0, QTableWidgetItem(seq_display(s)))
            self.table.setItem(r, 1, QTableWidgetItem("%d-%d (%d)" % (s["start"], s["end"], s["end"] - s["start"] + 1)))
            item = QTableWidgetItem(status)
            if s["missing"]:
                item.setForeground(Qt.red)
            self.table.setItem(r, 2, item)
        return added

    def add_paths(self, paths):
        self.set_status("Scanning\u2026", "running")
        self.repaint()
        seqs = []
        for p in paths:
            seqs += scan_folder(p) if os.path.isdir(p) else scan_file(p)
        added = self.add_sources(seqs)
        if added:
            self.set_status("Added %d sequence(s). %d total." % (added, len(self.sources)), "success")
        else:
            self.set_status("No new image sequences found.", "error")

    def browse_folder(self):
        d = QFileDialog.getExistingDirectory(self, "Add folder")
        if d:
            self.add_paths([d])

    def browse_files(self):
        files, _ = QFileDialog.getOpenFileNames(self, "Add files", "",
                                                "Images (%s);;All Files (*)" % " ".join("*." + e for e in IMAGE_EXTS))
        if files:
            self.add_paths(files)

    def remove_selected(self):
        rows = sorted(set(i.row() for i in self.table.selectedIndexes()), reverse=True)
        for r in rows:
            self.table.removeRow(r)
            del self.sources[r]
        self.refresh_status()

    def clear_sources(self):
        self.table.setRowCount(0)
        self.sources = []
        self.refresh_status()

    # -- Encode rows
    def update_row(self, row):
        on    = row["cb"].isChecked()
        notch = get_preset(row["codec"].currentText())["engine"] == "notchlc"
        for key in ("codec", "suffix", "folder", "dest", "browse"):
            row[key].setEnabled(on)
        row["res"].setEnabled(on and not notch)

    def browse_dest(self, row):
        d = QFileDialog.getExistingDirectory(self, "Output location", row["dest"].text())
        if d:
            row["dest"].setText(fwd(d))

    def read_slots(self):
        slots = []
        for row in self.rows:
            if not row["cb"].isChecked():
                continue
            slots.append({
                "preset":       row["codec"].currentText(),
                "scaleDiv":     row["res"].currentIndex() + 1,
                "customSuffix": row["suffix"].text().strip(),
                "createFolder": row["folder"].text().strip(),
                "outputPath":   row["dest"].text().strip(),
            })
        return slots

    # -- Persistence
    def apply_settings(self, data, has_jobs):
        if data.get("fps") in FPS_CHOICES:
            self.dd_fps.setCurrentText(data["fps"])
        if not has_jobs and isinstance(data.get("priority"), int):
            self.sp_priority.setValue(data["priority"])   # job-loaded runs keep the job's priority
        labels = [p["label"] for p in ENCODE_PRESETS]
        for row, s in zip(self.rows, data.get("slots", [])):
            row["cb"].setChecked(bool(s.get("enabled")))
            if s.get("codec") in labels:                  # renamed/removed presets fall back to default
                row["codec"].setCurrentText(s["codec"])
            if s.get("res") in RES_LABELS:
                row["res"].setCurrentText(s["res"])
            row["suffix"].setText(s.get("suffix", ""))
            row["folder"].setText(s.get("folder", ""))
            row["dest"].setText(s.get("dest", ""))
            self.update_row(row)

    def current_settings(self):
        return {
            "fps":      self.dd_fps.currentText(),
            "priority": self.sp_priority.value(),
            "slots": [{
                "enabled": row["cb"].isChecked(),
                "codec":   row["codec"].currentText(),
                "res":     row["res"].currentText(),
                "suffix":  row["suffix"].text().strip(),
                "folder":  row["folder"].text().strip(),
                "dest":    row["dest"].text().strip(),
            } for row in self.rows],
        }

    def save_current(self, *args):
        save_settings(self.current_settings())

    # -- Submit
    def submit(self):
        try:
            if not self.sources:
                self.set_status("Add at least one image sequence.", "error")
                return
            slots = self.read_slots()
            if not slots:
                self.set_status("Enable at least one encode.", "error")
                return

            fps      = self.dd_fps.currentText()
            priority = self.sp_priority.value()
            batch    = self.et_batch.text().strip() or \
                       (self.sources[0]["prefix"].rstrip("_.- ") or "FFmpeg Encode") + " - Encodes"
            temp     = ClientUtils.GetDeadlineTempPath()
            stamp    = str(int(time.time()))

            self.set_status("Submitting\u2026", "running")
            self.repaint()

            cmd, count, dir_fail = ["-SubmitMultipleJobs"], 0, 0
            for si, src in enumerate(self.sources):
                for k, slot in enumerate(slots):
                    ji, pi, ok = write_encode_job(temp, "%s_%d_%d" % (stamp, si, k), src, slot, fps, priority, batch)
                    cmd += ["-job", ji, pi]
                    count += 1
                    dir_fail += 0 if ok else 1

            result = ClientUtils.ExecuteCommandAndGetOutput(cmd)
            ok_count = result.count("Result=Success")
            msg = "Submitted %d of %d encode job(s)." % (ok_count, count)
            if dir_fail:
                msg += " %d output folder(s) not created locally." % dir_fail
            self.set_status(msg, "success" if ok_count == count else "error")
            save_settings(self.current_settings())
        except Exception:
            log = write_error_log()
            self.set_status("Error: %s (log: %s)" % (traceback.format_exc().strip().splitlines()[-1], log), "error")


# -- Entry -------------------------------------------------------------------------------

def write_error_log():
    try:
        path = os.path.join(ClientUtils.GetDeadlineTempPath(), "FFmpegPostRender_error.log")
        with open(path, "w", encoding="utf-8") as f:
            f.write(traceback.format_exc())
        return path
    except Exception:
        return ""

def run(jobs=None):
    # Called directly (Submit menu) or by the Jobs right-click shim with selected jobs
    try:
        dlg = EncodeDialog(list(jobs) if jobs else [])
        dlg.exec_()
    except Exception:
        log = write_error_log()
        QMessageBox.critical(None, SCRIPT_NAME, "Failed to open:\n%s\n\nLog: %s"
                             % (traceback.format_exc().strip().splitlines()[-1], log))

def __main__(*args):
    run()
