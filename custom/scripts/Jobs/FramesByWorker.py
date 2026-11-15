# FramesByWorker.py
# Deadline Monitor job script: lists every frame of an AE job (MMR or chunked) with the worker
# that rendered it, parsed from the task logs. Search by frame, solo workers, and delete the
# soloed workers' frames (optionally blocking them from the job and requeueing a task).
# Install: <Repository>/custom/scripts/Jobs/FramesByWorker.py  (restart Monitor to pick it up)
# Version: 1.2

import os
import re
import tempfile
import traceback

from Deadline.Scripting import MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

TITLE = "Frames by worker"
LOG_PATH = os.path.join(tempfile.gettempdir(), "Deadline_FramesByWorker.log")

# aerender stdout, as Deadline logs it:
#   "STDOUT: PROGRESS:  00031 (32): 1 Seconds"            -> rendered frame 31
#   "STDOUT: PROGRESS:  (Skipping 00030) (31): 1 Min, 22 Sec" -> skipped, not counted
RX_RENDERED = re.compile(r"STDOUT: PROGRESS:\s+(\d+)\s+\(\d+\):\s*(.*)$")
RX_HOURS = re.compile(r"(\d+)\s*H(?:ou)?r", re.IGNORECASE)
RX_MINS = re.compile(r"(\d+)\s*Min", re.IGNORECASE)
RX_SECS = re.compile(r"(\d+)\s*Sec", re.IGNORECASE)

# ── Helpers ────────────────────────────────────────────────────────────────

def show(msg, buttons=None):
    dlg = DeadlineScriptDialog()
    if buttons:
        return dlg.ShowMessageBox(msg, TITLE, buttons)
    return dlg.ShowMessageBox(msg, TITLE)


def parse_seconds(text):
    total = 0
    for rx, mult in ((RX_HOURS, 3600), (RX_MINS, 60), (RX_SECS, 1)):
        m = rx.search(text)
        if m:
            total += int(m.group(1)) * mult
    return total


def report_worker(report):
    for attr in ("ReportSlaveName", "ReportWorkerName"):
        name = getattr(report, attr, None)
        if name:
            return name
    return "unknown"


def report_ticks(report):
    try:
        return report.ReportDateTimeOf.Ticks
    except Exception:
        return 0


def job_frame_range(job):
    start = job.GetJobPluginInfoKeyValue("MultiMachineStartFrame")
    end = job.GetJobPluginInfoKeyValue("MultiMachineEndFrame")
    if start and end:
        return range(int(start), int(end) + 1)
    frames = list(job.JobFramesList)
    return frames if frames else []


# ── Analysis ───────────────────────────────────────────────────────────────

def analyse(job):
    """Return (owner, times, duplicates, log_count): frame -> latest worker that rendered it."""
    reports = RepositoryUtils.GetJobReports(job.JobId)
    all_reports = list(reports.GetLogReports()) + list(reports.GetErrorReports())
    all_reports.sort(key=report_ticks)  # oldest first, so re-renders win

    owner, times, duplicates = {}, {}, set()
    for rep in all_reports:
        worker = report_worker(rep)
        log = RepositoryUtils.GetJobReportLog(rep) or ""
        for line in log.splitlines():
            m = RX_RENDERED.search(line)
            if not m:
                continue
            frame = int(m.group(1))
            if frame in owner and owner[frame] != worker:
                duplicates.add(frame)
            owner[frame] = worker
            times[frame] = parse_seconds(m.group(2))
    return owner, times, duplicates, len(all_reports)


def ranges(frames):
    """[1,2,3,5] -> [(1, 3, 3), (5, 5, 1)]"""
    frames = sorted(frames)
    out = []
    for f in frames:
        if out and f == out[-1][1] + 1:
            out[-1] = (out[-1][0], f, out[-1][2] + 1)
        else:
            out.append((f, f, 1))
    return out


def parse_frames(text):
    """'120' / '100-150, 200' -> [(120, 120)] / [(100, 150), (200, 200)]; '' -> None."""
    text = re.sub(r"\s*-\s*", "-", text.strip())
    if not text:
        return None
    out = []
    for tok in re.split(r"[,\s]+", text):
        if not tok:
            continue
        m = re.match(r"^(\d+)(?:-(\d+))?$", tok)
        if not m:
            raise ValueError(tok)
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        out.append((min(a, b), max(a, b)))
    return out


