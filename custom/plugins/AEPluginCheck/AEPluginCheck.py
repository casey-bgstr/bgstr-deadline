#!/usr/bin/env python3
"""
AEPluginCheck - Deadline plugin for testing workers against a plugin template .aep.

Mode=Render : one task per worker. Renders every render queue item in turn
              (aerender -rqindex 1..N, one AE launch per item). N comes from
              aerender's own "rqindex 1num N" line; as a fallback the loop stops
              at "No render queue item was found". Each frame is moved into the
              run folder with the worker name in the filename. Report-only: a
              failed or timed-out item is recorded, never raised.
Mode=Grid   : runs after all worker jobs (dependency). Reads the result records
              and builds a captioned comparison grid with FFmpeg
              (rows = workers, columns = render queue items found).
"""

from __future__ import absolute_import
import io
import json
import math
import os
import re
import shutil
import signal
import subprocess
import threading
import time

try:
    import queue
except ImportError:
    import Queue as queue

from Deadline.Plugins import DeadlinePlugin, PluginType
from Deadline.Scripting import RepositoryUtils, SystemUtils

GRID_NAME = "plugin_check_grid.jpg"
RESULTS_DIR = "_results"            # logs, summary and grid
JSON_DIR = ("_results", "_json")    # per-item result records
CAPTION_HEIGHT = 40
TILE_GAP = 4
HEADER_HEIGHT = 32       # worker name bar above each worker's block
BLOCK_GAP = 16           # space between worker blocks
GRID_ASPECTS = {"16:9": 16.0 / 9.0, "1:1": 1.0}
MAX_NOTES = 10
MAX_ITEMS = 500          # safety stop if aerender never reports the queue length
GRID_TIMEOUT_SEC = 600

STATUS_COLORS = {"OK": "0x66DD88", "MISSING": "0xFF5555", "LICENSE": "0xFFAA33",
                 "FAIL": "0xFF5555", "NO RESULT": "0xFF5555"}

# aerender stdout, verified on AE 2026 (26.3)
RE_AE_VERSION = re.compile(r"aerender version\s+(\S+)", re.IGNORECASE)
RE_QUEUE_COUNT = re.compile(r"rqindex\s*\d+\s*num\s*(\d+)", re.IGNORECASE)
RE_NOT_FOUND = re.compile(r"No render queue item was found", re.IGNORECASE)
RE_START_COMP = re.compile(r"Starting composition\s*(.*)")
# Project-level: AE reports every missing effect in the project on every launch,
# so this is a per-machine finding, not a per-comp one. Names follow the last "}" in curly quotes.
RE_MISSING = re.compile(r"missing effect", re.IGNORECASE)
RE_QUOTED = re.compile(u"[\u201c\"]([^\u201d\"]+)[\u201d\"]")
# Comp-level: logged while that comp renders (e.g. RSMB "license not found")
RE_LICENSE = re.compile(r"license not found|Unable to obtain a license|License needs activation", re.IGNORECASE)
# Logged for reference only; these never change a tile's status
RE_NOTES = [
    re.compile(r"aerender ERROR"),
    re.compile(r"^WARNING:"),
    re.compile(r"[Ee]rror:"),
]


def GetDeadlinePlugin():
    return AEPluginCheckPlugin()


def CleanupDeadlinePlugin(deadlinePlugin):
    deadlinePlugin.Cleanup()


def safe_name(text):
    # Filesystem-safe token for comp and worker names
    cleaned = re.sub(r'[\\/:*?"<>|\s]+', "_", (text or "").strip()).strip("._")
    return cleaned or "unnamed"


def norm_name(text):
    # Case- and punctuation-insensitive key for matching comp names to effect names
    return re.sub(r"[^0-9a-z]+", "", (text or "").lower())


