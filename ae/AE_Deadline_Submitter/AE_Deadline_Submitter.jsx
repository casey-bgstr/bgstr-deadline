// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
//
// Post-render encoding: optional ffmpeg CommandLine job submitted as a
// Deadline dependent job (fires automatically when the AE render completes).
// Applies to image sequence items only; movie items are skipped silently.
//
// v0.4.0
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME     = "AE Deadline Submitter";
    var INI_FILE        = "";
    var tempFolder      = "";
    var maximumPriority = 100;
    var isConnected     = false;
    var itemData        = [];
    var statusLocked    = false;

    var poolList = [];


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

    // Strip AE's trailing frame number suffix; convert [####] -> #### for Deadline OutputFilename fields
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

    // Parse the JobID= line from deadlinecommand output
    function parseJobId(result) {
        var lines = result.replace(/\r/g, "").split("\n");
        for (var k = 0; k < lines.length; k++) {
            var idx = lines[k].indexOf("JobID=");
            if (idx >= 0) return trim(lines[k].substring(idx + 6));
        }
        return "";
    }

    // Extract filename from full output path, preserving AE bracket notation.
    // e.g. "//server/out/Shot_v001.[####].exr0001" -> "Shot_v001.[####].exr"
    function getOutputFilename(fsName) {
        var p     = fsName.replace(/\\/g, "/");
        var fname = p.substring(p.lastIndexOf("/") + 1);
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

    // Convert AE bracket padding [####] -> ffmpeg printf pattern %04d
    function bracketsToFfmpegPattern(fsName) {
        var p   = fsName.replace(/\\/g, "/");
        var bs  = p.indexOf("[#");
        if (bs < 0) return p; // already a movie or no padding found
        var be  = p.indexOf("#]", bs);
        if (be < 0) return p;
        var count = be - bs; // number of # chars between [ and ]
        return p.substring(0, bs) + "%" + "0" + count + "d" + p.substring(be + 2);
    }

    // Strip AE's trailing frame number that gets appended to fsName at runtime
    // e.g. "//server/Shot.[####].exr0001" -> "//server/Shot.[####].exr"
    function stripTrailingFrameNumber(fsName) {
        var dotIdx = fsName.lastIndexOf(".");
        if (dotIdx < 0) return fsName;
        var afterDot = fsName.substring(dotIdx + 1);
        var extEnd = 0;
        while (extEnd < afterDot.length && (afterDot.charAt(extEnd) < "0" || afterDot.charAt(extEnd) > "9")) extEnd++;
        if (extEnd > 0 && extEnd < afterDot.length)
            return fsName.substring(0, dotIdx + 1 + extEnd);
        return fsName;
    }

    function getDeadlineExePath() {
        var bin = trim($.getenv("DEADLINE_PATH") || "");
        if (bin == "" && system.osName == "MacOS")
            bin = trim(system.callSystem("cat /Users/Shared/Thinkbox/DEADLINE_PATH"));
        if (bin == "") return "deadlinecommand";
        return (system.osName == "MacOS") ? bin + "/deadlinecommand" : bin + "\\deadlinecommand.exe";
    }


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

    var initComment         = getIniSetting("Comment",         "");
    var initPool            = getIniSetting("Pool",            "none");
    var initPriority        = clampValue(parseInt(getIniSetting("Priority",     "50")),  0,   100);
    var initMachineLimit    = clampValue(parseInt(getIniSetting("MachineLimit", "0")),   0,  9999);
    var initMachineList     = getIniSetting("MachineList",     "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initSubmitSuspended = parseBool(getIniSetting("SubmitSuspended", "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initAutoConnect     = parseBool(getIniSetting("AutoConnect",     "true"));
    var initMMREnabled      = parseBool(getIniSetting("MMREnabled",      "true"));
    var initMMRTaskCount    = clampValue(parseInt(getIniSetting("MMRTaskCount", "5")),   2,    15);

    // Post-render encode settings
    var initEncodeEnabled   = parseBool(getIniSetting("EncodeEnabled",   "false"));
    var initEncodePreset    = getIniSetting("EncodePreset",   "ProRes 422 HQ");
    var initEncodeHalf      = parseBool(getIniSetting("EncodeHalf",      "false"));
    var initFfmpegPath      = getIniSetting("FfmpegPath",     "");

    // Seed pool list from saved value (refreshed live on Connect)
    poolList = [initPool];


    // ── Encode preset definitions ─────────────────────────────────────────────

    // Each preset: { label, ext, codecArgs, suffix }
    // codecArgs are inserted into: ffmpeg -y -framerate {fps} -start_number {sf}
    //   -i "{input}" {scaleFilter} {codecArgs} "{output}"
    var ENCODE_PRESETS = [
        {
            label:     "ProRes 422 Proxy",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 0 -qscale:v 13 -pix_fmt yuv422p10le -vendor apl0",
            suffix:    "_proxy"
        },
        {
            label:     "ProRes 422 HQ",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 3 -qscale:v 9 -pix_fmt yuv422p10le -vendor apl0",
            suffix:    "_prores422hq"
        },
        {
            label:     "ProRes 4444",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -qscale:v 9 -pix_fmt yuv444p10le -vendor apl0",
            suffix:    "_prores4444"
        },
        {
            label:     "ProRes 4444 + Alpha",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -qscale:v 9 -pix_fmt yuva444p10le -vendor apl0",
            suffix:    "_prores4444a"
        },
        {
            label:     "H.264",
            ext:       "mp4",
            codecArgs: "-c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -movflags +faststart",
            suffix:    "_h264"
        }
    ];

    function getPresetByLabel(label) {
        for (var i = 0; i < ENCODE_PRESETS.length; i++)
            if (ENCODE_PRESETS[i].label == label) return ENCODE_PRESETS[i];
        return ENCODE_PRESETS[1]; // default: ProRes 422 HQ
    }

    function getPresetLabels() {
        var labels = [];
        for (var i = 0; i < ENCODE_PRESETS.length; i++) labels.push(ENCODE_PRESETS[i].label);
        return labels;
    }

    // Build the ffmpeg arguments string for a given item + preset
    function buildFfmpegArgs(d, preset, halfRes) {
        var cleanPath   = stripTrailingFrameNumber(d.outputPath);
        var inputPat    = bracketsToFfmpegPattern(cleanPath);

        // Output lands in the same directory as the sequence
        var cleanFwd    = cleanPath.replace(/\\/g, "/");
        var lastSlash   = cleanFwd.lastIndexOf("/");
        var outDir      = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";

        // Base name: strip extension from the filename portion
        var fname       = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;
        var dotIdx      = fname.lastIndexOf(".");
        // Also strip AE bracket padding from the base name (e.g. Shot.[####])
        var bracketIdx  = fname.indexOf(".[");
        var baseName    = bracketIdx >= 0 ? fname.substring(0, bracketIdx)
                        : (dotIdx >= 0    ? fname.substring(0, dotIdx) : fname);

        var outputFile  = outDir + "/" + baseName + preset.suffix + "." + preset.ext;

        var scaleFilter = halfRes ? "-vf scale=iw/2:ih/2 " : "";

        var fps = d.fps + "";
        var sf  = d.startFrame + "";

        // Quote characters in paths — use escaped quotes for callSystem
        return "-y -framerate " + fps + " -start_number " + sf
             + " -i \"" + inputPat + "\" "
             + scaleFilter
             + preset.codecArgs
             + " \"" + outputFile + "\"";
    }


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
    panel.spacing       = 4;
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

    btnGear.onClick = function() { openSettings(); };


    // ── Job panel ─────────────────────────────────────────────────────────────

    var jobP = panel.add("panel", undefined, "Job");
    jobP.orientation   = "column";
    jobP.alignChildren = ["fill", "top"];
    jobP.margins       = [10, 16, 10, 8];
    jobP.spacing       = 5;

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
    jobNameEdit.helpTip   = "Job name prefix. Each item submits as \"<prefix> [RQ#]\".";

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

    var updateRow = queueP.add("group");
    updateRow.orientation   = "row";
    updateRow.alignChildren = ["right", "center"];
    updateRow.alignment     = ["fill", "top"];
    var stLastUpdate       = updateRow.add("statictext", undefined, "");
    stLastUpdate.alignment = ["right", "center"];
    stLastUpdate.graphics.foregroundColor = stLastUpdate.graphics.newPen(
        stLastUpdate.graphics.PenType.SOLID_COLOR, [0.4, 0.4, 0.4], 1);


    // ── Post-Render Processing row ────────────────────────────────────────────
    // Checkbox + summary label. Full config lives in Settings dialog.

    var encodeRow = panel.add("group");
    encodeRow.orientation   = "row";
    encodeRow.alignChildren = ["left", "center"];
    encodeRow.alignment     = ["fill", "top"];
    encodeRow.margins       = [4, 2, 4, 2];
    encodeRow.spacing       = 6;

    var cbEncode = encodeRow.add("checkbox", undefined, "Post-Render");
    cbEncode.value   = initEncodeEnabled;
    cbEncode.helpTip = "Submit an ffmpeg encode job that runs automatically after each AE render completes.\nApplies to image sequence items only. Configure in Settings.";

    var stEncodeSummary = encodeRow.add("statictext", undefined, "");
    stEncodeSummary.alignment = ["fill", "center"];

    // Update the summary text to reflect current preset/resolution state
    function updateEncodeSummary() {
        if (!cbEncode.value) {
            stEncodeSummary.text = "";
            stEncodeSummary.graphics.foregroundColor = stEncodeSummary.graphics.newPen(
                stEncodeSummary.graphics.PenType.SOLID_COLOR, [0.45, 0.45, 0.45], 1);
            return;
        }
        var label = initEncodePreset;
        if (initEncodeHalf) label = label + " \u00b7 Half";
        stEncodeSummary.text = label;
        stEncodeSummary.graphics.foregroundColor = stEncodeSummary.graphics.newPen(
            stEncodeSummary.graphics.PenType.SOLID_COLOR, [0.75, 0.75, 0.75], 1);
    }

    cbEncode.onClick = function() {
        initEncodeEnabled = cbEncode.value;
        setIniSetting("EncodeEnabled", toBooleanString(initEncodeEnabled));
        updateEncodeSummary();
    };

    updateEncodeSummary();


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

            if (itemData.length != prevCount) statusLocked = false;
            if (!statusLocked) updateQueueStatus();

            var now = new Date();
            var h = now.getHours(), m = now.getMinutes(), s = now.getSeconds();
            stLastUpdate.text = "Updated "
                + (h < 10 ? "0" : "") + h + ":"
                + (m < 10 ? "0" : "") + m + ":"
                + (s < 10 ? "0" : "") + s;
        } catch(e) {} // silently swallow tick errors during AE modal states
    }


    // ── Settings dialog ───────────────────────────────────────────────────────

    function openSettings() {
        var dlg = new Window("dialog", "Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing       = 8;
        dlg.margins       = 14;

        var DLS = [120, 20];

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
        cbMMR.onClick = function() { mmrTaskRow.edit.enabled = this.value; };

        // ── 2. Post-Render Encoding ────────────────────────────────────────
        var encP = dlg.add("panel", undefined, "Post-Render Encoding");
        encP.orientation = "column"; encP.alignChildren = ["fill", "top"];
        encP.margins = [10, 16, 10, 8]; encP.spacing = 6;

        // Preset dropdown
        var dlgEncPresetDd = makeDropdownRow(encP, "Codec", getPresetLabels(), initEncodePreset);
        dlgEncPresetDd.helpTip = "ProRes variants output 10-bit .mov. H.264 outputs 8-bit .mp4.\n"
                               + "ProRes 4444 + Alpha: only writes a real alpha channel if the source sequence contains one.\n"
                               + "Encode job fires automatically after the AE render job completes.\n"
                               + "Applies to image sequence items only.";

        // Resolution radio row
        var resRow = makeRow(encP);
        addLabel(resRow, "Resolution");
        var rbFull = resRow.add("radiobutton", undefined, "Full");
        var rbHalf = resRow.add("radiobutton", undefined, "Half");
        rbFull.value = !initEncodeHalf;
        rbHalf.value =  initEncodeHalf;

        // ffmpeg path (pipeline config — blank = use system PATH)
        var etFfmpeg = makeEditRow(encP, "ffmpeg path", initFfmpegPath);
        etFfmpeg.helpTip = "Full path to the ffmpeg executable on the farm workers.\nLeave blank to use the system PATH.";

        // ── 3. Workers ─────────────────────────────────────────────────────
        var workP = dlg.add("panel", undefined, "Workers");
        workP.orientation = "column"; workP.alignChildren = ["fill", "top"];
        workP.margins = [10, 16, 10, 8]; workP.spacing = 6;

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

        // ── 4. Job Details ─────────────────────────────────────────────────
        var detP = dlg.add("panel", undefined, "Job Details");
        detP.orientation = "column"; detP.alignChildren = ["fill", "top"];
        detP.margins = [10, 16, 10, 8]; detP.spacing = 6;

        var ddPool    = makeDropdownRow(detP, "Pool", poolList, initPool);
        var etComment = makeEditRow(detP, "Comment", initComment);

        var cbMissing    = detP.add("checkbox", undefined, "Continue on missing footage");
        cbMissing.value   = initMissingFootage;
        cbMissing.helpTip = "Allow aerender to continue if footage files are missing on the worker.";

        // ── 5. Deadline Connection ─────────────────────────────────────────
        var connP = dlg.add("panel", undefined, "Deadline Connection");
        connP.orientation = "column"; connP.alignChildren = ["fill", "top"];
        connP.margins = [10, 16, 10, 8]; connP.spacing = 6;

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

            // Encode settings
            initEncodePreset    = dlgEncPresetDd.selection ? dlgEncPresetDd.selection.text : initEncodePreset;
            initEncodeHalf      = rbHalf.value;
            initFfmpegPath      = trim(etFfmpeg.text);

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
            setIniSetting("EncodePreset",    initEncodePreset);
            setIniSetting("EncodeHalf",      toBooleanString(initEncodeHalf));
            setIniSetting("FfmpegPath",      initFfmpegPath);

            dlg.close(1);
        };

        dlg.center();
        var result = dlg.show();

        updateConnStatus();
        updateEncodeSummary();
        reloadQueue();
        return result;
    }


    // ── Submit encode job ─────────────────────────────────────────────────────
    // Called once per image sequence item after its AE render job is submitted.
    // parentJobId: the job ID string returned by deadlinecommand for the AE job.

    function submitEncodeJob(parentJobId, d, batchName, pri) {
        var preset   = getPresetByLabel(initEncodePreset);
        var ffmpegEx = (initFfmpegPath != "") ? initFfmpegPath : "ffmpeg";
        var ffArgs   = buildFfmpegArgs(d, preset, initEncodeHalf);
        var tf       = getTempFolder();

        var sep = (system.osName == "MacOS") ? "/" : "\\";
        var outDir = File(stripTrailingFrameNumber(d.outputPath)).parent.fsName;

        var encJobName = d.compName + " [" + d.rqIndex + "] - " + preset.label
                       + (initEncodeHalf ? " Half" : "");

        // JobInfo
        var si = File(tf + "ae_enc_submit_" + d.rqIndex + ".job");
        si.open("w");
        si.writeln("Plugin=CommandLine");
        si.writeln("Name="             + encJobName);
        si.writeln("BatchName="        + batchName);
        si.writeln("Comment="          + initComment);
        si.writeln("Group=none");
        si.writeln("Pool="             + initPool);
        si.writeln("Priority="         + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("JobDependencies="  + parentJobId);
        si.writeln(initIsBlacklist ? "Blacklist=" + initMachineList : "Whitelist=" + initMachineList);
        if (initSubmitSuspended) si.writeln("InitialStatus=Suspended");
        si.close();

        // PluginInfo
        var pi = File(tf + "ae_enc_plugin_" + d.rqIndex + ".job");
        pi.open("w");
        pi.writeln("Executable="       + ffmpegEx);
        pi.writeln("Arguments="        + ffArgs);
        pi.writeln("StartupDirectory=" + outDir);
        pi.writeln("Shell=default");
        pi.writeln("ShellExecute=false");
        pi.close();

        callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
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

        // Lazy connect if not already connected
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
        var ppath = app.project.file.fsName;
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

        var pri    = clampValue(parseInt(etPri.text), 0, maximumPriority);
        var numOK  = 0;
        var numEnc = 0;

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

            var renderResult = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');

            if (renderResult.indexOf("Result=Success") >= 0) {
                numOK++;

                // Submit dependent encode job for image sequences when encode is enabled
                if (initEncodeEnabled && !d.isMovie) {
                    var jobId = parseJobId(renderResult);
                    if (jobId != "") {
                        try {
                            submitEncodeJob(jobId, d, batch, pri);
                            numEnc++;
                        } catch (encErr) {
                            // Encode submission failure is non-fatal — AE job already queued
                            setStatus("Warning: encode job failed to submit for " + d.compName, "error");
                        }
                    }
                }
            }
        }

        // Build final status message
        var failed = itemData.length - numOK;
        var msg;
        if (numOK == itemData.length) {
            msg = numOK + (numOK == 1 ? " job" : " jobs") + " submitted";
            if (initEncodeEnabled && numEnc > 0)
                msg += " + " + numEnc + " encode " + (numEnc == 1 ? "job" : "jobs");
            msg += ".";
            setStatus(msg, "success");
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
            statusLocked = false;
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
            if (app.__aeSubmitAutoConnect) delete app.__aeSubmitAutoConnect;
            delete app.__aeSubmitReload;
        };
    }


    // ── Finalize ──────────────────────────────────────────────────────────────

    itemData = collectQueueItems(initMMREnabled, initMMRTaskCount);
    refreshQueueList();
    updateQueueStatus();
    updateConnStatus();
    updateEncodeSummary();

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
