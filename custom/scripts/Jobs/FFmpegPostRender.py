# FFmpegPostRender.py  (custom/scripts/Jobs)
# Right-click shim: opens the Submission/FFmpegPostRender.py submitter with the
# selected jobs' image sequences pre-loaded. All logic lives in the submitter.
#
# Environment: Deadline 10.1 Monitor, Python 3. Plain ASCII.

import importlib.util
import traceback

from Deadline.Scripting import MonitorUtils, RepositoryUtils

SUBMITTER_PATH = "custom/scripts/Submission/FFmpegPostRender.py"

def __main__(*args):
    try:
        path = RepositoryUtils.GetRepositoryFilePath(SUBMITTER_PATH, True)
        spec = importlib.util.spec_from_file_location("FFmpegPostRender_submitter", path)
        mod  = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod.run(MonitorUtils.GetSelectedJobs())
    except Exception:
        from PyQt5.QtWidgets import QMessageBox
        QMessageBox.critical(None, "FFmpeg Post-Render",
                             "Could not load %s:\n%s" % (SUBMITTER_PATH, traceback.format_exc()))