def build_summary(job, owner, times, duplicates):
    """Rows for the summary table: worker rows first, then info rows (worker=None)."""
    by_worker = {}
    for frame, worker in owner.items():
        by_worker.setdefault(worker, []).append(frame)

    rows = []
    for worker in sorted(by_worker, key=str.lower):
        frames = sorted(by_worker[worker])
        avg = sum(times[f] for f in frames) / float(len(frames))
        rows.append({"label": worker, "worker": worker, "frames": frames, "avg": "%.1f" % avg})

    missing = sorted(set(job_frame_range(job)) - set(owner))
    if missing:
        rows.append({"label": "Not attributed", "worker": None, "frames": missing, "avg": ""})
    if duplicates:
        rows.append({"label": "Rendered twice (latest wins)", "worker": None,
                     "frames": sorted(duplicates), "avg": ""})
    return rows


# ── Actions ────────────────────────────────────────────────────────────────

def frame_files(job):
    """frame number -> list of output files on disk for that frame."""
    dirs, names = list(job.JobOutputDirectories), list(job.JobOutputFileNames)
    if not dirs or not names:
        raise ValueError("No output path recorded on the job.")
    folder = RepositoryUtils.CheckPathMapping(dirs[0])
    if os.sep == "/":
        folder = folder.replace("\\", "/")  # mapping can leave Windows separators on Mac
    name = names[0]
    pad = re.search(r"#+", name)
    if not pad:
        raise ValueError("Output isn't an image sequence: " + name)
    rx = re.compile("^" + re.escape(name[:pad.start()]) + r"(\d+)" +
                    re.escape(name[pad.end():]) + "$", re.IGNORECASE)
    result = {}
    for f in os.listdir(folder):
        m = rx.match(f)
        if m:
            result.setdefault(int(m.group(1)), []).append(os.path.join(folder, f))
    return result


def delete_frames(job, frames):
    files = frame_files(job)
    deleted, errors = 0, []
    for frame in frames:
        for path in files.get(frame, []):
            try:
                os.remove(path)
                deleted += 1
            except Exception as e:
                errors.append("%s: %s" % (os.path.basename(path), e))
    return deleted, errors


def deny_worker(job, worker):
    """Block the worker from this job, whether the job uses an allow list or a deny list."""
    listed = [s for s in job.JobListedSlaves]
    if job.JobWhitelistFlag:
        listed = [s for s in listed if s.lower() != worker.lower()]
        if not listed:  # an empty allow list would block everyone, so switch to a deny list
            job.JobWhitelistFlag = False
            listed = [worker]
    elif worker.lower() not in [s.lower() for s in listed]:
        listed.append(worker)
    job.JobListedSlaves = listed
    RepositoryUtils.SaveJob(job)


def requeue_one_task(job):
    """Requeue one completed task; skip-existing then re-renders only the missing frames."""
    tasks = list(RepositoryUtils.GetJobTasks(job, True).TaskCollectionTasks)
    completed = [t for t in tasks if t.TaskStatus == "Completed"]
    if not completed:
        return False
    RepositoryUtils.RequeueTasks(job, [completed[0]])
    return True


def run_action(job, frames_by_worker, blacklist):
    """frames_by_worker: worker -> frames. Returns True if the action ran (so the dialog can close)."""
    workers = sorted(frames_by_worker, key=str.lower)
    frames = sorted(f for w in workers for f in frames_by_worker[w])
    names = ", ".join(workers)
    verb = "Delete %d frames rendered by %s" % (len(frames), names)
    if blacklist:
        verb += ", block %s from this job and requeue a task" % names
    if show(verb + "?", ["Yes", "No"]) != "Yes":
        return False

    job = RepositoryUtils.GetJob(job.JobId, True)  # fresh copy before modifying
    msg = []
    if blacklist:
        for worker in workers:
            deny_worker(job, worker)  # block first so the bad worker can't pick up the requeue
        msg.append("%s blocked from this job." % names)

    deleted, errors = delete_frames(job, frames)
    msg.insert(0, "Deleted %d file(s)." % deleted)

    if blacklist:
        if requeue_one_task(job):
            msg.append("Requeued one task to re-render the missing frames.")
        else:
            msg.append("No completed task to requeue yet. Tasks still rendering will not go back "
                       "for these frames, so requeue one once they finish.")
    if errors:
        msg.append("\nCould not delete:\n" + "\n".join(errors[:20]))
    show("\n".join(msg))
    return True


# ── UI ─────────────────────────────────────────────────────────────────────

def load_qt():
    """Qt bindings the Monitor ships with, or (None, None)."""
    import importlib
    for mod in ("PySide2", "PyQt5", "PySide6", "PyQt6"):
        try:
            return (importlib.import_module(mod + ".QtWidgets"),
                    importlib.import_module(mod + ".QtGui"))
        except Exception:
            continue
    return None, None


