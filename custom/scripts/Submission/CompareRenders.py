# CompareRenders.py
# Deadline Monitor submission script: builds a side-by-side, top/bottom, grid or wipe
# comparison of renders (movies, image sequences or stills) and queues it as one FFmpeg
# job that writes an H.264 .mp4. Inputs are conformed to one frame rate, scaled to a
# common size, labelled (name, size, fps, frame) and padded to the longest input.
# Install: <Repository>/custom/scripts/Submission/CompareRenders.py
# The job right-click entry (<Repository>/custom/scripts/Jobs/CompareRenders.py) loads this file.
# Needs: FFmpeg plugin (stock or BGSTR FFmpeg_Chunk), max 9 inputs; ffprobe on the
# submitting machine (next to an FFmpeg exe in the FFmpeg plugin config, or on PATH).
# Deadline 10.1, Python 3.
# Version: 1.0

import os
import re
import json
import math
import shutil
import tempfile
import traceback
import subprocess

from Deadline.Scripting import ClientUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

TITLE = "Compare renders"
PLUGIN = "FFmpeg"
MAX_INPUTS = 9          # the FFmpeg plugin reads InputFile0..InputFile8
MAX_DIM = 8192          # H.264 level 6.2 ceiling; most players fail above it
LOG_PATH = os.path.join(tempfile.gettempdir(), "Deadline_CompareRenders.log")

IMAGE_EXTS = (".exr", ".png", ".tif", ".tiff", ".jpg", ".jpeg", ".dpx", ".tga", ".bmp")
MOVIE_EXTS = (".mov", ".mp4", ".m4v", ".mxf", ".avi", ".mkv")

LAYOUTS = ["Side by side", "Top / bottom", "Grid", "Wipe"]
LAYOUT_TAGS = ["sbs", "tb", "grid", "wipe"]
FPS_CHOICES = [("23.976", "24000/1001"), ("24", "24"), ("25", "25"), ("29.97", "30000/1001"),
               ("30", "30"), ("50", "50"), ("59.94", "60000/1001"), ("60", "60")]
PRESETS = ["ultrafast", "veryfast", "fast", "medium", "slow"]

DEFAULTS = {
    "layout": 0, "scale": 100, "labels": True,
    "fps": "29.97", "crf": 18, "preset": "medium", "hold": True,
    "grid_cols": 0, "wipe_pos": 50, "label_size": 3,
    "show_name": True, "show_size": True, "show_fps": True, "show_frame": True,
    "font": "C:/Windows/Fonts/arial.ttf",
    "pool": "ffmpeg", "group": "none", "priority": 50, "last_dir": "",
}

STATUS_COLORS = {"idle": "#999999", "running": "#6699ff", "success": "#33cc66", "error": "#ff4d4d"}

FRAME_RE = re.compile(r"^(.*?)(\d+)(\.[A-Za-z0-9]+)$")
PATTERN_RE = re.compile(r"^(.*?)\[?(#+|%0?\d*d)\]?(\.[A-Za-z0-9]+)$")


# ── Settings ───────────────────────────────────────────────────────────────

def settings_path():
    return os.path.join(ClientUtils.GetUsersSettingsDirectory(), "CompareRendersSettings.json")


def load_settings():
    s = dict(DEFAULTS)
    try:
        with open(settings_path()) as f:
            saved = json.load(f)
        for k in s:
            if k in saved and type(saved[k]) is type(s[k]):
                s[k] = saved[k]
    except Exception:
        pass
    return s


def save_settings(s):
    try:
        with open(settings_path(), "w") as f:
            json.dump(s, f, indent=1)
    except Exception:
        pass


# ── Helpers ────────────────────────────────────────────────────────────────

def show(msg):
    return DeadlineScriptDialog().ShowMessageBox(msg, TITLE)


def local_path(p):
    try:
        p = RepositoryUtils.CheckPathMapping(p)
    except Exception:
        pass
    return os.path.normpath(p)


def clean_label(s):
    """Labels go into drawtext, so keep them to characters that need no escaping."""
    return re.sub(r"[^A-Za-z0-9 _.\-()+#&]", "_", s).strip(" _.-")[:60]


def rate(r):
    """'30000/1001' -> 29.97"""
    try:
        if "/" in str(r):
            a, b = str(r).split("/", 1)
            return float(a) / float(b) if float(b) else 0.0
        return float(r)
    except Exception:
        return 0.0


def fps_choice(label):
    for lab, val in FPS_CHOICES:
        if lab == label:
            return val, rate(val)
    return "30000/1001", rate("30000/1001")


