# InstallFonts.py
# Deadline Monitor worker script: installs font files you pick or drag in onto the selected
# workers, for the account each Worker runs as (per-user, no admin). Queues one small job per
# worker carrying the fonts (batched when several workers are selected); the dialog shows each
# worker's result as it finishes.
# Install: <Repository>/custom/scripts/Slaves/InstallFonts.py  (restart Monitor to pick it up)
# Needs the FontInstall plugin in <Repository>/custom/plugins/FontInstall/.
# Version: 1.2

import os
import re
import sys
import time
import json
import struct
import base64
import tempfile
import traceback

from Deadline.Scripting import MonitorUtils, RepositoryUtils, ClientUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

TITLE = "Install fonts"
PLUGIN = "FontInstall"
FONT_EXTS = (".ttf", ".otf", ".ttc", ".otc", ".dfont")
LOG_PATH = os.path.join(tempfile.gettempdir(), "Deadline_InstallFonts.log")
RX_RESULT = re.compile(r"FONTINSTALL_JSON:(\S+)")
POLL_MS = 5000

# Dialogs still on screen. Held on the sys module because the Monitor may discard this script's
# module after __main__ returns, which would garbage-collect an open dialog and its timer.
_open_dialogs = sys.__dict__.setdefault("_fontinstall_open_dialogs", [])

GREY, BLUE, GREEN, RED, ORANGE = (140, 140, 140), (100, 150, 255), (50, 200, 100), (230, 80, 80), (230, 150, 40)


# ── Helpers ────────────────────────────────────────────────────────────────

def show(msg, buttons=None):
    dlg = DeadlineScriptDialog()
    if buttons:
        return dlg.ShowMessageBox(msg, TITLE, buttons)
    return dlg.ShowMessageBox(msg, TITLE)


def selected_workers():
    for fn in ("GetSelectedSlaveNames", "GetSelectedWorkerNames"):
        if hasattr(MonitorUtils, fn):
            return list(getattr(MonitorUtils, fn)())
    return []


def collect_fonts(paths):
    """Expand dropped files/folders into font files."""
    found = []
    for p in paths:
        if os.path.isdir(p):
            for dirpath, _, files in os.walk(p):
                found.extend(os.path.join(dirpath, f) for f in sorted(files)
                             if f.lower().endswith(FONT_EXTS) and not f.startswith("._"))
        elif p.lower().endswith(FONT_EXTS):
            found.append(p)
    return found


def font_name(path):
    """Full font name from the font's own name table (e.g. 'Arial Bold'), else the file name."""
    try:
        with open(path, "rb") as f:
            data = f.read()
        base = struct.unpack(">I", data[12:16])[0] if data[:4] == b"ttcf" else 0  # first font of a collection
        num_tables = struct.unpack(">H", data[base + 4:base + 6])[0]
        table = None
        for i in range(num_tables):
            rec = base + 12 + 16 * i
            if data[rec:rec + 4] == b"name":
                table = struct.unpack(">I", data[rec + 8:rec + 12])[0]
                break
        if table is None:
            raise ValueError("no name table")
        count, strings = struct.unpack(">HH", data[table + 2:table + 6])
        best = {}  # name id -> (score, text); prefer Windows English records
        for i in range(count):
            pid, eid, lid, nid, length, offset = struct.unpack(">6H", data[table + 6 + 12 * i:table + 18 + 12 * i])
            if nid not in (1, 2, 4) or pid not in (0, 1, 3):
                continue
            raw = data[table + strings + offset:table + strings + offset + length]
            text = raw.decode("mac_roman" if pid == 1 else "utf-16-be", "ignore").strip()
            score = (2 if (pid == 3 and lid == 0x409) else 0) + (1 if pid == 3 else 0)
            if text and (nid not in best or score > best[nid][0]):
                best[nid] = (score, text)
        if 4 in best:
            return best[4][1]
        if 1 in best:
            return (best[1][1] + " " + best.get(2, (0, ""))[1]).strip()
    except Exception:
        pass
    return os.path.splitext(os.path.basename(path))[0]


def short_worker(worker):
    """'BGSTR-PC19' -> 'PC19' for job names."""
    return worker.rsplit("-", 1)[-1]


def name_list(names, limit=3):
    """'Arial Bold, Helvetica' or 'Arial Bold, Helvetica, Futura +4 more'."""
    shown = ", ".join(names[:limit])
    return shown + (" +%d more" % (len(names) - limit) if len(names) > limit else "")


# ── Jobs ───────────────────────────────────────────────────────────────────

