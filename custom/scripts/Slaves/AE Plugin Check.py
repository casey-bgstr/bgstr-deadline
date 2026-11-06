#!/usr/bin/env python3
"""
AE Plugin Check - Deadline Monitor worker script.

Select one or more workers > right-click > Scripts > AE Plugin Check.
Submits one AEPluginCheck job per selected worker (whitelisted to that worker;
the worker renders every render queue item in the template, several at once)
plus a dependent grid job, all in one batch.
Every run writes to <output>/<YYYY-MM-DD_HHMMSS>/.
With an .aepx template, Render Items lists the render queue so only some items
can be submitted. An .aep template always renders every item.
Pools, AE version and item timeout are set in Configure Plugins > AEPluginCheck.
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

PLUGIN_NAME = "AEPluginCheck"
TITLE = "AE Plugin Check"
GRID_NAME = "plugin_check_grid.jpg"
GRID_ASPECT = "16:9"
LAYOUTS = ("Folder per Effect", "Folder per Worker")
LAYOUT_KEYS = ("plugin", "machine")             # plugin info Layout values, same order
GRID_MODES = ("Compare Workers", "One Grid per Worker", "One Grid per Effect")
GRID_MODE_KEYS = ("compare", "machine", "effect")  # plugin info GridMode values, same order
DEFAULTS = {"ProjectBox": "", "OutputBox": "", "LayoutBox": LAYOUTS[0], "GridModeBox": GRID_MODES[1],
            "PriorityBox": 50, "ConcurrencyBox": 4}
STICKY_CONTROLS = ("ProjectBox", "OutputBox", "LayoutBox", "GridModeBox", "PriorityBox", "ConcurrencyBox")

# Same reader as the AEPluginCheck plugin; keep the two in sync
RE_AEPX_EFFECT = re.compile(r'<tdmn bdata="([0-9a-fA-F]+)"/>\s*<sspc>\s*<fnam>\s*<string>(.*?)</string>', re.S)

scriptDialog = None
selectedWorkers = []
queueItems = None       # render queue read from the .aepx, or None
selectedItems = []      # queue numbers to render


def GetSettingsFilename():
    return os.path.join(ClientUtils.GetUsersSettingsDirectory(), "AEPluginCheckSettings.ini")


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

    scriptDialog.AddControlToGrid("ProjectLabel", "LabelControl", "AE Template", 1, 0,
                                  "Plugin test .aep. Every comp to test must already be queued.", False)
    projectBox = scriptDialog.AddSelectionControlToGrid("ProjectBox", "FileBrowserControl", "",
                                                        "After Effects Project (*.aep *.aepx);;All Files (*)", 1, 1, colSpan=2)
    projectBox.ValueModified.connect(ProjectChanged)

    scriptDialog.AddControlToGrid("OutputLabel", "LabelControl", "Output", 2, 0,
                                  "Each run creates a date-time folder inside this one. Defaults to <template folder>/output.", False)
    scriptDialog.AddSelectionControlToGrid("OutputBox", "FolderBrowserControl", "", "", 2, 1, colSpan=2)

    scriptDialog.AddControlToGrid("ItemsLabel", "LabelControl", "Effects", 3, 0,
                                  "Render queue items (one per effect) to test. Needs an .aepx template; an .aep renders every item.", False)
    scriptDialog.AddControlToGrid("ItemsValue", "LabelControl", "", 3, 1)
    itemsButton = scriptDialog.AddControlToGrid("ItemsButton", "ButtonControl", "Select...", 3, 2, expand=False)
    itemsButton.ValueModified.connect(SelectItemsPressed)
    scriptDialog.EndGrid()
    scriptDialog.EndGroupBox(False)

    # ── Options ────────────────────────────────────────────────────────────
    scriptDialog.AddGroupBox("OptionsGroup", " ", False)
    scriptDialog.AddGrid()
    scriptDialog.AddControlToGrid("LayoutLabel", "LabelControl", "Create Folder", 0, 0,
                                  "Folder per Effect puts every worker's frame for one effect together.", False)
    scriptDialog.AddComboControlToGrid("LayoutBox", "ComboControl", DEFAULTS["LayoutBox"], LAYOUTS, 0, 1)
    scriptDialog.AddControlToGrid("PriorityLabel", "LabelControl", "Priority", 0, 2, "", False)
    scriptDialog.AddRangeControlToGrid("PriorityBox", "RangeControl", DEFAULTS["PriorityBox"], 0, 100, 0, 1, 0, 3)

    scriptDialog.AddControlToGrid("GridModeLabel", "LabelControl", "Grid Layout", 1, 0,
                                  "Compare Workers: one grid, a block per worker. Per Worker: every effect on one worker. "
                                  "Per Effect: every worker for one effect. Separate grids go in _results/grids.", False)
    scriptDialog.AddComboControlToGrid("GridModeBox", "ComboControl", DEFAULTS["GridModeBox"], GRID_MODES, 1, 1)
    scriptDialog.AddControlToGrid("ConcurrencyLabel", "LabelControl", "Concurrent Tasks", 1, 2,
                                  "Render queue items each worker renders at once, each in its own AE. "
                                  "Lower it if workers run out of memory or floating plugin licenses.", False)
    scriptDialog.AddRangeControlToGrid("ConcurrencyBox", "RangeControl", DEFAULTS["ConcurrencyBox"], 1, 16, 0, 1, 1, 3)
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
    # Pre-fill the output folder only when it is empty
    project = scriptDialog.GetValue("ProjectBox").strip()
    if project and not scriptDialog.GetValue("OutputBox").strip():
        scriptDialog.SetValue("OutputBox", os.path.join(os.path.dirname(project), "output"))
    RefreshItems()


def RefreshItems():
    # Re-read the render queue whenever the template changes; every item starts selected
    global queueItems, selectedItems
    project = scriptDialog.GetValue("ProjectBox").strip()
    queueItems = read_aepx_queue(project) if project.lower().endswith(".aepx") and os.path.isfile(project) else None
    selectedItems = [i["rq"] for i in queueItems] if queueItems else []
    UpdateItemsLabel()


def UpdateItemsLabel():
    if queueItems:
        text = "%d of %d selected" % (len(selectedItems), len(queueItems))
    elif scriptDialog.GetValue("ProjectBox").strip().lower().endswith(".aepx"):
        text = "All (could not read the render queue)"
    else:
        text = "All (choose an .aepx to pick items)"
    scriptDialog.SetValue("ItemsValue", text)
    scriptDialog.SetEnabled("ItemsButton", bool(queueItems))


def SelectItemsPressed(*args):
    global selectedItems
    if not queueItems:
        return
    dialog = DeadlineScriptDialog()
    dialog.SetTitle("Effects")

    # Two columns once the list gets long
    rows = (len(queueItems) + 1) // 2 if len(queueItems) > 12 else len(queueItems)
    dialog.AddGrid()
    for index, item in enumerate(queueItems):
        label = "%d  %s" % (item["rq"], item["comp"] or "(unknown comp)")
        box = dialog.AddSelectionControlToGrid("Item%d" % item["rq"], "CheckBoxControl", item["rq"] in selectedItems,
                                               label, index % rows, index // rows)
        try:
            box.setToolTip(", ".join(m for m, _ in item["effects"]) or "No effects found")
        except Exception:
            pass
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
        scriptDialog.ShowMessageBox("Template project not found:\n%s" % project, TITLE)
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
        scriptDialog.ShowMessageBox("Template project not found:\n%s" % project, TITLE)
        return
    if os.path.splitext(project)[1].lower() not in (".aep", ".aepx"):
        scriptDialog.ShowMessageBox("Template must be an .aep or .aepx file.", TITLE)
        return

    if queueItems and not selectedItems:
        scriptDialog.ShowMessageBox("No effects selected.", TITLE)
        return

    # Pools come from the plugin configuration, not the dialog
    config = RepositoryUtils.GetPluginConfig(PLUGIN_NAME)
    pool = config.GetConfigEntryWithDefault("AEPool", "ae").strip() or "none"
    gridPool = config.GetConfigEntryWithDefault("FFmpegPool", "ffmpeg").strip() or "none"
    knownPools = list(RepositoryUtils.GetPoolNames())
    badPools = [p for p in (pool, gridPool) if p not in knownPools]
    if badPools:
        scriptDialog.ShowMessageBox("Pool not found: %s\n\nSet the AE and FFmpeg pools in Configure Plugins > %s."
                                    % (", ".join(badPools), PLUGIN_NAME), TITLE)
        return

    outputRoot = scriptDialog.GetValue("OutputBox").strip() or os.path.join(os.path.dirname(project), "output")
    layoutValue = scriptDialog.GetValue("LayoutBox")
    layout = LAYOUT_KEYS[LAYOUTS.index(layoutValue)] if layoutValue in LAYOUTS else LAYOUT_KEYS[0]
    modeValue = scriptDialog.GetValue("GridModeBox")
    gridMode = GRID_MODE_KEYS[GRID_MODES.index(modeValue)] if modeValue in GRID_MODES else GRID_MODE_KEYS[0]
    priority = int(scriptDialog.GetValue("PriorityBox"))
    concurrency = int(scriptDialog.GetValue("ConcurrencyBox"))

    # One timestamp for the whole batch so every worker writes to the same run folder
    stamp = time.strftime("%Y-%m-%d_%H%M%S")
    runFolder = os.path.join(outputRoot, stamp)
    try:
        for sub in ("", "_results", os.path.join("_results", "_json")):
            path = os.path.join(runFolder, sub)
            if not os.path.isdir(path):
                os.makedirs(path)
    except Exception as e:
        scriptDialog.ShowMessageBox("Could not create the run folder:\n%s\n\n%s" % (runFolder, e), TITLE)
        return

    batchName = "AE plugin check %s" % stamp
    projectName = os.path.basename(project)
    jobIds = []
    failures = []

    for worker in selectedWorkers:
        jobInfo = [
            "Plugin=%s" % PLUGIN_NAME,
            "Name=AE plugin check - %s" % worker,
            "BatchName=%s" % batchName,
            "Comment=Template: %s" % projectName,
            "Frames=1",
            "ChunkSize=1",
            "Whitelist=%s" % worker,
            "MachineLimit=1",
            "Pool=%s" % pool,
            "Priority=%d" % priority,
            "OutputDirectory0=%s" % runFolder,
        ]
        pluginInfo = [
            "Mode=Render",
            "ProjectFile=%s" % project,
            "RunFolder=%s" % runFolder,
            "Layout=%s" % layout,
            "Concurrency=%d" % concurrency,
        ]
        if queueItems:
            pluginInfo.append("Items=%s" % ",".join(str(i) for i in selectedItems))
        jobId, output = SubmitJob(jobInfo, pluginInfo, "worker_" + re.sub(r"\W+", "_", worker))
        if jobId:
            jobIds.append(jobId)
        else:
            failures.append("%s:\n%s" % (worker, output.strip()))

    if not jobIds:
        scriptDialog.ShowMessageBox("No jobs were submitted.\n\n" + "\n\n".join(failures), TITLE)
        return

    # Grid job waits for every worker job, and still runs if one was failed or deleted
    gridJobInfo = [
        "Plugin=%s" % PLUGIN_NAME,
        "Name=AE plugin check - Grid",
        "BatchName=%s" % batchName,
        "Comment=Template: %s" % projectName,
        "Frames=1",
        "ChunkSize=1",
        "Pool=%s" % gridPool,
        "Priority=%d" % priority,
        "JobDependencies=%s" % ",".join(jobIds),
        "ResumeOnCompleteDependencies=true",
        "ResumeOnFailedDependencies=true",
        "ResumeOnDeletedDependencies=true",
    ]
    if gridMode == "compare":
        gridJobInfo += ["OutputDirectory0=%s" % os.path.join(runFolder, "_results"),
                        "OutputFilename0=%s" % GRID_NAME]
    else:
        gridJobInfo.append("OutputDirectory0=%s" % os.path.join(runFolder, "_results", "grids"))
    gridPluginInfo = [
        "Mode=Grid",
        "RunFolder=%s" % runFolder,
        "Workers=%s" % ",".join(selectedWorkers),
        "GridAspect=%s" % GRID_ASPECT,
        "GridMode=%s" % gridMode,
    ]
    gridId, gridOutput = SubmitJob(gridJobInfo, gridPluginInfo, "grid")

    message = "Submitted %d worker job(s) in batch '%s'.\n\nOutput:\n%s" % (len(jobIds), batchName, runFolder)
    if not gridId:
        message += "\n\nGrid job failed to submit:\n%s" % gridOutput.strip()
    if failures:
        message += "\n\nFailed workers:\n\n" + "\n\n".join(failures)
    scriptDialog.ShowMessageBox(message, TITLE)


# ── .aepx reader ───────────────────────────────────────────────────────────

def read_aepx_queue(path):
    """Render queue of an .aepx, in order: [{"rq", "comp", "effects": [(match name, display name)]}].
    Returns None if the file can't be read this way."""
    try:
        with io.open(path, "r", encoding="utf-8") as handle:
            text = handle.read()
        rdrStart = text.find("<LRdr>")
        if rdrStart < 0:
            return None

        # Comps: item type 4 in <idta>, item id at bytes 16-19; effects are the layers' <tdmn> + <sspc><fnam>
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
            effects = []
            for m in RE_AEPX_EFFECT.finditer(block):
                matchName = bytes(bytearray.fromhex(m.group(1))).split(b"\x00")[0].decode("latin-1").strip()
                display = html_unescape(m.group(2)).strip()
                if matchName and (matchName, display) not in effects:
                    effects.append((matchName, display))
            comps[struct.unpack(">I", bytes(data[16:20]))[0]] = {"comp": html_unescape(name.group(1)), "effects": effects}

        # Render queue: first <list> in <LRdr> is an array of fixed-size records; comp id at bytes 8-11
        rdr = text[rdrStart:]
        lhd = re.search(r'<lhd3 bdata="([0-9a-fA-F]+)"', rdr)
        ldat = re.search(r'<ldat bdata="([0-9a-fA-F]+)"', rdr)
        if not lhd or not ldat:
            return None
        header = bytes(bytearray.fromhex(lhd.group(1)))
        count, size = struct.unpack(">II", header[12:20])
        records = bytes(bytearray.fromhex(ldat.group(1)))
        queue_ = []
        for i in range(count):
            record = records[i * size:(i + 1) * size]
            if len(record) < 12:
                break
            comp = comps.get(struct.unpack(">I", record[8:12])[0], {"comp": "", "effects": []})
            queue_.append({"rq": i + 1, "comp": comp["comp"], "effects": comp["effects"]})
        return queue_ or None
    except Exception:
        return None


# ── Submission ─────────────────────────────────────────────────────────────

def SubmitJob(jobInfoLines, pluginInfoLines, tag):
    tempDir = ClientUtils.GetDeadlineTempPath()
    jobFile = os.path.join(tempDir, "ae_plugin_check_%s_job_info.job" % tag)
    pluginFile = os.path.join(tempDir, "ae_plugin_check_%s_plugin_info.job" % tag)

    for path, lines in ((jobFile, jobInfoLines), (pluginFile, pluginInfoLines)):
        with io.open(path, "w", encoding="utf-8") as handle:
            handle.write(u"\n".join(lines) + u"\n")

    output = ClientUtils.ExecuteCommandAndGetOutput((jobFile, pluginFile))
    match = re.search(r"JobID=(\S+)", output)
    return (match.group(1) if match else None), output