def fmt_fps(f):
    for lab, val in FPS_CHOICES:
        if abs(f - rate(val)) < 0.01:
            return lab
    return ("%.3f" % f).rstrip("0").rstrip(".")


def even(x):
    return max(2, int(round(x / 2.0)) * 2)


def ff_escape(value, chars):
    out = []
    for ch in value:
        if ch == "\\" or ch in chars:
            out.append("\\")
        out.append(ch)
    return "".join(out)


def opt(value):
    """Escape a filter option value for -filter_complex: option level, then graph level."""
    return ff_escape(ff_escape(value, "':"), "'[],;")


# ── Inputs ─────────────────────────────────────────────────────────────────

def make_seq(directory, prefix, ext, frames):
    """frames: {int frame: digit string}. FFmpeg's image2 stops at the first gap."""
    nums = sorted(frames)
    widths = set(len(frames[n]) for n in nums)
    token = ("%%0%dd" % widths.pop()) if len(widths) == 1 else "%d"
    first = nums[0]
    run = 0
    while (first + run) in frames:
        run += 1
    label = clean_label(prefix) or clean_label(os.path.basename(directory)) or "render"
    return {
        "kind": "seq", "pattern": os.path.join(directory, prefix + token + ext),
        "sample": os.path.join(directory, prefix + frames[first] + ext),
        "first": first, "last": nums[-1], "frames": run,
        "missing": (nums[-1] - first + 1) - len(nums), "label": label,
    }


def scan_frames(directory, prefix, ext):
    rx = re.compile("^" + re.escape(prefix) + r"(\d+)" + re.escape(ext) + "$", re.I)
    frames = {}
    for f in os.listdir(directory):
        m = rx.match(f)
        if m and not f.startswith("._"):
            frames[int(m.group(1))] = m.group(1)
    return frames


def item_from_file(path):
    directory, name = os.path.split(path)
    stem, ext = os.path.splitext(name)
    if ext.lower() in MOVIE_EXTS:
        return {"kind": "movie", "pattern": path, "sample": path, "first": 0,
                "label": clean_label(stem) or "movie"}
    if ext.lower() not in IMAGE_EXTS:
        return None
    m = FRAME_RE.match(name)
    if m:
        frames = scan_frames(directory, m.group(1), m.group(3))
        if len(frames) > 1:
            return make_seq(directory, m.group(1), m.group(3), frames)
    if "%" in name:
        return None  # image2 would read it as a pattern
    return {"kind": "still", "pattern": path, "sample": path, "first": 0,
            "label": clean_label(stem) or "still"}


def item_from_pattern(path):
    """Deadline/AE output names: name_####.png, name_[####].png, name_%04d.png"""
    directory, name = os.path.split(path)
    m = PATTERN_RE.match(name)
    if not m or not os.path.isdir(directory):
        return None
    frames = scan_frames(directory, m.group(1), m.group(3))
    return make_seq(directory, m.group(1), m.group(3), frames) if frames else None


def items_from_folder(directory):
    found, groups = [], {}
    for f in sorted(os.listdir(directory)):
        if f.startswith("."):
            continue
        full = os.path.join(directory, f)
        ext = os.path.splitext(f)[1].lower()
        if ext in MOVIE_EXTS and os.path.isfile(full):
            found.append(item_from_file(full))
        elif ext in IMAGE_EXTS:
            m = FRAME_RE.match(f)
            if m:
                groups.setdefault((m.group(1), m.group(3)), True)
    for prefix, ext in sorted(groups):
        frames = scan_frames(directory, prefix, ext)
        if len(frames) > 1:
            found.append(make_seq(directory, prefix, ext, frames))
    return found


def items_from_path(path):
    path = local_path(path)
    if os.path.isdir(path):
        return items_from_folder(path)
    name = os.path.basename(path)
    if "#" in name or re.search(r"%0?\d*d", name):
        it = item_from_pattern(path)
        return [it] if it else []
    if os.path.isfile(path):
        it = item_from_file(path)
        return [it] if it else []
    return []


# ── Probe ──────────────────────────────────────────────────────────────────

def find_ffprobe():
    candidates = []
    try:
        entry = RepositoryUtils.GetPluginConfig(PLUGIN).GetConfigEntryWithDefault("FFmpeg_RenderExecutable", "")
        for exe in re.split(r"[;\n]", entry):
            exe = exe.strip()
            if exe:
                d, b = os.path.split(exe)
                candidates.append(os.path.join(d, re.sub("(?i)ffmpeg", "ffprobe", b)))
    except Exception:
        pass
    # Monitor launched from the Dock doesn't inherit the shell PATH
    candidates += ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return shutil.which("ffprobe")


