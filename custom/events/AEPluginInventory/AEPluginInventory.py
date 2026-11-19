"""
AEPluginInventory.py - Deadline event plugin (worker side), self-contained
Install: <repo>/custom/events/AEPluginInventory/AEPluginInventory.py (+ AEPluginInventory.param)

Each Worker publishes its third-party AE / MediaCore / OFX plugin inventory (plus J:/Z:/R: drive
status) to
<repo>/custom/AEPluginInventory/manifests/<Worker>.json, which the
ScanForPluginDifferences Monitor script reads and compares instantly.
  - Worker started               : always rescans
  - Worker idle / starting a job : rescans only if the inventory is older than RescanMinutes
  - Only Workers in the pools listed in the "Pools" config entry (default "ae"; blank = all Workers)
Scanner code is identical to the copy embedded in ScanForPluginDifferences.py (keep in sync).
Deadline 10.1 (Python 3). Windows + macOS.
"""
from __future__ import absolute_import, unicode_literals

import glob
import json
import os
import platform
import re
import struct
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
            # can't throttle -> don't scan at all rather than risk scanning every poll (logged: was silent)
            self.LogWarning("AEPluginInventory: skipped - cannot write throttle stamp %s\n%s"
                            % (stamp, traceback.format_exc()))
            return
        # Pool filter: membership read live each time, so a Worker added to the pool scans at its next window
        wanted = [p.strip().lower() for p in self.GetConfigEntryWithDefault("Pools", "ae").split(",") if p.strip()]
        if wanted:
            try:
                pools = [("%s" % p).lower() for p in (RepositoryUtils.GetSlaveSettings(slaveName, True).SlavePools or [])]
            except Exception:
                self.LogWarning("AEPluginInventory: skipped - pool lookup failed\n" + traceback.format_exc())
                return
            if not [p for p in pools if p in wanted]:
                return
        try:
            path = manifest_path(RepositoryUtils.GetRootDirectory("custom"), slaveName)
            t0 = time.time()
            data = scan()
            data["worker"] = slaveName
            write_manifest(path, data)
            self.LogInfo("AEPluginInventory: %d third-party plugins published for %s in %.2fs -> %s"
                         % (len(data["plugins"]), slaveName, time.time() - t0, path))
            self.LogInfo("AEPluginInventory: drives " + ", ".join(
                ["%s %s" % (d["drive"], d["status"]) for d in data.get("drives", [])]))
        except Exception:
            self.LogWarning("AEPluginInventory: publish failed\n" + traceback.format_exc())


# -- Inventory core (identical to the copy in ScanForPluginDifferences.py) ---
SCHEMA = 2                                                    # 2: plugins carry "pipl"
MANIFEST_PARTS = ("AEPluginInventory", "manifests")          # under <repo>/custom
SKIP_AE_DIRS = ("effects", "extensions", "format", "keyframe")  # Adobe's own AE plug-in folders
PRUNE_EXTS = (".framework", ".app", ".bundle", ".plugin", ".ofx.bundle")

MAC_AE_GLOB = "/Applications/Adobe After Effects *"
MAC_MEDIACORE = "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore"
MAC_OFX = "/Library/OFX/Plugins"
WIN_AE_GLOB = r"C:\Program Files\Adobe\Adobe After Effects *"
WIN_MEDIACORE = r"C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore"
WIN_OFX = r"C:\Program Files\Common Files\OFX\Plugins"

# Shared drives each machine reports: (drive, share, Windows path, Mac mount point).
# Checked from the scanning process, so a Worker reports what its renders can actually see.
DRIVES = (("J:", "01_Jobs", "J:\\", "/Volumes/01_Jobs"),
          ("Z:", "BGSTR-ENCRYPT", "Z:\\", "/Volumes/BGSTR-ENCRYPT"),
          ("R:", "02_Assets", "R:\\", "/Volumes/02_Assets"))
DRIVE_TIMEOUT = 5          # seconds; a dead SMB mount can block a stat for minutes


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


# -- PiPL (AE's own plug-in properties: what Effect Manager shows) ----------
PIPL_STRINGS = {"name": "name", "catg": "category", "eMNA": "match", "eURL": "url"}


