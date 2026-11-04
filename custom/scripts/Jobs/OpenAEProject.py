# OpenAEProject.py
# Deadline Monitor job script: opens the After Effects project that the selected job rendered.
# Install: <Repository>/custom/scripts/Jobs/OpenAEProject.py  (restart Monitor to pick it up)
# Works on AE render jobs directly, and on encode jobs (FFmpeg/CommandLine) by walking up
# their dependencies to the parent AE job.
# Version: 1.0

import os
import glob
import sys
import subprocess
import tempfile
import traceback

from Deadline.Scripting import MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

TITLE = "Open AE project"
LOG_PATH = os.path.join(tempfile.gettempdir(), "Deadline_OpenAEProject.log")
MAX_DEPENDENCY_DEPTH = 3


# ── Helpers ────────────────────────────────────────────────────────────────

def show(msg):
    DeadlineScriptDialog().ShowMessageBox(msg, TITLE)


def find_ae_job(job, depth=0):
    """Return the AfterEffects job for this job, walking up dependencies if needed."""
    if job.JobPlugin == "AfterEffects":
        return job
    if depth >= MAX_DEPENDENCY_DEPTH:
        return None
    for dep_id in job.JobDependencyIDs:
        parent = RepositoryUtils.GetJob(dep_id, True)
        if parent is None:
            continue
        found = find_ae_job(parent, depth + 1)
        if found is not None:
            return found
    return None


def version_year(version_str):
    """'25.2' -> '2025'. AE 2020/2021 were 17/18; 2022 onward match the year (22 -> 2022)."""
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


def find_ae_windows(year):
    pattern = r"C:\Program Files\Adobe\Adobe After Effects *\Support Files\AfterFX.exe"
    installs = sorted(p for p in glob.glob(pattern) if "Beta" not in p)
    if year:
        for p in installs:
            if ("After Effects " + year) in p:
                return p
    return installs[-1] if installs else None  # fall back to newest installed


def find_ae_mac(year):
    installs = sorted(
        p for p in glob.glob("/Applications/Adobe After Effects */Adobe After Effects *.app")
        if "Beta" not in p
    )
    if year:
        for p in installs:
            if p.endswith("After Effects " + year + ".app"):
                return p
    return installs[-1] if installs else None


def launch(aep_path, version_str):
    """Open the project in the AE version the job was rendered with, else newest, else OS default."""
    year = version_year(version_str)

    if sys.platform.startswith("win"):
        exe = find_ae_windows(year)
        if exe:
            subprocess.Popen([exe, aep_path])  # hands off to an already-running AE if one is open
        else:
            os.startfile(aep_path)
        return exe or "default application"

    if sys.platform == "darwin":
        app = find_ae_mac(year)
        if app:
            subprocess.Popen(["open", "-a", app, aep_path])
        else:
            subprocess.Popen(["open", aep_path])
        return app or "default application"

    raise RuntimeError("Unsupported platform: " + sys.platform)


# ── Main ───────────────────────────────────────────────────────────────────

def run():
    jobs = MonitorUtils.GetSelectedJobs()
    if not jobs:
        show("No job selected.")
        return

    # AE can only hold one project, so resolve unique projects and open the first.
    projects = []  # list of (aep_path, version, job_name)
    skipped = []
    for job in jobs:
        ae_job = find_ae_job(job)
        if ae_job is None:
            skipped.append(job.JobName)
            continue
        scene = ae_job.GetJobPluginInfoKeyValue("SceneFile")
        if not scene:
            skipped.append(job.JobName)
            continue
        aep = RepositoryUtils.CheckPathMapping(scene)  # Win <-> Mac per repository path mapping
        if aep not in [p[0] for p in projects]:
            projects.append((aep, ae_job.GetJobPluginInfoKeyValue("Version"), ae_job.JobName))

    if not projects:
        show("No After Effects project found for the selected job(s).\n\n"
             "Skipped: " + ", ".join(skipped))
        return

    aep, version, job_name = projects[0]
    if not os.path.isfile(aep):
        show("Project file not found on this machine:\n\n" + aep +
             "\n\nCheck the NAS is mounted and the repository path mapping covers this path.")
        return

    launch(aep, version)

    if len(projects) > 1:
        others = "\n".join(p[0] for p in projects[1:])
        show("Selected jobs use " + str(len(projects)) + " different projects. Opened:\n\n" +
             aep + "\n\nNot opened:\n\n" + others)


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
