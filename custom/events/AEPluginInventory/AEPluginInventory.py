"""
AEPluginInventory.py - Deadline event plugin (worker side), self-contained
Install: <repo>/custom/events/AEPluginInventory/AEPluginInventory.py (+ AEPluginInventory.param)

Each Worker publishes its third-party AE / MediaCore / OFX plugin inventory to
<repo>/custom/AEPluginInventory/manifests/<Worker>.json, which the
ScanForPluginDifferences Monitor script reads and compares instantly.
  - Worker started               : always rescans
  - Worker idle / starting a job : rescans only if the inventory is older than RescanMinutes
Scanner code is identical to the copy embedded in ScanForPluginDifferences.py (keep in sync).
Deadline 10.1 (Python 3). Windows + macOS.
"""
from __future__ import absolute_import, unicode_literals

import glob
import json
import os
import platform
import re
import sys
import tempfile
import time
import traceback

from Deadline.Events import DeadlineEventListener
from Deadline.Scripting import RepositoryUtils


def GetDeadlineEventListener():
    return AEPluginInventoryListener()


def CleanupDeadlineEventListener(eventListener):
    eventListener.Cleanup()


class AEPluginInventoryListener(DeadlineEventListener):
    def __init__(self):
        self.OnSlaveStartedCallback += self.OnSlaveStarted
        self.OnSlaveIdleCallback += self.OnSlaveIdle
        self.OnSlaveStartingJobCallback += self.OnSlaveStartingJob

    def Cleanup(self):
        del self.OnSlaveStartedCallback
        del self.OnSlaveIdleCallback
        del self.OnSlaveStartingJobCallback

    def OnSlaveStarted(self, slaveName):
        self.Publish(slaveName, True)

    def OnSlaveIdle(self, slaveName):
        self.Publish(slaveName, False)

    def OnSlaveStartingJob(self, slaveName, job):
        self.Publish(slaveName, False)

    def Publish(self, slaveName, force):
        # Throttle on a LOCAL stamp, touched before scanning, so success or failure both wait
        # RescanMinutes. OnSlaveIdle fires on every idle poll (~3 s) - this keeps that to one stat.
        stamp = os.path.join(tempfile.gettempdir(),
                             "AEPluginInventory_%s.stamp" % re.sub(r"[^A-Za-z0-9._-]", "_", slaveName))
        try:
            if not force:
                max_age = self.GetIntegerConfigEntryWithDefault("RescanMinutes", 30) * 60
                if os.path.exists(stamp) and time.time() - os.path.getmtime(stamp) < max_age:
                    return
            open(stamp, "a").close()
            os.utime(stamp, None)
        except Exception:
            return  # can't throttle -> don't scan at all rather than risk scanning every poll
        try:
            path = manifest_path(RepositoryUtils.GetRootDirectory("custom"), slaveName)
            t0 = time.time()
            data = scan()
            data["worker"] = slaveName
            write_manifest(path, data)
            self.LogInfo("AEPluginInventory: %d third-party plugins published for %s in %.2fs -> %s"
                         % (len(data["plugins"]), slaveName, time.time() - t0, path))
        except Exception:
            self.LogWarning("AEPluginInventory: publish failed\n" + traceback.format_exc())


# -- Inventory core (identical to the copy in ScanForPluginDifferences.py) ---
SCHEMA = 1
MANIFEST_PARTS = ("AEPluginInventory", "manifests")          # under <repo>/custom
SKIP_AE_DIRS = ("effects", "extensions", "format", "keyframe")  # Adobe's own AE plug-in folders
PRUNE_EXTS = (".framework", ".app", ".bundle", ".plugin", ".ofx.bundle")

MAC_AE_GLOB = "/Applications/Adobe After Effects *"
MAC_MEDIACORE = "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore"
MAC_OFX = "/Library/OFX/Plugins"
WIN_AE_GLOB = r"C:\Program Files\Adobe\Adobe After Effects *"
WIN_MEDIACORE = r"C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore"
WIN_OFX = r"C:\Program Files\Common Files\OFX\Plugins"


# -- Helpers -----------------------------------------------------------------
def norm_key(name):
    """Match key across Mac/Windows: lowercase alphanumerics only."""
    return re.sub(r"[^a-z0-9]", "", name.lower())


def norm_version(v):
    nums = [int(x) for x in re.findall(r"\d+", v or "")]
    while len(nums) > 1 and nums[-1] == 0:   # 6.4.1.0 == 6.4.1
        nums.pop()
    return tuple(nums)


def is_adobe(vendor):
    v = (vendor or "").lower()
    return v.startswith("com.adobe") or "adobe" in v