def probe(it, ffprobe):
    cmd = [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
           "stream=width,height,r_frame_rate,nb_frames,duration:format=duration",
           "-of", "json", it["sample"]]
    flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=60, creationflags=flags)
    data = json.loads(res.stdout or "{}")
    streams = data.get("streams") or []
    if not streams or not streams[0].get("width"):
        raise RuntimeError((res.stderr or "no video stream").strip()[:200])
    st = streams[0]
    it["w"], it["h"] = int(st["width"]), int(st["height"])
    if it["kind"] == "movie":
        it["fps"] = rate(st.get("r_frame_rate"))
        nb = str(st.get("nb_frames", ""))
        it["nb"] = int(nb) if nb.isdigit() else 0
        dur = st.get("duration") or (data.get("format") or {}).get("duration")
        try:
            it["dur"] = float(dur)
        except (TypeError, ValueError):
            it["dur"] = 0.0


def frame_count(it, fps):
    if it["kind"] == "seq":
        return it["frames"]
    if it["kind"] == "still":
        return 1
    if it.get("nb") and abs(it.get("fps", 0) - fps) < 0.01:
        return it["nb"]
    if it.get("dur"):
        return int(round(it["dur"] * fps))
    if it.get("nb") and it.get("fps"):
        return int(round(it["nb"] * fps / it["fps"]))
    return 0


# ── Filtergraph ────────────────────────────────────────────────────────────

