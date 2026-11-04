# ImportIntoAE.py
# Deadline Monitor job script: imports the selected job's render into After Effects.
#   Import into open project  - imports the render(s) into whatever project is open in AE now.
#   Place in source comp      - opens the source project (if it isn't already open), imports the
#                               render, places it on top of the source comp aligned to the render's
#                               start frame, and solos it.
# Install: <Repository>/custom/scripts/Jobs/ImportIntoAE.py  (restart Monitor to pick it up)
# Selecting an encode job (FFmpeg/CommandLine) imports the encode's output; comp and timing
# come from the parent AE job.
# Version: 1.0

import os
import re
import sys
import glob
import json
import subprocess
import tempfile
import traceback

from Deadline.Scripting import MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

TITLE = "Import into AE"
LOG_PATH = os.path.join(tempfile.gettempdir(), "Deadline_ImportIntoAE.log")
JSX_PATH = os.path.join(tempfile.gettempdir(), "Deadline_ImportIntoAE.jsx")
MAX_DEPENDENCY_DEPTH = 3

BTN_IMPORT = "Import into open project"
BTN_COMP = "Place in source comp"
BTN_CANCEL = "Cancel"


# ── Helpers ────────────────────────────────────────────────────────────────

def show(msg, buttons=None):
    dlg = DeadlineScriptDialog()
    if buttons:
        return dlg.ShowMessageBox(msg, TITLE, buttons)
    return dlg.ShowMessageBox(msg, TITLE)


def find_ae_job(job, depth=0):
    """Return the AfterEffects job for this job, walking up dependencies if needed."""
    if job.JobPlugin == "AfterEffects":
        return job
    if depth >= MAX_DEPENDENCY_DEPTH:
        return None
    for dep_id in job.JobDependencyIDs:
        parent = RepositoryUtils.GetJob(dep_id, True)
        if parent is not None:
            found = find_ae_job(parent, depth + 1)
            if found is not None:
                return found
    return None


def resolve_output(job):
    """Return (path_to_import, is_sequence) for the job's first output, or raise with a reason."""
    dirs = list(job.JobOutputDirectories)
    names = list(job.JobOutputFileNames)
    if not dirs or not names:
        raise ValueError("no output path recorded on the job")

    folder = RepositoryUtils.CheckPathMapping(dirs[0])
    name = names[0]
    if not os.path.isdir(folder):
        raise ValueError("output folder not found: " + folder)

    pad = re.search(r"#+", name)
    if not pad:
        path = os.path.join(folder, name)
        if not os.path.isfile(path):
            raise ValueError("output file not found: " + path)
        return path, False

    # Image sequence: find the lowest-numbered frame on disk; AE picks up the rest.
    rx = re.compile("^" + re.escape(name[:pad.start()]) + r"(\d+)" +
                    re.escape(name[pad.end():]) + "$", re.IGNORECASE)
    first, first_num = None, None
    for f in os.listdir(folder):
        m = rx.match(f)
        if m and (first_num is None or int(m.group(1)) < first_num):
            first, first_num = f, int(m.group(1))
    if first is None:
        raise ValueError("no frames found matching " + os.path.join(folder, name))
    return os.path.join(folder, first), True


def render_start_frame(ae_job):
    """Comp frame number the render started on (same numbering the submitter writes)."""
    try:
        fro = ae_job.GetJobExtraInfoKeyValue("FrameRangeOverride")
        if fro:
            return int(fro.split("-")[0])
    except Exception:
        pass
    mm = ae_job.GetJobPluginInfoKeyValue("MultiMachineStartFrame")
    if mm:
        return int(mm)
    frames = list(ae_job.JobFramesList)
    return int(frames[0]) if frames else None


def version_year(version_str):
    """'25.2' -> '2025'. AE 2020/2021 were 17/18; 2022 onward match the year."""
    try:
        major = int(float(version_str))
    except (TypeError, ValueError):
        return None
    if major == 17:
        return "2020"
    if major == 18:
        return "2021"
    if major >= 22:
        return str(2000 + major)
    return None


# ── AE discovery ───────────────────────────────────────────────────────────

