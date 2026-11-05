#!/usr/bin/env python3
# FontInstall.py
# Deadline plugin: installs the font files submitted with the job for the account the Worker
# runs as (per-user, no admin needed), then logs a result line for InstallFonts.py.
#   Windows: %LOCALAPPDATA%\Microsoft\Windows\Fonts + HKCU font registry entry
#   macOS:   ~/Library/Fonts
# Install: <Repository>/custom/plugins/FontInstall/  (this file + FontInstall.param)
# Version: 1.1

from __future__ import absolute_import
import os
import sys
import json
import shutil
import base64
import hashlib

from Deadline.Plugins import DeadlinePlugin, PluginType

MARKER = "FONTINSTALL_JSON:"
WINDOWS_FORMATS = (".ttf", ".otf", ".ttc", ".otc")
MAC_FORMATS = WINDOWS_FORMATS + (".dfont",)


def GetDeadlinePlugin():
    return FontInstallPlugin()


def CleanupDeadlinePlugin(deadlinePlugin):
    deadlinePlugin.Cleanup()


# ── Install ────────────────────────────────────────────────────────────────

def file_hash(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def user_fonts_dir():
    if sys.platform.startswith("win"):
        local = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
        return os.path.join(local, "Microsoft", "Windows", "Fonts")
    import pwd
    # Worker may run as a launchd daemon without HOME set, so ask the account database
    return os.path.join(pwd.getpwuid(os.getuid()).pw_dir, "Library", "Fonts")


def copy_font(src, dest_dir):
    """Returns 'installed', 'updated' or 'already installed'; raises on failure."""
    dest = os.path.join(dest_dir, os.path.basename(src))
    if os.path.isfile(dest):
        if file_hash(dest) == file_hash(src):
            return dest, "already installed"
        shutil.copyfile(src, dest)  # fails if the font is in use (e.g. open in a running AE)
        return dest, "updated"
    shutil.copyfile(src, dest)
    return dest, "installed"


def register_windows(dest):
    """Per-user registry entry so the font survives logoff, plus load it into this session."""
    import winreg
    import ctypes
    ext = os.path.splitext(dest)[1].lower()
    kind = "OpenType" if ext in (".otf", ".otc") else "TrueType"
    value_name = "%s (%s)" % (os.path.splitext(os.path.basename(dest))[0], kind)
    key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows NT\CurrentVersion\Fonts")
    try:
        winreg.SetValueEx(key, value_name, 0, winreg.REG_SZ, dest)
    finally:
        winreg.CloseKey(key)
    ctypes.windll.gdi32.AddFontResourceW(dest)


def notify_font_change():
    """Tell running Windows apps the font list changed (WM_FONTCHANGE)."""
    try:
        import ctypes
        ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001D, 0, 0, 0x0002, 2000, None)
    except Exception:
        pass


def install_fonts(paths):
    windows = sys.platform.startswith("win")
    formats = WINDOWS_FORMATS if windows else MAC_FORMATS
    dest_dir = user_fonts_dir()
    if not os.path.isdir(dest_dir):
        os.makedirs(dest_dir)

    results = []
    for src in paths:
        name = os.path.basename(src)
        if not name.lower().endswith(formats):
            results.append({"file": name, "status": "skipped", "detail": "format not supported on this OS"})
            continue
        try:
            dest, status = copy_font(src, dest_dir)
            if windows and status != "already installed":
                register_windows(dest)
            results.append({"file": name, "status": status, "detail": ""})
        except Exception as e:
            results.append({"file": name, "status": "failed", "detail": str(e)})
    if windows:
        notify_font_change()
    return dest_dir, results


# ── Deadline plugin ────────────────────────────────────────────────────────

class FontInstallPlugin(DeadlinePlugin):
    def __init__(self):
        self.InitializeProcessCallback += self.InitializeProcess
        self.RenderTasksCallback += self.RenderTasks

    def Cleanup(self):
        del self.InitializeProcessCallback
        del self.RenderTasksCallback

    def InitializeProcess(self):
        self.SingleFramesOnly = True
        self.PluginType = PluginType.Advanced

    def RenderTasks(self):
        data_dir = self.GetJobsDataDirectory()
        paths = [os.path.join(data_dir, f) for f in self.GetAuxiliaryFilenames()]
        dest_dir, results = install_fonts(paths)

        self.LogInfo("Font folder: " + dest_dir)
        for r in results:
            line = "%s: %s%s" % (r["file"], r["status"], (" - " + r["detail"]) if r["detail"] else "")
            if r["status"] == "failed":
                self.LogWarning(line)
            else:
                self.LogInfo(line)
        payload = {"folder": dest_dir, "results": results}
        self.LogInfo(MARKER + base64.b64encode(json.dumps(payload).encode("utf-8")).decode("ascii"))
