"""
PluginInventory.py - Deadline Monitor script (farm-wide third-party AE plugin inventory)
Install: <repo>/custom/scripts/General/PluginInventory.py   (main menu: Scripts > Plugin Inventory)
Shim:    <repo>/custom/scripts/Slaves/PluginInventory.py    (worker right-click; pre-ticks selection)
Needs:   <repo>/custom/events/AEPluginInventory/AEPluginInventory.py (+ .param), enabled

Reads every inventory the AEPluginInventory event has published and shows the whole farm in
one searchable grid: one row per plugin, one column per machine. Optional "This machine"
column (live scan of the Monitor machine). AE 2026 and newer plus OFX. Opens on the AE pool;
a pool dropdown and machine checkboxes pick the columns. The Machines filter (Installed /
Missing / Older version) is evaluated against the plugins currently matching the search.
Green = installed at the newest version shown, amber = older version, red = missing,
grey = no AE 2026+ on that machine. Drives view: J:/Z:/R: as each Worker process sees them.
Nothing is submitted; workers are never touched.
Qt table via whichever binding the Monitor provides; plain-text fallback if none loads.
Deadline 10.1 (Python 3).
"""
from __future__ import absolute_import

import csv
import glob
import importlib
import json
import math
import os
import platform
import re
import struct
import sys
import time
import traceback

from Deadline.Scripting import MonitorUtils, RepositoryUtils
from DeadlineUI.Controls.Scripting.DeadlineScriptDialog import DeadlineScriptDialog

MIN_AE_VERSION = 2026      # only AE versions at or above this are offered
DEFAULT_POOL = ""          # pool selected on open; blank = first pool named like "ae" (e.g. "ae", "ae_render")
ERROR_LOG = os.path.join(os.path.expanduser("~"), "PluginInventory_error.log")
FILTER_MODES = ["All", "Installed", "Missing", "Older version"]
ALL_POOLS = "All pools"
FIXED_COLS = 2             # Plugin, Category - machine columns start after these
VIEWS = ["Plugins", "AE versions", "Drives"]
COLORS = {"ok": (52, 92, 62), "old": (122, 96, 46), "missing": (118, 56, 56), "na": (62, 62, 62)}
# Display-only Vendor cleanup: install folder / embedded vendor -> label (case-insensitive).
# config.json "vendor_map" ({"Folder / Path": "Label"}) adds to or overrides these for everyone.
VENDOR_MAP = {
    "BorisFX / Continuum": "BorisFX Continuum",
    "BorisFX / MochaPro2025.5": "BorisFX MochaPro",
    "BorisFX / Sapphire Plug-ins / Sapphire Adjust": "BorisFX Sapphire Adjust",
    "BorisFX / Sapphire Plug-ins / Sapphire Blur+Sharpen": "BorisFX Sapphire Blur+Sharpen",
    "BorisFX / Sapphire Plug-ins / Sapphire Builder": "BorisFX Sapphire Builder",
    "BorisFX / Sapphire Plug-ins / Sapphire Composite": "BorisFX Sapphire Composite",
    "BorisFX / Sapphire Plug-ins / Sapphire Distort": "BorisFX Sapphire Distort",
    "BorisFX / Sapphire Plug-ins / Sapphire Lighting": "BorisFX Sapphire Lighting",
    "BorisFX / Sapphire Plug-ins / Sapphire Render": "BorisFX Sapphire Render",
    "BorisFX / Sapphire Plug-ins / Sapphire Stylize": "BorisFX Sapphire Stylize",
    "BorisFX / Sapphire Plug-ins / Sapphire Time": "BorisFX Sapphire Time",
    "BorisFX / Sapphire Plug-ins / Sapphire Transitions": "BorisFX Sapphire Transitions",
    "Format / Trapcode": "Trapcode",
    "frischluft / lenscare": "frischluft",
    "Rowbyte / Plexus": "Rowbyte Plexus",
    "Topaz Labs LLC / Topaz Video": "Topaz Labs LLC",
}
# Group suites: first word of the Category -> suite label (case-insensitive). Category edits move
# effects in or out. config.json "suite_map" ({"Prefix": "Label"}) adds to or overrides these.
SUITES = {"BCC": "Boris FX Continuum", "Sapphire": "Boris FX Sapphire", "RG": "Red Giant"}
SUITE_MIN = 10             # any other single Category with this many effects also becomes a group
# Universe_Blur_Box_Bokeh_AE_Fx -> name "uni.Box Bokeh", vendor "RG Universe Blur"
UNIVERSE_NAME = re.compile(r"Universe_([A-Za-z]+)_(.+?)_AE_Fx$", re.I)

scriptDialog = None


# -- Inventory core (keep in sync with plugin_inventory.py) -----------------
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


# -- Report data --------------------------------------------------------------
PLATFORM_SUFFIX = re.compile(r"[\s_-]*(?:x64|64|ae\d+)$|[\s_-]+ae$", re.I)   # _AE needs a delimiter


def base_name(name):
    """Name without platform suffixes, case kept: Looks3_64 / Looks3_AE10 -> Looks3,
    TwixtorAE64 / Twixtor_64 -> Twixtor."""
    n = name or ""
    while True:
        s = PLATFORM_SUFFIX.sub("", n)
        if s == n or not norm_key(s):    # stop when unchanged; never strip a name to nothing
            return n
        n = s


def match_key(name):
    """Row key: Mac and PC builds of a plugin share a row."""
    return norm_key(base_name(name))


def display_version(v):
    # "2026, 5, 1, 0" -> 2026.5.1, "Neat Video 5.4.11" -> 5.4.11, "1.0" stays 1.0
    nums = re.findall(r"\d+", v or "")
    if len(nums) == 4 and int(nums[3]) == 0:   # drop only a zero Windows build number
        nums = nums[:3]
    return ".".join([str(int(n)) for n in nums])


def vendor_label(vendor):
    v = vendor or ""
    parts = v.split(".")
    if " " not in v and len(parts) >= 3:  # bundle id com.revisionfx.rsmb -> revisionfx
        return parts[1]
    return v


def pick_vendor(vendors):
    """Prefer a readable company name (Windows .aex: "Red Giant LLC") over a bundle id
    (Mac plugins / OFX bundles: "com.redgiant.x"), which is only used when nothing else exists."""
    vs = [v for v in vendors if v]
    for v in vs:
        if " " in v or len(v.split(".")) < 3:
            return v
    return vendor_label(vs[0]) if vs else ""


def plugin_folder(p):
    """Folders between the scan root and the plugin, shown as Vendor:
    ...\\MediaCore\\BorisFX\\Continuum\\X.aex -> 'BorisFX / Continuum'. '' when it sits in the root."""
    segs = [s for s in re.split(r"[\\/]", p.get("path") or "") if s]
    low = [s.lower() for s in segs]
    root = {"MediaCore": "mediacore", "OFX": "plugins"}.get(p.get("group"), "plug-ins")
    if root not in low:
        return ""
    segs = segs[low.index(root) + 1:-1]
    for i, seg in enumerate(segs):   # plugin inside a .bundle: stop there (no "/ Contents / Win64")
        if seg.lower().endswith((".bundle", ".plugin")):
            return " / ".join(segs[:i])
    return " / ".join(segs)


_vendor_map = None


def vendor_map():
    """VENDOR_MAP plus config.json "vendor_map" (adds / overrides), lowercase keys. Read once."""
    global _vendor_map
    if _vendor_map is None:
        m = dict(VENDOR_MAP)
        try:
            extra = read_config().get("vendor_map")
            if isinstance(extra, dict):
                m.update(extra)
        except Exception:
            pass
        _vendor_map = dict((" ".join(k.lower().split()), v) for k, v in m.items())
    return _vendor_map