def running_ae():
    """Path of the interactive AE already running (ignores headless aerender instances)."""
    if sys.platform.startswith("win"):
        cmd = ["powershell", "-NoProfile", "-Command",
               "(Get-Process AfterFX -ErrorAction SilentlyContinue | "
               "Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1).Path"]
        out = subprocess.check_output(cmd, creationflags=0x08000000)  # CREATE_NO_WINDOW
        path = out.decode("utf-8", "ignore").strip()
        return path or None

    if sys.platform == "darwin":
        out = subprocess.check_output(["ps", "-axo", "command="]).decode("utf-8", "ignore")
        for line in out.splitlines():
            if "/Adobe After Effects" in line and ".app/Contents/MacOS/" in line and "-noui" not in line:
                return line[:line.index(".app/") + 4]
        return None

    raise RuntimeError("Unsupported platform: " + sys.platform)


def installed_ae(version_str):
    """Installed AE matching the job's version, else newest installed."""
    year = version_year(version_str)
    if sys.platform.startswith("win"):
        installs = sorted(p for p in glob.glob(
            r"C:\Program Files\Adobe\Adobe After Effects *\Support Files\AfterFX.exe") if "Beta" not in p)
        token = "After Effects " + year if year else None
        match = [p for p in installs if token and token in p]
    else:
        installs = sorted(p for p in glob.glob(
            "/Applications/Adobe After Effects */Adobe After Effects *.app") if "Beta" not in p)
        match = [p for p in installs if year and p.endswith("After Effects " + year + ".app")]
    if match:
        return match[0]
    return installs[-1] if installs else None


def run_jsx(ae_path, jsx_path):
    if sys.platform.startswith("win"):
        subprocess.Popen([ae_path, "-r", jsx_path])  # runs in the open instance, launches AE if needed
    else:
        app_name = os.path.basename(ae_path)[:-4]  # strip ".app"
        script = 'tell application "%s"\nactivate\nDoScriptFile "%s"\nend tell' % (app_name, jsx_path)
        subprocess.Popen(["osascript", "-e", script])


# ── JSX (ExtendScript) ─────────────────────────────────────────────────────

JSX_TEMPLATE = r"""// Generated by Deadline ImportIntoAE.py
(function (A) {
    var failures = [];

    function sameFile(a, b) {
        return File(a).fsName.toLowerCase() === File(b).fsName.toLowerCase();
    }

    function findComp(name, rqIndex) {
        // RQ index first (handles duplicate comp names), name match as fallback
        var rq = app.project.renderQueue;
        if (rqIndex >= 1 && rqIndex <= rq.numItems) {
            var c = rq.item(rqIndex).comp;
            if (c && c.name === name) return c;
        }
        for (var i = 1; i <= app.project.numItems; i++) {
            var it = app.project.item(i);
            if (it instanceof CompItem && it.name === name) return it;
        }
        return null;
    }

    function importRender(item) {
        var f = new File(item.file);
        if (!f.exists) throw new Error("File not found: " + item.file);
        var io = new ImportOptions(f);
        if (item.isSequence) {
            io.sequence = true;
            io.forceAlphabetical = false;
        }
        return app.project.importFile(io);
    }

    function placeInComp(footage, comp, item) {
        if (item.isSequence) footage.mainSource.conformFrameRate = comp.frameRate;
        var layer = comp.layers.add(footage);
        if (item.startFrame !== null) {
            // Inverse of the submitter's start-frame math
            var dst = (comp.displayStartTime === undefined) ? 0 : comp.displayStartTime;
            layer.startTime = (item.startFrame - app.project.displayStartFrame) * comp.frameDuration - dst;
        }
        layer.solo = true;
        for (var i = 1; i <= comp.numLayers; i++) comp.layer(i).selected = false;
        layer.selected = true;
    }

    // Open the source project unless it's already the open one
    if (A.mode === "comp") {
        var cur = app.project.file;
        if (!(cur && sameFile(cur.fsName, A.project))) {
            var pf = new File(A.project);
            if (!pf.exists) {
                alert("Source project not found:\n" + A.project, "Import into AE");
                return;
            }
            if (!app.project.close(CloseOptions.PROMPT_TO_SAVE_CHANGES)) return; // user cancelled
            app.open(pf);
        }
    }

    var lastComp = null;
    app.beginUndoGroup("Import into AE");
    try {
        for (var i = 1; i <= app.project.numItems; i++) app.project.item(i).selected = false;
        for (var n = 0; n < A.items.length; n++) {
            var item = A.items[n];
            try {
                var footage = importRender(item);
                footage.selected = true;
                if (A.mode === "comp") {
                    var comp = findComp(item.comp, item.rqIndex);
                    if (!comp) throw new Error("Comp not found: " + item.comp);
                    placeInComp(footage, comp, item);
                    lastComp = comp;
                }
            } catch (e) {
                failures.push(item.label + ": " + e.toString());
            }
        }
    } finally {
        app.endUndoGroup();
    }

    if (lastComp) lastComp.openInViewer();
    if (failures.length) alert("Some renders could not be imported:\n\n" + failures.join("\n"), "Import into AE");
}(%ARGS%));
"""


