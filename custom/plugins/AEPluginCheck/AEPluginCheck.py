#!/usr/bin/env python3
"""
AEPluginCheck - Deadline plugin for testing workers against a plugin template .aep.

Mode=Render : one task per worker. Renders every render queue item
              (aerender -rqindex 1..N, one AE launch per item), up to
              Concurrency items at once. N comes from aerender's own
              "rqindex 1num N" line; items past the end report "No render queue
              item was found" and are dropped. Each frame is moved into the run
              folder with the worker name in the filename. Report-only: a failed
              or timed-out item is recorded, never raised.
              AE version and item timeout come from the plugin configuration.
Mode=Grid   : runs after all worker jobs (dependency). Reads the result records
              and builds captioned comparison grids with FFmpeg. GridMode:
              compare (one grid, a block per worker), machine (one grid per
              worker) or effect (one grid per render queue item).
Effect versions come from the plugin files on disk: the effect's PiPL resource
(match name, name and version, as shown in AE's Effect Manager), else Windows
FileVersion / Mac CFBundleShortVersionString. With an .aepx template, each
item's effects are read from the project and matched by exact match name;
otherwise the comp is matched by name. Items= limits which queue items render.
"""

from __future__ import absolute_import
import csv
import io
from html import unescape as html_unescape
import json
import math
import os
import plistlib
import re
import shutil
import signal
import struct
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
CSV_NAME = "plugin_check_results.csv"
RESULTS_DIR = "_results"            # logs, summary and grid
GRIDS_DIR = "grids"                 # inside _results, for one-grid-per-machine/effect
JSON_DIR = ("_results", "_json")    # per-item result records
CAPTION_HEIGHT = 40
TILE_GAP = 4
HEADER_HEIGHT = 32       # worker name bar above each worker's block
BLOCK_GAP = 16           # space between worker blocks
GRID_ASPECTS = {"16:9": 16.0 / 9.0, "1:1": 1.0}
MAX_NOTES = 10
MAX_ITEMS = 500          # safety stop if aerender never reports the queue length
GRID_TIMEOUT_SEC = 600

# Plugin version scan: the AE Plug-ins folder (next to aerender) plus the shared MediaCore folder
MEDIACORE_WIN = r"C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore"
MEDIACORE_MAC = "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore"
PLUGIN_EXTS_WIN = (".aex", ".prm")
PLUGIN_EXTS_MAC = (".plugin", ".bundle")   # folders on Mac
MIN_MATCH_LEN = 4                          # shortest name allowed to match by containment

STATUS_COLORS = {"OK": "0x66DD88", "MISSING": "0xFF5555", "LICENSE": "0xFFAA33",
                 "FAIL": "0xFF5555", "NO RESULT": "0xFF5555"}

# aerender stdout, verified on AE 2026 (26.3)
RE_AE_VERSION = re.compile(r"aerender version\s+(\S+)", re.IGNORECASE)
RE_QUEUE_COUNT = re.compile(r"rqindex\s*\d+\s*num\s*(\d+)", re.IGNORECASE)
RE_NOT_FOUND = re.compile(r"No render queue item was found", re.IGNORECASE)
RE_START_COMP = re.compile(r"Starting composition\s*(.*)")
# .aepx: an effect on a layer is its match name (<tdmn>) followed by its display name (<sspc><fnam>)
RE_AEPX_EFFECT = re.compile(r'<tdmn bdata="([0-9a-fA-F]+)"/>\s*<sspc>\s*<fnam>\s*<string>(.*?)</string>', re.S)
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


def tidy_version(text):
    # "6, 1, 2, 0" / "6.1.2.0 (build 4)" -> "6.1.2"; trailing ".0" parts dropped as in Worker Preflight
    text = (text or "").strip()
    match = re.match(r"\d+(?:\s*[.,]\s*\d+)*", text)
    if not match:
        return text
    parts = [p.strip() for p in re.split(r"[.,]", match.group(0))]
    while len(parts) > 1 and parts[-1] == "0":
        parts.pop()
    return ".".join(parts)