def plist_info(bundle):
    """macOS-style bundle -> (version, vendor). Vendor is the bundle id."""
    import plistlib
    try:
        with open(os.path.join(bundle, "Contents", "Info.plist"), "rb") as fh:
            # plistlib.load is Py3; Py2 readPlist reads XML plists only (binary -> no version)
            d = plistlib.load(fh) if hasattr(plistlib, "load") else plistlib.readPlist(fh)
    except Exception:
        return "", ""
    ver = d.get("CFBundleShortVersionString") or d.get("CFBundleVersion") or ""
    return ("%s" % ver).strip(), ("%s" % (d.get("CFBundleIdentifier") or "")).strip()


def pe_info(path):
    """Windows PE version resource -> (version, company). Empty strings if unavailable."""
    try:
        import ctypes
        from ctypes import wintypes
        ver = ctypes.WinDLL("version")
        ver.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
        ver.GetFileVersionInfoSizeW.restype = wintypes.DWORD
        ver.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
        ver.GetFileVersionInfoW.restype = wintypes.BOOL
        ver.VerQueryValueW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR,
                                       ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)]
        ver.VerQueryValueW.restype = wintypes.BOOL

        size = ver.GetFileVersionInfoSizeW(path, None)
        if not size:
            return "", ""
        buf = ctypes.create_string_buffer(size)
        if not ver.GetFileVersionInfoW(path, 0, size, buf):
            return "", ""

        def query(sub):
            ptr, ln = ctypes.c_void_p(), wintypes.UINT()
            if ver.VerQueryValueW(buf, sub, ctypes.byref(ptr), ctypes.byref(ln)) and ln.value and ptr.value:
                return ptr, ln.value
            return None, 0

        version, company = "", ""
        ptr, ln = query("\\VarFileInfo\\Translation")
        if ptr:
            words = ctypes.cast(ptr, ctypes.POINTER(wintypes.WORD))
            block = "\\StringFileInfo\\%04x%04x\\" % (words[0], words[1])
            sp, _ = query(block + "ProductVersion")
            if sp:
                version = ctypes.wstring_at(sp).strip()
            sp, _ = query(block + "CompanyName")
            if sp:
                company = ctypes.wstring_at(sp).strip()
        if not version:
            ptr, ln = query("\\")
            if ptr:
                d = ctypes.cast(ptr, ctypes.POINTER(wintypes.DWORD))
                ms, ls = d[2], d[3]   # VS_FIXEDFILEINFO.dwFileVersionMS / LS
                version = "%d.%d.%d.%d" % (ms >> 16, ms & 0xFFFF, ls >> 16, ls & 0xFFFF)
        return version, company
    except Exception:
        return "", ""


def add(out, group, name, path, version, vendor):
    # No vendor check: Adobe is excluded by folder (SKIP_AE_DIRS). SDK-template plugins
    # (e.g. ftUVPassPro) ship with a com.adobe bundle id and would be dropped.
    out.append({"group": group, "name": name, "key": norm_key(name),
                "version": version, "vendor": vendor, "path": path})


# -- Scanners ----------------------------------------------------------------
def walk_mac(root, group, exts, skip_adobe_dirs, out):
    if not os.path.isdir(root):
        return
    for dirpath, dirnames, _ in os.walk(root):
        if skip_adobe_dirs and os.path.normpath(dirpath) == os.path.normpath(root):
            dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_AE_DIRS
                           and not d.lower().startswith("(adobe")]  # e.g. (AdobePSL)
        keep = []
        for d in dirnames:
            full = os.path.join(dirpath, d)
            if d.lower().endswith(exts):
                version, vendor = plist_info(full)
                add(out, group, os.path.splitext(d)[0], full, version, vendor)
            elif not d.lower().endswith(PRUNE_EXTS):
                keep.append(d)
        dirnames[:] = keep


def walk_win(root, group, skip_adobe_dirs, out):
    if not os.path.isdir(root):
        return
    for dirpath, dirnames, filenames in os.walk(root):
        if skip_adobe_dirs and os.path.normpath(dirpath) == os.path.normpath(root):
            dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_AE_DIRS
                           and not d.lower().startswith("(adobe")]  # e.g. (AdobePSL)
        for f in filenames:
            if f.lower().endswith(".aex"):
                full = os.path.join(dirpath, f)
                version, company = pe_info(full)
                add(out, group, os.path.splitext(f)[0], full, version, company)


def scan_ofx(root, is_mac, out):
    if not os.path.isdir(root):
        return
    for name in sorted(os.listdir(root)):
        if not name.lower().endswith(".ofx.bundle"):
            continue
        full = os.path.join(root, name)
        version, vendor = plist_info(full)
        if not version and not is_mac:
            for bin_path in glob.glob(os.path.join(full, "Contents", "Win64", "*.ofx")):
                version, company = pe_info(bin_path)
                vendor = vendor or company
                if version:
                    break
        add(out, "OFX", name[:-len(".ofx.bundle")], full, version, vendor)


