#!/usr/bin/env python3
"""
AE Benchmark - Deadline Monitor worker script.

Select one or more workers > right-click > Scripts > AE Benchmark.
Submits one AEBenchmark job per selected worker (whitelisted to that worker; the worker
renders the selected render queue items of the .aepx, each with its own output module)
plus a dependent report job, all in one batch.
Every run writes to <project folder>/Benchmark_Results/<YYYY-MM-DD_HHMMSS>/<worker>/, with the
CSV, summary and logs in _results/.
Pool, AE version and item timeout are set in Configure Plugins > AEBenchmark.
"""

from __future__ import absolute_import
import io
import os
import re
import struct
from html import unescape as html_unescape
import subprocess
import sys
import time

from Deadline.Scripting import ClientUtils, MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

PLUGIN_NAME = "AEBenchmark"
TITLE = "AE Benchmark"
CSV_NAME = "benchmark_results.csv"
RENDER_TO = ("NAS", "Local, then move to NAS")
RENDER_TO_KEYS = ("nas", "local")            # plugin info RenderTo values, same order
DEFAULTS = {"ProjectBox": "", "RenderToBox": RENDER_TO[0], "PriorityBox": 50, "ConcurrencyBox": 1, "MFRBox": 100}
STICKY_CONTROLS = ("ProjectBox", "RenderToBox", "PriorityBox", "ConcurrencyBox", "MFRBox")

# Same table and reader as the AEBenchmark plugin; keep the two in sync
FORMATS = {
    "MooV": ("mov", False),
    "oEXR": ("exr", True),
    "JPEG": ("jpg", True),
}

scriptDialog = None
selectedWorkers = []
queueItems = None       # render queue read from the .aepx, or None
selectedItems = []      # queue numbers to render


def GetSettingsFilename():
    return os.path.join(ClientUtils.GetUsersSettingsDirectory(), "AEBenchmarkSettings.ini")