def display_label(name, vendor):
    """Readable (name, vendor) for the grid. Display only - row keys, paths and search keep the originals."""
    m = UNIVERSE_NAME.match(name)
    if m:
        return "uni." + m.group(2).replace("_", " "), "RG Universe " + m.group(1)
    return name, vendor_map().get(" ".join(vendor.lower().split()), vendor)


_suite_map = None


def suite_map():
    """SUITES plus config.json "suite_map" (adds / overrides), lowercase keys. Read once."""
    global _suite_map
    if _suite_map is None:
        m = dict(SUITES)
        try:
            extra = read_config().get("suite_map")
            if isinstance(extra, dict):
                m.update(extra)
        except Exception:
            pass
        _suite_map = dict((k.lower(), v) for k, v in m.items())
    return _suite_map


def build_suite_rows(rows, n_cols):
    """One summary row per suite: 2+ effects whose Category starts with a suite prefix, or any other
    single Category with SUITE_MIN+ effects (Rowbyte, RE:Vision Plug-ins). Cell = newest
    version on that machine, plus (installed/total) when partial. Amber when older than the newest
    shown or fewer effects than the most complete machine. Children get row["suite"]."""
    groups, cats_left = {}, {}
    for row in rows:
        words = (row["vendor"] or "").split()
        if words and words[0].lower() in suite_map():
            groups.setdefault(words[0].lower(), (suite_map()[words[0].lower()], []))[1].append(row)
        elif words:
            cats_left.setdefault("cat:" + row["vendor"].lower(), (row["vendor"], []))[1].append(row)
    groups = dict([(k, g) for k, g in groups.items() if len(g[1]) >= 2]
                  + [(k, g) for k, g in cats_left.items() if len(g[1]) >= SUITE_MIN])
    out = []
    for k, (label, kids) in groups.items():
        total, per = len(kids), []
        for c in range(n_cols):
            have = [ch for ch in kids if ch["cells"][c][1] in ("ok", "old")]
            vers = {}
            for ch in have:
                vers[ch["cells"][c][0]] = vers.get(ch["cells"][c][0], 0) + 1
            top = max(vers, key=norm_version) if vers else ""
            per.append((have, all(ch["cells"][c][1] == "na" for ch in kids), vers, top))
        newest = max([norm_version(p[3]) for p in per if p[3]] or [()])
        most = max([len(p[0]) for p in per] or [0])
        cells = []
        for have, na, vers, top in per:
            n = len(have)
            if not n:
                cells.append(("n/a", "na", "No After Effects %d+ on this machine" % MIN_AE_VERSION) if na else
                             ("Missing", "missing", "None of the %d effects installed" % total))
                continue
            ids = set([id(ch) for ch in have])
            missing = sorted([ch["name"] for ch in kids if id(ch) not in ids], key=lambda x: x.lower())
            lines = ["%d of %d effects installed" % (n, total),
                     "Versions: " + ", ".join(["%s (%d)" % (v, vers[v])
                                               for v in sorted(vers, key=norm_version, reverse=True)])]
            if missing:
                lines.append("Missing: " + ", ".join(missing[:12])
                             + (" + %d more" % (len(missing) - 12) if len(missing) > 12 else ""))
            state = "old" if (norm_version(top) < newest or n < most) else "ok"
            cells.append((top if n == total else "%s (%d/%d)" % (top, n, total), state, "\n".join(lines)))
        cats = sorted(set([ch["vendor"] for ch in kids]), key=lambda x: x.lower())
        for ch in kids:
            ch["suite"] = "suite:" + k
        out.append({"name": "%s (%d)" % (label, total), "vendor": "Suite (%d categories)" % len(cats) if len(cats) > 1 else "Suite",
                    "path": "Suite - double-click to show its %d effects" % total, "cells": cells, "flags": set(),
                    "paths": [[] for _ in range(n_cols)], "key": "suite:" + k, "folders": cats,
                    "aliases": [label, k], "children": kids})
    return out