# ── Main ───────────────────────────────────────────────────────────────────

def run():
    jobs = MonitorUtils.GetSelectedJobs()
    if not jobs:
        show("No job selected.")
        return

    choice = show("How should the render be imported?\n\n"
                  "Import into open project: adds it to the project open in AE now.\n"
                  "Place in source comp: opens the source project, puts the render on top of "
                  "the source comp and solos it.",
                  [BTN_IMPORT, BTN_COMP, BTN_CANCEL])
    if choice not in (BTN_IMPORT, BTN_COMP):
        return
    mode = "comp" if choice == BTN_COMP else "import"

    items, skipped = [], []
    project, version = None, None
    for job in jobs:
        try:
            ae_job = find_ae_job(job)
            if mode == "comp":
                if ae_job is None:
                    raise ValueError("no parent After Effects job found")
                job_project = RepositoryUtils.CheckPathMapping(ae_job.GetJobPluginInfoKeyValue("SceneFile"))
                if project is None:
                    project = job_project
                    version = ae_job.GetJobPluginInfoKeyValue("Version")
                elif os.path.normcase(job_project) != os.path.normcase(project):
                    raise ValueError("different source project than the first selected job")

            path, is_seq = resolve_output(job)
            items.append({
                "label": job.JobName,
                "file": path,
                "isSequence": is_seq,
                "comp": ae_job.GetJobPluginInfoKeyValue("Comp") if ae_job else "",
                "rqIndex": int(ae_job.GetJobPluginInfoKeyValue("RQIndex") or 0) if ae_job else 0,
                "startFrame": render_start_frame(ae_job) if ae_job else None,
            })
        except Exception as e:
            skipped.append(job.JobName + ": " + str(e))

    if not items:
        show("Nothing to import.\n\n" + "\n".join(skipped))
        return

    if mode == "comp" and not os.path.isfile(project):
        show("Source project not found on this machine:\n\n" + project +
             "\n\nCheck the NAS is mounted and the repository path mapping covers this path.")
        return

    ae = running_ae()
    if ae is None:
        if mode == "import":
            show("After Effects isn't running. Open the project you want to import into, then try again.")
            return
        ae = installed_ae(version)
        if ae is None:
            show("No After Effects installation found on this machine.")
            return

    args = {"mode": mode, "project": project or "", "items": items}
    with open(JSX_PATH, "w", encoding="utf-8") as f:
        f.write(JSX_TEMPLATE.replace("%ARGS%", json.dumps(args)))  # JSON is a valid JS literal

    run_jsx(ae, JSX_PATH)

    if skipped:
        show("Imported " + str(len(items)) + " render(s). Skipped:\n\n" + "\n".join(skipped))


def __main__():
    # Monitor swallows exceptions silently, so surface and log them.
    try:
        run()
    except Exception:
        err = traceback.format_exc()
        try:
            with open(LOG_PATH, "a") as f:
                f.write(err + "\n")
        except Exception:
            pass
        show("Error:\n\n" + err + "\nLogged to: " + LOG_PATH)