def read_win_version_info(path):
    # Version resource strings of a Windows .aex/.prm, via version.dll
    import ctypes
    from ctypes import wintypes
    dll = ctypes.windll.version
    dll.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
    dll.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    dll.VerQueryValueW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR,
                                   ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)]

    size = dll.GetFileVersionInfoSizeW(path, None)
    if not size:
        return {}
    buf = ctypes.create_string_buffer(size)
    if not dll.GetFileVersionInfoW(path, 0, size, buf):
        return {}

    ptr = ctypes.c_void_p()
    length = wintypes.UINT()
    langs = []
    if dll.VerQueryValueW(buf, u"\\VarFileInfo\\Translation", ctypes.byref(ptr), ctypes.byref(length)) and length.value >= 4:
        words = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_ushort))
        langs = ["%04x%04x" % (words[i * 2], words[i * 2 + 1]) for i in range(length.value // 4)]
    langs += ["040904b0", "040904e4"]

    info = {}
    for key in ("FileVersion", "ProductVersion", "ProductName", "FileDescription", "CompanyName"):
        for lang in langs:
            query = u"\\StringFileInfo\\%s\\%s" % (lang, key)
            if dll.VerQueryValueW(buf, query, ctypes.byref(ptr), ctypes.byref(length)) and length.value:
                value = ctypes.wstring_at(ptr.value, length.value).rstrip(u"\x00").strip()
                if value:
                    info[key] = value
                    break
    return info


def read_mac_bundle_info(path):
    plistPath = os.path.join(path, "Contents", "Info.plist")
    if not os.path.isfile(plistPath):
        return {}
    with open(plistPath, "rb") as handle:
        return plistlib.load(handle)


def read_win_pipl(path):
    # Raw PiPL resources of a Windows .aex, loaded as data only (no plugin code runs)
    import ctypes
    from ctypes import wintypes
    k32 = ctypes.WinDLL("kernel32")
    k32.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]
    k32.LoadLibraryExW.restype = ctypes.c_void_p
    k32.FindResourceW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    k32.FindResourceW.restype = ctypes.c_void_p
    k32.SizeofResource.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    k32.SizeofResource.restype = wintypes.DWORD
    k32.LoadResource.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    k32.LoadResource.restype = ctypes.c_void_p
    k32.LockResource.argtypes = [ctypes.c_void_p]
    k32.LockResource.restype = ctypes.c_void_p
    k32.FreeLibrary.argtypes = [ctypes.c_void_p]
    EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)
    k32.EnumResourceNamesW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, EnumProc, ctypes.c_void_p]

    # LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE
    module = k32.LoadLibraryExW(path, None, 0x00000002 | 0x00000020)
    if not module:
        return []
    typeBuf = ctypes.create_unicode_buffer(u"PiPL")
    typePtr = ctypes.addressof(typeBuf)
    blobs = []

    def onName(hModule, lpType, lpName, lParam):
        # Read inside the callback: a string resource name is only valid here
        try:
            res = k32.FindResourceW(module, lpName, typePtr)
            if res:
                size = k32.SizeofResource(module, res)
                handle = k32.LoadResource(module, res)
                ptr = k32.LockResource(handle) if handle else None
                if ptr and size:
                    blobs.append(ctypes.string_at(ptr, size))
        except Exception:
            pass
        return True

    callback = EnumProc(onName)
    try:
        k32.EnumResourceNamesW(module, typePtr, callback, None)
    finally:
        k32.FreeLibrary(module)
    return blobs


def read_mac_pipl(path):
    # Raw PiPL resources of a Mac bundle: Contents/Resources/*.rsrc, else the binary's resource fork
    sources = []
    resDir = os.path.join(path, "Contents", "Resources")
    if os.path.isdir(resDir):
        sources += [os.path.join(resDir, f) for f in sorted(os.listdir(resDir)) if f.lower().endswith(".rsrc")]
    binDir = os.path.join(path, "Contents", "MacOS")
    if not sources and os.path.isdir(binDir):
        sources += [os.path.join(binDir, f, "..namedfork", "rsrc") for f in sorted(os.listdir(binDir))]
    blobs = []
    for source in sources:
        try:
            with open(source, "rb") as handle:
                data = handle.read()
        except (IOError, OSError):
            continue
        blobs += resource_fork_entries(data, b"PiPL")
    return blobs