class AEPluginCheckPlugin(DeadlinePlugin):

    def __init__(self):
        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderTasksCallback += self.RenderTasks

    def Cleanup(self):
        del self.InitializeProcessCallback
        del self.RenderTasksCallback

    def InitializeProcess(self):
        # Advanced mode: the plugin launches aerender itself so each item gets its own timeout
        self.SingleFramesOnly = True
        self.PluginType = PluginType.Advanced

    # ── Entry point ────────────────────────────────────────────────────────

    def RenderTasks(self):
        self.Mode = self.GetPluginInfoEntryWithDefault("Mode", "Render").strip().lower()
        self.RunFolder = self.MapPath(self.GetPluginInfoEntry("RunFolder"))
        if not os.path.isdir(self.RunFolder):
            self.FailRender("Run folder not found: %s" % self.RunFolder)

        if self.Mode == "grid":
            self.RunGrid()
        else:
            self.RunRenderQueue()

    def MapPath(self, path):
        path = RepositoryUtils.CheckPathMapping(path.strip())
        if SystemUtils.IsRunningOnMac():
            path = path.replace("\\", "/")
        else:
            path = path.replace("/", "\\")
        return os.path.normpath(path)

    # ── Process runner ─────────────────────────────────────────────────────

    def RunCommand(self, args, timeoutSec, onLine, cwd=None):
        """Run a process, stream its output to the task log, enforce a timeout.
        Returns (exitCode, timedOut)."""
        env = os.environ.copy()
        env["KMP_DUPLICATE_LIB_OK"] = "TRUE"
        kwargs = {"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT,
                  "stdin": subprocess.DEVNULL, "env": env, "cwd": cwd}
        if SystemUtils.IsRunningOnWindows():
            kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
        else:
            kwargs["start_new_session"] = True    # own process group, so the whole tree can be killed

        self.LogInfo("Running: %s" % subprocess.list2cmdline(args))
        proc = subprocess.Popen(args, **kwargs)

        lines = queue.Queue()

        def reader():
            for raw in iter(proc.stdout.readline, b""):
                lines.put(raw.decode("utf-8", "replace").rstrip("\r\n"))
            lines.put(None)

        thread = threading.Thread(target=reader)
        thread.daemon = True
        thread.start()

        start = time.time()
        timedOut = False
        while True:
            try:
                line = lines.get(timeout=0.5)
                if line is None:
                    break
                self.LogInfo(line)
                onLine(line)
            except queue.Empty:
                pass
            if self.IsCanceled():
                self.KillTree(proc)
                self.FailRender("Task canceled.")
            if timeoutSec and proc.poll() is None and time.time() - start > timeoutSec:
                self.KillTree(proc)
                timedOut = True
                break

        thread.join(5)
        return proc.wait(), timedOut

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
        self.Layout = self.GetPluginInfoEntryWithDefault("Layout", "plugin").strip().lower()
        timeoutSec = int(float(self.GetPluginInfoEntryWithDefault("ItemTimeout", "10")) * 60)

        version = int(float(self.GetPluginInfoEntryWithDefault("Version", "26")))
        self.Aerender = self.GetRenderExecutable("RenderExecutable%d_0" % version, "After Effects %d" % version)

        self.ProjectFile = self.MapPath(self.GetPluginInfoEntry("ProjectFile"))
        if not os.path.isfile(self.ProjectFile):
            self.FailRender("Template project not found on this worker: %s" % self.ProjectFile)

        path = os.path.join(self.RunFolder, *JSON_DIR)  # creates _results too
        if not os.path.isdir(path):
            os.makedirs(path)

        # Render locally first; only the final frame touches the NAS
        self.JobTemp = self.CreateTempDirectory("AEPluginCheck")
        self.LoggedMissing = []
        self.LoggedVersion = None
        self.LogInfo("Worker: %s | Project: %s" % (self.WorkerRaw, self.ProjectFile))

        count = None
        rq = 1
        while rq <= (count or MAX_ITEMS):
            label = "RQ %d/%s" % (rq, count or "?")
            self.SetStatusMessage(label)
            state = self.RenderItem(rq, timeoutSec)

            if state["not_found"]:
                if rq == 1:
                    state["notes"].insert(0, "No render queue items found in the template.")
                    self.WriteResult(rq, state)
                break

            if count is None and state["count"]:
                count = state["count"]
                self.LogInfo("Render queue has %d item(s)." % count)

            self.WriteResult(rq, state)

            # If AE never produced any output, it did not launch: stop rather than loop blindly
            if count is None and not state["launched"]:
                break

            if count:
                self.SetProgress(100.0 * rq / count)
            rq += 1

        self.SetProgress(100.0)
        self.SetStatusMessage("Done: %d item(s)" % (rq - 1 if count is None else count))
        shutil.rmtree(self.JobTemp, ignore_errors=True)

    def RenderItem(self, rq, timeoutSec):
        tempDir = os.path.join(self.JobTemp, "RQ%03d" % rq)
        if not os.path.isdir(tempDir):
            os.makedirs(tempDir)

        # -rqindex honours -output, so the template's own output paths are never used.
        # Extension must match the template output module format (JPEG).
        args = [self.Aerender,
                "-project", self.ProjectFile,
                "-rqindex", str(rq),
                "-output", os.path.join(tempDir, "frame_[#####].jpg"),
                "-v", "ERRORS_AND_PROGRESS",
                "-close", "DO_NOT_SAVE_CHANGES",
                "-sound", "OFF"]

        state = {"comp": "", "notes": [], "count": None, "missing": [], "license": False, "ae_version": "",
                 "timed_out": False, "not_found": False, "launched": False, "tempDir": tempDir}

        def onLine(line):
            match = RE_AE_VERSION.search(line)
            if match:
                state["ae_version"] = match.group(1)
                return
            if RE_NOT_FOUND.search(line):
                state["not_found"] = True
                return
            match = RE_QUEUE_COUNT.search(line)
            if match:
                state["count"] = int(match.group(1))
                state["launched"] = True
                return
            match = RE_START_COMP.search(line)
            if match:
                # aerender wraps the name in quotes and ends the line with a period
                name = match.group(1).strip().rstrip(".").strip()
                state["comp"] = name.strip("\"'\u201c\u201d\u2018\u2019")
                state["launched"] = True
                return
            if RE_MISSING.search(line):
                tail = line.rsplit("}", 1)[-1]
                for name in RE_QUOTED.findall(tail):
                    name = name.strip()
                    if name and name not in state["missing"]:
                        state["missing"].append(name)
                return
            if RE_LICENSE.search(line):
                state["license"] = True
                note = line.strip()
                if note not in state["notes"] and len(state["notes"]) < MAX_NOTES:
                    state["notes"].append(note)
                return
            for pattern in RE_NOTES:
                if pattern.search(line):
                    note = line.strip()
                    if note not in state["notes"] and len(state["notes"]) < MAX_NOTES:
                        state["notes"].append(note)
                    return

        exitCode, timedOut = self.RunCommand(args, timeoutSec, onLine)
        state["exit_code"] = exitCode
        state["timed_out"] = timedOut
        if timedOut:
            state["notes"].insert(0, "Timed out after %g min and was killed. Possible license or plugin dialog." % (timeoutSec / 60.0))
        return state

    def WriteResult(self, rq, state):
        comp = state["comp"] or ("RQ%03d" % rq)
        compSafe = safe_name(comp)
        notes = state["notes"]
        tempDir = state["tempDir"]

        frames = sorted(f for f in os.listdir(tempDir) if not f.startswith(".")) if os.path.isdir(tempDir) else []
        relFrame = ""

        if frames:
            if len(frames) > 1:
                notes.append("%d frames rendered, kept the first. Set this render queue item to one frame." % len(frames))
            src = os.path.join(tempDir, frames[0])
            ext = os.path.splitext(src)[1].lower() or ".jpg"
            subFolder = compSafe if self.Layout == "plugin" else self.Worker
            destDir = os.path.join(self.RunFolder, subFolder)
            if not os.path.isdir(destDir):
                os.makedirs(destDir)
            fileName = "%s_%s%s" % (compSafe, self.Worker, ext)
            dest = os.path.join(destDir, fileName)
            if os.path.exists(dest):
                os.remove(dest)  # requeued job replaces its own earlier frame
            shutil.move(src, dest)
            relFrame = subFolder + "/" + fileName

        # Comps are named after their plugin, so a comp whose name matches a missing effect is that plugin
        missing = state["missing"]
        missingKeys = set(norm_name(m) for m in missing)

        if not relFrame:
            status = "FAIL"
        elif norm_name(comp) in missingKeys:
            status = "MISSING"
        elif state["license"]:
            status = "LICENSE"
        else:
            status = "OK"

        result = {
            "worker": self.WorkerRaw,
            "rq": rq,
            "comp": comp,
            "status": status,
            "exit_code": state.get("exit_code"),
            "frame": relFrame,
            "missing_effects": missing,
            "ae_version": state["ae_version"],
            "notes": notes,
            "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        }

        resultFile = os.path.join(self.RunFolder, *(JSON_DIR + ("%s__RQ%03d.json" % (self.Worker, rq),)))
        with io.open(resultFile, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(result, indent=2, ensure_ascii=False))

        # One human-readable log per worker, one entry per item in render order.
        # Missing effects are logged once per worker, the first time each name is seen.
        logLine = ""
        if state["ae_version"] and state["ae_version"] != self.LoggedVersion:
            self.LoggedVersion = state["ae_version"]
            logLine += "Worker: %s | After Effects %s\n" % (self.WorkerRaw, state["ae_version"])
        newMissing = [m for m in missing if m not in self.LoggedMissing]
        if newMissing:
            self.LoggedMissing.extend(newMissing)
            logLine += "Missing effects in this project on %s: %s\n" % (self.WorkerRaw, ", ".join(newMissing))
        logLine += "%s  RQ %03d  %-28s %-7s %s\n" % (
            result["time"], rq, comp, status, relFrame or "(no frame)")
        for note in notes:
            logLine += "        %s\n" % note
        with io.open(os.path.join(self.RunFolder, RESULTS_DIR, "%s.log" % self.Worker), "a", encoding="utf-8") as handle:
            handle.write(logLine)

        self.LogInfo("Result: RQ %d | %s | %s | %s" % (rq, comp, status, relFrame or "no frame"))
        shutil.rmtree(tempDir, ignore_errors=True)

    # ── Grid mode ──────────────────────────────────────────────────────────

    def RunGrid(self):
        self.Ffmpeg = self.GetRenderExecutable("FFmpeg_RenderExecutable", "FFmpeg")
        workers = [w.strip() for w in self.GetPluginInfoEntry("Workers").split(",") if w.strip()]
        if not workers:
            self.FailRender("Nothing to build: no workers in the job info.")
        results = self.LoadResults()

        # Columns are every render queue index any worker reported
        rqs = sorted(set(rq for (_, rq) in results.keys()))
        if not rqs:
            self.FailRender("No results found in %s. Check the worker jobs' logs." % os.path.join(self.RunFolder, *JSON_DIR))

        self.TileW = int(self.GetConfigEntryWithDefault("GridTileWidth", "320"))
        self.TileH = int(self.GetConfigEntryWithDefault("GridTileHeight", "180"))
        self.FullH = self.TileH + CAPTION_HEIGHT

        aspectName = self.GetPluginInfoEntryWithDefault("GridAspect", "16:9").strip()
        aspect = GRID_ASPECTS.get(aspectName, GRID_ASPECTS["16:9"])
        self.Columns = self.PickColumns(len(rqs), len(workers), aspect)

        # Work in a temp folder with a local copy of the font: ffmpeg then sees only short
        # relative names, which keeps the command short and avoids drive-letter escaping
        self.WorkDir = self.CreateTempDirectory("AEPluginCheckGrid")
        fontKey = "GridFontMac" if SystemUtils.IsRunningOnMac() else "GridFontWindows"
        fontFile = self.GetConfigEntryWithDefault(fontKey, "").strip()
        if not os.path.isfile(fontFile):
            self.FailRender("Grid caption font not found: '%s'. Set %s in the plugin configuration." % (fontFile, fontKey))
        self.Font = "font" + (os.path.splitext(fontFile)[1].lower() or ".ttf")
        shutil.copyfile(fontFile, os.path.join(self.WorkDir, self.Font))

        # Column titles come from whichever worker reported the comp name
        compNames = {}
        for (_, rq), record in results.items():
            if record.get("comp") and not compNames.get(rq, "").strip():
                compNames[rq] = record["comp"]

        self.LogInfo("Grid: %d workers x %d items, %d columns per block (%s)"
                     % (len(workers), len(rqs), self.Columns, aspectName))

        # Pass 1: one block image per worker
        blocks = []
        summaryRows = []
        for index, worker in enumerate(workers):
            self.SetStatusMessage("Grid block %d/%d: %s" % (index + 1, len(workers), worker))
            blockFile, cells = self.BuildBlock(index, worker, rqs, results, compNames)
            blocks.append(blockFile)
            version = self.WorkerVersion(worker, rqs, results)
            summaryRows.append(("%s (AE %s)" % (worker, version) if version else worker, cells))

        self.WriteSummary(summaryRows, [compNames.get(rq, "RQ%03d" % rq) for rq in rqs])

        # Pass 2: stack the blocks vertically
        gridDir = os.path.join(self.RunFolder, RESULTS_DIR)
        if not os.path.isdir(gridDir):
            os.makedirs(gridDir)
        gridFile = os.path.join(gridDir, GRID_NAME)

        args = ["-hide_banner", "-y"]
        for blockFile in blocks:
            args += ["-i", blockFile]
        if len(blocks) == 1:
            graph = "[0:v]null[out]"
        else:
            chains = []
            for i in range(len(blocks)):
                if i < len(blocks) - 1:
                    chains.append("[%d:v]pad=iw:ih+%d:0:0:color=0x111111[b%d]" % (i, BLOCK_GAP, i))
                else:
                    chains.append("[%d:v]null[b%d]" % (i, i))
            chains.append("%svstack=inputs=%d[out]" % ("".join("[b%d]" % i for i in range(len(blocks))), len(blocks)))
            graph = ";".join(chains)
        args += ["-filter_complex", graph, "-map", "[out]", "-frames:v", "1", "-update", "1", "-q:v", "2", gridFile]
        self.RunFfmpeg(args, "stacking blocks")

        if not os.path.isfile(gridFile):
            self.FailRender("FFmpeg finished but the grid was not written: %s" % gridFile)
        self.LogInfo("Grid written: %s" % gridFile)

    def PickColumns(self, items, workers, aspect):
        # Try every column count; keep the one whose full image is closest to the target shape
        best, bestScore = 1, None
        for cols in range(1, items + 1):
            rows = (items + cols - 1) // cols
            width = cols * self.TileW + (cols - 1) * TILE_GAP
            blockH = HEADER_HEIGHT + rows * self.FullH + (rows - 1) * TILE_GAP
            height = workers * blockH + (workers - 1) * BLOCK_GAP
            score = abs(math.log((float(width) / height) / aspect))
            if bestScore is None or score < bestScore:
                best, bestScore = cols, score
        return best

    def RunFfmpeg(self, args, label):
        exitCode, timedOut = self.RunCommand([self.Ffmpeg] + args, GRID_TIMEOUT_SEC, lambda line: None, cwd=self.WorkDir)
        if timedOut:
            self.FailRender("FFmpeg timed out (%s)." % label)
        if exitCode != 0:
            self.FailRender("FFmpeg returned exit code %s (%s). Check the task log." % (exitCode, label))

    def BuildBlock(self, index, worker, rqs, results, compNames):
        tileW, tileH, fullH, font = self.TileW, self.TileH, self.FullH, self.Font
        inputs = []
        chains = []
        positions = []
        cells = []

        for slot, rq in enumerate(rqs):
            record = results.get((safe_name(worker).lower(), rq))
            comp = compNames.get(rq, "RQ%03d" % rq)
            status = record["status"] if record else "NO RESULT"
            framePath = ""
            if record and record.get("frame"):
                candidate = os.path.join(self.RunFolder, *record["frame"].split("/"))
                if os.path.isfile(candidate):
                    framePath = candidate

            detail = status
            if status == "FAIL":
                timedOut = any("timed out" in n.lower() for n in record.get("notes", []))
                detail = "FAIL: timed out" if timedOut else "FAIL: no frame"
            cells.append(status)

            # Caption text goes through files so comp names never need filter escaping
            capA = "w%03d_%03da.txt" % (index, slot)
            capB = "w%03d_%03db.txt" % (index, slot)
            with io.open(os.path.join(self.WorkDir, capA), "w", encoding="utf-8") as handle:
                handle.write(u"%s | %s" % (comp, worker))
            with io.open(os.path.join(self.WorkDir, capB), "w", encoding="utf-8") as handle:
                handle.write(detail)

            captions = (
                "drawtext=fontfile=%s:textfile=%s:expansion=none:fontcolor=white:fontsize=13:x=8:y=%d,"
                "drawtext=fontfile=%s:textfile=%s:expansion=none:fontcolor=%s:fontsize=12:x=8:y=%d"
            ) % (font, capA, tileH + 6, font, capB, STATUS_COLORS.get(status, "white"), tileH + 23)

            if framePath:
                chains.append(
                    "[%d:v]scale=%d:%d:force_original_aspect_ratio=decrease,"
                    "pad=%d:%d:(ow-iw)/2:(%d-ih)/2:color=0x2a2a2a,format=rgb24,%s[t%d]"
                    % (len(inputs), tileW, tileH, tileW, fullH, tileH, captions, slot))
                inputs.append(framePath)
            else:
                chains.append(
                    "color=c=0x2a2a2a:s=%dx%d:d=1,format=rgb24,"
                    "drawtext=fontfile=%s:text='NO FRAME':fontcolor=0xFF5555:fontsize=20:"
                    "x=(w-tw)/2:y=(%d-th)/2,%s[t%d]"
                    % (tileW, fullH, font, tileH, captions, slot))

            col = slot % self.Columns
            row = slot // self.Columns
            positions.append("%d_%d" % (col * (tileW + TILE_GAP), row * (fullH + TILE_GAP)))

        # Every block gets the same width so pass 2 can stack them
        rows = (len(rqs) + self.Columns - 1) // self.Columns
        blockW = self.Columns * tileW + (self.Columns - 1) * TILE_GAP
        blockH = rows * fullH + (rows - 1) * TILE_GAP

        headerFile = "w%03d_header.txt" % index
        version = self.WorkerVersion(worker, rqs, results)
        with io.open(os.path.join(self.WorkDir, headerFile), "w", encoding="utf-8") as handle:
            handle.write(u"%s    AE %s" % (worker, version) if version else worker)

        missing = []
        for rq in rqs:
            record = results.get((safe_name(worker).lower(), rq))
            for name in (record or {}).get("missing_effects", []):
                if name not in missing:
                    missing.append(name)
        missingText = ""
        if missing:
            missingFile = "w%03d_missing.txt" % index
            with io.open(os.path.join(self.WorkDir, missingFile), "w", encoding="utf-8") as handle:
                handle.write(u"Missing effects: " + ", ".join(missing))
            missingText = (",drawtext=fontfile=%s:textfile=%s:expansion=none:fontcolor=0xFF5555:fontsize=16:"
                           "x=w-tw-10:y=(%d-th)/2" % (font, missingFile, HEADER_HEIGHT))

        tiles = "".join("[t%d]" % i for i in range(len(rqs)))
        if len(rqs) == 1:
            chains.append("%snull[grid]" % tiles)
        else:
            chains.append("%sxstack=inputs=%d:layout=%s:fill=0x111111[grid]" % (tiles, len(rqs), "|".join(positions)))
        # pad to the full block size (last row may be short), then add the worker header bar
        chains.append(
            "[grid]pad=%d:%d:0:0:color=0x111111,pad=iw:ih+%d:0:%d:color=0x111111,"
            "drawtext=fontfile=%s:textfile=%s:expansion=none:fontcolor=white:fontsize=18:x=8:y=(%d-th)/2%s[out]"
            % (blockW, blockH, HEADER_HEIGHT, HEADER_HEIGHT, font, headerFile, HEADER_HEIGHT, missingText))

        blockFile = os.path.join(self.WorkDir, "block_%03d.png" % index)
        args = ["-hide_banner", "-y"]
        for path in inputs:
            args += ["-i", path]
        args += ["-filter_complex", ";".join(chains), "-map", "[out]", "-frames:v", "1", "-update", "1", blockFile]
        self.RunFfmpeg(args, "block for %s" % worker)
        if not os.path.isfile(blockFile):
            self.FailRender("FFmpeg did not write the block image for %s." % worker)
        return blockFile, cells

    def LoadResults(self):
        results = {}
        resultsDir = os.path.join(self.RunFolder, *JSON_DIR)
        if not os.path.isdir(resultsDir):
            return results
        for fileName in os.listdir(resultsDir):
            if not fileName.lower().endswith(".json"):
                continue
            try:
                with io.open(os.path.join(resultsDir, fileName), "r", encoding="utf-8") as handle:
                    record = json.load(handle)
                results[(safe_name(record["worker"]).lower(), int(record["rq"]))] = record
            except Exception as e:
                self.LogWarning("Skipping unreadable result %s: %s" % (fileName, e))
        return results

    def WorkerVersion(self, worker, rqs, results):
        # First AE build a worker reported; all its items run the same aerender
        for rq in rqs:
            record = results.get((safe_name(worker).lower(), rq))
            if record and record.get("ae_version"):
                return record["ae_version"]
        return ""

    def WriteSummary(self, rows, comps):
        logsDir = os.path.join(self.RunFolder, RESULTS_DIR)
        if not os.path.isdir(logsDir):
            os.makedirs(logsDir)
        width = max([len(w) for w, _ in rows] + [8]) + 2
        colW = max([len(c) for c in comps] + [9]) + 2
        lines = ["".ljust(width) + "".join(c.ljust(colW) for c in comps)]
        for worker, cells in rows:
            lines.append(worker.ljust(width) + "".join(s.ljust(colW) for s in cells))
        with io.open(os.path.join(logsDir, "_summary.txt"), "w", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
