# ProjectDepartment.py - Deadline event plugin
# On every job submission (AE, C4D/Redshift, Nuke, etc.), sets Department to the
# project folder at the NAS share root, e.g.
#   J:\_rookie_north_dooh_2128_26\...\scene.c4d  ->  rookie_north_dooh_2128_26
# Jobs that already have a Department (e.g. from the AE submitter) are left alone.
# Install: <Repository>\custom\events\ProjectDepartment\
# Assumes Deadline 10.1+ (Python 3).

import re
from Deadline.Events import DeadlineEventListener
from Deadline.Scripting import RepositoryUtils

# Project shares only (Windows, Mac, UNC - from the repository path mapping).
# Anything else (R:/02_Assets, C:, /Users, utility jobs) leaves Department blank.
PROJECT_ROOTS = ("J:/", "Z:/", "P:/",
                 "/Volumes/01_Jobs/", "/Volumes/BGSTR-ENCRYPT/", "/Volumes/03_Pitches/",
                 "//10.20.1.50/bgstr-encrypt/")

# IT jobs: matched by Deadline plugin name or job name prefix.
IT_DEPT = "IT"
IT_PLUGINS = ("FontInstall", "AEPluginCheck")
IT_NAME_PREFIXES = ("Font Install", "AE Plugin Check")


def GetDeadlineEventListener():
    return ProjectDepartmentListener()


def CleanupDeadlineEventListener(eventListener):
    eventListener.Cleanup()


def get_project_dept(path):
    """First folder below a project share root, e.g. J:\\_rookie_north_dooh_2128_26\\... -> rookie_north_dooh_2128_26"""
    if not path:
        return ""
    p = path.replace("\\", "/")
    for root in PROJECT_ROOTS:
        if p.lower().startswith(root.lower()):
            parts = p[len(root):].split("/")
            if len(parts) < 2:
                return ""   # file sits at the share root
            return parts[0].lstrip("_")   # "_rookie_north_dooh_2128_26" -> "rookie_north_dooh_2128_26"
    return ""


def it_dept(job):
    if job.JobPlugin in IT_PLUGINS or job.JobName.startswith(IT_NAME_PREFIXES):
        return IT_DEPT
    return ""


class ProjectDepartmentListener(DeadlineEventListener):

    def __init__(self):
        super(ProjectDepartmentListener, self).__init__()   # explicit form: worker runs Python 2
        self.OnJobSubmittedCallback += self.OnJobSubmitted

    def Cleanup(self):
        del self.OnJobSubmittedCallback

    def OnJobSubmitted(self, job):
        if job.JobDepartment:
            return

        dept = (it_dept(job) or self.from_scene(job)
                or self.from_dependencies(job) or self.from_outputs(job))
        if not dept:
            self.LogInfo("ProjectDepartment: no project folder found for '%s'." % job.JobName)
            return

        job.JobDepartment = dept
        RepositoryUtils.SaveJob(job)
        self.LogInfo("ProjectDepartment: '%s' -> %s" % (job.JobName, dept))

    # Scene path: SceneFile is the key used by the stock AE, C4D, Redshift, Nuke, Maya, Houdini plugins.
    def from_scene(self, job):
        return get_project_dept(job.GetJobPluginInfoKeyValue("SceneFile"))

    # Encode/QC jobs have no scene; inherit from the job they depend on.
    def from_dependencies(self, job):
        for dep_id in job.JobDependencyIDs:
            dep = RepositoryUtils.GetJob(dep_id, True)
            if dep is None:
                continue
            dept = dep.JobDepartment or self.from_scene(dep)
            if dept:
                return dept
        return ""

    def from_outputs(self, job):
        for d in job.JobOutputDirectories:
            dept = get_project_dept(d)
            if dept:
                return dept
        return ""