def resource_fork_entries(data, resType):
    # Classic Mac resource file: 16-byte header, resource map, type list, reference lists
    if len(data) < 16:
        return []
    dataOff, mapOff, _, _ = struct.unpack(">IIII", data[:16])
    if mapOff + 28 > len(data):
        return []
    typeListOff = mapOff + struct.unpack(">H", data[mapOff + 24:mapOff + 26])[0]
    rawCount = struct.unpack(">H", data[typeListOff:typeListOff + 2])[0]
    entries = []
    for i in range(0 if rawCount == 0xFFFF else rawCount + 1):
        e = typeListOff + 2 + i * 8
        if data[e:e + 4] != resType:
            continue
        count, refOff = struct.unpack(">HH", data[e + 4:e + 8])
        for j in range(count + 1):
            r = typeListOff + refOff + j * 12
            offset = struct.unpack(">I", data[r + 4:r + 8])[0] & 0xFFFFFF
            start = dataOff + offset
            length = struct.unpack(">I", data[start:start + 4])[0]
            entries.append(data[start + 4:start + 4 + length])
    return entries


def parse_pipl(blob):
    """(effect name, version, match name) from one PiPL, or None. Windows PiPLs are little-endian
    (keys stored reversed, e.g. 'MIB8'), Mac PiPLs big-endian."""
    start = None
    for i in range(4, min(len(blob) - 4, 32)):
        if blob[i:i + 4] in (b"8BIM", b"MIB8"):
            start = i
            break
    if start is None:
        return None
    little = blob[start:start + 4] == b"MIB8"
    order = "<" if little else ">"
    count = struct.unpack(order + "i", blob[start - 4:start])[0]

    name, version, matchName = "", "", ""
    pos = start
    for _ in range(max(0, min(count, 256))):
        if pos + 16 > len(blob):
            break
        key = blob[pos + 4:pos + 8]
        if little:
            key = key[::-1]
        length = struct.unpack(order + "i", blob[pos + 12:pos + 16])[0]
        if length < 0:
            break
        data = blob[pos + 16:pos + 16 + length]
        if key == b"name" and data:
            name = data[1:1 + bytearray(data)[0]].decode("latin-1" if little else "mac_roman", "replace").strip()
        elif key in (b"eMNA", b"mNam") and data:
            # AE effect match name (eMNA); Pascal or C string, so drop a leading length byte
            raw = bytes(data[1:]) if bytearray(data)[0] < 0x20 else bytes(data)
            matchName = raw.split(b"\x00")[0].decode("latin-1", "replace").strip()
        elif key == b"eVER" and len(data) >= 4:
            # PF_VERSION packing; major is split into low (bits 19-21) and high (bits 26-29) parts
            v = struct.unpack(order + "I", data[:4])[0]
            major = ((v >> 19) & 0x7) | (((v >> 26) & 0xF) << 3)
            version = tidy_version("%d.%d.%d" % (major, (v >> 15) & 0xF, (v >> 11) & 0xF))
        pos += 16 + ((length + 3) & ~3)
    return (name, version, matchName) if name else None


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


def match_effects(effects, pluginFiles):
    """Plugin files for an item's effects, by exact match name. Adobe effects are skipped.
    Returns (matched entries, third-party match names with no installed file)."""
    found, unmatched = [], []
    byMatch = {}
    for entry in pluginFiles:
        if entry.get("match"):
            byMatch.setdefault(entry["match"].lower(), entry)
    for matchName, _ in effects:
        entry = byMatch.get(matchName.lower())
        if entry:
            if entry not in found:
                found.append(entry)
        elif not matchName.startswith("ADBE "):
            unmatched.append(matchName)
    return found, unmatched


def match_plugin_file(comp, pluginFiles):
    # Comp names are plugin names: exact name match first, else the closest name containing it (or contained in it)
    key = norm_name(comp)
    if not key:
        return None
    best, bestScore = None, None
    for entry in pluginFiles:
        for candidate in entry["keys"]:
            if candidate == key:
                score = 0
            elif min(len(candidate), len(key)) >= MIN_MATCH_LEN and (key in candidate or candidate in key):
                score = abs(len(candidate) - len(key))
            else:
                continue
            if bestScore is None or score < bestScore:
                best, bestScore = entry, score
    return best