def submit_install(worker, fonts, names, batch):
    """One job pinned to the worker; the fonts travel with it as auxiliary files."""
    tmp = tempfile.gettempdir()
    ji = os.path.join(tmp, "fontinstall_job_%s.job" % worker)
    pi = os.path.join(tmp, "fontinstall_plugin_%s.job" % worker)
    lines = [
        "Plugin=%s" % PLUGIN,
        "Name=Font Install: %s - %s" % (short_worker(worker), name_list(names)),
        "Comment=%s" % ", ".join(names)[:1000],
        "ExtraInfo0=%s" % ", ".join(names)[:1000],
        "ExtraInfo1=%s" % ", ".join(os.path.basename(x) for x in fonts)[:1000],
        "Frames=0",
        "Priority=100",
        "MachineLimit=1",
        "Whitelist=%s" % worker,
    ]
    if batch:
        lines.append("BatchName=%s" % batch)
    with open(ji, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    with open(pi, "w") as f:
        f.write("Version=1\n")
    out = ClientUtils.ExecuteCommandAndGetOutput(["SubmitJob", ji, pi] + list(fonts)) or ""
    m = re.search(r"JobID=(\w+)", out)
    return m.group(1) if m else None


def read_result(job):
    reports = RepositoryUtils.GetJobReports(job.JobId)
    for rep in reports.GetLogReports():
        for line in (RepositoryUtils.GetJobReportLog(rep) or "").splitlines():
            m = RX_RESULT.search(line)
            if m:
                return json.loads(base64.b64decode(m.group(1)).decode("utf-8"))
    return None


def summarise(result):
    """(status text, colour, details) for one worker's result."""
    counts = {}
    for r in result["results"]:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    order = ("installed", "updated", "already installed", "skipped", "failed")
    text = ", ".join("%d %s" % (counts[k], k) for k in order if k in counts)
    problems = ["%s: %s%s" % (r["file"], r["status"], (" (" + r["detail"] + ")") if r["detail"] else "")
                for r in result["results"] if r["status"] in ("failed", "skipped")]
    colour = RED if counts.get("failed") else (ORANGE if counts.get("skipped") else GREEN)
    return text, colour, "; ".join(problems)


# ── UI ─────────────────────────────────────────────────────────────────────

def load_qt():
    """Qt bindings the Monitor ships with, or (None, None, None)."""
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


def make_drop_list(QtW, on_paths):
    class DropList(QtW.QListWidget):
        def __init__(self):
            super(DropList, self).__init__()
            self.setAcceptDrops(True)
            self.setSelectionMode(qenum(QtW.QAbstractItemView, "SelectionMode", "ExtendedSelection"))

        def dragEnterEvent(self, e):
            if e.mimeData().hasUrls():
                e.acceptProposedAction()

        def dragMoveEvent(self, e):
            if e.mimeData().hasUrls():
                e.acceptProposedAction()

        def dropEvent(self, e):
            paths = [u.toLocalFile() for u in e.mimeData().urls() if u.isLocalFile()]
            safe(on_paths, paths)
            e.acceptProposedAction()
    return DropList()


def show_qt(QtW, QtG, QtC, workers):
    fonts = []     # full paths, unique by file name (Deadline needs unique auxiliary names)
    pending = {}   # worker -> job id

    dlg = QtW.QDialog(QtW.QApplication.activeWindow())
    dlg.setWindowTitle(TITLE)
    dlg.setWindowFlags(dlg.windowFlags() & ~qenum(QtC.Qt, "WindowType", "WindowContextHelpButtonHint"))
    dlg.resize(640, 560)
    layout = QtW.QVBoxLayout(dlg)

    layout.addWidget(QtW.QLabel("Install on %d worker(s): %s" % (len(workers), ", ".join(workers))))
    layout.addWidget(QtW.QLabel("Drag font files or folders into the list, or use Add fonts\u2026"))

    lstFonts = make_drop_list(QtW, lambda paths: add_paths(paths))
    lstFonts.setToolTip("Fonts to install. Drop files or folders here.")
    layout.addWidget(lstFonts, 3)

    rowList = QtW.QHBoxLayout()
    btnAdd = QtW.QPushButton("Add fonts\u2026")
    btnRemove = QtW.QPushButton("Remove selected")
    stCount = QtW.QLabel()
    rowList.addWidget(btnAdd)
    rowList.addWidget(btnRemove)
    rowList.addStretch(1)
    rowList.addWidget(stCount)
    layout.addLayout(rowList)

    tblStatus = QtW.QTableWidget(len(workers), 3)
    tblStatus.setHorizontalHeaderLabels(["Worker", "Status", "Problems"])
    tblStatus.setEditTriggers(qenum(QtW.QAbstractItemView, "EditTrigger", "NoEditTriggers"))
    tblStatus.verticalHeader().setVisible(False)
    tblStatus.horizontalHeader().setStretchLastSection(True)
    layout.addWidget(tblStatus, 2)

    rowButtons = QtW.QHBoxLayout()
    btnInstall = QtW.QPushButton("Install on %d worker(s)" % len(workers))
    btnInstall.setToolTip("Queue one job per worker. Busy workers install after their current task.")
    btnClose = QtW.QPushButton("Close")
    rowButtons.addStretch(1)
    rowButtons.addWidget(btnInstall)
    rowButtons.addWidget(btnClose)
    layout.addLayout(rowButtons)

    def set_status(worker, text, colour, details=""):
        r = workers.index(worker)
        for c, value in enumerate((worker, text, details)):
            item = QtW.QTableWidgetItem(value)
            if c == 1 and colour:
                item.setForeground(QtG.QBrush(QtG.QColor(*colour)))
            tblStatus.setItem(r, c, item)
        tblStatus.resizeColumnToContents(0)
        tblStatus.resizeColumnToContents(1)

    def refresh_list():
        lstFonts.clear()
        for p in fonts:
            lstFonts.addItem("%s    (%s)" % (font_name(p), os.path.basename(p)))
        stCount.setText("%d font(s)" % len(fonts))
        btnInstall.setEnabled(bool(fonts) and not pending)

    def add_paths(paths):
        names = set(os.path.basename(p).lower() for p in fonts)
        for p in collect_fonts(paths):
            if os.path.basename(p).lower() not in names:  # same file name twice would collide
                fonts.append(p)
                names.add(os.path.basename(p).lower())
        refresh_list()

    def on_add():
        picked = QtW.QFileDialog.getOpenFileNames(dlg, "Add fonts", "",
                                                  "Fonts (*.ttf *.otf *.ttc *.otc *.dfont)")
        add_paths(picked[0] if isinstance(picked, tuple) else picked)

    def on_remove():
        rows = sorted((lstFonts.row(i) for i in lstFonts.selectedItems()), reverse=True)
        for r in rows:
            del fonts[r]
        refresh_list()

    timer = QtC.QTimer(dlg)  # only runs after Install, until every worker reports back
    timer.setInterval(POLL_MS)

    def tick():
        for w, job_id in list(pending.items()):
            job = RepositoryUtils.GetJob(job_id, True)
            status = job.JobStatus if job else "Deleted"
            if status == "Completed":
                result = read_result(job)
                if result:
                    set_status(w, *summarise(result))
                else:
                    set_status(w, "finished, no result in log", RED)
            elif status in ("Failed", "Deleted"):
                set_status(w, "job " + status.lower() + " - see job log", RED)
            elif getattr(job, "JobRenderingTasks", 0) > 0:
                set_status(w, "installing\u2026", BLUE)
                continue
            else:
                continue
            del pending[w]
        if not pending:
            timer.stop()
            refresh_list()

    def on_install():
        names = [font_name(p) for p in fonts]
        # Several workers: group the jobs under one batch; the time keeps each run's batch separate
        batch = ("Font Install: %s (%s)" % (name_list(names), time.strftime("%b %d %H:%M"))
                 if len(workers) > 1 else "")
        for w in workers:
            job_id = submit_install(w, fonts, names, batch)
            if job_id:
                pending[w] = job_id
                set_status(w, "queued (waits for the worker to be free)", BLUE)
            else:
                set_status(w, "submission failed", RED)
        refresh_list()
        if pending:
            timer.start()

    btnAdd.clicked.connect(lambda *a: safe(on_add))
    btnRemove.clicked.connect(lambda *a: safe(on_remove))
    btnInstall.clicked.connect(lambda *a: safe(on_install))
    btnClose.clicked.connect(lambda *a: dlg.reject())
    def tick_safely():
        try:
            tick()
        except Exception:
            timer.stop()  # don't repeat the same error every few seconds
            raise

    timer.timeout.connect(lambda: safe(tick_safely))

    for w in workers:
        set_status(w, "-", GREY)
    refresh_list()
    # Modeless, so the Monitor stays usable while installs run.
    _open_dialogs.append(dlg)
    dlg.finished.connect(lambda *a: _open_dialogs.remove(dlg) if dlg in _open_dialogs else None)
    dlg.show()


# ── Main ───────────────────────────────────────────────────────────────────

def run():
    workers = selected_workers()
    if not workers:
        show("No worker selected.")
        return
    QtW, QtG, QtC = load_qt()
    if QtW is None:
        show("This tool needs the Monitor's Qt libraries, which couldn't be loaded.")
        return
    show_qt(QtW, QtG, QtC, sorted(workers, key=str.lower))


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


def __main__():
    safe(run)