def __main__(*args):
    global scriptDialog, selectedWorkers

    selectedWorkers = [w for w in MonitorUtils.GetSelectedSlaveNames() if w]

    scriptDialog = DeadlineScriptDialog()
    scriptDialog.SetTitle(TITLE)

    if not selectedWorkers:
        scriptDialog.ShowMessageBox("Select one or more workers first.", TITLE)
        return

    workerText = "%d: %s" % (len(selectedWorkers), ", ".join(selectedWorkers))
    if len(workerText) > 70:
        workerText = workerText[:67] + "..."

    # ── Files ──────────────────────────────────────────────────────────────
    scriptDialog.AddGroupBox("FilesGroup", " ", False)  # "" shows as "Miscellaneous"
    scriptDialog.AddGrid()
    scriptDialog.AddControlToGrid("WorkersLabel", "LabelControl", "Workers", 0, 0, expand=False)
    workersValue = scriptDialog.AddControlToGrid("WorkersValue", "LabelControl", workerText, 0, 1)
    try:
        workersValue.setStyleSheet("color: #66CC77;")
        workersValue.setToolTip(", ".join(selectedWorkers))
    except Exception:
        pass  # colour is cosmetic

    scriptDialog.AddControlToGrid("ProjectLabel", "LabelControl", "AE Project", 1, 0,
                                  "Benchmark .aepx with every render already queued. Each run gets a dated "
                                  "folder in Benchmark_Results next to it.", False)
    projectBox = scriptDialog.AddSelectionControlToGrid("ProjectBox", "FileBrowserControl", "",
                                                        "After Effects XML Project (*.aepx);;All Files (*)", 1, 1, colSpan=2)
    projectBox.ValueModified.connect(ProjectChanged)

    scriptDialog.AddControlToGrid("ItemsLabel", "LabelControl", "Render Items", 2, 0,
                                  "Render queue items to time on every selected worker.", False)
    scriptDialog.AddControlToGrid("ItemsValue", "LabelControl", "", 2, 1)
    itemsButton = scriptDialog.AddControlToGrid("ItemsButton", "ButtonControl", "Select...", 2, 2, expand=False)
    itemsButton.ValueModified.connect(SelectItemsPressed)
    scriptDialog.EndGrid()
    scriptDialog.EndGroupBox(False)

    # ── Options ────────────────────────────────────────────────────────────
    scriptDialog.AddGroupBox("OptionsGroup", " ", False)
    scriptDialog.AddGrid()
    scriptDialog.AddControlToGrid("RenderToLabel", "LabelControl", "Render To", 0, 0,
                                  "NAS: renders straight into the results folder, so NAS writes are part of the time. "
                                  "Local: renders to the worker's disk, then moves the files (move time logged separately).", False)
    scriptDialog.AddComboControlToGrid("RenderToBox", "ComboControl", DEFAULTS["RenderToBox"], RENDER_TO, 0, 1)
    scriptDialog.AddControlToGrid("PriorityLabel", "LabelControl", "Priority", 0, 2, "", False)
    scriptDialog.AddRangeControlToGrid("PriorityBox", "RangeControl", DEFAULTS["PriorityBox"], 0, 100, 0, 1, 0, 3)

    scriptDialog.AddControlToGrid("ConcurrencyLabel", "LabelControl", "Renders at Once", 1, 0,
                                  "Image-sequence items: how many AE renders each worker runs on the same item at once, "
                                  "sharing its frames through Skip Existing Files (the item's render settings must have it on). "
                                  "Movie items always render once.", False)
    scriptDialog.AddRangeControlToGrid("ConcurrencyBox", "RangeControl", DEFAULTS["ConcurrencyBox"], 1, 8, 0, 1, 1, 1)
    scriptDialog.AddControlToGrid("MFRLabel", "LabelControl", "MFR %", 1, 2,
                                  "Multi-frame rendering CPU limit passed to every render (aerender -mfr ON <value>).", False)
    scriptDialog.AddRangeControlToGrid("MFRBox", "RangeControl", DEFAULTS["MFRBox"], 1, 100, 0, 1, 1, 3)
    scriptDialog.EndGrid()
    scriptDialog.EndGroupBox(False)

    # ── Buttons ────────────────────────────────────────────────────────────
    scriptDialog.AddGrid()
    resetButton = scriptDialog.AddControlToGrid("ResetButton", "ButtonControl", "Reset", 0, 0, expand=False)
    resetButton.ValueModified.connect(ResetPressed)
    scriptDialog.AddHorizontalSpacerToGrid("ButtonSpacer", 0, 1)
    openButton = scriptDialog.AddControlToGrid("OpenButton", "ButtonControl", "Open AEP", 0, 2, expand=False)
    openButton.ValueModified.connect(OpenProject)
    submitButton = scriptDialog.AddControlToGrid("SubmitButton", "ButtonControl", "Submit Job", 0, 3, expand=False)
    submitButton.ValueModified.connect(SubmitButtonPressed)
    scriptDialog.EndGrid()

    scriptDialog.LoadSettings(GetSettingsFilename(), STICKY_CONTROLS)
    scriptDialog.EnabledStickySaving(STICKY_CONTROLS, GetSettingsFilename())
    RefreshItems()

    scriptDialog.ShowDialog(False)


# ── Handlers ───────────────────────────────────────────────────────────────

def ProjectChanged(*args):
    RefreshItems()


def RefreshItems():
    # Re-read the render queue whenever the project changes; every item starts selected
    global queueItems, selectedItems
    project = scriptDialog.GetValue("ProjectBox").strip()
    queueItems = read_aepx_queue(project) if project.lower().endswith(".aepx") and os.path.isfile(project) else None
    selectedItems = [i["rq"] for i in queueItems] if queueItems else []
    UpdateItemsLabel()