def qenum(cls, scope, name):
    """Qt5 flat enums vs Qt6 scoped enums."""
    scoped = getattr(cls, scope, None)
    if scoped is not None and hasattr(scoped, name):
        return getattr(scoped, name)
    return getattr(cls, name)


def make_table(QtW, QtG, headers):
    t = QtW.QTableWidget(0, len(headers))
    t.setHorizontalHeaderLabels(headers)
    t.setEditTriggers(qenum(QtW.QAbstractItemView, "EditTrigger", "NoEditTriggers"))
    t.setSelectionBehavior(qenum(QtW.QAbstractItemView, "SelectionBehavior", "SelectRows"))
    t.setSelectionMode(qenum(QtW.QAbstractItemView, "SelectionMode", "SingleSelection"))
    t.verticalHeader().setVisible(False)
    t.horizontalHeader().setStretchLastSection(True)
    return t


def set_rows(QtW, QtG, table, rows, grey_rows=()):
    table.setRowCount(len(rows))
    for r, values in enumerate(rows):
        for c, v in enumerate(values):
            item = QtW.QTableWidgetItem(str(v))
            if r in grey_rows:
                item.setForeground(QtG.QBrush(QtG.QColor(140, 140, 140)))
            table.setItem(r, c, item)
    table.resizeColumnsToContents()


def show_qt(QtW, QtG, job, owner, times, duplicates, log_count):
    dlg = QtW.QDialog(QtW.QApplication.activeWindow())
    dlg.setWindowTitle(TITLE + " - " + job.JobName)
    dlg.resize(820, 640)
    layout = QtW.QVBoxLayout(dlg)
    layout.addWidget(QtW.QLabel("%s    (%d task logs read)    * rendered more than once, latest "
                                "worker shown" % (job.JobName, log_count)))

    frames = sorted(set(job_frame_range(job)) | set(owner))
    by_worker = {}
    for f, w in owner.items():
        by_worker.setdefault(w, []).append(f)
    workers = sorted(by_worker, key=str.lower)
    missing = [f for f in frames if f not in owner]
    keys = workers + ([None] if missing else [])  # None = "Not rendered" entry
    grey = QtG.QBrush(QtG.QColor(140, 140, 140))

    # ── Search ──
    rowSearch = QtW.QHBoxLayout()
    rowSearch.addWidget(QtW.QLabel("Frames:"))
    etSearch = QtW.QLineEdit()
    etSearch.setPlaceholderText("e.g. 120   or   100-150, 200")
    etSearch.setToolTip("Show only these frames. Single frames and ranges, comma separated.")
    rowSearch.addWidget(etSearch, 1)
    layout.addLayout(rowSearch)

    # ── Frame list + worker solo list ──
    body = QtW.QHBoxLayout()
    tblFrames = make_table(QtW, QtG, ["Frame", "Worker", "Seconds"])
    tblFrames.setSelectionMode(qenum(QtW.QAbstractItemView, "SelectionMode", "NoSelection"))
    tblFrames.setRowCount(len(frames))
    row_worker = []
    tblFrames.setUpdatesEnabled(False)
    for r, f in enumerate(frames):
        w = owner.get(f)
        row_worker.append(w)
        cells = (str(f),
                 (w + (" *" if f in duplicates else "")) if w else "-",
                 str(times[f]) if w else "")
        for c, v in enumerate(cells):
            item = QtW.QTableWidgetItem(v)
            if not w:
                item.setForeground(grey)
            tblFrames.setItem(r, c, item)
    tblFrames.setUpdatesEnabled(True)
    tblFrames.resizeColumnsToContents()

    side = QtW.QVBoxLayout()
    side.addWidget(QtW.QLabel("Solo workers:"))
    lstWorkers = QtW.QListWidget()
    lstWorkers.setSelectionMode(qenum(QtW.QAbstractItemView, "SelectionMode", "ExtendedSelection"))
    lstWorkers.setToolTip("Select one or more workers to show only their frames. "
                          "Ctrl/Cmd-click to add workers.")
    for w in workers:
        lstWorkers.addItem("%s  (%d)" % (w, len(by_worker[w])))
    if missing:
        lstWorkers.addItem("Not rendered  (%d)" % len(missing))
        lstWorkers.item(lstWorkers.count() - 1).setForeground(grey)
    btnAll = QtW.QPushButton("Show all")
    btnAll.setToolTip("Clear the frame search and worker solo.")
    side.addWidget(lstWorkers, 1)
    side.addWidget(btnAll)

    body.addWidget(tblFrames, 3)
    body.addLayout(side, 2)
    layout.addLayout(body, 1)

    stInfo = QtW.QLabel("")
    layout.addWidget(stInfo)

    # ── Actions ──
    buttons = QtW.QHBoxLayout()
    btnDelete = QtW.QPushButton("Delete")
    btnDelete.setToolTip("Delete the shown frames rendered by the soloed workers.")
    btnRequeue = QtW.QPushButton("Delete, blacklist and requeue")
    btnRequeue.setToolTip("Delete the shown frames of the soloed workers, block those workers "
                          "from this job and requeue a task.")
    btnClose = QtW.QPushButton("Close")
    buttons.addWidget(btnDelete)
    buttons.addWidget(btnRequeue)
    buttons.addStretch(1)
    buttons.addWidget(btnClose)
    layout.addLayout(buttons)

    state = {"targets": {}}  # worker -> frames the delete buttons act on

    def set_info(text, error=False):
        stInfo.setText(text)
        stInfo.setStyleSheet("color: rgb(230, 80, 80);" if error else "")

    def apply_filter():
        try:
            wanted = parse_frames(etSearch.text())
        except ValueError as e:
            set_info("Can't read frame entry: %s" % e, True)
            return
        solo = set(keys[lstWorkers.row(i)] for i in lstWorkers.selectedItems())

        targets, shown = {}, 0
        tblFrames.setUpdatesEnabled(False)
        for r, f in enumerate(frames):
            w = row_worker[r]
            visible = ((wanted is None or any(a <= f <= b for a, b in wanted)) and
                       (not solo or w in solo))
            tblFrames.setRowHidden(r, not visible)
            if visible:
                shown += 1
                if w and w in solo:  # only soloed workers can be deleted
                    targets.setdefault(w, []).append(f)
        tblFrames.setUpdatesEnabled(True)
        state["targets"] = targets

        count = sum(len(v) for v in targets.values())
        text = "Showing %d of %d frames." % (shown, len(frames))
        if count:
            text += "    %d will be deleted from %d worker(s)." % (count, len(targets))
        elif not solo:
            text += "    Solo a worker to enable delete."
        set_info(text)
        btnDelete.setEnabled(bool(count))
        btnRequeue.setEnabled(bool(count))

    def show_all():
        etSearch.blockSignals(True)
        etSearch.clear()
        etSearch.blockSignals(False)
        lstWorkers.clearSelection()
        apply_filter()

    def on_action(blacklist):
        if state["targets"] and run_action(job, state["targets"], blacklist):
            dlg.accept()

    etSearch.textChanged.connect(lambda *a: safe(apply_filter))
    lstWorkers.itemSelectionChanged.connect(lambda: safe(apply_filter))
    btnAll.clicked.connect(lambda *a: safe(show_all))
    btnDelete.clicked.connect(lambda *a: safe(on_action, False))
    btnRequeue.clicked.connect(lambda *a: safe(on_action, True))
    btnClose.clicked.connect(lambda *a: dlg.reject())

    apply_filter()
    (getattr(dlg, "exec_", None) or dlg.exec)()


