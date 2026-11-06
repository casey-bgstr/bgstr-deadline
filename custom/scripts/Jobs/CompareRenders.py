# CompareRenders.py
# Deadline Monitor job script: right-click selected jobs > Scripts > CompareRenders.
# Opens the Compare renders dialog pre-filled with the selected jobs' outputs
# (in selection order), so you can compare versions straight from the job list.
# Install: <Repository>/custom/scripts/Jobs/CompareRenders.py
# Needs: <Repository>/custom/scripts/Submission/CompareRenders.py (all logic lives there).
# Version: 1.0

import os
import tempfile
import traceback
import importlib.util

from Deadline.Scripting import MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

TITLE = "Compare renders"
LOG_PATH = os.path.join(tempfile.gettempdir(), "Deadline_CompareRenders.log")


def show(msg):
    return DeadlineScriptDialog().ShowMessageBox(msg, TITLE)


def load_core():
    """Load the submission script fresh each run so repository updates apply without a restart."""
    folder = RepositoryUtils.GetRepositoryPath("custom/scripts/Submission", True)
    path = os.path.join(folder, "CompareRenders.py")
    spec = importlib.util.spec_from_file_location("CompareRenders_core", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def job_outputs(job):
    paths = [os.path.join(d, f) for d, f in zip(list(job.JobOutputDirectories or []),
                                                list(job.JobOutputFileNames or []))]
    if not paths:
        # FFmpeg jobs keep the output in plugin info; AE keeps an override there
        for key in ("OutputFile", "Output"):
            value = job.GetJobPluginInfoKeyValue(key)
            if value:
                paths.append(value)
                break
    return paths


def run():
    jobs = list(MonitorUtils.GetSelectedJobs() or [])
    if not jobs:
        show("No job selected.")
        return
    paths = []
    for job in jobs:
        paths += job_outputs(job)
    if not paths:
        show("The selected jobs have no output paths.")
        return
    load_core().open_with(paths)


def __main__(*args):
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