def parse_pipl(data, big_endian):
    """One PiPL resource -> {name, category, match, url, kind, version, build, stage} (keys present
    only when the plug-in declares them). Windows: little-endian, 4-char codes reversed, 10-byte
    header. Mac: big-endian, 8-byte header."""
    b = bytearray(data)
    e = ">" if big_endian else "<"
    o = 8 if big_endian else 10
    out = {}
    try:
        count = struct.unpack(str(e + "i"), bytes(b[o - 4:o]))[0]
        for _ in range(count):
            code = bytes(b[o + 4:o + 8]).decode("latin-1")
            if not big_endian:
                code = code[::-1]
            length = struct.unpack(str(e + "i"), bytes(b[o + 12:o + 16]))[0]
            val = b[o + 16:o + 16 + length]
            o += 16 + ((length + 3) & ~3)
            if code in PIPL_STRINGS and val:
                text = bytes(val[1:1 + val[0]]).decode("mac_roman" if big_endian else "cp1252", "replace")
                out[PIPL_STRINGS[code]] = text.strip()
            elif code == "kind" and len(val) == 4:
                k = bytes(val).decode("latin-1")
                out["kind"] = k if big_endian else k[::-1]
            elif code == "eVER" and len(val) == 4:
                x = struct.unpack(str(e + "I"), bytes(val))[0]
                major = ((x >> 19) & 7) | (((x >> 26) & 15) << 3)   # high bits: versions above 7
                out["version"] = "%d.%d.%d" % (major, (x >> 15) & 15, (x >> 11) & 15)
                out["build"], out["stage"] = x & 0x1FF, (x >> 9) & 3
    except Exception:
        pass
    return out


def rsrc_pipls(data):
    """Mac resource file / resource fork bytes -> [PiPL bytes]."""
    out = []
    try:
        doff, moff = struct.unpack(str(">II"), bytes(data[:8]))
        m = data[moff:]
        tlist = struct.unpack(str(">H"), bytes(m[24:26]))[0]
        ntypes = struct.unpack(str(">H"), bytes(m[tlist:tlist + 2]))[0] + 1
        for i in range(ntypes):
            t = tlist + 2 + i * 8
            rtype = bytes(m[t:t + 4])
            count, ref = struct.unpack(str(">HH"), bytes(m[t + 4:t + 8]))
            if rtype != b"PiPL":
                continue
            for j in range(count + 1):
                r = tlist + ref + j * 12
                off = doff + (struct.unpack(str(">I"), bytes(m[r + 4:r + 8]))[0] & 0xFFFFFF)
                size = struct.unpack(str(">I"), bytes(data[off:off + 4]))[0]
                out.append(data[off + 4:off + 4 + size])
    except Exception:
        pass
    return out


def pe_pipls(path):
    """Windows .aex -> [PiPL bytes], read from the PE resource table (plug-in is never loaded)."""
    out = []
    try:
        with open(path, "rb") as fh:
            def rd(off, n):
                fh.seek(off)
                return fh.read(n)

            def u(fmt, off, n):
                return struct.unpack(str(fmt), rd(off, n))

            if rd(0, 2) != b"MZ":
                return out
            pe = u("<I", 0x3C, 4)[0]
            if rd(pe, 4) != b"PE\0\0":
                return out
            nsec, optsize = u("<H", pe + 6, 2)[0], u("<H", pe + 20, 2)[0]
            opt = pe + 24
            rsrc_rva = u("<I", opt + (112 if u("<H", opt, 2)[0] == 0x20B else 96) + 16, 4)[0]
            sections = []
            for i in range(nsec):
                vsize, va, rawsize, rawptr = u("<IIII", opt + optsize + i * 40 + 8, 16)
                sections.append((va, max(vsize, rawsize), rawptr))

            def to_off(rva):
                for va, size, raw in sections:
                    if va <= rva < va + size:
                        return rva - va + raw
                return None

            base = to_off(rsrc_rva) if rsrc_rva else None
            if base is None:
                return out

            def entries(off):
                named, ids = u("<HH", base + off + 12, 4)
                return [u("<II", base + off + 16 + i * 8, 8) for i in range(named + ids)]

            def leaves(off, depth):
                for _, sub in entries(off):
                    if sub & 0x80000000:
                        if depth < 3:
                            for leaf in leaves(sub & 0x7FFFFFFF, depth + 1):
                                yield leaf
                    else:
                        yield u("<II", base + sub, 8)    # data entry: RVA, size

            for name, sub in entries(0):              # level 1: resource types
                if not (name & 0x80000000 and sub & 0x80000000):
                    continue                          # PiPL is a named type
                n = name & 0x7FFFFFFF
                if rd(base + n + 2, u("<H", base + n, 2)[0] * 2).decode("utf-16-le").upper() != "PIPL":
                    continue
                for rva, size in leaves(sub & 0x7FFFFFFF, 2):
                    off = to_off(rva)
                    if off is not None and 0 < size < 1048576:
                        out.append(rd(off, size))
    except Exception:
        pass
    return out