def geometry(items, s):
    """Per-input fit filter, panel height for labels and output size."""
    sc = s["scale"] / 100.0
    ref, lay, n = items[0], s["layout"], len(items)
    if lay == 0:  # common height
        H = even(ref["h"] * sc)
        ws = [even(it["w"] * H / float(it["h"])) for it in items]
        return {"fits": ["scale=%d:%d:flags=lanczos" % (w, H) for w in ws],
                "size": (sum(ws), H), "panel_h": H}
    if lay == 1:  # common width
        W = even(ref["w"] * sc)
        hs = [even(it["h"] * W / float(it["w"])) for it in items]
        return {"fits": ["scale=%d:%d:flags=lanczos" % (W, h) for h in hs],
                "size": (W, sum(hs)), "panel_h": hs[0]}
    # Grid and wipe: identical cells, letterboxed to the first input's frame
    W, H = even(ref["w"] * sc), even(ref["h"] * sc)
    fit = ("scale=%d:%d:force_original_aspect_ratio=decrease:flags=lanczos,"
           "pad=%d:%d:(ow-iw)/2:(oh-ih)/2" % (W, H, W, H))
    geo = {"fits": [fit] * n, "cell": (W, H), "panel_h": H, "size": (W, H)}
    if lay == 2:
        cols = min(s["grid_cols"] or int(math.ceil(math.sqrt(n))), n)
        rows = int(math.ceil(n / float(cols)))
        geo["layout"] = "|".join("%d_%d" % ((i % cols) * W, (i // cols) * H) for i in range(n))
        geo["size"] = (cols * W, rows * H)
    return geo


def label_text(it, s, fps):
    bits = []
    if s["show_name"]:
        bits.append(it["label"])
    if s["show_size"]:
        bits.append("%dx%d" % (it["w"], it["h"]))
    if s["show_fps"] and it["kind"] != "still":
        bits.append("%s fps" % fmt_fps(it["fps"] if it["kind"] == "movie" else fps))
    if s["show_frame"] and it["kind"] != "still":
        bits.append("%{frame_num}")
    return "  |  ".join(bits)


def drawtext(text, px, right, start, font):
    border = max(2, px // 4)
    margin = px // 2 + border
    parts = ["fontfile=" + opt(font)] if font else []
    parts += ["text=" + opt(text), "fontsize=%d" % px, "fontcolor=white",
              "box=1", "boxcolor=black@0.55", "boxborderw=%d" % border,
              "x=" + ("w-tw-%d" % margin if right else str(margin)), "y=%d" % margin,
              "start_number=%d" % start]
    return "drawtext=" + ":".join(parts)


def build_graph(items, s):
    fps_str, fps = fps_choice(s["fps"])
    geo = geometry(items, s)
    lay, n = s["layout"], len(items)
    px = max(12, int(round(geo["panel_h"] * s["label_size"] / 100.0)))
    pad = "tpad=stop=-1:stop_mode=clone" if s["hold"] else "tpad=stop=-1:stop_mode=add:color=black"
    chains = []
    for i, it in enumerate(items):
        f = ["setpts=PTS-STARTPTS"] if it["kind"] == "movie" else []
        f += [geo["fits"][i], "setsar=1", "format=gbrp"]
        text = label_text(it, s, fps) if s["labels"] else ""
        if text:
            f.append(drawtext(text, px, lay == 3 and i == 1, it["first"], s["font"].strip()))
        if it["kind"] == "movie":
            f.append("fps=" + fps_str)  # after drawtext, so the label shows the source frame number
        f.append(pad)  # after drawtext, so held frames keep their last frame number
        chains.append("[%d:v]%s[p%d]" % (i, ",".join(f), i))
    pins = "".join("[p%d]" % i for i in range(n))
    if lay == 0:
        chains.append("%shstack=inputs=%d[st]" % (pins, n))
    elif lay == 1:
        chains.append("%svstack=inputs=%d[st]" % (pins, n))
    elif lay == 2:
        chains.append("%sxstack=inputs=%d:layout=%s:fill=black[st]" % (pins, n, geo["layout"]))
    else:
        W, H = geo["cell"]
        X = min(W - 2, max(2, even(W * s["wipe_pos"] / 100.0)))
        chains.append("[p1]crop=%d:%d:%d:0[wr]" % (W - X, H, X))
        chains.append("[p0][wr]overlay=%d:0[wo]" % X)
        chains.append("[wo]drawbox=x=%d:y=0:w=2:h=%d:color=white@0.85:t=fill[st]" % (X - 1, H))
    # RGB -> Rec.709 YUV explicitly; swscale would otherwise default to the 601 matrix
    chains.append("[st]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[out]")
    frames = max(frame_count(it, fps) for it in items)
    return ";".join(chains), frames, geo["size"]


def check(items, s):
    """(ok, message, state) for the status line."""
    n = len(items)
    if n < 2:
        return False, "Add at least two renders.", "idle"
    if n > MAX_INPUTS:
        return False, "Too many inputs: %d (max %d)." % (n, MAX_INPUTS), "error"
    if s["layout"] == 3 and n != 2:
        return False, "Wipe compares exactly two renders (%d added)." % n, "error"
    fps_str, fps = fps_choice(s["fps"])
    for it in items:
        if frame_count(it, fps) < 1:
            return False, "Can't read the length of %s." % it["label"], "error"
    w, h = geometry(items, s)["size"]
    frames = max(frame_count(it, fps) for it in items)
    if w > MAX_DIM or h > MAX_DIM:
        return False, "Output %dx%d is over H.264's %d limit. Lower the scale." % (w, h, MAX_DIM), "error"
    msg = "Output %dx%d, %d frames at %s fps." % (w, h, frames, s["fps"])
    gaps = [it for it in items if it["kind"] == "seq" and it["missing"]]
    if gaps:
        it = gaps[0]
        msg += " %s has %d missing frame(s); it ends at %d." % (
            it["label"], it["missing"], it["first"] + it["frames"] - 1)
        return True, msg, "error"
    return True, msg, "idle"


def default_output(items, s):
    first = items[0]
    base = os.path.dirname(first["pattern"])
    if first["kind"] == "seq":
        base = os.path.dirname(base) or base  # beside the frames folder, not inside it
    if len(items) == 2:
        name = "%s_vs_%s" % (items[0]["label"], items[1]["label"])
    else:
        name = "%s_compare_%dup" % (first["label"], len(items))
    name = re.sub(r"\s+", "_", name) + "_" + LAYOUT_TAGS[s["layout"]]
    return os.path.join(base, name + ".mp4")


# ── Submission ─────────────────────────────────────────────────────────────

def submit(items, s, output):
    graph, frames, size = build_graph(items, s)
    fps_str, fps = fps_choice(s["fps"])
    name = os.path.splitext(os.path.basename(output))[0]
    job = [
        "Plugin=%s" % PLUGIN,
        "Name=Compare: %s" % name,
        "Comment=%s, %d inputs, %dx%d" % (LAYOUTS[s["layout"]], len(items), size[0], size[1]),
        "Pool=%s" % s["pool"],
        "Group=%s" % s["group"],
        "Priority=%d" % s["priority"],
        "Frames=0",
        "ChunkSize=1",
        "MachineLimit=1",
        "OutputDirectory0=%s" % os.path.dirname(output),
        "OutputFilename0=%s" % os.path.basename(output),
        "ExtraInfo0=0-%d" % (frames - 1),  # read by the FFmpeg plugin for progress
        "ExtraInfo1=%s" % LAYOUTS[s["layout"]],
    ]
    plugin = []
    for i, it in enumerate(items):
        if it["kind"] == "seq":
            args = "-framerate %s -start_number %d" % (fps_str, it["first"])
        elif it["kind"] == "still":
            args = "-framerate %s" % fps_str
        else:
            args = ""
        plugin += ["InputFile%d=%s" % (i, it["pattern"]),
                   "InputArgs%d=%s" % (i, args),
                   "ReplacePadding%d=false" % i]
    plugin += [
        "OutputFile=%s" % output,
        ('OutputArgs=-filter_complex "%s" -map "[out]" -frames:v %d -r %s '
         "-c:v libx264 -preset %s -crf %d -pix_fmt yuv420p "
         "-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv "
         "-movflags +faststart -an") % (graph, frames, fps_str, s["preset"], s["crf"]),
    ]
    tmp = tempfile.mkdtemp(prefix="dl_compare_")
    ji, pi = os.path.join(tmp, "job.job"), os.path.join(tmp, "plugin.job")
    with open(ji, "w", encoding="utf-8") as f:
        f.write("\n".join(job) + "\n")
    with open(pi, "w", encoding="utf-8") as f:
        f.write("\n".join(plugin) + "\n")
    out = ClientUtils.ExecuteCommandAndGetOutput(["SubmitJob", ji, pi]) or ""
    m = re.search(r"JobID=(\w+)", out)
    if not m:
        raise RuntimeError("Submission failed:\n" + out.strip())
    return m.group(1)


# ── UI ─────────────────────────────────────────────────────────────────────

def load_qt():
    import importlib
    for mod in ("PySide2", "PyQt5", "PySide6", "PyQt6"):
        try:
            return (importlib.import_module(mod + ".QtWidgets"),
                    importlib.import_module(mod + ".QtGui"),
                    importlib.import_module(mod + ".QtCore"))
        except Exception:
            continue
    return None, None, None


def qenum(cls, scope, name):
    """Qt5 flat enums vs Qt6 scoped enums."""
    scoped = getattr(cls, scope, None)
    if scoped is not None and hasattr(scoped, name):
        return getattr(scoped, name)
    return getattr(cls, name)


def run_modal(dlg):
    return (getattr(dlg, "exec_", None) or dlg.exec)()


def make_drop_list(QtW, on_paths, on_reorder):
    class DropList(QtW.QListWidget):
        def __init__(self):
            super(DropList, self).__init__()
            self.setAcceptDrops(True)
            self.setDragEnabled(True)
            self.setDragDropMode(qenum(QtW.QAbstractItemView, "DragDropMode", "InternalMove"))
            self.setSelectionMode(qenum(QtW.QAbstractItemView, "SelectionMode", "ExtendedSelection"))

        def dragEnterEvent(self, e):
            if e.mimeData().hasUrls():
                e.acceptProposedAction()
            else:
                super(DropList, self).dragEnterEvent(e)

        def dragMoveEvent(self, e):
            if e.mimeData().hasUrls():
                e.acceptProposedAction()
            else:
                super(DropList, self).dragMoveEvent(e)

        def dropEvent(self, e):
            if e.mimeData().hasUrls():
                paths = [u.toLocalFile() for u in e.mimeData().urls() if u.isLocalFile()]
                e.acceptProposedAction()
                safe(on_paths, paths)
            else:
                super(DropList, self).dropEvent(e)  # internal reorder
                safe(on_reorder)
    return DropList()


def edit_settings(QtW, parent, s):
    dlg = QtW.QDialog(parent)
    dlg.setWindowTitle(TITLE + " settings")
    form = QtW.QFormLayout(dlg)

    cbFps = QtW.QComboBox()
    cbFps.addItems([lab for lab, _ in FPS_CHOICES])
    cbFps.setCurrentText(s["fps"])
    cbFps.setToolTip("Output rate. Sequences play at this rate; movies are conformed to it.")
    form.addRow("Frame rate", cbFps)

    spCrf = QtW.QSpinBox()
    spCrf.setRange(0, 51)
    spCrf.setValue(s["crf"])
    spCrf.setToolTip("x264 CRF. Lower is higher quality; 18 is visually lossless for review.")
    form.addRow("Quality (CRF)", spCrf)

    cbPreset = QtW.QComboBox()
    cbPreset.addItems(PRESETS)
    cbPreset.setCurrentText(s["preset"])
    form.addRow("Encode preset", cbPreset)

    cbHold = QtW.QComboBox()
    cbHold.addItems(["Hold last frame", "Black"])
    cbHold.setCurrentIndex(0 if s["hold"] else 1)
    cbHold.setToolTip("What shorter inputs show once they run out.")
    form.addRow("Shorter inputs", cbHold)

    cbCols = QtW.QComboBox()
    cbCols.addItems(["Auto", "1", "2", "3", "4"])
    cbCols.setCurrentIndex(min(s["grid_cols"], 4))
    form.addRow("Grid columns", cbCols)

    spWipe = QtW.QSpinBox()
    spWipe.setRange(5, 95)
    spWipe.setSuffix(" %")
    spWipe.setValue(s["wipe_pos"])
    spWipe.setToolTip("Split position from the left. Left of the line is the first input.")
    form.addRow("Wipe position", spWipe)

    spLabel = QtW.QSpinBox()
    spLabel.setRange(1, 10)
    spLabel.setSuffix(" %")
    spLabel.setValue(s["label_size"])
    spLabel.setToolTip("Label height as a percentage of the panel height.")
    form.addRow("Label size", spLabel)

    rowParts = QtW.QHBoxLayout()
    parts = []
    for key, text in (("show_name", "Name"), ("show_size", "Size"), ("show_fps", "FPS"), ("show_frame", "Frame")):
        cb = QtW.QCheckBox(text)
        cb.setChecked(s[key])
        rowParts.addWidget(cb)
        parts.append((key, cb))
    form.addRow("Label shows", rowParts)

    leFont = QtW.QLineEdit(s["font"])
    leFont.setToolTip("Font file path on the FFmpeg workers. Blank uses FFmpeg's fontconfig default.")
    form.addRow("Label font", leFont)

    cbPool = QtW.QComboBox()
    cbPool.addItems(list(RepositoryUtils.GetPoolNames()))
    cbPool.setCurrentText(s["pool"])
    form.addRow("Pool", cbPool)

    cbGroup = QtW.QComboBox()
    cbGroup.addItems(list(RepositoryUtils.GetGroupNames()))
    cbGroup.setCurrentText(s["group"])
    form.addRow("Group", cbGroup)

    spPri = QtW.QSpinBox()
    spPri.setRange(0, 100)
    spPri.setValue(s["priority"])
    form.addRow("Priority", spPri)

    box = QtW.QDialogButtonBox()
    box.addButton("Save", qenum(QtW.QDialogButtonBox, "ButtonRole", "AcceptRole"))
    box.addButton("Cancel", qenum(QtW.QDialogButtonBox, "ButtonRole", "RejectRole"))
    box.accepted.connect(dlg.accept)
    box.rejected.connect(dlg.reject)
    form.addRow(box)

    if not run_modal(dlg):
        return False
    s.update(fps=cbFps.currentText(), crf=spCrf.value(), preset=cbPreset.currentText(),
             hold=cbHold.currentIndex() == 0, grid_cols=cbCols.currentIndex(),
             wipe_pos=spWipe.value(), label_size=spLabel.value(), font=leFont.text().strip(),
             pool=cbPool.currentText(), group=cbGroup.currentText(), priority=spPri.value())
    for key, cb in parts:
        s[key] = cb.isChecked()
    save_settings(s)
    return True


def resolve_pool(s):
    """Fall back to an existing pool if the saved one is gone."""
    try:
        pools = list(RepositoryUtils.GetPoolNames())
    except Exception:
        return
    if s["pool"] in pools:
        return
    s["pool"] = next((p for p in pools if "ffmpeg" in p.lower()), "none")


def show_dialog(QtW, QtG, QtC, initial_paths):
    s = load_settings()
    resolve_pool(s)
    ffprobe = find_ffprobe()
    registry = {}          # uid -> item; list rows hold the uid, row order is the input order
    state = {"uid": 0, "out_edited": False}
    role = qenum(QtC.Qt, "ItemDataRole", "UserRole")

    dlg = QtW.QDialog(QtW.QApplication.activeWindow())
    dlg.setWindowTitle(TITLE)
    dlg.setWindowFlags(dlg.windowFlags() & ~qenum(QtC.Qt, "WindowType", "WindowContextHelpButtonHint"))
    dlg.resize(760, 420)
    layout = QtW.QVBoxLayout(dlg)

    layout.addWidget(QtW.QLabel("Drag renders, sequences or folders in, or use Add\u2026  "
                                "Drag rows to reorder; double-click to rename."))

    lstItems = make_drop_list(QtW, lambda paths: add_paths(paths), lambda: refresh())
    lstItems.setToolTip("First row is left / top / first cell. Hover a row for its path.")
    layout.addWidget(lstItems, 1)

    rowList = QtW.QHBoxLayout()
    btnAddFiles = QtW.QPushButton("Add files\u2026")
    btnAddFolder = QtW.QPushButton("Add folder\u2026")
    btnAddFolder.setToolTip("Adds every sequence and movie directly inside the folder.")
    btnRemove = QtW.QPushButton("Remove")
    for b in (btnAddFiles, btnAddFolder, btnRemove):
        rowList.addWidget(b)
    rowList.addStretch(1)
    layout.addLayout(rowList)

    rowOpts = QtW.QHBoxLayout()
    rowOpts.addWidget(QtW.QLabel("Layout"))
    cbLayout = QtW.QComboBox()
    cbLayout.addItems(LAYOUTS)
    cbLayout.setCurrentIndex(s["layout"])
    cbLayout.setToolTip("Grid and wipe letterbox every input to the first input's frame.")
    rowOpts.addWidget(cbLayout)
    rowOpts.addSpacing(12)
    rowOpts.addWidget(QtW.QLabel("Scale"))
    spScale = QtW.QSpinBox()
    spScale.setRange(5, 200)
    spScale.setSingleStep(25)
    spScale.setSuffix(" %")
    spScale.setValue(s["scale"])
    spScale.setToolTip("Size of each panel relative to the first input.")
    rowOpts.addWidget(spScale)
    rowOpts.addSpacing(12)
    chkLabels = QtW.QCheckBox("Burn-in labels")
    chkLabels.setChecked(s["labels"])
    chkLabels.setToolTip("Name, size, fps and frame number on each panel. Pick which in Settings.")
    rowOpts.addWidget(chkLabels)
    rowOpts.addStretch(1)
    layout.addLayout(rowOpts)

    rowOut = QtW.QHBoxLayout()
    rowOut.addWidget(QtW.QLabel("Output"))
    leOut = QtW.QLineEdit()
    leOut.setToolTip("H.264 .mp4. Named from the inputs until you edit it.")
    rowOut.addWidget(leOut, 1)
    btnBrowse = QtW.QPushButton("\u2026")
    btnBrowse.setFixedWidth(32)
    rowOut.addWidget(btnBrowse)
    layout.addLayout(rowOut)

    rowButtons = QtW.QHBoxLayout()
    btnSettings = QtW.QPushButton("\u2699 Settings")
    btnSettings.setToolTip("Frame rate, quality, labels, grid, wipe and farm options.")
    btnSubmit = QtW.QPushButton("Submit comparison")
    btnClose = QtW.QPushButton("Close")
    rowButtons.addWidget(btnSettings)
    rowButtons.addStretch(1)
    rowButtons.addWidget(btnSubmit)
    rowButtons.addWidget(btnClose)
    layout.addLayout(rowButtons)

    stStatus = QtW.QLabel()
    stStatus.setWordWrap(True)
    layout.addWidget(stStatus)

    def set_status(msg, kind):
        stStatus.setText(msg)
        stStatus.setStyleSheet("color: %s;" % STATUS_COLORS[kind])
        QtW.QApplication.processEvents()

    def ordered():
        return [registry[lstItems.item(i).data(role)] for i in range(lstItems.count())]

    def row_text(it):
        if it["kind"] == "movie":
            span = "%d f @ %s fps" % (it.get("nb") or frame_count(it, it["fps"]), fmt_fps(it["fps"]))
        elif it["kind"] == "seq":
            span = "%d-%d" % (it["first"], it["last"]) + ("  (%d missing)" % it["missing"] if it["missing"] else "")
        else:
            span = "still"
        return "%s      %dx%d   %s" % (it["label"], it["w"], it["h"], span)

    def sync_main():
        s.update(layout=cbLayout.currentIndex(), scale=spScale.value(), labels=chkLabels.isChecked())

    def refresh():
        sync_main()
        items = ordered()
        for i, it in enumerate(items):
            lstItems.item(i).setText(row_text(it))
        if items and not state["out_edited"]:
            leOut.blockSignals(True)
            leOut.setText(default_output(items, s))
            leOut.blockSignals(False)
        if not ffprobe:
            ok, msg, kind = False, "ffprobe not found. Install it beside ffmpeg on this machine.", "error"
        else:
            ok, msg, kind = check(items, s)
        btnSubmit.setEnabled(ok and bool(leOut.text().strip()))
        set_status(msg, kind)

    def add_paths(paths):
        if not ffprobe:
            refresh()
            return
        known = set(it["pattern"].lower() for it in registry.values())
        problems = []
        QtW.QApplication.setOverrideCursor(QtG.QCursor(qenum(QtC.Qt, "CursorShape", "WaitCursor")))
        try:
            for p in paths:
                set_status("Reading %s\u2026" % os.path.basename(p.rstrip("/\\")), "running")
                found = items_from_path(p)
                if not found:
                    problems.append("%s: no render found" % os.path.basename(p.rstrip("/\\")))
                for it in found:
                    if it["pattern"].lower() in known:
                        continue
                    if lstItems.count() >= MAX_INPUTS:
                        problems.append("%s: over %d inputs" % (it["label"], MAX_INPUTS))
                        continue
                    try:
                        probe(it, ffprobe)
                    except Exception as e:
                        problems.append("%s: %s" % (it["label"], e))
                        continue
                    state["uid"] += 1
                    registry[state["uid"]] = it
                    known.add(it["pattern"].lower())
                    row = QtW.QListWidgetItem("")
                    row.setData(role, state["uid"])
                    row.setToolTip(it["pattern"])
                    lstItems.addItem(row)
                    s["last_dir"] = os.path.dirname(it["pattern"])
        finally:
            QtW.QApplication.restoreOverrideCursor()
        refresh()
        if problems:
            set_status("Skipped: " + "; ".join(problems[:3]) + (" +%d more" % (len(problems) - 3) if len(problems) > 3 else ""), "error")

    def on_add_files():
        picked = QtW.QFileDialog.getOpenFileNames(
            dlg, "Add renders", s["last_dir"],
            "Renders (%s);;All files (*)" % " ".join("*" + e for e in MOVIE_EXTS + IMAGE_EXTS))
        add_paths(picked[0] if isinstance(picked, tuple) else picked)

    def on_add_folder():
        d = QtW.QFileDialog.getExistingDirectory(dlg, "Add folder", s["last_dir"])
        if d:
            add_paths([d])

    def on_remove():
        for row in sorted((lstItems.row(i) for i in lstItems.selectedItems()), reverse=True):
            registry.pop(lstItems.takeItem(row).data(role), None)
        refresh()

    def on_rename(row):
        it = registry[row.data(role)]
        text, ok = QtW.QInputDialog.getText(dlg, "Rename", "Label:", text=it["label"])
        if ok and clean_label(text):
            it["label"] = clean_label(text)
            refresh()

    def on_browse():
        picked = QtW.QFileDialog.getSaveFileName(dlg, "Output", leOut.text(), "MP4 (*.mp4)")
        path = picked[0] if isinstance(picked, tuple) else picked
        if path:
            state["out_edited"] = True
            leOut.setText(path)
            refresh()

    def on_out_edited(*a):
        state["out_edited"] = bool(leOut.text().strip())  # cleared field goes back to auto-naming
        refresh()

    def on_settings():
        if edit_settings(QtW, dlg, s):
            refresh()

    def on_submit():
        sync_main()
        items = ordered()
        output = leOut.text().strip()
        if not output.lower().endswith(".mp4"):
            output += ".mp4"
        set_status("Submitting\u2026", "running")
        os.makedirs(os.path.dirname(output), exist_ok=True)  # FFmpeg won't create folders
        job_id = submit(items, s, output)
        save_settings(s)
        set_status("Submitted %s (%s) to pool %s." % (os.path.basename(output), job_id, s["pool"]), "success")

    def on_close():
        sync_main()
        save_settings(s)
        dlg.reject()

    btnAddFiles.clicked.connect(lambda *a: safe(on_add_files))
    btnAddFolder.clicked.connect(lambda *a: safe(on_add_folder))
    btnRemove.clicked.connect(lambda *a: safe(on_remove))
    lstItems.itemDoubleClicked.connect(lambda row: safe(on_rename, row))
    btnBrowse.clicked.connect(lambda *a: safe(on_browse))
    leOut.textEdited.connect(lambda *a: safe(on_out_edited))
    cbLayout.currentIndexChanged.connect(lambda *a: safe(refresh))
    spScale.valueChanged.connect(lambda *a: safe(refresh))
    chkLabels.toggled.connect(lambda *a: safe(refresh))
    btnSettings.clicked.connect(lambda *a: safe(on_settings))
    btnSubmit.clicked.connect(lambda *a: safe(on_submit))
    btnClose.clicked.connect(lambda *a: on_close())

    refresh()
    if initial_paths:
        add_paths(initial_paths)
    run_modal(dlg)


# ── Main ───────────────────────────────────────────────────────────────────

def open_with(paths):
    """Entry for this script and for the job right-click script."""
    QtW, QtG, QtC = load_qt()
    if QtW is None:
        show("This tool needs the Monitor's Qt libraries, which couldn't be loaded.")
        return
    show_dialog(QtW, QtG, QtC, list(paths or []))


def safe(fn, *args):
    # Monitor swallows exceptions silently, so surface and log them.
    try:
        return fn(*args)
    except Exception:
        err = traceback.format_exc()
        try:
            with open(LOG_PATH, "a") as f:
                f.write(err + "\n")
        except Exception:
            pass
        show("Error:\n\n" + err + "\nLogged to: " + LOG_PATH)


def __main__(*args):
    safe(open_with, [])