def age_text(seconds):
    m = int(max(seconds, 0) // 60)
    if m < 60:
        return "%d min ago" % m
    if m < 60 * 48:
        return "%d h ago" % (m // 60)
    return "%d days ago" % (m // 1440)


def ae_years(data):
    return sorted([int(v) for v in (data or {}).get("ae_versions", []) if v.isdigit()])


def ae_build_text(raw):
    """Version as AE reports it: '26.0.1.47' -> 26.0.1, '25.6x26' -> 25.6 (x26)."""
    m = re.match(r"\s*(\d+(?:\.\d+)*)(?:x(\d+))?", raw or "")
    if not m:
        return ""
    v = ".".join(m.group(1).split(".")[:3])
    return v + (" (x%s)" % m.group(2) if m.group(2) else "")


def ae_label(data):
    """AE shown under the machine name: actual app versions for installs >= MIN_AE_VERSION
    (else the newest install). Falls back to the folder year for inventories without builds."""
    years = ae_years(data)
    show = [y for y in years if y >= MIN_AE_VERSION] or years[-1:]
    if not show:
        return "no AE"
    builds = (data or {}).get("ae_builds", {})
    return "AE " + ", ".join([ae_build_text(builds.get(str(y), "")) or str(y) for y in show])


def load_pools():
    """{worker name lower: [pools]} from one repository query."""
    pools = {}
    try:
        for st in RepositoryUtils.GetSlaveSettingsList(True):
            pools[str(st.SlaveName).lower()] = [str(p) for p in (st.SlavePools or [])]
    except Exception:
        pass
    return pools


def load_states():
    """{worker name lower: state} from one repository query; {} if unavailable (everything counts as online)."""
    states = {}
    try:
        for si in RepositoryUtils.GetSlaveInfos(True):
            states[str(si.SlaveName).lower()] = str(si.SlaveState)
    except Exception:
        pass
    return states


def load_machines(local):
    """This machine first, then every published inventory. Each: label, ae, scan, tip, data, local, pools."""
    machines = [{"label": "This machine", "ae": ae_label(local), "scan": "live scan",
                 "tip": "%s - %s" % (local["host"], local["os"]), "data": local, "local": True, "pools": []}]
    pools = load_pools()
    states = load_states()
    folder = os.path.join(RepositoryUtils.GetRootDirectory("custom"), MANIFEST_PARTS[0], MANIFEST_PARTS[1])
    if os.path.isdir(folder):
        for f in sorted(os.listdir(folder), key=lambda x: x.lower()):
            if not f.lower().endswith(".json"):
                continue
            m = read_manifest(os.path.join(folder, f))
            if not m:
                continue
            name = m.get("worker") or os.path.splitext(f)[0]
            wp = pools.get(name.lower(), [])
            state = states.get(name.lower(), "")
            entry = {"label": name, "ae": ae_label(m),
                     "scan": "scanned " + age_text(time.time() - m.get("scanned", 0)),
                     "tip": "%s\nPools: %s\nState: %s" % (m.get("os", "?"), ", ".join(wp) or "none", state or "?"),
                     "data": m, "local": False, "pools": wp,
                     # Offline / Stalled / Disabled hidden by "Online only"; unknown state counts as online
                     "online": state.lower() not in ("offline", "stalled", "disabled")}
            # This computer is a worker: one column, under the worker's name, with the live scan
            if local["host"] and local["host"].lower() in ((m.get("host") or "").lower(), name.lower()):
                entry.update({"ae": ae_label(local), "scan": "live scan (this machine)", "data": local,
                              "tip": "%s\nPools: %s" % (local["os"], ", ".join(wp) or "none")})
                machines[0] = None
            machines.append(entry)
    return [mc for mc in machines if mc]


def config_path():
    """Shared settings for every user (favorites), next to the worker inventories."""
    return os.path.join(RepositoryUtils.GetRootDirectory("custom"), MANIFEST_PARTS[0], "config.json")


def read_config():
    cfg = read_manifest(config_path()) or {}
    if not isinstance(cfg.get("favorites"), dict):
        cfg["favorites"] = {}
    if not isinstance(cfg.get("category_map"), dict):
        cfg["category_map"] = {}
    # Re-key favorites saved under the old exact-name keys (rsmb64 -> rsmb); saved on next write.
    # Only keys that match their saved name exactly - relabeled rows (Box_Bokeh) keep their key.
    cfg["favorites"] = dict(((match_key(v) or k) if k == norm_key(v) else k, v)
                            for k, v in cfg["favorites"].items())
    return cfg


def update_favorites(add, remove):
    """add: {key: display name}, remove: [keys]. Re-reads the file just before writing so edits
    other users made since this window opened are kept. Returns the saved favorites."""
    cfg = read_config()
    cfg["favorites"].update(add)
    for k in remove:
        cfg["favorites"].pop(k, None)
    write_manifest(config_path(), cfg)
    return cfg["favorites"]


def update_categories(add, remove):
    """Shared Category overrides {row key: label}, display only. Re-reads before writing, like favorites."""
    cfg = read_config()
    cfg["category_map"].update(add)
    for k in remove:
        cfg["category_map"].pop(k, None)
    write_manifest(config_path(), cfg)
    return cfg["category_map"]


def layout_settings(QtCore):
    """Per-user window layout (registry on Windows, plist on Mac) - not shared like config.json."""
    return QtCore.QSettings("BGSTR", "PluginInventory")


def pick_default_pool(pool_names):
    if DEFAULT_POOL and DEFAULT_POOL in pool_names:
        return DEFAULT_POOL
    for p in pool_names:
        if re.search(r"(^|[^a-z])ae([^a-z]|$)", p.lower()):
            return p
    return ALL_POOLS


def pipl_text(pp):
    """Version as Effect Manager shows it: 1.6.5 (1), 26.3 - build shown unless it is a release."""
    nums = (pp.get("version") or "").split(".")
    if len(nums) == 3 and nums[2] == "0":
        nums = nums[:2]
    text = ".".join(nums)
    if text and pp.get("build") and pp.get("stage") != 3:
        text += " (%d)" % pp["build"]
    return text


def plugin_units(p):
    """One manifest entry -> one unit per effect it declares. PiPL data (AE's own name, category,
    version and match name - what Effect Manager shows) is the hero; entries without it keep the
    file-name fields. unit["file"] is always the file name, unit["rowkey"] the grid row it joins."""
    pipls = [pp for pp in (p.get("pipl") or []) if pp.get("name")]
    if not pipls:
        return [dict(p, file=p["name"], rowkey=match_key(p["name"]))]
    units = []
    for pp in pipls:
        if pp.get("match"):
            k = "mn:" + pp["match"].lower()           # match name: same on Mac and PC
        elif len(pipls) == 1:
            k = match_key(p["name"])
        else:
            k = match_key(p["name"]) + ":" + norm_key(pp["name"])
        units.append(dict(p, file=p["name"], rowkey=k, name=pp["name"], hero=True,
                          category=pp.get("category", ""), version=pp.get("version") or p["version"],
                          text=pipl_text(pp) or display_version(p["version"])))
    return units


def machine_plugins(data):
    """One machine's plugins: ({key: entry}, has_ae). Counts any AE >= MIN_AE_VERSION Plug-ins
    folder, MediaCore and OFX. If a plugin is in several places the newest version wins, and
    entry["where"] lists every location found (with its version)."""
    aes = [y for y in ae_years(data) if y >= MIN_AE_VERSION]
    has_ae = bool(aes)
    all_ae = " (AE %s)" % ", ".join([str(y) for y in aes]) if aes else ""
    out = {}
    for p0 in (data or {}).get("plugins", []):
        g = p0["group"]
        if g == "OFX":
            place = "OFX" + all_ae
        elif g == "MediaCore" and has_ae:
            place = "MediaCore" + all_ae
        elif has_ae and g.startswith("AE ") and g[3:].isdigit() and int(g[3:]) >= MIN_AE_VERSION:
            place = "Plug-ins (%s)" % g
        else:
            continue                                  # AE folders older than MIN_AE_VERSION
        for p in plugin_units(p0):
            v = p.get("text") or display_version(p["version"])
            # tooltip line: "Looks3_AE10.plugin installed in Plug-ins (AE 2026) - 26.3"
            where = "%s installed in %s" % (re.split(r"[\\/]", p["path"])[-1], place) + (" - " + v if v else "")
            k = p["rowkey"]
            cur = out.get(k)
            if cur is None:
                out[k] = dict(p, where=[where], vendors=[p["vendor"]], paths=[p["path"]], folders=[plugin_folder(p)])
                continue
            if where not in cur["where"]:
                cur["where"].append(where)
            if p["vendor"] not in cur["vendors"]:
                cur["vendors"].append(p["vendor"])
            if p["path"] not in cur["paths"]:
                cur["paths"].append(p["path"])
            if plugin_folder(p) not in cur["folders"]:
                cur["folders"].append(plugin_folder(p))
            if norm_version(p["version"]) > norm_version(cur["version"]):
                out[k] = dict(p, where=cur["where"], vendors=cur["vendors"], paths=cur["paths"], folders=cur["folders"])
    return out, has_ae


def machine_headers(machines):
    return [("%s\n%s" % (mc["label"], mc["scan"]), mc["tip"]) for mc in machines]


def rows_from_entries(name, vendor, path, entries):
    """entries: per machine, dict(version, where) / "missing" / None (n/a). Shared by both views:
    ok = installed at the newest version shown, old = older version, missing, na."""
    present = [e for e in entries if isinstance(e, dict)]
    known = [norm_version(e["version"]) for e in present if norm_version(e["version"])]
    newest = max(known) if known else None
    cells, flags = [], set()
    for e in entries:
        if e is None:
            cells.append(("n/a", "na", "No After Effects %d+ on this machine" % MIN_AE_VERSION))
        elif e == "missing":
            cells.append(("Missing", "missing", "Not installed"))
            flags.add("m")
        else:
            v = norm_version(e["version"])
            state = "old" if (v and newest and v < newest) else "ok"
            if state == "old":
                flags.add("o")
            cells.append((e.get("text") or display_version(e["version"]) or "Installed", state,
                          "\n".join(e["where"])))
    paths = [e.get("paths", []) if isinstance(e, dict) else [] for e in entries]   # per machine column
    return {"name": name, "vendor": vendor, "path": path, "cells": cells, "flags": flags, "paths": paths}


def build_rows(machines):
    """Plugins view: one row per plugin (AE folders, MediaCore and OFX together) across the machines.
    flags (text fallback): m = missing somewhere, o = version mismatch."""
    sets = [machine_plugins(mc["data"]) for mc in machines]
    keys = set()
    for plugs, _ in sets:
        keys.update(plugs.keys())
    rows = []
    for k in keys:
        entries = [plugs.get(k) or ("missing" if has_ae else None) for plugs, has_ae in sets]
        present = [e for e in entries if isinstance(e, dict)]
        first = present[0]
        folders = []
        for f in [f for e in present for f in e["folders"]]:
            if f and f not in folders:
                folders.append(f)
        # Vendor = install folder (first machine that has one); embedded vendor only if none
        vendor = folders[0] if folders else pick_vendor([v for e in present for v in e["vendors"]])
        name, vendor = display_label(base_name(first["file"]), vendor)   # fallback labels
        heroes = [e for e in present if e.get("hero")]                  # PiPL: name / category from AE
        cats = [e["category"] for e in heroes if e.get("category")]
        row = rows_from_entries(heroes[0]["name"] if heroes else name, cats[0] if cats else vendor,
                                first["path"], entries)
        row["key"] = k
        row["folders"] = folders
        # file names, embedded vendors and fallback labels stay searchable
        row["aliases"] = ([e["file"] for e in present] + [v for e in present for v in e["vendors"] if v]
                          + [name, vendor])
        row["old_keys"] = sorted(set([match_key(e["file"]) for e in present]))   # favorites migration
        rows.append(row)
    rows.sort(key=lambda r: r["name"].lower())
    return machine_headers(machines), rows


def build_ae_rows(machines):
    """AE versions view: one row per After Effects version installed on any shown machine; cell = build."""
    years = sorted(set([y for mc in machines for y in ae_years(mc["data"])]), reverse=True)
    rows = []
    for y in years:
        entries = []
        for mc in machines:
            d = mc["data"] or {}
            if str(y) not in d.get("ae_versions", []):
                entries.append("missing")
                continue
            raw = d.get("ae_builds", {}).get(str(y), "")
            entries.append({"version": raw, "text": ae_build_text(raw),
                            "where": ["Installed: Adobe After Effects %d (%s)" % (y, raw or "build not recorded")]})
        row = rows_from_entries("After Effects %d" % y, "Adobe", "", entries)
        row["key"] = "ae%d" % y
        rows.append(row)
    return machine_headers(machines), rows


DRIVE_STATES = {"connected": "ok", "wrong mount": "old", "no response": "old"}   # anything else: missing


def build_drive_rows(machines):
    """Drives view: one row per DRIVES entry; cell = what that machine's scan saw (grey = not reported yet)."""
    rows = []
    for drive, share, _, _ in DRIVES:
        cells, flags = [], set()
        for mc in machines:
            hit = [d for d in (mc["data"] or {}).get("drives", []) if d.get("drive") == drive]
            if not hit:
                cells.append(("n/a", "na", "Not reported - inventory predates drive checks"))
                continue
            d = hit[0]
            state = DRIVE_STATES.get(d.get("status"), "missing")
            if state != "ok":
                flags.add("m" if state == "missing" else "o")
            cells.append((d.get("status", "").capitalize(), state,
                          "%s\n%s" % (d.get("path", ""), d.get("detail", ""))))
        rows.append({"name": drive, "vendor": share, "path": "", "cells": cells, "flags": flags,
                     "paths": [[] for _ in cells], "key": "drive" + drive})
    return machine_headers(machines), rows


def row_matches(row, text):
    return not text or text in " ".join([row["name"], row["vendor"]] + row.get("folders", [])
                                        + row.get("aliases", [])).lower()


def row_status_matches(row, mode):
    """Blank search: filter plugins by their status across the shown machines."""
    states = [c[1] for c in row["cells"] if c[1] != "na"]
    if mode == 0:
        return True
    if not states:
        return False
    if mode == 1:
        return all(s in ("ok", "old") for s in states)
    if mode == 2:
        return any(s == "missing" for s in states)
    return any(s == "old" for s in states)


def column_matches(states, mode, need_all=False):
    """Search filled: filter machines on ANY plugin matching the search ("rsmb" = any RSMB variant).
    Installed = has at least one match, Missing = has none of them, Older version = an older copy
    of any match. Machines with no AE 2026+ (all n/a) count only where they have a match via OFX.
    need_all (Solo): Installed = has EVERY soloed plugin - the machines safe to submit to;
    Missing = the exact opposite (lacks any of them, or no AE 2026+) - same as Copy bad workers."""
    if mode == 0:
        return True
    installed = any(s in ("ok", "old") for s in states)
    if mode == 1:
        return bool(states) and all(s in ("ok", "old") for s in states) if need_all else installed
    if mode == 2:
        if need_all:
            return not (bool(states) and all(s in ("ok", "old") for s in states))
        return not installed and any(s == "missing" for s in states)
    return any(s == "old" for s in states)


# -- Qt grid --------------------------------------------------------------------
def load_qt():
    for mod in ("PySide2", "PyQt5", "PySide6", "PyQt6"):
        try:
            return (importlib.import_module(mod + ".QtCore"),
                    importlib.import_module(mod + ".QtGui"),
                    importlib.import_module(mod + ".QtWidgets"))
        except Exception:
            continue
    return None


def qenum(owner, scope, name):
    """Qt5 flat enums (Qt.AlignCenter) vs Qt6 scoped (Qt.AlignmentFlag.AlignCenter)."""
    v = getattr(owner, name, None)
    return v if v is not None else getattr(getattr(owner, scope), name)


class PluginGrid(object):
    def __init__(self, qt, machines, preselect, local):
        QtCore, QtGui, QtW = qt
        self.QtCore, self.QtGui, self.QtW = qt
        self.machines = machines
        cfg = read_config()
        self.favorites = cfg["favorites"]
        self.categories = cfg["category_map"]
        self.preselect = bool(preselect)
        try:
            self.layout_saved = json.loads(layout_settings(QtCore).value("layout") or "{}")
        except Exception:
            self.layout_saved = {}
        L = self.layout_saved
        self.solo = set()
        self.star_icon, self.blank_icon = self.make_star_icons()
        self.rows = []
        self.col_widths = dict(L.get("widths") or {})   # user-resized widths: "#0" / "#1" / machine label
        self.col_keys = []
        self.sort_pref = L.get("sort")
        self.building = False
        self.user_role = qenum(QtCore.Qt, "ItemDataRole", "UserRole")
        self.checked_state = qenum(QtCore.Qt, "CheckState", "Checked")
        self.unchecked_state = qenum(QtCore.Qt, "CheckState", "Unchecked")

        self.dlg = QtW.QDialog()
        self.dlg.setWindowTitle("Plugin inventory")
        self.dlg.setWindowFlags(self.dlg.windowFlags()
                                | qenum(QtCore.Qt, "WindowType", "WindowMaximizeButtonHint")
                                | qenum(QtCore.Qt, "WindowType", "WindowMinimizeButtonHint"))
        self.dlg.resize(1400, 780)
        if L.get("geometry"):
            self.dlg.restoreGeometry(QtCore.QByteArray.fromBase64(L["geometry"].encode("ascii")))
        root = QtW.QGridLayout(self.dlg)

        # Machine picker: pool dropdown + checkboxes
        pool_names = sorted(set([p for mc in machines for p in mc["pools"]]), key=lambda x: x.lower())
        self.pool = QtW.QComboBox()
        self.pool.addItems([ALL_POOLS] + pool_names)
        self.pool.setCurrentText(ALL_POOLS if preselect else pick_default_pool(pool_names))
        if not preselect and L.get("pool") in [ALL_POOLS] + pool_names:
            self.pool.setCurrentText(L["pool"])
        self.pool.setMaximumWidth(130)
        self.pool.setToolTip("Pool: lists that pool's machines below")
        self.online_only = QtW.QCheckBox("Online only")
        self.online_only.setChecked(False if preselect else bool(L.get("online", True)))   # shim: show what was picked
        self.online_only.setToolTip("Hide Workers that are Offline, Stalled or Disabled")
        pool_row = QtW.QHBoxLayout()
        pool_row.addWidget(self.pool)
        pool_row.addWidget(self.online_only)
        root.addLayout(pool_row, 0, 0)
        self.machine_list = QtW.QListWidget()
        self.machine_list.setMaximumWidth(220)
        pre = set([p.lower() for p in preselect])
        for mc in machines:
            it = QtW.QListWidgetItem(mc["label"])
            it.setFlags(it.flags() | qenum(QtCore.Qt, "ItemFlag", "ItemIsUserCheckable"))
            it.setToolTip("%s\n%s" % (mc["ae"], mc["tip"]))
            if mc["local"]:
                on = bool([y for y in ae_years(mc["data"]) if y >= MIN_AE_VERSION])
            else:
                on = (mc["label"].lower() in pre) if pre else True
            if not pre and mc["label"] in (L.get("machines") or {}):
                on = bool(L["machines"][mc["label"]])   # new machines keep the default above
            it.setCheckState(self.checked_state if on else self.unchecked_state)
            self.machine_list.addItem(it)
        root.addWidget(self.machine_list, 1, 0)
        btns = QtW.QHBoxLayout()
        b_all, b_none = QtW.QPushButton("All"), QtW.QPushButton("None")
        b_all.clicked.connect(lambda *a: self.set_all(True))
        b_none.clicked.connect(lambda *a: self.set_all(False))
        btns.addWidget(b_all)
        btns.addWidget(b_none)
        root.addLayout(btns, 2, 0)

        # Grid
        bar = QtW.QHBoxLayout()
        self.search = QtW.QLineEdit()
        self.search.setPlaceholderText("Search plugin or vendor...")
        self.mode = QtW.QComboBox()
        self.mode.addItems(FILTER_MODES)
        self.mode.setToolTip("Search blank: filters plugins\n"
                             "  Installed = installed on all shown machines, Missing = missing somewhere,\n"
                             "  Older version = an older copy somewhere\n"
                             "Search filled: filters machines by the matching plugin(s)\n"
                             "  Installed = has any match, Missing = has none, Older version = older copy of a match\n"
                             "Solo: Installed = has ALL soloed plugins (safe to submit to), Missing = lacks any of them")
        self.view = QtW.QComboBox()
        self.view.addItems(VIEWS)
        self.view.setToolTip("Plugins: which plugins are on which machine\n"
                             "AE versions: which After Effects build is installed on which machine\n"
                             "Drives: whether J:, Z: and R: are reachable by each machine (as of its last scan)")
        self.fav_only = QtW.QCheckBox("Favorites")
        self.fav_only.setChecked(bool(self.favorites) and bool(L.get("favorites", True)))
        self.fav_only.setToolTip("Show only the shared favorites list (right-click a plugin to add or remove)")
        self.group = QtW.QCheckBox("Group suites")
        self.group.setChecked(bool(L.get("group", True)))
        self.group.setToolTip("One row each for Boris FX Continuum, Sapphire and Red Giant (by Category).\n"
                              "Double-click a suite to show its effects. Search, Solo and Favorites show single effects.")
        self.solo_title = None
        self.solo_label = QtW.QLabel("")
        self.solo_clear = QtW.QPushButton("Clear solo")
        self.solo_clear.setToolTip("Show all plugins again (Esc)")
        self.solo_label.setVisible(False)
        self.solo_clear.setVisible(False)
        bar.addWidget(self.search, 1)
        bar.addWidget(self.fav_only)
        bar.addWidget(self.group)
        bar.addWidget(self.solo_label)
        bar.addWidget(self.solo_clear)
        bar.addWidget(QtW.QLabel("View:"))
        bar.addWidget(self.view)
        bar.addWidget(QtW.QLabel("Filter:"))
        bar.addWidget(self.mode)
        root.addLayout(bar, 0, 1)

        self.header_lines = []
        self.table = QtW.QTableWidget()
        # Headers: row-size bold, centered (overrides only the Monitor stylesheet's larger header font)
        self.table.ensurePolished()
        f = self.table.font()
        self.table.horizontalHeader().setStyleSheet(
            "QHeaderView::section { font-size: %s; font-weight: bold; padding: 2px 12px; }"
            % (("%.1fpt" % f.pointSizeF()) if f.pointSizeF() > 0 else ("%dpx" % f.pixelSize())))
        self.table.horizontalHeader().setSectionsClickable(True)
        self.table.setEditTriggers(qenum(QtW.QAbstractItemView, "EditTrigger", "NoEditTriggers"))
        self.table.setSelectionBehavior(qenum(QtW.QAbstractItemView, "SelectionBehavior", "SelectRows"))
        self.table.verticalHeader().setVisible(False)
        hdr = self.table.horizontalHeader()
        hdr.setSectionResizeMode(qenum(QtW.QHeaderView, "ResizeMode", "Interactive"))
        hdr.setStretchLastSection(False)
        self.table.setContextMenuPolicy(qenum(QtCore.Qt, "ContextMenuPolicy", "CustomContextMenu"))
        self.table.customContextMenuRequested.connect(self.context_menu)
        self.hide_category = bool(L.get("hide_category", False))
        hdr.sectionResized.connect(self.on_section_resized)
        hdr.setContextMenuPolicy(qenum(QtCore.Qt, "ContextMenuPolicy", "CustomContextMenu"))
        hdr.customContextMenuRequested.connect(self.header_menu)
        elide_left = qenum(QtCore.Qt, "TextElideMode", "ElideLeft")
        wrap_text = qenum(QtW.QStyleOptionViewItem, "ViewItemFeature", "WrapText")

        class ElideLeftDelegate(QtW.QStyledItemDelegate):
            def initStyleOption(self, option, index):
                QtW.QStyledItemDelegate.initStyleOption(self, option, index)
                option.textElideMode = elide_left   # long folder paths keep their last folder visible
                option.features &= ~wrap_text       # wrapping would elide the first line on the right

        self.vendor_delegate = ElideLeftDelegate(self.table)   # keep a reference (no GC)
        self.table.setItemDelegateForColumn(1, self.vendor_delegate)
        root.addWidget(self.table, 1, 1)

        foot = QtW.QHBoxLayout()
        self.status = QtW.QLabel("")
        export = QtW.QPushButton("Export CSV...")
        export.setToolTip("Save the grid exactly as shown: current search, visible machines and sort order")
        export.clicked.connect(self.export_csv)
        close = QtW.QPushButton("Close")
        close.clicked.connect(self.dlg.close)
        foot.addWidget(self.status, 1)
        foot.addWidget(export)
        foot.addWidget(close)
        root.addLayout(foot, 2, 1)
        root.setColumnStretch(1, 1)
        root.setRowStretch(1, 1)

        self.search.textChanged.connect(self.apply_filter)
        self.fav_only.toggled.connect(self.apply_filter)
        self.group.toggled.connect(self.apply_filter)
        self.table.cellDoubleClicked.connect(self.on_double_click)
        self.solo_clear.clicked.connect(self.clear_solo)
        # Esc clears Solo first; with no Solo active it closes the window as before
        shortcut_cls = getattr(QtW, "QShortcut", None) or getattr(QtGui, "QShortcut")
        self.esc = shortcut_cls(QtGui.QKeySequence(qenum(QtCore.Qt, "Key", "Key_Escape")), self.dlg)
        self.esc.activated.connect(self.on_escape)
        self.mode.currentIndexChanged.connect(self.apply_filter)
        if 0 <= L.get("view", -1) < len(VIEWS):
            self.view.setCurrentIndex(L["view"])
        if 0 <= L.get("mode", -1) < len(FILTER_MODES):
            self.mode.setCurrentIndex(L["mode"])
        self.dlg.finished.connect(self.save_layout)
        self.view.currentIndexChanged.connect(self.rebuild)
        self.pool.currentIndexChanged.connect(self.rebuild)
        self.online_only.toggled.connect(self.rebuild)
        self.machine_list.itemChanged.connect(self.rebuild)
        self.rebuild()

    def in_pool(self, mc):
        pool = self.pool.currentText()
        if not mc["local"] and self.online_only.isChecked() and not mc.get("online", True):
            return False
        return mc["local"] or pool == ALL_POOLS or pool in mc["pools"]

    def set_all(self, on):
        self.machine_list.blockSignals(True)
        for i, mc in enumerate(self.machines):
            if self.in_pool(mc):
                self.machine_list.item(i).setCheckState(self.checked_state if on else self.unchecked_state)
        self.machine_list.blockSignals(False)
        self.rebuild()

    def visible_machines(self):
        out = []
        for i, mc in enumerate(self.machines):
            shown = self.in_pool(mc)
            self.machine_list.item(i).setHidden(not shown)
            if shown and self.machine_list.item(i).checkState() == self.checked_state:
                out.append(mc)
        return out

    def rebuild(self, *args):
        QtGui, QtW, QtCore = self.QtGui, self.QtW, self.QtCore
        t = self.table
        self.building = True                          # programmatic resizes are not user widths
        plugins_view = self.view.currentIndex() == 0
        self.shown_machines = self.visible_machines()   # column order of row["cells"]
        headers, self.rows = (build_rows, build_ae_rows, build_drive_rows)[self.view.currentIndex()](
            self.shown_machines)
        if plugins_view:
            self.migrate_favorites()
            self.apply_categories()
            self.rows += build_suite_rows(self.rows, len(headers))
        self.col_keys = ["#0", "#1"] + [mc["label"] for mc in self.shown_machines]
        t.setSortingEnabled(False)
        t.clear()
        t.setColumnCount(FIXED_COLS + len(headers))
        t.setRowCount(len(self.rows))
        self.header_lines = [h.split("\n") for h in [("Plugin", "After Effects", "Drive")[self.view.currentIndex()],
                                                     "Category"]
                             + [h[0] for h in headers]]
        t.setHorizontalHeaderLabels(["\n".join(ln) for ln in self.header_lines])
        for c, (_, tip) in enumerate(headers):
            t.horizontalHeaderItem(FIXED_COLS + c).setToolTip(tip)
        t.setColumnHidden(1, self.hide_category)

        center = qenum(QtCore.Qt, "AlignmentFlag", "AlignCenter")
        white = QtGui.QBrush(QtGui.QColor(232, 232, 232))
        brushes = dict((k, QtGui.QBrush(QtGui.QColor(*v))) for k, v in COLORS.items())
        for r, row in enumerate(self.rows):
            star = plugins_view and row["key"] in self.favorites
            name = QtW.QTableWidgetItem(row["name"])   # plain text so long names elide as "Name..."
            if plugins_view:
                name.setIcon(self.star_icon if star else self.blank_icon)
            name.setData(self.user_role, r)          # survives column sorting
            name.setToolTip(row["path"])
            if "children" in row:
                font = name.font()
                font.setBold(True)
                name.setFont(font)
            t.setItem(r, 0, name)
            vendor = QtW.QTableWidgetItem(row["vendor"])
            tip = "\n".join(row.get("folders") or [row["vendor"]])
            if "cat_orig" in row:                    # edited category: original in the tooltip
                tip = "Edited - original category: %s\n%s" % (row["cat_orig"] or "(none)", tip)
            vendor.setToolTip(tip)
            t.setItem(r, 1, vendor)
            for c, (text, state, tip) in enumerate(row["cells"]):
                it = QtW.QTableWidgetItem(text)
                it.setTextAlignment(center)
                it.setBackground(brushes[state])
                it.setForeground(white)
                it.setToolTip(tip)
                t.setItem(r, FIXED_COLS + c, it)

        for c in range(t.columnCount()):
            t.resizeColumnToContents(c)
        if "#0" not in self.col_widths:
            t.setColumnWidth(0, max(300, t.columnWidth(0)))
        if "#1" not in self.col_widths:
            t.setColumnWidth(1, min(220, t.columnWidth(1)))
        for c, k in enumerate(self.col_keys):
            if k in self.col_widths:
                t.setColumnWidth(c, int(self.col_widths[k]))
        if self.sort_pref and self.sort_pref[0] in self.col_keys:   # saved sort, first build only
            t.horizontalHeader().setSortIndicator(self.col_keys.index(self.sort_pref[0]), qenum(
                self.QtCore.Qt, "SortOrder", "AscendingOrder" if self.sort_pref[1] else "DescendingOrder"))
        self.sort_pref = None
        t.setSortingEnabled(True)
        self.apply_filter()
        self.building = False

    def apply_filter(self, *args):
        text = self.search.text().strip().lower()
        mode = self.mode.currentIndex()
        t = self.table
        plugins_view = self.view.currentIndex() == 0
        solo = self.solo if plugins_view else set()
        fav_only = plugins_view and self.fav_only.isChecked() and not solo   # Solo shows exactly what was soloed
        machine_mode = bool(text or solo)   # a search or Solo picks plugins; the filter then picks machines
        group_on = plugins_view and self.group.isChecked()
        collapse = group_on and not text    # browse view: suite effects fold into their suite row
        n_cols = t.columnCount() - FIXED_COLS
        visible_rows = []
        for r in range(t.rowCount()):
            row = self.rows[int(t.item(r, 0).data(self.user_role))]
            is_suite = "children" in row
            if solo:
                ok = row["key"] in solo
            elif fav_only:
                ok = row["key"] in self.favorites and (group_on or not is_suite)
            elif is_suite:
                ok = group_on
            else:
                ok = not (collapse and row.get("suite"))
            if ok:
                # blank search: the filter picks plugins; with a search: the search picks plugins
                # a suite row passes the Filter when any of its effects does (partial install = Missing)
                ok = row_matches(row, text) if text else (machine_mode or (
                    any([row_status_matches(ch, mode) for ch in row["children"]]) if is_suite
                    else row_status_matches(row, mode)))
            t.setRowHidden(r, not ok)
            if ok:
                visible_rows.append(row)
        shown_cols = 0
        for c in range(n_cols):
            # with a search / Solo the filter picks machines; otherwise every machine shows
            ok = column_matches([row["cells"][c][1] for row in visible_rows], mode, bool(solo)) if machine_mode else True
            t.setColumnHidden(FIXED_COLS + c, not ok)
            shown_cols += 1 if ok else 0
        if solo:
            names = [row["name"] for row in self.rows if row["key"] in solo]
            self.solo_label.setText("Solo: " + (self.solo_title or
                                                (names[0] if len(names) == 1 else "%d plugins" % len(names))))
        self.solo_label.setVisible(bool(solo))
        self.solo_clear.setVisible(bool(solo))
        self.fav_only.setEnabled(plugins_view and not solo)
        self.group.setEnabled(plugins_view and not solo)
        # count effects, not rows: a visible suite row counts its effects (those passing the Filter)
        total = len([row for row in self.rows if "children" not in row])
        shown = len([row for row in visible_rows if "children" not in row])
        groups = [row for row in visible_rows if "children" in row]
        if collapse:
            shown += sum([len([ch for ch in row["children"] if row_status_matches(ch, mode)]) for row in groups])
        label = "" if mode == 0 else " (%s)" % FILTER_MODES[mode].lower()
        self.status.setText("%d of %d %s%s%s%s   |   %d of %d machine(s)%s" % (
            shown, total, ("plugin(s)", "AE version(s)", "drive(s)")[self.view.currentIndex()],
            " (%d group(s))" % len(groups) if groups else "",
            " - favorites" if fav_only else "", "" if machine_mode else label,
            shown_cols, n_cols, label if machine_mode else ""))

    # -- Right-click: Copy filepath / Solo / Favorites (Plugins view) --
    def selected_rows(self):
        t, seen, out = self.table, set(), []
        for idx in t.selectionModel().selectedRows():
            r = idx.row()
            if t.isRowHidden(r):
                continue
            row = self.rows[int(t.item(r, 0).data(self.user_role))]
            if row["key"] not in seen:
                seen.add(row["key"])
                out.append(row)
        return out

    def header_menu(self, pos):
        """Right-click a header: hide the Category column, or hide a machine (unticks it in the list)."""
        hdr = self.table.horizontalHeader()
        c = hdr.logicalIndexAt(pos)
        menu = self.QtW.QMenu(self.dlg)
        mc = self.shown_machines[c - FIXED_COLS] if 0 <= c - FIXED_COLS < len(self.shown_machines) else None
        a_hide = None
        if c == 1:
            a_hide = menu.addAction("Hide Category")
        elif mc:
            a_hide = menu.addAction("Hide %s" % mc["label"])
        a_cat = menu.addAction("Show Category") if self.hide_category else None
        if not menu.actions():
            return
        run = getattr(menu, "exec_", None) or getattr(menu, "exec")
        chosen = run(hdr.viewport().mapToGlobal(pos))
        if chosen is None:
            return
        if chosen == a_cat or (chosen == a_hide and c == 1):
            self.hide_category = chosen == a_hide
            self.table.setColumnHidden(1, self.hide_category)
        elif chosen == a_hide and mc:
            self.machine_list.item(self.machines.index(mc)).setCheckState(self.unchecked_state)  # -> rebuild

    def context_menu(self, pos):
        if self.view.currentIndex() != 0:
            return
        QtW, t = self.QtW, self.table
        rows = self.selected_rows()
        if not rows:
            it = t.itemAt(pos)
            if it is None:
                return
            rows = [self.rows[int(t.item(it.row(), 0).data(self.user_role))]]
        eff = self.effects(rows)          # suite rows -> their effects (favorites keep the suite row itself)
        cat_rows = [row for row in rows if "children" not in row]

        menu = QtW.QMenu(self.dlg)
        # Copy filepath: paths on the machine whose column was clicked (greyed out on Plugin / Vendor)
        c = t.columnAt(pos.x()) - FIXED_COLS
        mc = self.shown_machines[c] if 0 <= c < len(self.shown_machines) else None
        paths = [p for row in eff for p in row["paths"][c]] if mc else []
        a_copy = menu.addAction("Copy filepath (%s)" % mc["label"] if mc else "Copy filepath")
        a_copy.setEnabled(bool(paths))
        safe, bad = self.worker_lists(eff)
        a_safe = menu.addAction("Copy safe workers")
        a_safe.setEnabled(bool(safe))
        a_bad = menu.addAction("Copy bad workers")
        a_bad.setEnabled(bool(bad))
        menu.addSeparator()
        a_solo = menu.addAction("Solo" if len(eff) == 1 else "Solo %d plugins" % len(eff))
        a_unsolo = menu.addAction("Clear solo") if self.solo else None
        menu.addSeparator()
        favs = [row for row in rows if row["key"] in self.favorites]
        a_add = menu.addAction("Add to favorites") if len(favs) < len(rows) else None
        a_rem = menu.addAction("Remove from favorites") if favs else None
        menu.addSeparator()
        a_cat = menu.addAction("Set category..." if len(cat_rows) <= 1 else "Set category (%d plugins)..." % len(cat_rows))
        a_cat.setEnabled(bool(cat_rows))  # suite rows: edit their effects' categories instead
        edited = [row for row in cat_rows if row["key"] in self.categories]
        a_cat_reset = menu.addAction("Reset category") if edited else None

        run = getattr(menu, "exec_", None) or getattr(menu, "exec")
        chosen = run(t.viewport().mapToGlobal(pos))
        if chosen is None:
            return
        if chosen == a_copy:
            QtW.QApplication.clipboard().setText("\n".join(paths))
            self.status.setText("Copied %d path(s) on %s" % (len(paths), mc["label"]))
        elif chosen in (a_safe, a_bad):
            names = safe if chosen == a_safe else bad
            QtW.QApplication.clipboard().setText(", ".join(names))
            self.status.setText("Copied %d %s worker(s)" % (len(names), "safe" if chosen == a_safe else "bad"))
        elif chosen == a_solo:
            self.solo = set([row["key"] for row in eff])
            self.solo_title = rows[0]["name"] if len(rows) == 1 and "children" in rows[0] else None
            self.apply_filter()
        elif a_unsolo is not None and chosen == a_unsolo:
            self.clear_solo()
        elif a_add is not None and chosen == a_add:
            self.save_favorites(dict((row["key"], row["name"]) for row in rows if row["key"] not in self.favorites), [])
        elif a_rem is not None and chosen == a_rem:
            self.save_favorites({}, [row["key"] for row in favs])
        elif chosen == a_cat:
            self.edit_category(cat_rows)
        elif a_cat_reset is not None and chosen == a_cat_reset:
            self.save_categories({}, [row["key"] for row in edited])

    def worker_lists(self, rows):
        """(safe, bad) worker names over the ticked machines, ignoring Filter-hidden columns.
        Safe = has ALL selected plugins (older versions count); bad = missing any, or no AE 2026+.
        "This machine" is skipped unless it is merged into its own worker column."""
        safe, bad = [], []
        for c, mc in enumerate(self.shown_machines):
            if mc["local"]:
                continue
            states = [row["cells"][c][1] for row in rows]
            (safe if all(s in ("ok", "old") for s in states) else bad).append(mc["label"])
        return safe, bad

    def migrate_favorites(self):
        """Stars saved under file-name keys follow their plugin to its match-name row (saved for
        everyone). An old key is kept while any row still uses it (workers not yet rescanned)."""
        add, remove = {}, []
        in_use = set([row["key"] for row in self.rows])
        for row in self.rows:
            if row["key"] in self.favorites:
                continue
            for old in row.get("old_keys", []):
                if old != row["key"] and old in self.favorites:
                    add[row["key"]] = row["name"]
                    if old not in in_use and old not in remove:
                        remove.append(old)
        if add:
            try:                                  # no rebuild here: we are inside rebuild()
                self.favorites = update_favorites(add, remove)
            except Exception:
                self.favorites = dict(self.favorites)
                self.favorites.update(add)        # read-only repo: stars still show this session

    def save_favorites(self, add, remove):
        try:
            self.favorites = update_favorites(add, remove)
        except Exception as e:
            self.status.setText("Could not save favorites to %s: %s" % (config_path(), e))
            return
        self.rebuild()   # refresh stars and the Favorites filter
        self.status.setText("%s %d favorite(s) - shared with all users" % (
            "Added" if add else "Removed", len(add) if add else len(remove)))

    def apply_categories(self):
        """Shared Category overrides (config.json category_map). The original stays searchable."""
        for row in self.rows:
            label = self.categories.get(row["key"])
            if label and label != row["vendor"]:
                row["aliases"].append(row["vendor"])
                row["cat_orig"] = row["vendor"]
                row["vendor"] = label

    def edit_category(self, rows):
        """Pick an existing category or type a new one. Choosing a row's original category resets it."""
        items = sorted(set([row["vendor"] for row in self.rows if row["vendor"]]), key=lambda x: x.lower())
        cur = rows[0]["vendor"]
        what = rows[0]["name"] if len(rows) == 1 else "%d plugins" % len(rows)
        text, ok = self.QtW.QInputDialog.getItem(self.dlg, "Set category", "Category for %s:" % what,
                                                 items, items.index(cur) if cur in items else 0, True)
        text = (text or "").strip()
        if not ok or not text:
            return
        add = dict((row["key"], text) for row in rows if row.get("cat_orig", row["vendor"]) != text)
        self.save_categories(add, [row["key"] for row in rows if row["key"] not in add])

    def save_categories(self, add, remove):
        try:
            self.categories = update_categories(add, remove)
        except Exception as e:
            self.status.setText("Could not save categories to %s: %s" % (config_path(), e))
            return
        self.rebuild()
        self.status.setText("%s category for %d plugin(s) - shared with all users" % (
            "Set" if add else "Reset", len(add) + len(remove)))

    def effects(self, rows):
        out, seen = [], set()
        for row in rows:
            for ch in row.get("children", [row]):
                if ch["key"] not in seen:
                    seen.add(ch["key"])
                    out.append(ch)
        return out

    def on_double_click(self, r, c):
        """Double-click a suite row: Solo its effects (Clear solo / Esc goes back)."""
        row = self.rows[int(self.table.item(r, 0).data(self.user_role))]
        if "children" in row:
            self.solo = set([ch["key"] for ch in row["children"]])
            self.solo_title = row["name"]
            self.apply_filter()

    def on_section_resized(self, c, old, new):
        # only widths the user drags; hide / unhide (size 0) and rebuild resizes are ignored
        if self.building or old <= 0 or new <= 0 or c >= len(self.col_keys):
            return
        self.col_widths[self.col_keys[c]] = new

    def save_layout(self, *args):
        """Per-user layout, saved on close. A shim launch keeps the saved pool and machine ticks."""
        try:
            QtCore, hdr, L = self.QtCore, self.table.horizontalHeader(), self.layout_saved
            s = hdr.sortIndicatorSection()
            asc = hdr.sortIndicatorOrder() == qenum(QtCore.Qt, "SortOrder", "AscendingOrder")
            machines = dict((mc["label"], self.machine_list.item(i).checkState() == self.checked_state)
                            for i, mc in enumerate(self.machines))
            data = {"geometry": bytes(self.dlg.saveGeometry().toBase64()).decode("ascii"),
                    "pool": L.get("pool") if self.preselect else self.pool.currentText(),
                    "online": L.get("online", True) if self.preselect else self.online_only.isChecked(),
                    "machines": L.get("machines", {}) if self.preselect else machines,
                    "view": self.view.currentIndex(), "mode": self.mode.currentIndex(),
                    "favorites": self.fav_only.isChecked(), "group": self.group.isChecked(),
                    "hide_category": self.hide_category,
                    "widths": self.col_widths,
                    "sort": [self.col_keys[s], asc] if 0 <= s < len(self.col_keys) else None}
            st = layout_settings(QtCore)
            st.setValue("layout", json.dumps(data))
            st.sync()
        except Exception:
            pass

    def make_star_icons(self):
        """Favorite star drawn as an icon, not a text glyph: a fallback-font glyph in the text made Qt
        elide the whole name to "...". Blank icon of the same size keeps names aligned."""
        QtCore, QtGui = self.QtCore, self.QtGui
        transparent = qenum(QtCore.Qt, "GlobalColor", "transparent")
        size = 14
        star = QtGui.QPixmap(size, size)
        star.fill(transparent)
        painter = QtGui.QPainter(star)
        painter.setRenderHint(qenum(QtGui.QPainter, "RenderHint", "Antialiasing"))
        painter.setPen(qenum(QtCore.Qt, "PenStyle", "NoPen"))
        painter.setBrush(QtGui.QColor(240, 190, 30))
        c, outer, inner = size / 2.0, size / 2.0, size / 4.6
        points = []
        for i in range(10):
            radius = outer if i % 2 == 0 else inner
            angle = math.pi / 2 + i * math.pi / 5
            points.append(QtCore.QPointF(c + radius * math.cos(angle), c - radius * math.sin(angle)))
        painter.drawPolygon(QtGui.QPolygonF(points))
        painter.end()
        blank = QtGui.QPixmap(size, size)
        blank.fill(transparent)
        return QtGui.QIcon(star), QtGui.QIcon(blank)

    def clear_solo(self, *args):
        self.solo = set()
        self.solo_title = None
        self.apply_filter()

    def on_escape(self):
        if self.solo:
            self.clear_solo()
        else:
            self.dlg.close()

    def export_csv(self, *args):
        QtW, t = self.QtW, self.table
        default = os.path.join(os.path.expanduser("~"), "%s_%s.csv" % (
            ("plugin_inventory", "ae_versions", "drives")[self.view.currentIndex()], time.strftime("%Y-%m-%d")))
        path = QtW.QFileDialog.getSaveFileName(self.dlg, "Export CSV", default, "CSV files (*.csv)")
        path = path[0] if isinstance(path, (tuple, list)) else path   # Qt returns (path, filter)
        if not path:
            return
        cols = [c for c in range(t.columnCount()) if not t.isColumnHidden(c)]
        rows = [r for r in range(t.rowCount()) if not t.isRowHidden(r)]   # display (sorted) order
        try:
            with open(path, "w", newline="", encoding="utf-8") as fh:
                w = csv.writer(fh)
                w.writerow([" | ".join(self.header_lines[c]) for c in cols])
                for r in rows:
                    w.writerow([t.item(r, c).text() if t.item(r, c) else "" for c in cols])
            self.status.setText("Exported %d row(s) x %d machine(s) to %s" % (len(rows), len(cols) - FIXED_COLS, path))
        except Exception as e:
            self.status.setText("Export failed: %s" % e)

    def show(self):
        run = getattr(self.dlg, "exec_", None) or getattr(self.dlg, "exec")
        run()


# -- Plain-text fallback (no Qt binding available) -------------------------------
def text_report(machines):
    headers, rows = build_rows(machines)
    rows = [r for r in rows if "m" in r["flags"] or "o" in r["flags"]]
    out = ["%d plugin(s) missing or mismatched" % len(rows), ""]
    if not rows:
        return "\n".join(out)
    cols = ["Plugin"] + [h[0].replace("\n", " / ") for h in headers]
    table = [[r["name"]] + [c[0] for c in r["cells"]] for r in rows]
    widths = [max([len(cols[i])] + [len(t[i]) for t in table]) for i in range(len(cols))]
    out.append("  ".join(cols[i].ljust(widths[i]) for i in range(len(cols))))
    out.append("  ".join("-" * w for w in widths))
    for t in table:
        out.append("  ".join(t[i].ljust(widths[i]) for i in range(len(cols))))
    return "\n".join(out)


def CloseButtonPressed(*args):
    scriptDialog.CloseDialog()


def show_text(text):
    scriptDialog.SetTitle("Plugin inventory")
    scriptDialog.SetSize(1100, 680)
    scriptDialog.AddGrid()
    scriptDialog.AddControlToGrid("Report", "MultiLineTextControl", text, 0, 0)
    scriptDialog.EndGrid()
    scriptDialog.AddGrid()
    scriptDialog.AddHorizontalSpacerToGrid("Spacer", 0, 0)
    close = scriptDialog.AddControlToGrid("CloseButton", "ButtonControl", "Close", 0, 1, expand=False)
    close.ValueModified.connect(CloseButtonPressed)
    scriptDialog.EndGrid()
    scriptDialog.ShowDialog(True)


def parse_preselect(args):
    # Worker right-click shim passes selected worker names as one comma-separated argument
    names = []
    for a in args:
        for n in str(a).split(","):
            if n.strip():
                names.append(n.strip())
    return names


# -- Main -----------------------------------------------------------------------
def __main__(*args):
    global scriptDialog
    scriptDialog = DeadlineScriptDialog()
    try:
        preselect = parse_preselect(args)
        local = scan()
        machines = load_machines(local)
        if not [mc for mc in machines if not mc["local"]]:
            scriptDialog.ShowMessageBox("No worker inventories found. Enable the AEPluginInventory event "
                                        "plugin and restart the Workers.", "Plugin inventory")
            return
        qt = load_qt()
        if qt:
            PluginGrid(qt, machines, preselect, local).show()
        else:
            pre = set([p.lower() for p in preselect])
            pool = pick_default_pool(sorted(set([p for mc in machines for p in mc["pools"]])))
            shown = [mc for mc in machines
                     if (mc["local"] and [y for y in ae_years(mc["data"]) if y >= MIN_AE_VERSION]) or
                     (not mc["local"] and ((mc["label"].lower() in pre) if pre else
                                           (pool == ALL_POOLS or pool in mc["pools"])))]
            show_text(text_report(shown))
    except Exception:
        err = traceback.format_exc()
        try:
            with open(ERROR_LOG, "w") as fh:
                fh.write(err)
        except Exception:
            pass
        scriptDialog.ShowMessageBox("Plugin inventory error:\n\n" + err, "Plugin inventory")