def pipl_info(path, is_mac):
    """Plug-in file / bundle -> [parsed PiPL] (one per effect it declares; [] if none)."""
    if is_mac:
        blobs = []
        for r in sorted(glob.glob(os.path.join(path, "Contents", "Resources", "*.rsrc"))):
            try:
                with open(r, "rb") as fh:
                    blobs += rsrc_pipls(fh.read())
            except Exception:
                pass
        if not blobs:                                  # older plug-ins: the executable's resource fork
            for exe in glob.glob(os.path.join(path, "Contents", "MacOS", "*")):
                try:
                    with open(os.path.join(exe, "..namedfork", "rsrc"), "rb") as fh:
                        blobs += rsrc_pipls(fh.read())
                except Exception:
                    pass
    else:
        blobs = pe_pipls(path)
    parsed = [parse_pipl(d, is_mac) for d in blobs]
    return [p for p in parsed if p.get("name")]


def add(out, group, name, path, version, vendor, pipl=None):
    # No vendor check: Adobe is excluded by folder (SKIP_AE_DIRS). SDK-template plugins
    # (e.g. ftUVPassPro) ship with a com.adobe bundle id and would be dropped.
    entry = {"group": group, "name": name, "key": norm_key(name),
             "version": version, "vendor": vendor, "path": path}
    if pipl:
        entry["pipl"] = pipl
    out.append(entry)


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
                add(out, group, os.path.splitext(d)[0], full, version, vendor, pipl_info(full, True))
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
                add(out, group, os.path.splitext(f)[0], full, version, company, pipl_info(full, False))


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


def probe_drive(path, is_mac, res):
    try:
        if not os.path.isdir(path) or (is_mac and not os.path.ismount(path)):
            # Mac: share mounted under a suffixed name (01_Jobs-1) -> path mapping misses it
            alt = [p for p in glob.glob(path + "-*") if os.path.ismount(p)] if is_mac else []
            res.update({"status": "wrong mount" if alt else "not mounted",   # one update: no torn reads
                        "detail": ("Mounted as " + alt[0]) if alt else "Not mounted"})
            return
        os.listdir(path)                      # mounted but unreadable (credentials) fails here
        res.update({"status": "connected", "detail": "Connected"})
    except Exception as e:
        res.update({"status": "no access", "detail": "No access: %s" % e})


def check_drives(is_mac):
    """[{drive, share, path, status, detail}]; status: connected / not mounted / wrong mount /
    no access / no response. Probes run in parallel threads so a hung mount can't stall the scan."""
    import threading
    out, threads = [], []
    for drive, share, win_path, mac_path in DRIVES:
        res = {"drive": drive, "share": share, "path": mac_path if is_mac else win_path,
               "status": "no response", "detail": "No response within %ds" % DRIVE_TIMEOUT}
        t = threading.Thread(target=probe_drive, args=(res["path"], is_mac, res))
        t.daemon = True                       # an abandoned probe never blocks Worker exit
        t.start()
        out.append(res)
        threads.append(t)
    end = time.time() + DRIVE_TIMEOUT
    for t in threads:
        t.join(max(end - time.time(), 0))
    return [dict(r) for r in out]             # snapshot: a late probe can't change what's written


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
            "scanned": time.time(), "ae_versions": ae_versions, "ae_builds": ae_builds, "plugins": plugins,
            "drives": check_drives(is_mac)}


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
