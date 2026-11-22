#!/usr/bin/env python3
"""
AEBenchmark - Deadline plugin for timing After Effects renders across workers.

Mode=Render : one task per worker. Renders the selected render queue items of an .aepx
              one item after another. Movie items render once. Image-sequence items render as
              Concurrency simultaneous aerenders of the same item into the same folder, which
              share the frames through the item's Skip Existing Files setting (MMR on one machine).
              Every aerender runs with -mfr ON <MFR>.
              Each item keeps its own output module (codec, format, settings); only the
              file path is replaced, into <RunFolder>/<worker>/. The file extension comes
              from the output module's format code in the .aepx.
              RenderTo=nas  : renders straight into the run folder (NAS writes are timed).
              RenderTo=local: renders to the worker's temp folder, stops the clock, then
                              moves the files into the run folder (move time logged apart).
              Report-only: a failed or timed-out item is recorded, never raised.
Mode=Report : runs after all worker jobs (dependency). Collects the result records into
              _results/benchmark_results.csv and _results/_summary.txt.
AE version and item timeout come from the plugin configuration.
"""

from __future__ import absolute_import
import csv
import io
from html import unescape as html_unescape
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time

try:
    import queue
except ImportError:
    import Queue as queue

from Deadline.Plugins import DeadlinePlugin, PluginType
from Deadline.Scripting import RepositoryUtils, SystemUtils

RESULTS_DIR = "_results"            # logs, CSV and summary
JSON_DIR = ("_results", "_json")    # per-item result records
CSV_NAME = "benchmark_results.csv"
SUMMARY_NAME = "_summary.txt"
MAX_NOTES = 10

# Output module format code (bytes 26-29 of <Roou>) -> (extension, is image sequence).
# Verified from .aepx files; add new codes here (and in the AE Benchmark Monitor script).
FORMATS = {
    "MooV": ("mov", False),   # QuickTime (ProRes etc.)
    "oEXR": ("exr", True),    # OpenEXR
    "JPEG": ("jpg", True),    # JPEG sequence
}

# aerender stdout, verified on AE 2026 (26.3)
RE_AE_VERSION = re.compile(r"aerender version\s+(\S+)", re.IGNORECASE)
RE_NOT_FOUND = re.compile(r"No render queue item was found", re.IGNORECASE)
RE_START_COMP = re.compile(r"Starting composition\s*(.*)")
RE_PROGRESS_FRAME = re.compile(r"PROGRESS:\s+\S+\s+\((\d+)\)")   # (N) is 1-based within the render range
RE_DURATION = re.compile(r"PROGRESS:\s+Duration:\s*([\d:;.]+)")      # render range length, timecode or frames
RE_FRAME_RATE = re.compile(r"PROGRESS:\s+Frame Rate:\s*([\d.]+)")
RE_MISSING = re.compile(r"missing effect", re.IGNORECASE)
# AE prefs file: the ["Disk Cache Controls"] section (header plus its indented lines) and its "Enabled N" key
RE_DISK_CACHE_SECTION = re.compile(br'\["Disk Cache Controls"\](?:\r?\n[ \t]+[^\r\n]*)*')
RE_DISK_CACHE_ENABLED = re.compile(br'("Enabled \d+"\s*=\s*")(\d+)(")')
RE_QUOTED = re.compile(u"[\u201c\"]([^\u201d\"]+)[\u201d\"]")
RE_NOTES = [
    re.compile(r"aerender ERROR"),
    re.compile(r"^WARNING:"),
    re.compile(r"[Ee]rror:"),
    re.compile(r"license not found|Unable to obtain a license|License needs activation", re.IGNORECASE),
]


def GetDeadlinePlugin():
    return AEBenchmarkPlugin()


def CleanupDeadlinePlugin(deadlinePlugin):
    deadlinePlugin.Cleanup()


def safe_name(text):
    # Filesystem-safe token for comp and worker names
    cleaned = re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip()).strip("._")
    return cleaned or "unnamed"


