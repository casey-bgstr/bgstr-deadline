#!/usr/bin/env python3
"""
AE Plugin Check - Deadline Monitor worker script.

Select one or more workers > right-click > Scripts > AE Plugin Check.
Submits one AEPluginCheck job per selected worker (whitelisted to that worker;
the worker renders every render queue item in the template) plus a dependent
grid job, all in one batch.
Every run writes to <output>/<YYYY-MM-DD_HHMMSS>/.
"""

from __future__ import absolute_import
import io
import os
import re
import subprocess
import sys
import time

from Deadline.Scripting import ClientUtils, MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

PLUGIN_NAME = "AEPluginCheck"
GRID_NAME = "plugin_check_grid.jpg"
LAYOUTS = ("Folder per plugin", "Folder per machine")
VERSIONS = ("2024", "2025", "2026")
GRID_SHAPES = ("16:9", "1:1")
STICKY_CONTROLS = ("ProjectBox", "OutputBox", "LayoutBox", "ShapeBox",
                   "VersionBox", "PoolBox", "GridPoolBox", "PriorityBox", "TimeoutBox")

scriptDialog = None
selectedWorkers = []


def GetSettingsFilename():
    return os.path.join(ClientUtils.GetUsersSettingsDirectory(), "AEPluginCheckSettings.ini")


def __main__(*args):
    global scriptDialog, selectedWorkers

    selectedWorkers = [w for w in MonitorUtils.GetSelectedSlaveNames() if w]

    scriptDialog = DeadlineScriptDialog()
    scriptDialog.SetTitle("AE Plugin Check")

    if not selectedWorkers:
        scriptDialog.ShowMessageBox("Select one or more workers first.", "AE Plugin Check")
        return

    workerText = ", ".join(selectedWorkers)
    if len(workerText) > 70:
        workerText = workerText[:67] + "..."

    pools = list(RepositoryUtils.GetPoolNames()) or ["none"]

    scriptDialog.AddGrid()
    scriptDialog.AddControlToGrid("WorkersLabel", "LabelControl", "Workers", 0, 0, expand=False)
    scriptDialog.AddControlToGrid("WorkersValue", "LabelControl",
                                  "%d selected: %s" % (len(selectedWorkers), workerText), 0, 1, colSpan=2)

    scriptDialog.AddControlToGrid("ProjectLabel", "LabelControl", "Template project", 1, 0,
                                  "Plugin test .aep. Every comp to test must already be queued.", False)
    projectBox = scriptDialog.AddSelectionControlToGrid("ProjectBox", "FileBrowserControl", "",
                                                        "After Effects Project (*.aep *.aepx);;All Files (*)", 1, 1)
    projectBox.ValueModified.connect(ProjectChanged)
    openButton = scriptDialog.AddControlToGrid("OpenButton", "ButtonControl", "Open", 1, 2, expand=False)
    openButton.ValueModified.connect(OpenProject)

    scriptDialog.AddControlToGrid("OutputLabel", "LabelControl", "Output folder", 2, 0,
                                  "Each run creates a date-time folder inside this one. Defaults to <project folder>/output.", False)
    scriptDialog.AddSelectionControlToGrid("OutputBox", "FolderBrowserControl", "", "", 2, 1, colSpan=2)

    scriptDialog.AddControlToGrid("LayoutLabel", "LabelControl", "Folder layout", 3, 0,
                                  "Per plugin puts every machine's frame for one plugin together.", False)
    scriptDialog.AddComboControlToGrid("LayoutBox", "ComboControl", LAYOUTS[0], LAYOUTS, 3, 1, colSpan=2)

    scriptDialog.AddControlToGrid("ShapeLabel", "LabelControl", "Grid shape", 4, 0,
                                  "Overall shape of the comparison grid. Each machine's plugins wrap into rows to fit it.", False)
    scriptDialog.AddComboControlToGrid("ShapeBox", "ComboControl", GRID_SHAPES[0], GRID_SHAPES, 4, 1, colSpan=2)

    scriptDialog.AddControlToGrid("VersionLabel", "LabelControl", "After Effects", 5, 0, "", False)
    scriptDialog.AddComboControlToGrid("VersionBox", "ComboControl", "2026", VERSIONS, 5, 1, colSpan=2)

    scriptDialog.AddControlToGrid("PoolLabel", "LabelControl", "AE pool", 6, 0,
                                  "Pool for the per-worker AE render jobs. A selected worker outside this pool never picks up its job.", False)
    scriptDialog.AddComboControlToGrid("PoolBox", "ComboControl", "none" if "none" in pools else pools[0],
                                       pools, 6, 1, colSpan=2)

    scriptDialog.AddControlToGrid("GridPoolLabel", "LabelControl", "FFmpeg pool", 7, 0,
                                  "Pool for the grid job that builds the comparison image with FFmpeg.", False)
    scriptDialog.AddComboControlToGrid("GridPoolBox", "ComboControl", "none" if "none" in pools else pools[0],
                                       pools, 7, 1, colSpan=2)

    scriptDialog.AddControlToGrid("PriorityLabel", "LabelControl", "Priority", 8, 0, "", False)
    scriptDialog.AddRangeControlToGrid("PriorityBox", "RangeControl", 90, 0, 100, 0, 1, 8, 1, colSpan=2)

    scriptDialog.AddControlToGrid("TimeoutLabel", "LabelControl", "Item timeout (min)", 9, 0,
                                  "A render queue item that hangs (e.g. a license dialog) is killed after this and recorded as FAIL. The remaining items still render.", False)
    scriptDialog.AddRangeControlToGrid("TimeoutBox", "RangeControl", 10, 1, 120, 0, 1, 9, 1, colSpan=2)
    scriptDialog.EndGrid()

    scriptDialog.AddGrid()
    scriptDialog.AddHorizontalSpacerToGrid("ButtonSpacer", 0, 0)
    submitButton = scriptDialog.AddControlToGrid("SubmitButton", "ButtonControl", "Submit plugin check", 0, 1, expand=False)
    submitButton.ValueModified.connect(SubmitButtonPressed)
    closeButton = scriptDialog.AddControlToGrid("CloseButton", "ButtonControl", "Close", 0, 2, expand=False)
    closeButton.ValueModified.connect(scriptDialog.closeEvent)
    scriptDialog.EndGrid()

    scriptDialog.LoadSettings(GetSettingsFilename(), STICKY_CONTROLS)
    scriptDialog.EnabledStickySaving(STICKY_CONTROLS, GetSettingsFilename())

    scriptDialog.ShowDialog(False)