def version_text(record):
    # Caption text for a tile's effect version; nothing for missing effects or old result files
    if not record or record.get("status") in ("MISSING", "NO RESULT") or "plugin_version" not in record:
        return ""
    version = record["plugin_version"]
    if not version:
        return "version ?"
    if version == "installed":
        return "version n/a"
    return "v" + version


def cell_text(record):
    if not record:
        return "NO RESULT"
    version = version_text(record)
    return "%s %s" % (record["status"], version) if version else record["status"]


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

    def StartProcess(self, args, cwd=None):
        """Start a process whose output lines arrive on the returned queue (None = finished)."""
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
        return proc, lines, thread

    def RunCommand(self, args, timeoutSec, onLine, cwd=None):
        """Run a process, stream its output to the task log, enforce a timeout.
        Returns (exitCode, timedOut)."""
        proc, lines, thread = self.StartProcess(args, cwd)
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
        concurrency = max(1, int(float(self.GetPluginInfoEntryWithDefault("Concurrency", "1"))))
        timeoutSec = int(float(self.GetConfigEntryWithDefault("ItemTimeout", "10")) * 60)

        version = self.GetConfigEntryWithDefault("AEVersion", "2026").strip()[-2:]  # "2026" -> RenderExecutable26_0
        self.Aerender = self.GetRenderExecutable("RenderExecutable%s_0" % version, "After Effects 20%s" % version)

        self.ProjectFile = self.MapPath(self.GetPluginInfoEntry("ProjectFile"))
        if not os.path.isfile(self.ProjectFile):
            self.FailRender("Template project not found on this worker: %s" % self.ProjectFile)

        path = os.path.join(self.RunFolder, *JSON_DIR)  # creates _results too
        if not os.path.isdir(path):
            os.makedirs(path)

        try:
            self.PluginFiles = self.ScanPluginFiles()
        except Exception as e:
            self.LogWarning("Plugin version scan failed, versions will show '?': %s" % e)
            self.PluginFiles = []

        # .aepx: effects per item for match-name lookup
        self.QueueInfo = {}
        if self.ProjectFile.lower().endswith(".aepx"):
            info = read_aepx_queue(self.ProjectFile)
            if info:
                self.QueueInfo = dict((i["rq"], i) for i in info)
                self.LogInfo("Read %d render queue item(s) from the .aepx." % len(info))
            else:
                self.LogWarning("Could not read the render queue from the .aepx; matching effects by comp name.")

        # Items= limits the render to these queue numbers; empty means every item
        items = []
        for part in self.GetPluginInfoEntryWithDefault("Items", "").split(","):
            if part.strip().isdigit() and int(part) not in items:
                items.append(int(part))

        # Render locally first; only the final frame touches the NAS
        self.JobTemp = self.CreateTempDirectory("AEPluginCheck")
        self.LoggedMissing = []
        self.LoggedVersion = None
        self.LogInfo("Worker: %s | Project: %s | %d item(s) at once | items: %s"
                     % (self.WorkerRaw, self.ProjectFile, concurrency, ",".join(str(i) for i in items) or "all"))

        # Without Items=, items are launched before the queue length is known; any past the end
        # report "not found" and are dropped. Results are written in render queue order.
        count = len(items) if items else None
        rqAt = (lambda index: items[index - 1]) if items else (lambda index: index)
        nextRq = 1          # index into the render order, 1-based
        nextWrite = 1
        written = 0
        stopLaunching = False
        running = {}
        finished = {}

        while True:
            while not stopLaunching and len(running) < concurrency and nextRq <= (count or MAX_ITEMS):
                running[nextRq] = self.StartItem(rqAt(nextRq))
                nextRq += 1
            if not running and nextWrite not in finished:
                break

            busy = False
            for rq in sorted(running):
                item = running[rq]
                done = False
                while True:
                    try:
                        line = item["lines"].get_nowait()
                    except queue.Empty:
                        break
                    busy = True
                    if line is None:
                        done = True
                        break
                    self.LogInfo("[RQ %d] %s" % (rqAt(rq), line))
                    item["onLine"](line)

                if not items and count is None and item["state"]["count"]:
                    count = item["state"]["count"]
                    self.LogInfo("Render queue has %d item(s)." % count)

                timedOut = False
                if not done and timeoutSec and time.time() - item["start"] > timeoutSec and item["proc"].poll() is None:
                    self.KillTree(item["proc"])
                    timedOut = True
                if done or timedOut:
                    item["thread"].join(5)
                    finished[rq] = self.FinishItem(item, item["proc"].wait(), timedOut, timeoutSec)
                    del running[rq]
                    busy = True

            if self.IsCanceled():
                for item in running.values():
                    self.KillTree(item["proc"])
                self.FailRender("Task canceled.")

            while nextWrite in finished:
                state = finished.pop(nextWrite)
                rqNumber = rqAt(nextWrite)
                if state["not_found"] and items:
                    # A selected item missing from the template is a result, not the end of the queue
                    state["notes"].insert(0, "Render queue item %d not found in the template." % rqNumber)
                    self.WriteResult(rqNumber, state)
                    written += 1
                elif state["not_found"]:
                    if nextWrite == 1:
                        state["notes"].insert(0, "No render queue items found in the template.")
                        self.WriteResult(rqNumber, state)
                    else:
                        shutil.rmtree(state["tempDir"], ignore_errors=True)
                    stopLaunching = True
                else:
                    self.WriteResult(rqNumber, state)
                    written += 1
                    # If AE never produced any output, it did not launch: stop rather than loop blindly
                    if count is None and not state["launched"]:
                        stopLaunching = True
                nextWrite += 1

            if count:
                self.SetProgress(100.0 * min(written, count) / count)
                self.SetStatusMessage("RQ %d/%d done" % (min(written, count), count))
            if not busy:
                time.sleep(0.25)

        self.SetProgress(100.0)
        self.SetStatusMessage("Done: %d item(s)" % written)
        shutil.rmtree(self.JobTemp, ignore_errors=True)

    def ScanPluginFiles(self):
        """Third-party plugin files installed for this AE, with versions and the names to match comps against."""
        isMac = SystemUtils.IsRunningOnMac()
        folders = [os.path.join(os.path.dirname(self.Aerender), "Plug-ins"),
                   MEDIACORE_MAC if isMac else MEDIACORE_WIN]
        found = []
        for folder in folders:
            if not os.path.isdir(folder):
                self.LogInfo("Plugin folder not found, skipped: %s" % folder)
                continue
            for root, dirs, files in os.walk(folder):
                if isMac:
                    bundles = sorted(d for d in dirs if d.lower().endswith(PLUGIN_EXTS_MAC))
                    dirs[:] = sorted(d for d in dirs if d not in bundles)  # never search inside a bundle
                    paths = [os.path.join(root, d) for d in bundles]
                else:
                    dirs.sort()
                    paths = [os.path.join(root, f) for f in sorted(files) if f.lower().endswith(PLUGIN_EXTS_WIN)]
                for path in paths:
                    try:
                        found += self.ReadPluginFile(path, isMac)
                    except Exception as e:
                        self.LogWarning("Could not read version of %s: %s" % (path, e))
        self.LogInfo("Plugin version scan: %d effect(s) in %d third-party plugin file(s), %d with a match name."
                     % (len(found), len(set(e["file"] for e in found)), len([e for e in found if e["match"]])))
        return found

    def ReadPluginFile(self, path, isMac):
        stem = os.path.splitext(os.path.basename(path))[0]
        if isMac:
            info = read_mac_bundle_info(path)
            if str(info.get("CFBundleIdentifier", "")).lower().startswith("com.adobe."):
                return []
            fileVersion = info.get("CFBundleShortVersionString") or info.get("CFBundleVersion") or ""
            fileNames = [stem, info.get("CFBundleName"), info.get("CFBundleDisplayName")]
        else:
            info = read_win_version_info(path)
            if "adobe" in info.get("CompanyName", "").lower():
                return []
            fileVersion = info.get("FileVersion") or info.get("ProductVersion") or ""
            fileNames = [stem, info.get("ProductName"), info.get("FileDescription")]
        fileVersion = tidy_version(str(fileVersion))

        # One entry per effect in the file's PiPL, so a comp matches the effect's own name and
        # gets the version AE registers; fall back to the file's version info without a PiPL
        effects = []
        try:
            blobs = read_mac_pipl(path) if isMac else read_win_pipl(path)
            effects = [e for e in (parse_pipl(b) for b in blobs) if e]
        except Exception as e:
            self.LogWarning("Could not read PiPL of %s: %s" % (path, e))

        def entry(names, version, matchName=""):
            keys = []
            for name in names:
                key = norm_name(str(name or ""))
                if key and key not in keys:
                    keys.append(key)
            return {"file": os.path.basename(path), "version": version or "installed", "keys": keys,
                    "match": matchName}

        if effects:
            return [entry([name] + fileNames, version or fileVersion, matchName) for name, version, matchName in effects]
        return [entry(fileNames, fileVersion)]

    def StartItem(self, rq):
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

        proc, lines, thread = self.StartProcess(args)
        return {"proc": proc, "lines": lines, "thread": thread, "onLine": onLine,
                "state": state, "start": time.time()}

    def FinishItem(self, item, exitCode, timedOut, timeoutSec):
        state = item["state"]
        state["exit_code"] = exitCode
        state["timed_out"] = timedOut
        if timedOut:
            state["notes"].insert(0, "Timed out after %g min and was killed. Possible license or plugin dialog." % (timeoutSec / 60.0))
        return state

    def WriteResult(self, rq, state):
        info = self.QueueInfo.get(rq, {})
        comp = state["comp"] or info.get("comp") or ("RQ%03d" % rq)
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

        # With an .aepx the item's own effect names are known too
        effectKeys = set(norm_name(display) for _, display in info.get("effects", []))
        effectKeys.add(norm_name(comp))

        if not relFrame:
            status = "FAIL"
        elif effectKeys & missingKeys:
            status = "MISSING"
        elif state["license"]:
            status = "LICENSE"
        else:
            status = "OK"

        # Version: exact match names from the .aepx, else the comp name
        effects = info.get("effects", [])
        if effects:
            found, unmatched = match_effects(effects, self.PluginFiles)
            plugin = None
            if found:
                versions = []
                for entry in found:
                    if entry["version"] not in versions:
                        versions.append(entry["version"])
                plugin = {"file": ", ".join(e["file"] for e in found), "version": " / ".join(versions)}
            for name in unmatched:
                notes.append("No installed plugin file has match name '%s'." % name)
        else:
            plugin = match_plugin_file(comp, self.PluginFiles)

        result = {
            "worker": self.WorkerRaw,
            "rq": rq,
            "comp": comp,
            "status": status,
            "exit_code": state.get("exit_code"),
            "frame": relFrame,
            "missing_effects": missing,
            "ae_version": state["ae_version"],
            "plugin_file": plugin["file"] if plugin else "",
            "plugin_version": plugin["version"] if plugin else "",
            "effects": [m for m, _ in effects],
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
        logLine += "%s  RQ %03d  %-28s %-7s %-14s %s\n" % (
            result["time"], rq, comp, status, version_text(result) or "-", relFrame or "(no frame)")
        if plugin:
            logLine += "        plugin file: %s\n" % plugin["file"]
        for note in notes:
            logLine += "        %s\n" % note
        with io.open(os.path.join(self.RunFolder, RESULTS_DIR, "%s.log" % self.Worker), "a", encoding="utf-8") as handle:
            handle.write(logLine)

        self.LogInfo("Result: RQ %d | %s | %s | %s | %s" % (
            rq, comp, status, ("%s %s" % (plugin["file"], plugin["version"])) if plugin else "no plugin file matched",
            relFrame or "no frame"))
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
        mode = self.GetPluginInfoEntryWithDefault("GridMode", "compare").strip().lower()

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

        self.AeVersions = dict((w, self.WorkerVersion(w, rqs, results)) for w in workers)

        # The summary is always workers x items, whatever the grid layout
        summaryRows = []
        for worker in workers:
            version = self.AeVersions[worker]
            cells = [cell_text(results.get((safe_name(worker).lower(), rq))) for rq in rqs]
            summaryRows.append(("%s (AE %s)" % (worker, version) if version else worker, cells))
        self.WriteSummary(summaryRows, [compNames.get(rq, "RQ%03d" % rq) for rq in rqs])
        self.WriteCsv(workers, rqs, results, compNames)

        gridDir = os.path.join(self.RunFolder, RESULTS_DIR)
        if mode in ("machine", "effect"):
            gridDir = os.path.join(gridDir, GRIDS_DIR)
        if not os.path.isdir(gridDir):
            os.makedirs(gridDir)

        if mode == "machine":
            self.Columns = self.PickColumns(len(rqs), 1, aspect)
            self.LogInfo("Grid: one per machine, %d items, %d columns (%s)" % (len(rqs), self.Columns, aspectName))
            for index, worker in enumerate(workers):
                self.SetStatusMessage("Grid %d/%d: %s" % (index + 1, len(workers), worker))
                block = self.BuildWorkerBlock(index, worker, rqs, results, compNames)
                self.WriteGrid([block], os.path.join(gridDir, safe_name(worker) + ".jpg"))
        elif mode == "effect":
            self.Columns = self.PickColumns(len(workers), 1, aspect)
            self.LogInfo("Grid: one per effect, %d workers, %d columns (%s)" % (len(workers), self.Columns, aspectName))
            for index, rq in enumerate(rqs):
                comp = compNames.get(rq, "RQ%03d" % rq)
                self.SetStatusMessage("Grid %d/%d: %s" % (index + 1, len(rqs), comp))
                block = self.BuildBlock(index, comp, [], [(w, rq) for w in workers], results, compNames, True)
                self.WriteGrid([block], os.path.join(gridDir, "%03d_%s.jpg" % (rq, safe_name(comp))))
        else:
            self.Columns = self.PickColumns(len(rqs), len(workers), aspect)
            self.LogInfo("Grid: %d workers x %d items, %d columns per block (%s)"
                         % (len(workers), len(rqs), self.Columns, aspectName))
            blocks = []
            for index, worker in enumerate(workers):
                self.SetStatusMessage("Grid block %d/%d: %s" % (index + 1, len(workers), worker))
                blocks.append(self.BuildWorkerBlock(index, worker, rqs, results, compNames))
            self.WriteGrid(blocks, os.path.join(gridDir, GRID_NAME))

    def WriteGrid(self, blocks, gridFile):
        # Stack the blocks vertically into the final jpg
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
        self.RunFfmpeg(args, "writing %s" % os.path.basename(gridFile))

        if not os.path.isfile(gridFile):
            self.FailRender("FFmpeg finished but the grid was not written: %s" % gridFile)
        self.LogInfo("Grid written: %s" % gridFile)

    def PickColumns(self, items, blocks, aspect):
        # Try every column count; keep the one whose full image is closest to the target shape
        best, bestScore = 1, None
        for cols in range(1, items + 1):
            rows = (items + cols - 1) // cols
            width = cols * self.TileW + (cols - 1) * TILE_GAP
            blockH = HEADER_HEIGHT + rows * self.FullH + (rows - 1) * TILE_GAP
            height = blocks * blockH + (blocks - 1) * BLOCK_GAP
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

    def BuildWorkerBlock(self, index, worker, rqs, results, compNames):
        # One worker's items, with AE version and missing effects in the header
        version = self.AeVersions.get(worker, "")
        header = u"%s    AE %s" % (worker, version) if version else worker
        missing = []
        for rq in rqs:
            record = results.get((safe_name(worker).lower(), rq))
            for name in (record or {}).get("missing_effects", []):
                if name not in missing:
                    missing.append(name)
        return self.BuildBlock(index, header, missing, [(worker, rq) for rq in rqs], results, compNames, False)

    def BuildBlock(self, index, header, missing, tiles, results, compNames, byEffect):
        """One header bar plus a wrapped grid of (worker, rq) tiles. byEffect: tiles are workers for one comp."""
        tileW, tileH, fullH, font = self.TileW, self.TileH, self.FullH, self.Font
        inputs = []
        chains = []
        positions = []

        for slot, (worker, rq) in enumerate(tiles):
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
            version = version_text(record)
            if version:
                detail += "    " + version

            # The comp is in the header of a per-effect grid, so its tiles show the worker's AE build instead
            if byEffect:
                aeVersion = self.AeVersions.get(worker, "")
                captionA = u"%s | AE %s" % (worker, aeVersion) if aeVersion else worker
            else:
                captionA = u"%s | %s" % (comp, worker)

            # Caption text goes through files so comp names never need filter escaping
            capA = "b%03d_%03da.txt" % (index, slot)
            capB = "b%03d_%03db.txt" % (index, slot)
            with io.open(os.path.join(self.WorkDir, capA), "w", encoding="utf-8") as handle:
                handle.write(captionA)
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

        # Every block gets the same width so WriteGrid can stack them
        rows = (len(tiles) + self.Columns - 1) // self.Columns
        blockW = self.Columns * tileW + (self.Columns - 1) * TILE_GAP
        blockH = rows * fullH + (rows - 1) * TILE_GAP

        headerFile = "b%03d_header.txt" % index
        with io.open(os.path.join(self.WorkDir, headerFile), "w", encoding="utf-8") as handle:
            handle.write(header)

        missingText = ""
        if missing:
            missingFile = "b%03d_missing.txt" % index
            with io.open(os.path.join(self.WorkDir, missingFile), "w", encoding="utf-8") as handle:
                handle.write(u"Missing effects: " + ", ".join(missing))
            missingText = (",drawtext=fontfile=%s:textfile=%s:expansion=none:fontcolor=0xFF5555:fontsize=16:"
                           "x=w-tw-10:y=(%d-th)/2" % (font, missingFile, HEADER_HEIGHT))

        tileLabels = "".join("[t%d]" % i for i in range(len(tiles)))
        if len(tiles) == 1:
            chains.append("%snull[grid]" % tileLabels)
        else:
            chains.append("%sxstack=inputs=%d:layout=%s:fill=0x111111[grid]" % (tileLabels, len(tiles), "|".join(positions)))
        # pad to the full block size (last row may be short), then add the header bar
        chains.append(
            "[grid]pad=%d:%d:0:0:color=0x111111,pad=iw:ih+%d:0:%d:color=0x111111,"
            "drawtext=fontfile=%s:textfile=%s:expansion=none:fontcolor=white:fontsize=18:x=8:y=(%d-th)/2%s[out]"
            % (blockW, blockH, HEADER_HEIGHT, HEADER_HEIGHT, font, headerFile, HEADER_HEIGHT, missingText))

        blockFile = os.path.join(self.WorkDir, "block_%03d.png" % index)
        args = ["-hide_banner", "-y"]
        for path in inputs:
            args += ["-i", path]
        args += ["-filter_complex", ";".join(chains), "-map", "[out]", "-frames:v", "1", "-update", "1", blockFile]
        self.RunFfmpeg(args, "block %d" % (index + 1))
        if not os.path.isfile(blockFile):
            self.FailRender("FFmpeg did not write block image %d." % (index + 1))
        return blockFile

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

    def WriteCsv(self, workers, rqs, results, compNames):
        # One row per worker, one column per render queue item; written before the grids so an FFmpeg failure can't lose it
        path = os.path.join(self.RunFolder, RESULTS_DIR, CSV_NAME)
        if not os.path.isdir(os.path.dirname(path)):
            os.makedirs(os.path.dirname(path))
        header = ["Worker", "After Effects"] + [compNames.get(rq, "RQ%03d" % rq) for rq in rqs] + ["Missing effects"]
        # utf-8-sig so Excel reads non-ASCII names correctly
        with io.open(path, "w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(header)
            for worker in workers:
                records = [results.get((safe_name(worker).lower(), rq)) for rq in rqs]
                missing = []
                for record in records:
                    for name in (record or {}).get("missing_effects", []):
                        if name not in missing:
                            missing.append(name)
                writer.writerow([worker, self.AeVersions.get(worker, "")] + [cell_text(r) for r in records]
                                + ["; ".join(missing)])
        self.LogInfo("Results CSV written: %s" % path)

    def WriteSummary(self, rows, comps):
        logsDir = os.path.join(self.RunFolder, RESULTS_DIR)
        if not os.path.isdir(logsDir):
            os.makedirs(logsDir)
        width = max([len(w) for w, _ in rows] + [8]) + 2
        colW = max([len(c) for c in comps] + [len(s) for _, cells in rows for s in cells] + [9]) + 2
        lines = ["".ljust(width) + "".join(c.ljust(colW) for c in comps)]
        for worker, cells in rows:
            lines.append(worker.ljust(width) + "".join(s.ljust(colW) for s in cells))
        with io.open(os.path.join(logsDir, "_summary.txt"), "w", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