def show_text(job, summary, log_count):
    """Fallback if no Qt bindings are available: the same tables as a plain list."""
    lines = ["%s    (%d task logs read)" % (job.JobName, log_count), ""]
    for row in summary:
        head = "%s    %d frames" % (row["label"], len(row["frames"]))
        if row["avg"]:
            head += "    avg %s s/frame" % row["avg"]
        lines.append(head)
        for start, end, count in ranges(row["frames"]):
            lines.append("      %d - %d    (%d)" % (start, end, count) if start != end
                         else "      %d" % start)
        lines.append("")
    dlg = DeadlineScriptDialog()
    dlg.SetTitle(TITLE + " - " + job.JobName)
    dlg.AddGrid()
    dlg.AddControlToGrid("Report", "MultiLineTextControl", "\n".join(lines), 0, 0, "", True, 1, 1)
    dlg.EndGrid()
    dlg.ShowDialog(True)


# ── Main ───────────────────────────────────────────────────────────────────

def run():
    jobs = MonitorUtils.GetSelectedJobs()
    if not jobs:
        show("No job selected.")
        return
    job = jobs[0]  # one job at a time: actions act on that job's frames
    if job.JobPlugin != "AfterEffects":
        show("Select an After Effects render job (not an encode job).")
        return

    owner, times, duplicates, log_count = analyse(job)
    if not owner:
        show("No rendered frames found in this job's task logs yet.")
        return
    summary = build_summary(job, owner, times, duplicates)

    QtW, QtG = load_qt()
    if QtW is not None:
        show_qt(QtW, QtG, job, owner, times, duplicates, log_count)
    else:
        show_text(job, summary, log_count)


def safe(fn, *args):
    # Monitor swallows exceptions silently, so surface and log them.
    try:
        fn(*args)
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
