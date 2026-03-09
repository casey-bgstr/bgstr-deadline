// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
// v0.3.5
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME     = "AE Deadline Submitter";
    var INI_FILE        = "";
    var tempFolder      = "";
    var maximumPriority = 100;
    var isConnected     = false;
    var itemData        = [];
    var statusLocked    = false; // prevents reloadQueue from overwriting a submit result

    // Pool list — seeded from INI, refreshed live via Connect
    var poolList    = [];


    // ── Utilities ─────────────────────────────────────────────────────────────

    function trim(s) { return (s + "").replace(/^\s+|\s+$/g, ""); }

    function replaceAll(str, find, rep) {
        var r = str, i = r.indexOf(find);
        while (i != -1) { r = r.replace(find, rep); i = r.indexOf(find); }
        return r;
    }

    function parseBool(v)       { v = (v + "").toLowerCase(); return v == "1" || v == "t" || v == "true"; }
    function toBooleanString(v) { return v ? "true" : "false"; }

    function isLocal(path) {
        if (path.length < 2) return false;
        var d = path.substring(0, 1).toLowerCase();
        return d == "c" || d == "d" || d == "e";
    }

    function clampValue(val, lo, hi) {
        if (isNaN(val) || val < lo) return lo;
        if (val > hi) return hi;
        return Math.round(val);
    }

    function trimIllegalChars(s) { return s.replace(/([\*\?\|:\"<>\/\\%\xa3])/g, ""); }
    function truncatePath(p, n)  { return p.length <= n ? p : "\u2026" + p.substring(p.length - (n - 1)); }

    function deadlineStringToArray(str) {
        str = str.replace(/\r/g, "");
        var tmp = str.split("\n");
        var arr = [];
        for (var i = 0; i < tmp.length - 1; i++) arr.push(tmp[i]);
        return arr;
    }

    function IsMovieFormat(extension) {
        if (!extension) return false;
        var ext = extension.toLowerCase();
        return (ext == "mov" || ext == "avi" || ext == "mp4" || ext == "mxf" ||
                ext == "mpg" || ext == "mpeg" || ext == "wmv" || ext == "gif" ||
                ext == "wav" || ext == "mp3" || ext == "m4a" || ext == "rm"  ||
                ext == "flc" || ext == "flm" || ext == "vdr" || ext == "dvs" ||
                ext == "fb"  || ext == "omf" || ext == "omfi" || ext == "stm" ||
                ext == "tar" || ext == "vpr" || ext == "img");
    }

    // Strip AE's trailing frame number suffix and convert [####] -> ####
    function cleanOutputPath(path) {
        var dotIdx = path.lastIndexOf(".");
        if (dotIdx >= 0) {
            var afterDot = path.substring(dotIdx + 1);
            var extEnd = 0;
            while (extEnd < afterDot.length && (afterDot.charAt(extEnd) < "0" || afterDot.charAt(extEnd) > "9")) extEnd++;
            if (extEnd > 0 && extEnd < afterDot.length)
                path = path.substring(0, dotIdx + 1 + extEnd);
        }
        return path.replace("[#", "#").replace("#]", "#");
    }

    function parseJobId(result) {
        var lines = result.replace("\r", "").split("\n");
        for (var k = 0; k < lines.length; k++) {
            var idx = lines[k].indexOf("JobID=");
            if (idx >= 0) return lines[k].substring(idx + 6);
        }
        return "";
    }

    // Extract filename from full output path, preserving AE bracket notation.
    // e.g. "//server/out/Shot_v001.[####].exr0001" -> "Shot_v001.[####].exr"
    function getOutputFilename(fsName) {
        var p     = fsName.replace(/\\/g, "/");
        var fname = p.substring(p.lastIndexOf("/") + 1);
        // Strip trailing frame digits AE appends after the extension
        var dotIdx = fname.lastIndexOf(".");
        if (dotIdx >= 0) {
            var afterDot = fname.substring(dotIdx + 1);
            var extEnd = 0;
            while (extEnd < afterDot.length && (afterDot.charAt(extEnd) < "0" || afterDot.charAt(extEnd) > "9")) extEnd++;
            if (extEnd > 0 && extEnd < afterDot.length)
                fname = fname.substring(0, dotIdx + 1 + extEnd);
        }
        return fname;
    }

    // Resolve the deadlinecommand executable path once at load time and cache it.
    // Calling system.callSystem during dialog construction on Mac blocks the UI thread
    // and prevents the dialog from opening — so we resolve eagerly here, not lazily.
    var deadlineExePath = (function() {
        var bin = trim($.getenv("DEADLINE_PATH") || "");
        if (bin == "" && system.osName == "MacOS")
            bin = trim(system.callSystem("cat /Users/Shared/Thinkbox/DEADLINE_PATH"));
        if (system.osName == "MacOS") {
            // If env/file lookup succeeded use that bin dir; otherwise standard install location
            if (bin != "") return bin + "/deadlinecommand";
            return "/Applications/Thinkbox/Deadline10/DeadlineCommand10.app/Contents/MacOS/DeadlineCommand10";
        }
        if (bin == "") return "deadlinecommand";
        return bin + "\\deadlinecommand.exe";
    }());

    function getDeadlineExePath() { return deadlineExePath; }


    // ── deadlinecommand ───────────────────────────────────────────────────────

    function cleanUpResults(result, txt) {
        var idx = result.indexOf(txt);
        if (idx >= 0) {
            var eol = result.indexOf("\n", idx);
            if (eol >= 0) return result.substring(eol + 1);
        }
        return result;
    }

    function callDeadlineCommand(args, removeNewLineChars) {
        var exe    = getDeadlineExePath();
        var result = system.callSystem('"' + exe + '" ' + args);

        if (system.osName == "MacOS") {
            result = cleanUpResults(result, "Could not set X local modifiers");
            result = cleanUpResults(result, "Could not find platform independent libraries");
            result = cleanUpResults(result, "Could not find platform dependent libraries");
            result = cleanUpResults(result, "Consider setting $PYTHONHOME to");
            result = cleanUpResults(result, "using built-in colorscheme");
            result = cleanUpResults(result, "ln: ");
            result = cleanUpResults(result, "Permission denied");
        } else {
            result = cleanUpResults(result, "Qt: Untested Windows version 10.0 detected!");
        }

        if (removeNewLineChars) result = result.replace(/[\r\n]/g, "");
        return result;
    }


    // ── Temp folder ───────────────────────────────────────────────────────────

    function getTempFolder() {
        if (tempFolder != "") return tempFolder;
        try {
            var tf = trim(callDeadlineCommand("GetCurrentUserHomeDirectory", true));
            if (tf && tf != "") {
                tf = (system.osName == "MacOS") ? tf + "/temp/" : tf + "\\temp\\";
                Folder(tf).create();
                tempFolder = tf;
                return tempFolder;
            }
        } catch (e) {}
        var fallback = ($.getenv("TEMP") || $.getenv("TMP") || "C:\\Temp") + "\\";
        Folder(fallback).create();
        tempFolder = fallback;
        return tempFolder;
    }


    // ── INI persistence ───────────────────────────────────────────────────────

    function getIniFile() {
        if (INI_FILE != "") return INI_FILE;
        var base = $.getenv("APPDATA") || $.getenv("HOME") || "";
        var sep  = (system.osName == "MacOS") ? "/" : "\\";
        INI_FILE = base + sep + "ae_aerender_submission.ini";
        return INI_FILE;
    }

    function getIniSetting(key, def) {
        var value = def;
        var f = File(getIniFile());
        if (f.exists) {
            f.open("r");
            while (!f.eof) {
                var line = f.readln();
                var idx  = line.indexOf("=");
                if (idx > 0 && line.substring(0, idx) == key) { value = line.substring(idx + 1); break; }
            }
            f.close();
        }
        return value;
    }

    function setIniSetting(key, value) {
        var fn       = getIniFile();
        var existing = "";
        var f = File(fn);
        if (f.exists) { f.open("r"); existing = f.read() + "\n"; f.close(); }
        var lines = deadlineStringToArray(existing);
        var nf    = File(fn);
        nf.open("w");
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].length == 0) continue;
            var idx = lines[i].indexOf("=");
            if (idx > 0 && lines[i].substring(0, idx) != key) nf.writeln(lines[i]);
        }
        nf.writeln(key + "=" + value);
        nf.close();
    }


    // ── Load settings from INI ────────────────────────────────────────────────

    var initUseCompName     = false; // kept for INI back-compat read; not exposed in UI
    var initComment         = getIniSetting("Comment",        "");
    var initPool            = getIniSetting("Pool",           "none");
    var initPriority        = clampValue(parseInt(getIniSetting("Priority",      "50")),  0,    100);
    var initMachineLimit    = clampValue(parseInt(getIniSetting("MachineLimit",  "0")),   0,   9999);
    var initMachineList     = getIniSetting("MachineList",    "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initSubmitSuspended = parseBool(getIniSetting("SubmitSuspended", "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initAutoConnect     = parseBool(getIniSetting("AutoConnect",      "true"));
    var initMMREnabled      = parseBool(getIniSetting("MMREnabled",      "true"));
    var initMMRTaskCount    = clampValue(parseInt(getIniSetting("MMRTaskCount",  "5")),   2,   15);

    // ── Cross-platform path mapping (AEPX rewriting) ─────────────────────────
    // Each entry: "WinPath|MacPath" — stored in INI as PathMap0, PathMap1, etc.
    // Defaults seeded on first run; editable via Settings dialog.

    var PATH_MAP_MAX = 10;
    var DEFAULT_PATH_MAPS = [
        "J:\\|/Volumes/01_Jobs/",
        "Z:\\|/Volumes/BGSTR-ENCRYPT/",
        "R:\\|/Volumes/02_Assets/"
    ];

    var initPathMaps = [];
    for (var pm = 0; pm < PATH_MAP_MAX; pm++) {
        var pmVal = getIniSetting("PathMap" + pm, pm < DEFAULT_PATH_MAPS.length ? DEFAULT_PATH_MAPS[pm] : "");
        if (pmVal != "") initPathMaps.push(pmVal);
    }
    // If INI had nothing at all, seed with defaults
    if (initPathMaps.length == 0) {
        for (var pm = 0; pm < DEFAULT_PATH_MAPS.length; pm++) initPathMaps.push(DEFAULT_PATH_MAPS[pm]);
    }

    function savePathMapsToIni() {
        // Clear all slots, then write current entries
        for (var pm = 0; pm < PATH_MAP_MAX; pm++) setIniSetting("PathMap" + pm, "");
        for (var pm = 0; pm < initPathMaps.length; pm++) setIniSetting("PathMap" + pm, initPathMaps[pm]);
    }

    // Determine if we're on Mac or Windows
    var IS_MAC = (system.osName == "MacOS");

    // Rewrite the AEPX file with proper path mapping.
    // Operates on fullpath= attributes inside <fileReference> tags:
    //   - Swaps drive prefix (Win<->Mac based on submitting platform)
    //   - Converts separators (\ to / or / to \)
    //   - Updates platform= attribute to match the target
    // Does NOT touch http:// URLs or other XML content.
    function remapAepxPaths(aepxFile) {
        if (initPathMaps.length == 0) return;

        aepxFile.encoding = "UTF-8";
        aepxFile.open("r");
        var content = aepxFile.read();
        aepxFile.close();

        // Quick sanity check — if we can't find any fullpath attributes, bail
        if (content.indexOf('fullpath="') < 0) return;

        // Build mapping pairs based on submitting platform direction.
        // If submitting from Windows, workers might be Mac -> swap Win paths to Mac.
        // If submitting from Mac, workers might be Win -> swap Mac paths to Win.
        // We do BOTH directions so the AEPX works regardless of which worker picks it up.
        // Deadline's own path mapping on the worker will handle the project-level path;
        // we handle the internal footage paths here.
        //
        // Strategy: normalise all fullpath values to the OTHER platform's format,
        // since Deadline's worker-side mapper will convert them back if needed.
        // Actually — we can't know which platform the worker is. So instead we
        // normalise all paths to use forward slashes and the Mac mount points,
        // because Deadline's worker-side mapper can then convert /Volumes/X -> Z:\
        // for Windows workers using the standard Mapped Paths config.

        // Build the replacement table: Windows prefix -> Mac prefix
        var winToMac = [];
        for (var m = 0; m < initPathMaps.length; m++) {
            var pair = initPathMaps[m].split("|");
            if (pair.length != 2) continue;
            var win = pair[0];
            var mac = pair[1];
            // Normalise: ensure trailing separator
            if (win.charAt(win.length - 1) != "\\" && win.charAt(win.length - 1) != "/") win += "\\";
            if (mac.charAt(mac.length - 1) != "/") mac += "/";
            winToMac.push({ win: win, mac: mac });
        }

        // Process each <fileReference ... /> tag's fullpath attribute
        // Pattern: fullpath="..." — we replace the value between quotes
        var out = [];
        var cursor = 0;

        while (cursor < content.length) {
            // Find next fullpath="
            var fpIdx = content.indexOf('fullpath="', cursor);
            if (fpIdx < 0) {
                out.push(content.substring(cursor));
                break;
            }

            // Copy everything up to and including fullpath="
            var valStart = fpIdx + 10; // length of 'fullpath="'
            out.push(content.substring(cursor, valStart));

            // Find closing quote
            var valEnd = content.indexOf('"', valStart);
            if (valEnd < 0) {
                out.push(content.substring(valStart));
                break;
            }

            var origPath = content.substring(valStart, valEnd);
            var newPath  = origPath;

            // Try Windows -> Mac replacement
            for (var m = 0; m < winToMac.length; m++) {
                var winPfx = winToMac[m].win;
                // Case-insensitive prefix check (Windows drives are case-insensitive)
                if (origPath.substring(0, winPfx.length).toLowerCase() == winPfx.toLowerCase()) {
                    newPath = winToMac[m].mac + origPath.substring(winPfx.length);
                    break;
                }
                // Also check with forward-slash variant of Windows prefix (Z:/)
                var winFwd = winPfx.replace(/\\/g, "/");
                if (origPath.substring(0, winFwd.length).toLowerCase() == winFwd.toLowerCase()) {
                    newPath = winToMac[m].mac + origPath.substring(winFwd.length);
                    break;
                }
            }

            // Convert all backslashes to forward slashes in the path
            newPath = newPath.replace(/\\/g, "/");

            out.push(newPath);
            cursor = valEnd; // cursor now at the closing quote
        }

        content = out.join("");

        // Fix platform= attributes inside <fileReference> tags.
        // Replace platform="Win" with platform="Mac" for the normalised paths.
        // Scoped: only in <fileReference> tags, not elsewhere in the XML.
        var result = [];
        cursor = 0;
        while (cursor < content.length) {
            var frIdx = content.indexOf("<fileReference ", cursor);
            if (frIdx < 0) {
                result.push(content.substring(cursor));
                break;
            }
            var frEnd = content.indexOf("/>", frIdx);
            if (frEnd < 0) frEnd = content.indexOf(">", frIdx);
            if (frEnd < 0) {
                result.push(content.substring(cursor));
                break;
            }
            frEnd += 2; // include the />

            // Copy up to this tag
            result.push(content.substring(cursor, frIdx));
            // Get the tag content and replace platform="Win" with platform="Mac"
            var tag = content.substring(frIdx, frEnd);
            tag = tag.replace('platform="Win"', 'platform="Mac"');
            result.push(tag);
            cursor = frEnd;
        }

        content = result.join("");

        // DEBUG — check result after remapping
        var dbgIdx2 = content.indexOf('fullpath="');
        var dbgEnd2 = content.indexOf('"', dbgIdx2 + 10);
        var dbgAfter = (dbgIdx2 >= 0 && dbgEnd2 >= 0) ? content.substring(dbgIdx2 + 10, dbgEnd2) : "(not found)";
        alert("AEPX post-remap:\nContent length: " + content.length
            + "\nFirst fullpath after remap: " + dbgAfter.substring(0, 80)
            + "\nContains Z:\\: " + (content.indexOf("Z:\\") >= 0)
            + "\nContains /Volumes/: " + (content.indexOf("/Volumes/") >= 0));

        // Write the remapped AEPX
        aepxFile.encoding = "UTF-8";
        aepxFile.open("w");
        aepxFile.write(content);
        aepxFile.close();
    }

    // Seed pool list from saved value (populated live on Connect)
    poolList = [initPool];


    // ── Validation ────────────────────────────────────────────────────────────

    function GetQueuedCompCount() {
        if (!app.project) return 0;
        var n = 0;
        for (var i = 1; i <= app.project.renderQueue.numItems; i++)
            if (app.project.renderQueue.item(i).status == RQItemStatus.QUEUED) n++;
        return n;
    }

    function checkForDuplicateComps() {
        for (var i = 1; i < app.project.renderQueue.numItems; i++) {
            if (app.project.renderQueue.item(i).status != RQItemStatus.QUEUED) continue;
            var n1 = app.project.renderQueue.item(i).comp.name;
            for (var j = i + 1; j <= app.project.renderQueue.numItems; j++) {
                if (app.project.renderQueue.item(j).status != RQItemStatus.QUEUED) continue;
                if (n1 == app.project.renderQueue.item(j).comp.name) return true;
            }
        }
        return false;
    }

    function checkForWhiteSpaceCompName() {
        var r = [];
        for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
            if (app.project.renderQueue.item(i).status != RQItemStatus.QUEUED) continue;
            var n = app.project.renderQueue.item(i).comp.name;
            if (n.length != trim(n).length) r.push(n);
        }
        return r;
    }

    function checkForIllegalCharCompName() {
        var r = [];
        for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
            if (app.project.renderQueue.item(i).status != RQItemStatus.QUEUED) continue;
            var n = app.project.renderQueue.item(i).comp.name;
            if (n.length != trimIllegalChars(n).length) r.push(n);
        }
        return r;
    }


    // ── Queue introspection ───────────────────────────────────────────────────

    function collectQueueItems(mmrEnabled, mmrTaskCount) {
        var items = [];
        if (!app.project) return items;

        for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
            var rq = app.project.renderQueue.item(i);
            if (rq.status != RQItemStatus.QUEUED) continue;

            var fd  = rq.comp.frameDuration;
            var fo  = app.project.displayStartFrame;
            var dst = rq.comp.displayStartTime;
            var sf, ef;
            if (dst == undefined) {
                sf = fo + Math.round(rq.comp.workAreaStart    / fd);
                ef = sf + Math.round(rq.comp.workAreaDuration / fd) - 1;
            } else {
                sf = fo + Math.round(dst / fd) + Math.round(rq.timeSpanStart    / fd);
                ef = sf +                        Math.round(rq.timeSpanDuration / fd) - 1;
            }

            var isMovie = false;
            for (var j = 1; j <= rq.numOutputModules; j++) {
                var p   = rq.outputModule(j).file.fsName;
                var dot = p.lastIndexOf(".");
                var ext = dot >= 0 ? p.substring(dot + 1) : "";
                if (IsMovieFormat(ext)) { isMovie = true; break; }
            }

            // Image sequences: auto-assign MMR when enabled. Movies: always single-machine.
            var mode = isMovie ? "Movie" : (mmrEnabled ? "Multi" : "Single");

            items.push({
                rqIndex:          i,
                compName:         rq.comp.name,
                fps:              rq.comp.frameRate,
                startFrame:       sf,
                endFrame:         ef,
                outputPath:       rq.outputModule(1).file.fsName,
                outputFilename:   getOutputFilename(rq.outputModule(1).file.fsName),
                numOutputModules: rq.numOutputModules,
                isMovie:          isMovie,
                mode:             mode,
                taskCount:        mmrTaskCount
            });
        }
        return items;
    }


    // ── Build panel ───────────────────────────────────────────────────────────

    var panel = (thisObj instanceof Panel)
        ? thisObj
        : new Window("palette", SCRIPT_NAME, undefined, { resizeable: true });

    panel.orientation   = "column";
    panel.alignChildren = ["fill", "top"];
    panel.spacing       = 4;   // tight — no gaps between sections
    panel.margins       = 10;


    // ── Toolbar: gear + connection status ─────────────────────────────────────

    var toolbar = panel.add("group");
    toolbar.orientation   = "row";
    toolbar.alignChildren = ["left", "center"];
    toolbar.alignment     = ["fill", "top"];
    toolbar.spacing       = 6;
    toolbar.margins       = [0, 0, 0, 0];

    var btnGear  = toolbar.add("button", undefined, "\u2699");
    btnGear.size = [34, 26];
    btnGear.helpTip = "Open settings.";

    var stConn = toolbar.add("statictext", undefined, "Not Connected");
    stConn.alignment = ["left", "center"];
    stConn.graphics.foregroundColor = stConn.graphics.newPen(
        stConn.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

    // Spacer pushes version label to the right
    var tbSpacer = toolbar.add("group");
    tbSpacer.alignment = ["fill", "center"];

    var stVersion = toolbar.add("statictext", undefined, "v0.3.4");
    stVersion.alignment = ["right", "center"];
    stVersion.helpTip   = "AE Deadline Submitter v0.3.4";
    stVersion.graphics.foregroundColor = stVersion.graphics.newPen(
        stVersion.graphics.PenType.SOLID_COLOR, [0.4, 0.4, 0.4], 1);

    function updateConnStatus() {
        if (isConnected) {
            stConn.text = "Connected";
            stConn.graphics.foregroundColor = stConn.graphics.newPen(
                stConn.graphics.PenType.SOLID_COLOR, [0.2, 0.8, 0.4], 1);
        } else {
            stConn.text = "Not Connected";
            stConn.graphics.foregroundColor = stConn.graphics.newPen(
                stConn.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);
        }
    }

    // On Mac, dialogs spawned directly from a button onClick in a docked panel fail silently.
    // Deferring via scheduleTask pushes the call off the event stack, fixing it on both platforms.
    btnGear.onClick = function() {
        app.scheduleTask("try { if (app.__aeSubmitOpenSettings) { app.__aeSubmitOpenSettings(); } } catch(e) {}", 0, false);
    };
    app.__aeSubmitOpenSettings = function() { openSettings(); };


    // ── Job panel ─────────────────────────────────────────────────────────────

    var jobP = panel.add("panel", undefined, "Job");
    jobP.orientation   = "column";
    jobP.alignChildren = ["fill", "top"];
    jobP.margins       = [10, 16, 10, 8];
    jobP.spacing       = 5;

    // Row 1: Name
    var nameRow = jobP.add("group");
    nameRow.orientation   = "row";
    nameRow.alignChildren = ["left", "center"];
    nameRow.alignment     = ["fill", "top"];
    var stNameLabel = nameRow.add("statictext", undefined, "Name");
    stNameLabel.size = [54, 20];
    var projDisplay = (app.project && app.project.file)
        ? replaceAll(app.project.file.name, "%20", " ") : "Untitled";
    var jobNameEdit = nameRow.add("edittext", undefined, projDisplay);
    jobNameEdit.alignment = ["fill", "center"];
    jobNameEdit.helpTip   = "Job name prefix. Each item submits as \"<prefix> \u2014 <comp> [RQ#]\".";

    // Row 2: Priority
    var priRow = jobP.add("group");
    priRow.orientation   = "row";
    priRow.alignChildren = ["left", "center"];
    priRow.alignment     = ["fill", "top"];
    var stPriLabel = priRow.add("statictext", undefined, "Priority");
    stPriLabel.size = [54, 20];
    var etPri = priRow.add("edittext", undefined, initPriority + "");
    etPri.size    = [40, 20];
    etPri.helpTip = "Job priority 0\u2013100 (0 = lowest).";
    etPri.onChange = function() {
        this.text = clampValue(parseInt(this.text), 0, maximumPriority) + "";
    };


    // ── Queue panel ───────────────────────────────────────────────────────────

    var queueP = panel.add("panel", undefined, "Queue");
    queueP.orientation   = "column";
    queueP.alignChildren = ["fill", "top"];
    queueP.margins       = [10, 16, 10, 8];
    queueP.spacing       = 4;

    // Columns: # | Filename | Frames
    var queueList = queueP.add("listbox", undefined, undefined, {
        numberOfColumns: 3,
        showHeaders:     true,
        columnTitles:    ["#",  "Filename",  "Frames"],
        columnWidths:    [24,   280,          80]
    });
    queueList.alignment     = ["fill", "fill"];
    queueList.preferredSize = [-1, 180];

    function refreshQueueList() {
        var selIdx = queueList.selection ? queueList.selection.index : undefined;
        queueList.removeAll();
        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var li = queueList.add("item", (i + 1) + "");
            li.subItems[0].text = d.outputFilename;
            li.subItems[1].text = d.startFrame + "-" + d.endFrame;
        }
        if (selIdx != undefined && selIdx >= 0 && selIdx < itemData.length)
            queueList.selection = selIdx;
    }

    // Timestamp sits flush-right below the listbox
    var updateRow = queueP.add("group");
    updateRow.orientation   = "row";
    updateRow.alignChildren = ["right", "center"];
    updateRow.alignment     = ["fill", "top"];
    var stLastUpdate       = updateRow.add("statictext", undefined, "");
    stLastUpdate.alignment = ["right", "center"];
    stLastUpdate.graphics.foregroundColor = stLastUpdate.graphics.newPen(
        stLastUpdate.graphics.PenType.SOLID_COLOR, [0.4, 0.4, 0.4], 1);


    // ── Submit button ─────────────────────────────────────────────────────────

    var btnSubmit = panel.add("button", undefined, "Submit to Deadline");
    btnSubmit.alignment = ["fill", "top"];
    btnSubmit.helpTip   = "Save project and submit all queued render queue items to Deadline.";
    btnSubmit.onClick   = function() {
        try { submitMain(); } catch (e) {
            setStatus("Submit error: " + e.message, "error");
            alert(SCRIPT_NAME + " \u2014 submit error:\n" + e.message + "\n(line " + e.line + ")");
        }
    };


    // ── Inline status ─────────────────────────────────────────────────────────

    var stStatus    = panel.add("statictext", undefined, "");
    stStatus.alignment = ["fill", "center"];
    stStatus.justify   = "center";
    stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
        stStatus.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

    function setStatus(msg, state) {
        stStatus.text = msg;
        var col;
        if      (state == "running") col = [0.4,  0.6,  1.0 ];
        else if (state == "success") col = [0.2,  0.8,  0.4 ];
        else if (state == "error")   col = [1.0,  0.3,  0.3 ];
        else                         col = [0.55, 0.55, 0.55];
        stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
            stStatus.graphics.PenType.SOLID_COLOR, col, 1);
    }

    function updateQueueStatus() {
        var n = itemData.length;
        setStatus(n + (n == 1 ? " item queued." : " items queued."), "idle");
    }


    // ── Queue reload ──────────────────────────────────────────────────────────

    function reloadQueue() {
        try {
        var prevCount = itemData.length;
        itemData = collectQueueItems(initMMREnabled, initMMRTaskCount);

        if (app.project && app.project.file)
            jobNameEdit.text = replaceAll(app.project.file.name, "%20", " ");

        refreshQueueList();

        // Unlock submit-result status only when the queue size changes
        if (itemData.length != prevCount) statusLocked = false;
        if (!statusLocked) updateQueueStatus();

        var now = new Date();
        var h = now.getHours(), m = now.getMinutes(), s = now.getSeconds();
        stLastUpdate.text = "Updated "
            + (h < 10 ? "0" : "") + h + ":"
            + (m < 10 ? "0" : "") + m + ":"
            + (s < 10 ? "0" : "") + s;
        } catch(e) {} // silently swallow tick errors (e.g. if AE is mid-dialog)
    }


    // ── Settings dialog ───────────────────────────────────────────────────────

    function openSettings() {
        var dlg = new Window("dialog", "Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing       = 8;
        dlg.margins       = 14;

        var DLS = [120, 20]; // label column width

        function makeRow(parent) {
            var g = parent.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.alignment     = ["fill", "top"];
            return g;
        }
        function addLabel(g, text) {
            var st = g.add("statictext", undefined, text); st.size = DLS; return st;
        }
        function makeEditRow(parent, label, val) {
            var g  = makeRow(parent); addLabel(g, label);
            var et = g.add("edittext", undefined, val + ""); et.alignment = ["fill", "center"];
            return et;
        }
        function makeNumRow(parent, label, val, lo, hi) {
            var g  = makeRow(parent); addLabel(g, label);
            var et = g.add("edittext", undefined, val + ""); et.size = [52, 20];
            et.onChange = function() { this.text = clampValue(parseInt(this.text), lo, hi) + ""; };
            return { edit: et };
        }
        function makeDropdownRow(parent, label, items, sticky) {
            var g  = makeRow(parent); addLabel(g, label);
            var dd = g.add("dropdownlist", undefined); dd.alignment = ["fill", "center"];
            for (var i = 0; i < items.length; i++) dd.add("item", items[i]);
            if (dd.items.length == 0) dd.add("item", "none");
            dd.selection = 0;
            for (var i = 0; i < dd.items.length; i++)
                if (dd.items[i].text == sticky) { dd.selection = i; break; }
            return dd;
        }

        // ── 1. Image Sequence Handling ─────────────────────────────────────
        var mmrP = dlg.add("panel", undefined, "Image Sequence Handling");
        mmrP.orientation = "column"; mmrP.alignChildren = ["fill", "top"];
        mmrP.margins = [10, 16, 10, 8]; mmrP.spacing = 6;

        var cbMMR    = mmrP.add("checkbox", undefined, "Multi-Machine Rendering (MMR) by default");
        cbMMR.value   = initMMREnabled;
        cbMMR.helpTip = "Image sequences are submitted with MMR active \u2014 frames distributed across workers in parallel.\nRequires \"Skip Existing Files\" in each comp's Render Settings.";

        // Number on left, label on right
        var mmrTaskRow = (function() {
            var g = mmrP.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.alignment     = ["fill", "top"];
            var et = g.add("edittext", undefined, clampValue(initMMRTaskCount, 2, 15) + "");
            et.size = [52, 20];
            et.onChange = function() { this.text = clampValue(parseInt(this.text), 2, 15) + ""; };
            et.helpTip = "Number of Deadline tasks (workers) to split the frame range across. Max 15.";
            g.add("statictext", undefined, "Worker / Task Count");
            return { edit: et };
        }());
        mmrTaskRow.edit.enabled = initMMREnabled;

        cbMMR.onClick = function() {
            mmrTaskRow.edit.enabled = this.value;
        };

        // ── 2. Workers ─────────────────────────────────────────────────────
        var workP = dlg.add("panel", undefined, "Workers");
        workP.orientation = "column"; workP.alignChildren = ["fill", "top"];
        workP.margins = [10, 16, 10, 8]; workP.spacing = 6;

        // Machine List — label then full-width edittext + browse on next row
        makeRow(workP).add("statictext", undefined, "Machine List");
        var machInputRow = makeRow(workP);
        var etMachList   = machInputRow.add("edittext", undefined, initMachineList);
        etMachList.alignment = ["fill", "center"];
        etMachList.helpTip   = "Comma-separated machine names for allow/deny filtering.";
        var btMachBrowse = machInputRow.add("button", undefined, "\u2026");
        btMachBrowse.size    = [28, 20];
        btMachBrowse.helpTip = "Browse Deadline machine list.";
        btMachBrowse.onClick = function() {
            var r = callDeadlineCommand('-selectmachinelist "' + etMachList.text + '"').replace(/[\r\n]/g, "");
            if (r.indexOf("Action was cancelled by user") == -1) etMachList.text = r;
        };

        var mlRow = makeNumRow(workP, "Machine Limit", initMachineLimit, 0, 9999);
        mlRow.edit.helpTip = "Maximum machines per job (0 = unlimited).";

        var flagRow = makeRow(workP); flagRow.spacing = 14;
        var cbDenyList  = flagRow.add("checkbox", undefined, "Machine list is deny list");
        cbDenyList.value  = initIsBlacklist;
        var cbSuspended = flagRow.add("checkbox", undefined, "Submit as suspended");
        cbSuspended.value = initSubmitSuspended;

        // ── 3. Job Details (includes Pool/Secondary Pool) ──────────────────
        var detP = dlg.add("panel", undefined, "Job Details");
        detP.orientation = "column"; detP.alignChildren = ["fill", "top"];
        detP.margins = [10, 16, 10, 8]; detP.spacing = 6;

        // Pool dropdown lives here — refreshed by Connect in the Deadline panel below
        var ddPool    = makeDropdownRow(detP, "Pool", poolList, initPool);

        var etComment = makeEditRow(detP, "Comment", initComment);

        var cbMissing    = detP.add("checkbox", undefined, "Continue on missing footage");
        cbMissing.value   = initMissingFootage;
        cbMissing.helpTip = "Allow aerender to continue if footage files are missing on the worker.";

        // ── 4. Deadline Connection ─────────────────────────────────────────
        var connP = dlg.add("panel", undefined, "Deadline Connection");
        connP.orientation = "column"; connP.alignChildren = ["fill", "top"];
        connP.margins = [10, 16, 10, 8]; connP.spacing = 6;

        // Connect button + auto-connect checkbox + inline status on one row
        var connBtnRow = makeRow(connP);
        var btnConnect = connBtnRow.add("button", undefined, "Connect");
        btnConnect.size    = [80, 22];
        btnConnect.helpTip = "Connect to Deadline and fetch available pools.";
        var cbAutoConn = connBtnRow.add("checkbox", undefined, "Auto-Connect on Startup");
        cbAutoConn.value   = initAutoConnect;
        cbAutoConn.helpTip = "Automatically connect to Deadline when the panel loads.";
        var stDlgConn  = connBtnRow.add("statictext", undefined,
            isConnected ? "Connected" : "Not connected");
        stDlgConn.alignment = ["fill", "center"];
        stDlgConn.graphics.foregroundColor = stDlgConn.graphics.newPen(
            stDlgConn.graphics.PenType.SOLID_COLOR,
            isConnected ? [0.2, 0.8, 0.4] : [0.55, 0.55, 0.55], 1);

        // Filepath shown inline below the button row
        var stDeadlinePath = connP.add("statictext", undefined, getDeadlineExePath());
        stDeadlinePath.alignment  = ["fill", "center"];
        stDeadlinePath.helpTip    = "Resolved path to deadlinecommand.";
        stDeadlinePath.graphics.foregroundColor = stDeadlinePath.graphics.newPen(
            stDeadlinePath.graphics.PenType.SOLID_COLOR, [0.45, 0.45, 0.45], 1);

        btnConnect.onClick = function() {
            btnConnect.enabled = false;
            stDlgConn.text = "Connecting\u2026";
            stDlgConn.graphics.foregroundColor = stDlgConn.graphics.newPen(
                stDlgConn.graphics.PenType.SOLID_COLOR, [0.4, 0.6, 1.0], 1);
            try {
                var pools = deadlineStringToArray(callDeadlineCommand("-pools"));
                var maxP  = parseInt(callDeadlineCommand("-getmaximumpriority"));

                if (!isNaN(maxP) && maxP > 0) {
                    maximumPriority = maxP;
                    etPri.text = clampValue(parseInt(etPri.text), 0, maximumPriority) + "";
                }

                function repopulate(dd, items, sticky) {
                    dd.removeAll();
                    for (var i = 0; i < items.length; i++) dd.add("item", items[i]);
                    if (dd.items.length == 0) dd.add("item", "none");
                    dd.selection = 0;
                    for (var i = 0; i < dd.items.length; i++)
                        if (dd.items[i].text == sticky) { dd.selection = i; break; }
                }

                poolList = pools;
                repopulate(ddPool, poolList, initPool);

                // Update the path label in case it resolved differently
                stDeadlinePath.text = getDeadlineExePath();

                isConnected = true;
                stDlgConn.text = "Connected \u2014 " + pools.length + " pools";
                stDlgConn.graphics.foregroundColor = stDlgConn.graphics.newPen(
                    stDlgConn.graphics.PenType.SOLID_COLOR, [0.2, 0.8, 0.4], 1);
            } catch (e) {
                stDlgConn.text = "Error: " + e.message;
                stDlgConn.graphics.foregroundColor = stDlgConn.graphics.newPen(
                    stDlgConn.graphics.PenType.SOLID_COLOR, [1.0, 0.3, 0.3], 1);
            }
            btnConnect.enabled = true;
        };

        // ── 5. Cross-Platform Path Mapping ──────────────────────────────────
        var pmP = dlg.add("panel", undefined, "Cross-Platform Path Mapping");
        pmP.orientation = "column"; pmP.alignChildren = ["fill", "top"];
        pmP.margins = [10, 16, 10, 8]; pmP.spacing = 6;

        var pmHint = pmP.add("statictext", undefined,
            "Windows path | Mac path (one pair per row)");
        pmHint.graphics.foregroundColor = pmHint.graphics.newPen(
            pmHint.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

        // Editable list — one edittext per mapping, plus add/remove buttons
        var pmList = pmP.add("group");
        pmList.orientation = "column"; pmList.alignChildren = ["fill", "top"];
        pmList.spacing = 3;

        var pmEdits = []; // array of edittext controls

        function addPathMapRow(value) {
            var g  = pmList.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.alignment     = ["fill", "top"];
            var et = g.add("edittext", undefined, value || "");
            et.alignment  = ["fill", "center"];
            et.characters = 50;
            et.helpTip    = "Format: J:\\|/Volumes/01_Jobs/";
            var btnRm = g.add("button", undefined, "\u2212"); // minus sign
            btnRm.size    = [24, 20];
            btnRm.helpTip = "Remove this mapping.";
            btnRm.onClick = function() {
                // Find index of this row and remove it
                for (var r = 0; r < pmEdits.length; r++) {
                    if (pmEdits[r].group === g) {
                        pmList.remove(g);
                        pmEdits.splice(r, 1);
                        dlg.layout.layout(true);
                        break;
                    }
                }
            };
            pmEdits.push({ edit: et, group: g });
            return et;
        }

        // Populate from current settings
        for (var pm = 0; pm < initPathMaps.length; pm++) addPathMapRow(initPathMaps[pm]);

        var pmBtnRow = pmP.add("group");
        pmBtnRow.orientation   = "row";
        pmBtnRow.alignChildren = ["left", "center"];
        var btnAddMap = pmBtnRow.add("button", undefined, "+ Add mapping");
        btnAddMap.size    = [120, 22];
        btnAddMap.helpTip = "Add a new Win|Mac path mapping pair.";
        btnAddMap.onClick = function() {
            if (pmEdits.length >= PATH_MAP_MAX) return;
            addPathMapRow("");
            dlg.layout.layout(true);
        };

        // ── Save / Cancel ──────────────────────────────────────────────────
        var dlgBtnRow = dlg.add("group");
        dlgBtnRow.orientation   = "row";
        dlgBtnRow.alignment     = ["fill", "bottom"];
        dlgBtnRow.alignChildren = ["right", "center"];
        dlgBtnRow.add("button", undefined, "Cancel", { name: "cancel" }).onClick =
            function() { dlg.close(0); };
        var btnSave = dlgBtnRow.add("button", undefined, "Save", { name: "ok" });

        btnSave.onClick = function() {
            initAutoConnect     = cbAutoConn.value;
            initPool            = ddPool.selection    ? ddPool.selection.text    : initPool;
            initComment         = etComment.text;
            initMissingFootage  = cbMissing.value;
            initMachineLimit    = clampValue(parseInt(mlRow.edit.text),      0, 9999);
            initMachineList     = etMachList.text;
            initIsBlacklist     = cbDenyList.value;
            initSubmitSuspended = cbSuspended.value;
            initMMREnabled      = cbMMR.value;
            initMMRTaskCount    = clampValue(parseInt(mmrTaskRow.edit.text), 2, 15);

            // Collect path mappings — skip empty rows
            initPathMaps = [];
            for (var pm = 0; pm < pmEdits.length; pm++) {
                var val = trim(pmEdits[pm].edit.text);
                if (val != "" && val.indexOf("|") > 0) initPathMaps.push(val);
            }

            setIniSetting("AutoConnect",     toBooleanString(initAutoConnect));
            setIniSetting("Pool",            initPool);
            setIniSetting("Priority",        clampValue(parseInt(etPri.text), 0, maximumPriority) + "");
            setIniSetting("Comment",         initComment);
            setIniSetting("MissingFootage",  toBooleanString(initMissingFootage));
            setIniSetting("MachineLimit",    initMachineLimit    + "");
            setIniSetting("MachineList",     initMachineList);
            setIniSetting("IsBlacklist",     toBooleanString(initIsBlacklist));
            setIniSetting("SubmitSuspended", toBooleanString(initSubmitSuspended));
            setIniSetting("MMREnabled",      toBooleanString(initMMREnabled));
            setIniSetting("MMRTaskCount",    initMMRTaskCount    + "");
            savePathMapsToIni();

            dlg.close(1);
        };

        dlg.center();
        var result = dlg.show();

        updateConnStatus();
        reloadQueue();
        return result;
    }


    // ── Submit logic ──────────────────────────────────────────────────────────

    function submitMain() {
        statusLocked = false;
        reloadQueue();

        if (!app.project)       { alert("A project must be open."); return; }
        if (!app.project.file)  { alert("Save the project before submitting."); return; }
        if (GetQueuedCompCount() == 0) { alert("No items are queued in the render queue."); return; }

        var ws = checkForWhiteSpaceCompName();
        if (ws.length > 0) { alert("Comp names with leading/trailing whitespace:\n" + ws.join("\n")); return; }
        var il = checkForIllegalCharCompName();
        if (il.length > 0) { alert("Comp names with illegal characters:\n"          + il.join("\n")); return; }
        if (checkForDuplicateComps()) {
            alert("Duplicate comp names detected in the render queue.\n" +
                  "Deadline's AfterEffects plugin identifies comps by name \u2014 duplicates will cause incorrect renders.");
            return;
        }

        for (var i = 0; i < itemData.length; i++) {
            if (itemData[i].startFrame > itemData[i].endFrame) {
                alert("Invalid frame range for: " + itemData[i].compName); return;
            }
        }

        for (var i = 0; i < itemData.length; i++) {
            if (isLocal(itemData[i].outputPath)) {
                if (!confirm("Output path for \"" + itemData[i].compName + "\" appears to be local:\n" +
                             itemData[i].outputPath + "\n\nFarm workers may not reach it. Continue?")) return;
                break;
            }
        }

        if (isLocal(app.project.file.fsName))
            if (!confirm("Project file is on a local drive. Farm workers may not be able to read it. Continue?"))
                return;

        app.project.save(app.project.file);

        // Export an AEPX (XML) copy so Deadline's worker-side path mapping can
        // remap footage paths inside the project (binary AEP is opaque to it).
        // This fixes cross-platform .mov relinking on mixed Win/Mac farms.
        var aepFile  = app.project.file;
        var aepxName = aepFile.name.replace(/\.aep$/i, ".aepx");
        var aepxFile = new File(aepFile.parent.fsName + "/" + aepxName);
        setStatus("Exporting AEPX for cross-platform path mapping\u2026", "running");
        app.project.save(aepxFile);
        // Restore the project back to the original .aep so AE doesn't
        // continue working in .aepx mode
        app.project.save(aepFile);

        // Rewrite footage paths inside the AEPX for cross-platform compatibility
        setStatus("Remapping AEPX paths\u2026", "running");
        remapAepxPaths(aepxFile);

        // Connect lazily if not already connected
        if (!isConnected) {
            setStatus("Connecting to Deadline\u2026", "running");
            try {
                var pools = deadlineStringToArray(callDeadlineCommand("-pools"));
                var maxP  = parseInt(callDeadlineCommand("-getmaximumpriority"));
                if (!isNaN(maxP) && maxP > 0) {
                    maximumPriority = maxP;
                    etPri.text = clampValue(parseInt(etPri.text), 0, maximumPriority) + "";
                }
                poolList    = pools;
                isConnected = true;
                updateConnStatus();
            } catch (e) {
                setStatus("Cannot connect to Deadline: " + e.message, "error");
                return;
            }
        }

        var tf    = getTempFolder();
        var ppath = aepxFile.fsName; // submit the AEPX, not the AEP
        var pname = replaceAll(app.project.file.name, "%20", " ");
        var now   = new Date();
        var stamp = now.getFullYear() + "-"
            + ("0" + (now.getMonth() + 1)).slice(-2) + "-"
            + ("0" + now.getDate()).slice(-2) + " "
            + ("0" + now.getHours()).slice(-2) + ":"
            + ("0" + now.getMinutes()).slice(-2);
        var batch = pname + " (" + stamp + ")";

        var aeVer = app.version.substring(0, app.version.indexOf("x"));
        while (aeVer.indexOf(".") != aeVer.lastIndexOf("."))
            aeVer = aeVer.substring(0, aeVer.lastIndexOf("."));

        var pri   = clampValue(parseInt(etPri.text), 0, maximumPriority);
        var numOK = 0, lastResult = "";

        setStatus("Submitting " + itemData.length + " job" + (itemData.length == 1 ? "" : "s") + "\u2026", "running");

        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var rq = app.project.renderQueue.item(d.rqIndex);
            if (rq.status != RQItemStatus.QUEUED) continue;

            var jn = d.compName + " [" + d.rqIndex + "]";
            if (d.mode == "Multi")
                jn += " (MMR frames " + d.startFrame + "-" + d.endFrame + ")";

            // ── JobInfo ────────────────────────────────────────────────────
            var si = File(tf + "ae_submit_info.job"); si.open("w");
            si.writeln("Plugin=AfterEffects");
            si.writeln("Name="          + jn);
            si.writeln("BatchName="     + batch);
            si.writeln("Comment="       + initComment);
            si.writeln("Group=none");
            si.writeln("Pool="          + initPool);
            si.writeln("Priority="      + pri);
            si.writeln("ConcurrentTasks=1");
            si.writeln(initIsBlacklist ? "Blacklist=" + initMachineList : "Whitelist=" + initMachineList);
            if (initSubmitSuspended) si.writeln("InitialStatus=Suspended");

            if (d.isMovie) {
                si.writeln("Frames="    + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize=1000000");
                si.writeln("MachineLimit=1");
            } else if (d.mode == "Multi") {
                si.writeln("Frames=1-"  + d.taskCount);
                si.writeln("ChunkSize=1");
                si.writeln("MachineLimit=0");
                si.writeln("ExtraInfoKeyValue0=FrameRangeOverride=" + d.startFrame + "-" + d.endFrame);
            } else {
                si.writeln("Frames="    + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize=" + (d.endFrame - d.startFrame + 1));
                si.writeln("MachineLimit=" + initMachineLimit);
            }

            for (var j = 1; j <= rq.numOutputModules; j++)
                si.writeln("OutputFilename" + (j - 1) + "=" + cleanOutputPath(rq.outputModule(j).file.fsName));
            si.close();

            // ── PluginInfo ─────────────────────────────────────────────────
            var pi = File(tf + "ae_plugin_info.job"); pi.open("w");
            pi.writeln("SceneFile=" + ppath);
            pi.writeln("Comp="      + d.compName);
            pi.writeln("RQIndex="   + d.rqIndex);
            pi.writeln("Output="    + rq.outputModule(1).file.fsName);
            if (d.mode == "Multi") {
                pi.writeln("MultiMachineMode=True");
                pi.writeln("MultiMachineStartFrame=" + d.startFrame);
                pi.writeln("MultiMachineEndFrame="   + d.endFrame);
            } else {
                pi.writeln("MultiMachineMode=false");
            }
            pi.writeln("Version="             + aeVer);
            pi.writeln("SubmittedFromVersion=" + app.version);
            pi.writeln("MultiProcess=false");
            if (parseInt(aeVer) > 8)
                pi.writeln("ContinueOnMissingFootage=" + toBooleanString(initMissingFootage));
            pi.writeln("MemoryManagement=false");
            pi.writeln("ImageCachePercentage=100");
            pi.writeln("MaxMemoryPercentage=100");
            pi.writeln("IgnoreMissingLayerDependenciesErrors=false");
            pi.writeln("IgnoreMissingEffectReferencesErrors=false");
            pi.writeln("FailOnWarnings=false");
            pi.writeln("OverrideFailOnExistingAEProcess=false");
            pi.writeln("FailOnExistingAEProcess=false");
            if (d.mode != "Multi") {
                pi.writeln("MinFileSize=0");
                pi.writeln("DeleteFilesUnderMinSize=false");
                pi.writeln("LocalRendering=false");
            }
            pi.close();

            lastResult = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
            if (lastResult.indexOf("Result=Success") >= 0) numOK++;
        }

        var failed = itemData.length - numOK;
        if (numOK == itemData.length) {
            setStatus(numOK + (numOK == 1 ? " job" : " jobs") + " submitted successfully.", "success");
        } else if (numOK == 0) {
            setStatus("All " + itemData.length + " jobs failed to submit.", "error");
        } else {
            setStatus(numOK + " submitted, " + failed + " failed.", "error");
        }
        statusLocked = true;
    }


    // ── Auto-reload render queue every second ─────────────────────────────────

    app.__aeSubmitReload = reloadQueue;
    var reloadTaskId = app.scheduleTask(
        "try { if (typeof app.__aeSubmitReload === 'function') app.__aeSubmitReload(); } catch(e) {}",
        1000, true);


    // ── Auto-connect on load ──────────────────────────────────────────────────
    // One-shot, fires ~400ms after panel build so the UI is visible first.

    app.__aeSubmitAutoConnect = function() {
        if (!initAutoConnect) { updateConnStatus(); return; }
        setStatus("Connecting to Deadline\u2026", "running");
        try {
            var pools = deadlineStringToArray(callDeadlineCommand("-pools"));
            var maxP  = parseInt(callDeadlineCommand("-getmaximumpriority"));

            if (!isNaN(maxP) && maxP > 0) {
                maximumPriority = maxP;
                etPri.text = clampValue(parseInt(etPri.text), 0, maximumPriority) + "";
            }

            poolList    = pools;
            isConnected = true;
            updateConnStatus();
            statusLocked = false; // let reloadQueue tick update status to queue count
        } catch (e) {
            isConnected = false;
            updateConnStatus();
            setStatus("Deadline failed to connect.", "error");
        }
    };

    app.scheduleTask(
        "try { if (app.__aeSubmitAutoConnect) { app.__aeSubmitAutoConnect(); delete app.__aeSubmitAutoConnect; } } catch(e) {}",
        400, false);


    // ── Cleanup on close ──────────────────────────────────────────────────────

    if (panel instanceof Window) {
        panel.onClose = function() {
            app.cancelTask(reloadTaskId);
            if (app.__aeSubmitAutoConnect)    delete app.__aeSubmitAutoConnect;
            if (app.__aeSubmitOpenSettings)   delete app.__aeSubmitOpenSettings;
            delete app.__aeSubmitReload;
        };
    }


    // ── Finalize ──────────────────────────────────────────────────────────────

    itemData = collectQueueItems(initMMREnabled, initMMRTaskCount);
    refreshQueueList();
    updateQueueStatus();
    updateConnStatus();

    panel.layout.layout(true);
    panel.layout.resize();
    panel.onResizing = panel.onResize = function() { this.layout.resize(); };

    if (panel instanceof Window) {
        panel.minimumSize = [420, panel.preferredSize.height];
        panel.center();
        panel.show();
    }

    return panel;

}(this));