# ── Handlers ───────────────────────────────────────────────────────────────

def ProjectChanged(*args):
    # Pre-fill the output folder only when it is empty
    project = scriptDialog.GetValue("ProjectBox").strip()
    if project and not scriptDialog.GetValue("OutputBox").strip():
        scriptDialog.SetValue("OutputBox", os.path.join(os.path.dirname(project), "output"))


def OpenProject(*args):
    project = scriptDialog.GetValue("ProjectBox").strip()
    if not os.path.isfile(project):
        scriptDialog.ShowMessageBox("Template project not found:\n%s" % project, "AE Plugin Check")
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
        scriptDialog.ShowMessageBox("Template project not found:\n%s" % project, "AE Plugin Check")
        return
    if os.path.splitext(project)[1].lower() not in (".aep", ".aepx"):
        scriptDialog.ShowMessageBox("Template must be an .aep or .aepx file.", "AE Plugin Check")
        return

    outputRoot = scriptDialog.GetValue("OutputBox").strip() or os.path.join(os.path.dirname(project), "output")
    layout = "plugin" if scriptDialog.GetValue("LayoutBox") == LAYOUTS[0] else "machine"
    version = scriptDialog.GetValue("VersionBox")[-2:]  # "2025" -> "25", matches RenderExecutable25_0
    pool = scriptDialog.GetValue("PoolBox")
    gridPool = scriptDialog.GetValue("GridPoolBox")
    gridShape = scriptDialog.GetValue("ShapeBox")
    priority = int(scriptDialog.GetValue("PriorityBox"))
    timeout = int(scriptDialog.GetValue("TimeoutBox"))

    # One timestamp for the whole batch so every worker writes to the same run folder
    stamp = time.strftime("%Y-%m-%d_%H%M%S")
    runFolder = os.path.join(outputRoot, stamp)
    try:
        for sub in ("", "_results", os.path.join("_results", "_json")):
            path = os.path.join(runFolder, sub)
            if not os.path.isdir(path):
                os.makedirs(path)
    except Exception as e:
        scriptDialog.ShowMessageBox("Could not create the run folder:\n%s\n\n%s" % (runFolder, e), "AE Plugin Check")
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
            "Version=%s" % version,
            "ItemTimeout=%d" % timeout,
        ]
        jobId, output = SubmitJob(jobInfo, pluginInfo, "worker_" + re.sub(r"\W+", "_", worker))
        if jobId:
            jobIds.append(jobId)
        else:
            failures.append("%s:\n%s" % (worker, output.strip()))

    if not jobIds:
        scriptDialog.ShowMessageBox("No jobs were submitted.\n\n" + "\n\n".join(failures), "AE Plugin Check")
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
        "OutputDirectory0=%s" % os.path.join(runFolder, "_results"),
        "OutputFilename0=%s" % GRID_NAME,
    ]
    gridPluginInfo = [
        "Mode=Grid",
        "RunFolder=%s" % runFolder,
        "Workers=%s" % ",".join(selectedWorkers),
        "GridAspect=%s" % gridShape,
    ]
    gridId, gridOutput = SubmitJob(gridJobInfo, gridPluginInfo, "grid")

    message = "Submitted %d worker job(s) in batch '%s'.\n\nOutput:\n%s" % (len(jobIds), batchName, runFolder)
    if not gridId:
        message += "\n\nGrid job failed to submit:\n%s" % gridOutput.strip()
    if failures:
        message += "\n\nFailed workers:\n\n" + "\n\n".join(failures)
    scriptDialog.ShowMessageBox(message, "AE Plugin Check")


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