def ae_app_version(ae_dir, is_mac):
    """Installed AE version as the app reports it (Info.plist / AfterFX.exe version resource)."""
    if is_mac:
        for app in glob.glob(os.path.join(ae_dir, "Adobe After Effects*.app")):
            v = plist_info(app)[0]
            if v:
                return v
        return ""
    return pe_info(os.path.join(ae_dir, "Support Files", "AfterFX.exe"))[0]


def scan():
    """Third-party plugin inventory of THIS machine."""
    is_mac = sys.platform == "darwin"
    plugins, ae_versions, ae_builds = [], [], {}
    ae_dirs = sorted(glob.glob(MAC_AE_GLOB if is_mac else WIN_AE_GLOB))
    for d in ae_dirs:
        root = os.path.join(d, "Plug-ins") if is_mac else os.path.join(d, "Support Files", "Plug-ins")
        if not os.path.isdir(root):
            continue
        ver = os.path.basename(d)[len("Adobe After Effects "):]
        ae_versions.append(ver)
        ae_builds[ver] = ae_app_version(d, is_mac)
        if is_mac:
            walk_mac(root, "AE " + ver, (".plugin",), True, plugins)
        else:
            walk_win(root, "AE " + ver, True, plugins)
    if is_mac:
        walk_mac(MAC_MEDIACORE, "MediaCore", (".plugin", ".bundle"), False, plugins)
    else:
        walk_win(WIN_MEDIACORE, "MediaCore", False, plugins)
    scan_ofx(MAC_OFX if is_mac else WIN_OFX, is_mac, plugins)

    return {"schema": SCHEMA, "host": platform.node(),
            "os": ("macOS " + platform.mac_ver()[0]) if is_mac else ("Windows " + platform.version()),
            "scanned": time.time(), "ae_versions": ae_versions, "ae_builds": ae_builds, "plugins": plugins}


# -- Manifest I/O ------------------------------------------------------------
def manifest_path(custom_root, worker_name):
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", worker_name)
    return os.path.join(custom_root, MANIFEST_PARTS[0], MANIFEST_PARTS[1], safe + ".json")


def read_manifest(path):
    try:
        with open(path, "rb") as fh:          # bytes + decode: same on Python 2 and 3
            return json.loads(fh.read().decode("utf-8"))
    except Exception:
        return None


def write_manifest(path, data):
    folder = os.path.dirname(path)
    if not os.path.isdir(folder):
        os.makedirs(folder)
    tmp = path + ".tmp"
    with open(tmp, "wb") as fh:               # ensure_ascii output -> plain bytes on Python 2 and 3
        fh.write(json.dumps(data, indent=1).encode("utf-8"))
    try:
        os.replace(tmp, path)                 # atomic: readers never see a half-written file
    except AttributeError:                    # Python 2 has no os.replace
        if os.path.exists(path):
            os.remove(path)
        os.rename(tmp, path)


# -- Compare -----------------------------------------------------------------
def effective_sets(data):
    """{scope: {key: entry}}; an AE version loads its own Plug-ins folder + MediaCore."""
    by_group = {}
    for p in data.get("plugins", []):
        by_group.setdefault(p["group"], {}).setdefault(p["key"], p)
    scopes = {}
    for v in data.get("ae_versions", []):
        merged = dict(by_group.get("MediaCore", {}))
        merged.update(by_group.get("AE " + v, {}))
        scopes["AE " + v] = merged
    scopes["OFX"] = by_group.get("OFX", {})
    return scopes


def compare(local, remote):
    """Returns (notes, rows). rows: (status, scope, name, local_ver, remote_ver, vendor)
    status: MISSING (you have, worker doesn't) / VERSION / EXTRA (worker has, you don't)."""
    notes, rows = [], []
    mine, theirs = effective_sets(local), effective_sets(remote)
    for scope in sorted(mine):
        if scope.startswith("AE ") and scope not in theirs:
            notes.append("%s is not installed on the worker" % scope.replace("AE ", "After Effects "))
            continue
        a, b = mine[scope], theirs.get(scope, {})
        for k in sorted(set(a) | set(b), key=lambda x: (a.get(x) or b.get(x))["name"].lower()):
            pa, pb = a.get(k), b.get(k)
            if pa and not pb:
                rows.append(("MISSING", scope, pa["name"], pa["version"], "", pa["vendor"]))
            elif pb and not pa:
                rows.append(("EXTRA", scope, pb["name"], "", pb["version"], pb["vendor"]))
            elif pa["version"] and pb["version"] and norm_version(pa["version"]) != norm_version(pb["version"]):
                rows.append(("VERSION", scope, pa["name"], pa["version"], pb["version"], pa["vendor"] or pb["vendor"]))
    return notes, rows