def read_aepx_queue(path):
    """Render queue of an .aepx, in order: [{"rq", "comp", "format"}]. format is the first output
    module's 4-character format code, or "" if output modules can't be matched to items.
    Returns None if the file can't be read this way. Keep in sync with the AE Benchmark Monitor script."""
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


def machine_info():
    # CPU model, logical cores and RAM, for comparing results; blanks if unavailable
    info = {"cpu": "", "cores": os.cpu_count() or 0, "ram_gb": 0}
    try:
        if sys.platform == "darwin":
            info["cpu"] = subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"]).decode().strip()
            info["ram_gb"] = int(round(int(subprocess.check_output(["sysctl", "-n", "hw.memsize"]).decode()) / 1024.0 ** 3))
        elif os.name == "nt":
            import ctypes
            import winreg
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
            info["cpu"] = str(winreg.QueryValueEx(key, "ProcessorNameString")[0]).strip()

            class MemoryStatus(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
            status = MemoryStatus()
            status.dwLength = ctypes.sizeof(MemoryStatus)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
            info["ram_gb"] = int(round(status.ullTotalPhys / 1024.0 ** 3))
    except Exception:
        pass
    return info


def duration_frames(duration, fps):
    # "0;00;10;00" at 29.97 -> 300; plain "300" when the project counts in frames. 0 if unknown.
    parts = re.split(r"[:;.]", duration or "")
    if not all(p.isdigit() for p in parts):
        return 0
    if len(parts) == 1:
        return int(parts[0])
    base = int(round(fps))
    if len(parts) != 4 or base <= 0:
        return 0
    h, m, sec, f = [int(p) for p in parts]
    return ((h * 60 + m) * 60 + sec) * base + f


def set_disk_cache_enabled(path, value):
    """Set the disk cache Enabled value in an AE prefs file, changing only those bytes.
    Returns the previous value, or None if the prefs file has no such key."""
    with open(path, "rb") as handle:
        data = handle.read()
    section = RE_DISK_CACHE_SECTION.search(data)
    match = RE_DISK_CACHE_ENABLED.search(data, section.start(), section.end()) if section else None
    if not match:
        return None
    old = match.group(2).decode("ascii")
    if old != value:
        with open(path, "wb") as handle:
            handle.write(data[:match.start(2)] + value.encode("ascii") + data[match.end(2):])
    return old


def folder_bytes(path):
    if os.path.isfile(path):
        return os.path.getsize(path)
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def fmt_time(sec):
    # 83.4 -> "1:23.4"
    if sec is None:
        return "-"
    return "%d:%04.1f" % (int(sec) // 60, sec - (int(sec) // 60) * 60)


class AEBenchmarkPlugin(DeadlinePlugin):

    def __init__(self):
        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderTasksCallback += self.RenderTasks

    def Cleanup(self):
        del self.InitializeProcessCallback
        del self.RenderTasksCallback

    def InitializeProcess(self):
        # Advanced mode: the plugin launches aerender itself so each item gets its own clock and timeout
        self.SingleFramesOnly = True
        self.PluginType = PluginType.Advanced

    # ── Entry point ────────────────────────────────────────────────────────

    def RenderTasks(self):
        self.Mode = self.GetPluginInfoEntryWithDefault("Mode", "Render").strip().lower()
        self.RunFolder = self.MapPath(self.GetPluginInfoEntry("RunFolder"))
        if not os.path.isdir(self.RunFolder):
            self.FailRender("Run folder not found: %s" % self.RunFolder)

        if self.Mode == "report":
            self.RunReport()
        else:
            self.DiskCacheRestore = None
            self.DiskCacheState = ""
            try:
                self.RunRenderQueue()
            finally:
                self.RestoreDiskCache()   # also runs when the task fails or is canceled

    def MapPath(self, path):
        path = RepositoryUtils.CheckPathMapping(path.strip())
        if SystemUtils.IsRunningOnMac():
            path = path.replace("\\", "/")
        else:
            path = path.replace("/", "\\")
        return os.path.normpath(path)

    # ── Process runner ─────────────────────────────────────────────────────

    def StartProcess(self, args):
        """Start a process. Output lines arrive on the returned queue as (time received, line);
        (exit time, None) marks the end, timed in the reader thread so polling never skews it."""
        env = os.environ.copy()
        env["KMP_DUPLICATE_LIB_OK"] = "TRUE"
        kwargs = {"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT,
                  "stdin": subprocess.DEVNULL, "env": env}
        if SystemUtils.IsRunningOnWindows():
            kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
        else:
            kwargs["start_new_session"] = True    # own process group, so the whole tree can be killed

        self.LogInfo("Running: %s" % subprocess.list2cmdline(args))
        proc = subprocess.Popen(args, **kwargs)

        lines = queue.Queue()

        def reader():
            for raw in iter(proc.stdout.readline, b""):
                lines.put((time.time(), raw.decode("utf-8", "replace").rstrip("\r\n")))
            proc.wait()
            lines.put((time.time(), None))

        thread = threading.Thread(target=reader)
        thread.daemon = True
        thread.start()
        return proc, lines, thread

    def KillTree(self, proc):
        # aerender launches After Effects as a child process; kill both
        try:
            if SystemUtils.IsRunningOnWindows():
                subprocess.call(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception as e:
            self.LogWarning("Could not kill process tree: %s" % e)

    # ── Render mode ────────────────────────────────────────────────────────

    def RunRenderQueue(self):
        self.WorkerRaw = self.GetSlaveName()
        self.Worker = safe_name(self.WorkerRaw)
        self.RenderTo = "local" if self.GetPluginInfoEntryWithDefault("RenderTo", "nas").strip().lower() == "local" else "nas"
        self.Concurrency = max(1, int(float(self.GetPluginInfoEntryWithDefault("Concurrency", "1"))))
        self.MFR = min(100, max(1, int(float(self.GetPluginInfoEntryWithDefault("MFR", "100")))))
        timeoutSec = int(float(self.GetConfigEntryWithDefault("ItemTimeout", "60")) * 60)

        version = self.GetConfigEntryWithDefault("AEVersion", "2026").strip()[-2:]  # "2026" -> RenderExecutable26_0
        self.Aerender = self.GetRenderExecutable("RenderExecutable%s_0" % version, "After Effects 20%s" % version)

        self.ProjectFile = self.MapPath(self.GetPluginInfoEntry("ProjectFile"))
        if not os.path.isfile(self.ProjectFile):
            self.FailRender("Benchmark project not found on this worker: %s" % self.ProjectFile)
        info = read_aepx_queue(self.ProjectFile) if self.ProjectFile.lower().endswith(".aepx") else None
        if not info:
            self.FailRender("Could not read the render queue from the project. It must be an .aepx: %s" % self.ProjectFile)
        self.QueueInfo = dict((i["rq"], i) for i in info)

        # Items= limits the render to these queue numbers; empty means every item
        items = []
        for part in self.GetPluginInfoEntryWithDefault("Items", "").split(","):
            if part.strip().isdigit() and int(part) not in items:
                items.append(int(part))
        if not items:
            items = sorted(self.QueueInfo.keys())

        self.WorkerDir = os.path.join(self.RunFolder, self.Worker)
        for path in (self.WorkerDir, os.path.join(self.RunFolder, *JSON_DIR)):
            if not os.path.isdir(path):
                os.makedirs(path)
        self.JobTemp = self.CreateTempDirectory("AEBenchmark") if self.RenderTo == "local" else ""
        self.Machine = machine_info()
        self.LoggedHeader = False
        self.DisableDiskCache(version)

        self.LogInfo("Worker: %s | %s | %s cores | %s GB | Project: %s | render to %s | sequences x%d | MFR %d%% | items: %s"
                     % (self.WorkerRaw, self.Machine["cpu"] or "CPU ?", self.Machine["cores"], self.Machine["ram_gb"] or "?",
                        self.ProjectFile, self.RenderTo, self.Concurrency, self.MFR, ",".join(str(i) for i in items)))

        # Items run one after another; a sequence item's renders run together and share its frames
        done = 0
        for rq in items:
            item = self.StartItem(rq)
            if item:
                self.WaitItem(item, timeoutSec, done, len(items))
            done += 1

        self.SetProgress(100.0)
        self.SetStatusMessage("Done: %d item(s)" % done)
        if self.JobTemp:
            shutil.rmtree(self.JobTemp, ignore_errors=True)

    def WaitItem(self, item, timeoutSec, done, count):
        """Stream every render of one item until all have exited, then record the item's result."""
        state = item["state"]
        running = list(item["renders"])
        many = len(item["renders"]) > 1
        lastCount = 0.0
        while running:
            busy = False
            for render in list(running):
                while True:
                    try:
                        stamp, line = render["lines"].get_nowait()
                    except queue.Empty:
                        break
                    busy = True
                    if line is None:
                        render["end"] = stamp
                        break
                    self.LogInfo("[RQ %d%s] %s" % (state["rq"], (".%d" % render["index"]) if many else "", line))
                    render["onLine"](stamp, line)

                if render["end"] is None and timeoutSec and time.time() - item["start"] > timeoutSec \
                        and render["proc"].poll() is None:
                    self.KillTree(render["proc"])
                    render["timed_out"] = True
                    render["end"] = time.time()
                if render["end"] is not None:
                    render["thread"].join(5)
                    render["exit"] = render["proc"].wait()
                    running.remove(render)
                    busy = True

            if self.IsCanceled():
                for render in running:
                    self.KillTree(render["proc"])
                self.FailRender("Task canceled.")

            # Progress: frames rendered so far by all renders of this item, out of its render range
            if state["seq"] and many and time.time() - lastCount > 2:
                lastCount = time.time()
                try:
                    state["frames"] = len([f for f in os.listdir(state["target"]) if f.lower().endswith("." + state["ext"])])
                except OSError:
                    pass
            if state["total_frames"]:
                state["fraction"] = min(1.0, float(state["frames"]) / state["total_frames"])
                self.SetStatusMessage("%s: frame %d of %d%s" % (state["comp"], state["frames"], state["total_frames"],
                                                               (" (%d renders)" % len(item["renders"])) if many else ""))
            else:
                self.SetStatusMessage("%s: frame %d" % (state["comp"], state["frames"]))
            self.SetProgress(100.0 * (done + state["fraction"]) / count)
            if not busy:
                time.sleep(0.25)

        self.FinishItem(item, timeoutSec)

    # ── Disk cache ─────────────────────────────────────────────────────────

    def FindPrefsFile(self, major):
        # The worker account's AE prefs for this major version, newest x.y folder first
        if SystemUtils.IsRunningOnWindows():
            base = os.path.join(os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming"),
                                "Adobe", "After Effects")
        else:
            base = os.path.join(os.path.expanduser("~"), "Library", "Preferences", "Adobe", "After Effects")
        if not os.path.isdir(base):
            return ""
        versions = []
        for name in os.listdir(base):
            match = re.match(r"^%s\.(\d+)$" % major, name)
            if match:
                versions.append((int(match.group(1)), name))
        for _, name in sorted(versions, reverse=True):
            path = os.path.join(base, name, "Adobe After Effects %s Prefs.txt" % name)
            if os.path.isfile(path):
                return path
        return ""

    def DisableDiskCache(self, major):
        """Turn the disk cache off in the prefs aerender reads, so no render reads cached frames.
        The original value is put back by RestoreDiskCache when the task ends. Nothing is deleted."""
        path = self.FindPrefsFile(major)
        try:
            old = set_disk_cache_enabled(path, "0") if path else None
        except Exception as e:
            old = None
            self.LogWarning("Could not edit %s: %s" % (path, e))
        if old is None:
            self.DiskCacheState = "NOT disabled"
            self.LogWarning("Disk cache NOT disabled: no AE %s prefs with a Disk Cache Controls section%s. "
                            "Renders may read cached frames." % (major, (" in " + path) if path else ""))
        elif old == "0":
            self.DiskCacheState = "already off"
            self.LogInfo("Disk cache already off in %s" % path)
        else:
            self.DiskCacheRestore = (path, old)
            self.DiskCacheState = "disabled"
            self.LogInfo("Disk cache disabled for this task in %s (will be restored)" % path)

    def RestoreDiskCache(self):
        if not self.DiskCacheRestore:
            return
        path, old = self.DiskCacheRestore
        self.DiskCacheRestore = None
        try:
            set_disk_cache_enabled(path, old)
            self.LogInfo("Disk cache setting restored in %s" % path)
        except Exception as e:
            self.LogWarning("Could not restore the disk cache setting in %s. Turn Enable Disk Cache back on in "
                            "AE preferences on this machine. %s" % (path, e))

    def StartItem(self, rq):
        info = self.QueueInfo.get(rq, {"comp": "", "format": ""})
        comp = info["comp"] or ("RQ%03d" % rq)
        compSafe = safe_name(comp)
        fmt = FORMATS.get(info["format"])

        state = {"rq": rq, "comp": comp, "compSafe": compSafe, "notes": [], "missing": [], "ae_version": "",
                 "not_found": False, "comp_time": None, "frames": 0, "format": fmt[0] if fmt else info["format"],
                 "duration": "", "comp_fps": 0.0, "total_frames": 0, "fraction": 0.0, "renders": 1}

        if rq not in self.QueueInfo:
            state["notes"].append("Render queue item %d not found in the project." % rq)
            self.WriteResult(state, "FAIL")
            return None
        if not fmt:
            state["notes"].append("Unknown output module format code '%s'. Add it to FORMATS in AEBenchmark.py."
                                  % (info["format"] or "?"))
            self.WriteResult(state, "FAIL")
            return None

        ext, isSeq = fmt
        state["ext"], state["seq"] = ext, isSeq

        # Sequences: <worker>/<comp>/<worker>_<comp>_####.ext   Movies: <worker>/<worker>_<comp>.ext
        fileStem = "%s_%s" % (self.Worker, compSafe)
        state["final"] = os.path.join(self.WorkerDir, compSafe) if isSeq else os.path.join(self.WorkerDir, "%s.%s" % (fileStem, ext))
        base = os.path.join(self.JobTemp, "RQ%03d" % rq) if self.RenderTo == "local" else self.WorkerDir
        state["target"] = os.path.join(base, compSafe) if isSeq else os.path.join(base, "%s.%s" % (fileStem, ext))

        # A requeued job starts clean
        for path in set([state["target"], state["final"]]):
            if os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)
            elif os.path.isfile(path):
                os.remove(path)
        outDir = state["target"] if isSeq else os.path.dirname(state["target"])
        if not os.path.isdir(outDir):
            os.makedirs(outDir)
        output = os.path.join(state["target"], "%s_[####].%s" % (fileStem, ext)) if isSeq else state["target"]

        # -rqindex honours -output; the item's output module still sets codec and format
        args = [self.Aerender,
                "-project", self.ProjectFile,
                "-rqindex", str(rq),
                "-output", output,
                "-v", "ERRORS_AND_PROGRESS",
                "-close", "DO_NOT_SAVE_CHANGES",
                "-sound", "OFF",
                "-mfr", "ON", str(self.MFR)]  # same MFR on every worker, whatever its AE preferences

        def makeOnLine(render):
            def onLine(stamp, line):
                match = RE_AE_VERSION.search(line)
                if match:
                    state["ae_version"] = match.group(1)
                    return
                if RE_NOT_FOUND.search(line):
                    state["not_found"] = True
                    return
                if RE_START_COMP.search(line):
                    # Startup (AE launch + project load) ends here; rendering starts
                    if render["comp_time"] is None:
                        render["comp_time"] = stamp
                    return
                match = RE_DURATION.search(line)
                if match:
                    state["duration"] = match.group(1)
                    state["total_frames"] = duration_frames(state["duration"], state["comp_fps"])
                    return
                match = RE_FRAME_RATE.search(line)
                if match:
                    state["comp_fps"] = float(match.group(1))
                    state["total_frames"] = duration_frames(state["duration"], state["comp_fps"])
                    return
                match = RE_PROGRESS_FRAME.search(line)
                if match:
                    render["rendered"].add(int(match.group(1)))
                    if state["renders"] == 1:
                        state["frames"] = max(state["frames"], int(match.group(1)))
                    return
                if RE_MISSING.search(line):
                    for name in RE_QUOTED.findall(line.rsplit("}", 1)[-1]):
                        name = name.strip()
                        if name and name not in state["missing"]:
                            state["missing"].append(name)
                    return
                for pattern in RE_NOTES:
                    if pattern.search(line):
                        note = line.strip()
                        if note not in state["notes"] and len(state["notes"]) < MAX_NOTES:
                            state["notes"].append(note)
                        return
            return onLine

        # Sequences: Concurrency renders of the same item into the same folder; movies: one render
        state["renders"] = self.Concurrency if isSeq else 1
        item = {"state": state, "start": time.time(), "renders": []}
        for index in range(1, state["renders"] + 1):
            render = {"index": index, "comp_time": None, "rendered": set(), "end": None, "exit": None, "timed_out": False}
            render["onLine"] = makeOnLine(render)
            render["proc"], render["lines"], render["thread"] = self.StartProcess(args)
            item["renders"].append(render)
        return item

    def FinishItem(self, item, timeoutSec):
        # One result for the item: from the first launch to the last render's exit
        state = item["state"]
        renders = item["renders"]
        endTime = max(r["end"] for r in renders)
        compTimes = [r["comp_time"] for r in renders if r["comp_time"] is not None]
        state["comp_time"] = min(compTimes) if compTimes else None
        exitCode = next((r["exit"] for r in renders if r["exit"]), 0)
        timedOut = any(r["timed_out"] for r in renders)
        state["exit_code"] = exitCode
        state["total_sec"] = endTime - item["start"]
        if state["comp_time"] is not None:
            state["startup_sec"] = state["comp_time"] - item["start"]
            state["render_sec"] = endTime - state["comp_time"]
        if len(renders) > 1:
            state["render_frames"] = [len(r["rendered"]) for r in renders]   # each render's share of the frames
            for r in renders:
                if r["exit"]:
                    state["notes"].append("Render %d of %d exited with code %s." % (r["index"], len(renders), r["exit"]))

        target = state["target"]
        if state["seq"]:
            files = [f for f in os.listdir(target) if f.lower().endswith("." + state["ext"])] if os.path.isdir(target) else []
            state["frames"] = len(files)   # files on disk are the truth for sequences
            produced = bool(files)
        else:
            produced = os.path.isfile(target) and os.path.getsize(target) > 0
        if produced:
            state["output_mb"] = folder_bytes(target) / 1024.0 / 1024.0

        if timedOut:
            state["notes"].insert(0, "Timed out after %g min and was killed." % (timeoutSec / 60.0))
            status = "TIMEOUT"
        elif state["not_found"]:
            state["notes"].insert(0, "Render queue item %d not found in the project." % state["rq"])
            status = "FAIL"
        elif exitCode != 0 or not produced:
            status = "FAIL"
        else:
            status = "OK"

        # Local mode: the clock has stopped, so the move to the NAS is timed separately
        if self.RenderTo == "local" and produced:
            moveStart = time.time()
            if not os.path.isdir(os.path.dirname(state["final"])):
                os.makedirs(os.path.dirname(state["final"]))
            shutil.move(target, state["final"])
            state["copy_sec"] = time.time() - moveStart
            shutil.rmtree(os.path.join(self.JobTemp, "RQ%03d" % state["rq"]), ignore_errors=True)

        self.WriteResult(state, status)

    def WriteResult(self, state, status):
        rq = state["rq"]
        frames = state.get("frames") or 0
        render = state.get("render_sec")
        relOutput = ""
        if state.get("final") and os.path.exists(state["final"]):
            relOutput = self.Worker + "/" + os.path.basename(state["final"])

        def r(value, places=2):
            return round(value, places) if value is not None else None

        result = {
            "worker": self.WorkerRaw,
            "rq": rq,
            "comp": state["comp"],
            "format": state["format"],
            "status": status,
            "exit_code": state.get("exit_code"),
            "render_to": self.RenderTo,
            "concurrency": state.get("renders", 1),
            "mfr": self.MFR,
            "render_frames": state.get("render_frames", []),
            "disk_cache": self.DiskCacheState,
            "ae_version": state["ae_version"],
            "cpu": self.Machine["cpu"],
            "cores": self.Machine["cores"],
            "ram_gb": self.Machine["ram_gb"],
            "frames": frames,
            "startup_sec": r(state.get("startup_sec")),
            "render_sec": r(render),
            "total_sec": r(state.get("total_sec")),
            "fps": r(frames / render, 3) if frames and render else None,
            "sec_per_frame": r(render / frames, 3) if frames and render else None,
            "output_mb": r(state.get("output_mb"), 1),
            "copy_sec": r(state.get("copy_sec")),
            "output": relOutput,
            "missing_effects": state["missing"],
            "notes": state["notes"],
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        }

        resultFile = os.path.join(self.RunFolder, *(JSON_DIR + ("%s__RQ%03d.json" % (self.Worker, rq),)))
        with io.open(resultFile, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(result, indent=2, ensure_ascii=False))

        # One human-readable log per worker, one entry per item as it finishes
        logLine = ""
        if not self.LoggedHeader:
            self.LoggedHeader = True
            logLine += "Worker: %s | %s | %s cores | %s GB RAM | render to %s | sequences x%d | MFR %d%% | disk cache %s\n" % (
                self.WorkerRaw, self.Machine["cpu"] or "CPU ?", self.Machine["cores"], self.Machine["ram_gb"] or "?",
                self.RenderTo, self.Concurrency, self.MFR, self.DiskCacheState)
        if state["ae_version"]:
            logLine += "%s  RQ %03d  After Effects %s\n" % (result["time"], rq, state["ae_version"])
        logLine += "%s  RQ %03d  %-28s %-4s %-7s frames %-5d startup %-8s render %-8s total %-8s %s fps\n" % (
            result["time"], rq, state["comp"], state["format"], status, frames,
            fmt_time(result["startup_sec"]), fmt_time(result["render_sec"]), fmt_time(result["total_sec"]),
            result["fps"] if result["fps"] is not None else "-")
        if result["render_frames"]:
            logLine += "        %d renders, frames each: %s\n" % (len(result["render_frames"]),
                                                               ", ".join(str(n) for n in result["render_frames"]))
        if result["copy_sec"] is not None:
            logLine += "        moved to NAS in %s (%s MB)\n" % (fmt_time(result["copy_sec"]), result["output_mb"])
        if state["missing"]:
            logLine += "        missing effects: %s\n" % ", ".join(state["missing"])
        for note in state["notes"]:
            logLine += "        %s\n" % note
        with io.open(os.path.join(self.RunFolder, RESULTS_DIR, "%s.log" % self.Worker), "a", encoding="utf-8") as handle:
            handle.write(logLine)

        self.LogInfo("Result: RQ %d | %s | %s | %s frames | startup %s | render %s | total %s"
                     % (rq, state["comp"], status, frames, fmt_time(result["startup_sec"]),
                        fmt_time(result["render_sec"]), fmt_time(result["total_sec"])))

    # ── Report mode ────────────────────────────────────────────────────────

    def RunReport(self):
        workers = [w.strip() for w in self.GetPluginInfoEntry("Workers").split(",") if w.strip()]
        results = {}
        resultsDir = os.path.join(self.RunFolder, *JSON_DIR)
        if os.path.isdir(resultsDir):
            for fileName in os.listdir(resultsDir):
                if not fileName.lower().endswith(".json"):
                    continue
                try:
                    with io.open(os.path.join(resultsDir, fileName), "r", encoding="utf-8") as handle:
                        record = json.load(handle)
                    results[(safe_name(record["worker"]).lower(), int(record["rq"]))] = record
                except Exception as e:
                    self.LogWarning("Skipping unreadable result %s: %s" % (fileName, e))
        if not results:
            self.FailRender("No results found in %s. Check the worker jobs' logs." % resultsDir)

        rqs = sorted(set(rq for (_, rq) in results.keys()))
        comps = {}
        for (_, rq), record in results.items():
            comps.setdefault(rq, record.get("comp") or "RQ%03d" % rq)

        # CSV: one row per worker per item, grouped by item so workers compare line by line
        columns = ["comp", "rq", "worker", "status", "format", "frames", "startup_sec", "render_sec", "total_sec",
                   "fps", "sec_per_frame", "output_mb", "copy_sec", "render_to", "concurrency", "mfr", "render_frames", "disk_cache", "ae_version",
                   "cpu", "cores", "ram_gb", "output", "missing_effects", "notes"]
        path = os.path.join(self.RunFolder, RESULTS_DIR, CSV_NAME)
        with io.open(path, "w", encoding="utf-8-sig", newline="") as handle:   # utf-8-sig so Excel reads it
            writer = csv.writer(handle)
            writer.writerow(columns)
            for rq in rqs:
                for worker in workers:
                    record = results.get((safe_name(worker).lower(), rq))
                    if not record:
                        writer.writerow([comps[rq], rq, worker, "NO RESULT"] + [""] * (len(columns) - 4))
                        continue
                    row = []
                    for column in columns:
                        value = record.get(column)
                        if isinstance(value, list):
                            value = "; ".join(str(v) for v in value)
                        row.append("" if value is None else value)
                    writer.writerow(row)
        self.LogInfo("Results CSV written: %s" % path)

        # Summary: workers x items, total time and fps per cell
        rows = []
        for worker in workers:
            cells = []
            machine = ""
            for rq in rqs:
                record = results.get((safe_name(worker).lower(), rq))
                if not record:
                    cells.append("NO RESULT")
                    continue
                machine = machine or "%s, %s cores, %s GB" % (record.get("cpu") or "CPU ?", record.get("cores"), record.get("ram_gb") or "?")
                if record["status"] != "OK":
                    cells.append(record["status"])
                else:
                    fps = record.get("fps")
                    cells.append("%s  %s fps" % (fmt_time(record.get("total_sec")), fps if fps is not None else "-"))
            rows.append((worker, cells, machine))
        header = [comps[rq] for rq in rqs]
        width = max([len(w) for w, _, _ in rows] + [8]) + 2
        colW = max([len(c) for c in header] + [len(c) for _, cells, _ in rows for c in cells] + [9]) + 2
        lines = ["Total time (startup + render) and render fps per item.", "",
                 "".ljust(width) + "".join(c.ljust(colW) for c in header)]
        for worker, cells, _ in rows:
            lines.append(worker.ljust(width) + "".join(c.ljust(colW) for c in cells))
        lines.append("")
        for worker, _, machine in rows:
            lines.append("%s: %s" % (worker, machine or "no result"))
        with io.open(os.path.join(self.RunFolder, RESULTS_DIR, SUMMARY_NAME), "w", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
        self.LogInfo("\n".join(lines))