def item_label(item):
    fmt = FORMATS.get(item["format"])
    kind = fmt[0] if fmt else "unknown format '%s'" % (item["format"] or "?")
    return "%d  %s  (%s)" % (item["rq"], item["comp"] or "(unknown comp)", kind)


def UpdateItemsLabel():
    if queueItems:
        text = "%d of %d selected" % (len(selectedItems), len(queueItems))
    elif scriptDialog.GetValue("ProjectBox").strip():
        text = "Could not read the render queue (needs an .aepx)"
    else:
        text = "Choose an .aepx"
    scriptDialog.SetValue("ItemsValue", text)
    scriptDialog.SetEnabled("ItemsButton", bool(queueItems))


def SelectItemsPressed(*args):
    global selectedItems
    if not queueItems:
        return
    dialog = DeadlineScriptDialog()
    dialog.SetTitle("Render Items")

    # Two columns once the list gets long
    rows = (len(queueItems) + 1) // 2 if len(queueItems) > 12 else len(queueItems)
    dialog.AddGrid()
    for index, item in enumerate(queueItems):
        dialog.AddSelectionControlToGrid("Item%d" % item["rq"], "CheckBoxControl", item["rq"] in selectedItems,
                                         item_label(item), index % rows, index // rows)
    dialog.EndGrid()

    def setAll(value):
        for item in queueItems:
            dialog.SetValue("Item%d" % item["rq"], value)

    def accept(*a):
        global selectedItems
        selectedItems = [i["rq"] for i in queueItems if dialog.GetValue("Item%d" % i["rq"])]
        UpdateItemsLabel()
        dialog.close()

    dialog.AddGrid()
    allButton = dialog.AddControlToGrid("AllButton", "ButtonControl", "All", 0, 0, expand=False)
    allButton.ValueModified.connect(lambda *a: setAll(True))
    noneButton = dialog.AddControlToGrid("NoneButton", "ButtonControl", "None", 0, 1, expand=False)
    noneButton.ValueModified.connect(lambda *a: setAll(False))
    dialog.AddHorizontalSpacerToGrid("ItemsSpacer", 0, 2)
    okButton = dialog.AddControlToGrid("OkButton", "ButtonControl", "OK", 0, 3, expand=False)
    okButton.ValueModified.connect(accept)
    dialog.EndGrid()
    dialog.ShowDialog(True)


def ResetPressed(*args):
    for name in STICKY_CONTROLS:
        scriptDialog.SetValue(name, DEFAULTS[name])
    RefreshItems()


def OpenProject(*args):
    project = scriptDialog.GetValue("ProjectBox").strip()
    if not os.path.isfile(project):
        scriptDialog.ShowMessageBox("Project not found:\n%s" % project, TITLE)
        return
    if sys.platform.startswith("win"):
        os.startfile(project)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", project])
    else:
        subprocess.Popen(["xdg-open", project])


def SubmitButtonPressed(*args):
    project = scriptDialog.GetValue("ProjectBox").strip()
    if not os.path.isfile(project):
        scriptDialog.ShowMessageBox("Project not found:\n%s" % project, TITLE)
        return
    if not queueItems:
        scriptDialog.ShowMessageBox("Could not read the render queue. The project must be an .aepx with renders queued.", TITLE)
        return
    if not selectedItems:
        scriptDialog.ShowMessageBox("No render items selected.", TITLE)
        return

    # The output file extension comes from the output module's format code
    unknown = [item_label(i) for i in queueItems if i["rq"] in selectedItems and i["format"] not in FORMATS]
    if unknown:
        scriptDialog.ShowMessageBox("These items use an output format the benchmark doesn't know yet:\n\n%s\n\n"
                                    "Add the format code to FORMATS in AEBenchmark.py and this script, "
                                    "or deselect the items. Each item must have exactly one output module."
                                    % "\n".join(unknown), TITLE)
        return

    # Pool comes from the plugin configuration, not the dialog
    config = RepositoryUtils.GetPluginConfig(PLUGIN_NAME)
    pool = config.GetConfigEntryWithDefault("AEPool", "ae").strip() or "none"
    if pool not in list(RepositoryUtils.GetPoolNames()):
        scriptDialog.ShowMessageBox("Pool not found: %s\n\nSet the AE pool in Configure Plugins > %s." % (pool, PLUGIN_NAME), TITLE)
        return

    renderToValue = scriptDialog.GetValue("RenderToBox")
    renderTo = RENDER_TO_KEYS[RENDER_TO.index(renderToValue)] if renderToValue in RENDER_TO else RENDER_TO_KEYS[0]
    priority = int(scriptDialog.GetValue("PriorityBox"))
    concurrency = int(scriptDialog.GetValue("ConcurrencyBox"))
    mfr = int(scriptDialog.GetValue("MFRBox"))

    # One timestamp for the whole batch so every worker writes to the same run folder
    stamp = time.strftime("%Y-%m-%d_%H%M%S")
    runFolder = os.path.join(os.path.dirname(project), "Benchmark_Results", stamp)
    try:
        for sub in ("", "_results", os.path.join("_results", "_json")):
            path = os.path.join(runFolder, sub)
            if not os.path.isdir(path):
                os.makedirs(path)
    except Exception as e:
        scriptDialog.ShowMessageBox("Could not create the results folder:\n%s\n\n%s" % (runFolder, e), TITLE)
        return

    batchName = "AE benchmark %s" % stamp
    projectName = os.path.basename(project)
    comment = "%s | render to %s | sequences x%d | MFR %d%%" % (projectName, renderTo, concurrency, mfr)
    jobIds = []
    failures = []

    for worker in selectedWorkers:
        jobInfo = [
            "Plugin=%s" % PLUGIN_NAME,
            "Name=AE benchmark - %s" % worker,
            "BatchName=%s" % batchName,
            "Comment=%s" % comment,
            "Frames=1",
            "ChunkSize=1",
            "Whitelist=%s" % worker,
            "MachineLimit=1",
            "Pool=%s" % pool,
            "Priority=%d" % priority,
            "OutputDirectory0=%s" % os.path.join(runFolder, re.sub(r'[\\/:*?"<>|\s]+', "_", worker.strip()).strip("._")),
        ]
        pluginInfo = [
            "Mode=Render",
            "ProjectFile=%s" % project,
            "RunFolder=%s" % runFolder,
            "RenderTo=%s" % renderTo,
            "Concurrency=%d" % concurrency,
            "MFR=%d" % mfr,
            "Items=%s" % ",".join(str(i) for i in selectedItems),
        ]
        jobId, output = SubmitJob(jobInfo, pluginInfo, "worker_" + re.sub(r"\W+", "_", worker))
        if jobId:
            jobIds.append(jobId)
        else:
            failures.append("%s:\n%s" % (worker, output.strip()))

    if not jobIds:
        scriptDialog.ShowMessageBox("No jobs were submitted.\n\n" + "\n\n".join(failures), TITLE)
        return

    # Report job waits for every worker job, and still runs if one was failed or deleted
    reportJobInfo = [
        "Plugin=%s" % PLUGIN_NAME,
        "Name=AE benchmark - Report",
        "BatchName=%s" % batchName,
        "Comment=%s" % comment,
        "Frames=1",
        "ChunkSize=1",
        "Pool=%s" % pool,
        "Priority=%d" % priority,
        "JobDependencies=%s" % ",".join(jobIds),
        "ResumeOnCompleteDependencies=true",
        "ResumeOnFailedDependencies=true",
        "ResumeOnDeletedDependencies=true",
        "OutputDirectory0=%s" % os.path.join(runFolder, "_results"),
        "OutputFilename0=%s" % CSV_NAME,
    ]
    reportPluginInfo = [
        "Mode=Report",
        "RunFolder=%s" % runFolder,
        "Workers=%s" % ",".join(selectedWorkers),
    ]
    reportId, reportOutput = SubmitJob(reportJobInfo, reportPluginInfo, "report")

    message = "Submitted %d worker job(s) in batch '%s'.\n\nResults:\n%s" % (len(jobIds), batchName, runFolder)
    if not reportId:
        message += "\n\nReport job failed to submit:\n%s" % reportOutput.strip()
    if failures:
        message += "\n\nFailed workers:\n\n" + "\n\n".join(failures)
    scriptDialog.ShowMessageBox(message, TITLE)


# ── .aepx reader ───────────────────────────────────────────────────────────

def read_aepx_queue(path):
    """Render queue of an .aepx, in order: [{"rq", "comp", "format"}]. format is the first output
    module's 4-character format code, or "" if output modules can't be matched to items.
    Returns None if the file can't be read this way."""
    try:
        with io.open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
        rdrStart = text.find("<LRdr>")
        if rdrStart < 0:
            return None

        # Comps: item type 4 in <idta>, item id at bytes 16-19
        comps = {}
        starts = [m.start() for m in re.finditer(r"<Item>", text[:rdrStart])] + [rdrStart]
        for i in range(len(starts) - 1):
            block = text[starts[i]:starts[i + 1]]
            idta = re.search(r'<idta bdata="([0-9a-fA-F]+)"', block)
            name = re.search(r"<string>(.*?)</string>", block, re.S)
            if not idta or not name:
                continue
            data = bytearray.fromhex(idta.group(1))
            if len(data) < 20 or data[0:2] != bytearray(b"\x00\x04"):
                continue
            comps[struct.unpack(">I", bytes(data[16:20]))[0]] = html_unescape(name.group(1))

        # Render queue: first <list> in <LRdr> is an array of fixed-size records; comp id at bytes 8-11
        rdr = text[rdrStart:]
        lhd = re.search(r'<lhd3 bdata="([0-9a-fA-F]+)"', rdr)
        ldat = re.search(r'<ldat bdata="([0-9a-fA-F]+)"', rdr)
        if not lhd or not ldat:
            return None
        header = bytes(bytearray.fromhex(lhd.group(1)))
        count, size = struct.unpack(">II", header[12:20])
        records = bytes(bytearray.fromhex(ldat.group(1)))

        # Output modules follow in queue order; only trusted when there is exactly one per item
        codes = []
        for m in re.finditer(r'<LOm>\s*<Roou bdata="([0-9a-fA-F]+)"', rdr):
            roou = bytes(bytearray.fromhex(m.group(1)))
            codes.append(roou[26:30].decode("latin-1") if len(roou) >= 30 else "")
        if len(codes) != count:
            codes = [""] * count

        queue_ = []
        for i in range(count):
            record = records[i * size:(i + 1) * size]
            if len(record) < 12:
                break
            comp = comps.get(struct.unpack(">I", record[8:12])[0], "")
            queue_.append({"rq": i + 1, "comp": comp, "format": codes[i]})
        return queue_ or None
    except Exception:
        return None


# ── Submission ─────────────────────────────────────────────────────────────

def SubmitJob(jobInfoLines, pluginInfoLines, tag):
    tempDir = ClientUtils.GetDeadlineTempPath()
    jobFile = os.path.join(tempDir, "ae_benchmark_%s_job_info.job" % tag)
    pluginFile = os.path.join(tempDir, "ae_benchmark_%s_plugin_info.job" % tag)

    for path, lines in ((jobFile, jobInfoLines), (pluginFile, pluginInfoLines)):
        with io.open(path, "w", encoding="utf-8") as handle:
            handle.write(u"\n".join(lines) + u"\n")

    output = ClientUtils.ExecuteCommandAndGetOutput((jobFile, pluginFile))
    match = re.search(r"JobID=(\S+)", output)
    return (match.group(1) if match else None), output
