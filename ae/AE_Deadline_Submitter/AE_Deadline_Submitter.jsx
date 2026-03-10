// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
//
// Post-render encoding: optional ffmpeg CommandLine job submitted as a
// Deadline dependent job (fires automatically when the AE render completes).
// Applies to image sequence items only; movie items are skipped silently.
// ffmpeg executable path is hardcoded per-platform (see submitEncodeJob).
//
// v0.8.0
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME    = "AE Deadline Submitter";
    var SCRIPT_VERSION = "v0.8.0";
    var INI_FILE       = "";
    var tempFolder     = "";
    var maximumPriority = 100;
    var isConnected    = false;
    var itemData       = [];
    var statusLocked       = false;
    var userEditedJobName  = false;  // true once user manually edits the Name field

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

    // Strip AE's trailing frame number appended to fsName at runtime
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

    // Convert AE bracket padding [####] -> ffmpeg printf pattern %04d
    function bracketsToFfmpegPattern(p) {
        var bs = p.indexOf("[#");
        if (bs < 0) return p;
        var be = p.indexOf("#]", bs);
        if (be < 0) return p;
        var count = be - bs; // number of # chars between [ and ]
        return p.substring(0, bs) + "%" + "0" + count + "d" + p.substring(be + 2);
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

    function saveEncodeSettings() {
        setIniSetting("EncodeEnabled",       toBooleanString(initEncodePreset != "None"));
        setIniSetting("EncodePreset",        initEncodePreset);
        setIniSetting("EncodeHalf",          toBooleanString(initEncodeHalf));
        setIniSetting("EncodeOutputMode",    initEncodeOutputMode);
        setIniSetting("EncodeOutputPath",    initEncodeOutputPath);
        setIniSetting("EncodeSeparateBatch", toBooleanString(initEncodeSeparateBatch));
        setIniSetting("EncodeSeqOnly",        toBooleanString(initEncodeSeqOnly));
    }


    // ── Load settings from INI ────────────────────────────────────────────────

    var initComment         = getIniSetting("Comment",         "");
    var initPool            = getIniSetting("Pool",            "none");
    var initPriority        = clampValue(parseInt(getIniSetting("Priority",     "50")),  0,   100);
    var initMachineList     = getIniSetting("MachineList",     "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initSubmitSuspended = parseBool(getIniSetting("SubmitSuspended", "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initAutoConnect     = parseBool(getIniSetting("AutoConnect",     "true"));
    // SeqMode: "mmr" | "batch" — replaces legacy MMREnabled bool
    var initSeqMode         = getIniSetting("SeqMode", "mmr");
    if (initSeqMode != "mmr" && initSeqMode != "batch") initSeqMode = "mmr";
    var initMMRTaskCount    = clampValue(parseInt(getIniSetting("MMRTaskCount", "5")), 1, 20);

    // Post-render encode
    // initEncodeEnabled is derived from the preset — "None" means disabled.
    // EncodeEnabled INI key is kept for backwards compat but preset is authoritative.
    var initEncodePreset       = getIniSetting("EncodePreset", "None");
    // Migrate old EncodeEnabled=true + preset saved without "None": keep preset as-is.
    // If EncodeEnabled was false and preset isn't "None", treat as disabled.
    var _legacyEnabled = parseBool(getIniSetting("EncodeEnabled", "false"));
    if (!_legacyEnabled && initEncodePreset != "None") initEncodePreset = "None";
    var initEncodeEnabled      = (initEncodePreset != "None");
    var initEncodeHalf         = parseBool(getIniSetting("EncodeHalf",         "false"));
    var initEncodeOutputMode   = getIniSetting("EncodeOutputMode",   "same");   // "same" | "custom"
    var initEncodeOutputPath   = getIniSetting("EncodeOutputPath",   "");
    var initEncodeSeparateBatch  = parseBool(getIniSetting("EncodeSeparateBatch", "true"));
    var initEncodeSeqOnly        = parseBool(getIniSetting("EncodeSeqOnly",        "true"));

    poolList = [initPool];


    // ── Encode preset definitions ─────────────────────────────────────────────
    // ffmpeg paths are hardcoded per-platform in submitEncodeJob.
    // Windows: C:\Program Files\ffmpeg\bin\ffmpeg.exe
    // macOS:   /Applications/FFmpeg/FFmpeg.app/Contents/MacOS/FFmpeg

    var ENCODE_PRESETS = [
        {
            label:     "None",
            ext:       "",
            codecArgs: "",
            suffix:    ""
        },
        {
            label:     "ProRes 422 Proxy",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 0 -qscale:v 13 -pix_fmt yuv422p10le -vendor apl0 -colorspace bt709 -color_primaries bt709 -color_trc bt709",
            suffix:    "_proxy"
        },
        {
            label:     "ProRes 422 HQ",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 3 -qscale:v 9 -pix_fmt yuv422p10le -vendor apl0 -colorspace bt709 -color_primaries bt709 -color_trc bt709",
            suffix:    "_prores422hq"
        },
        {
            label:     "ProRes 4444",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -qscale:v 9 -pix_fmt yuv444p10le -vendor apl0 -colorspace bt709 -color_primaries bt709 -color_trc bt709",
            suffix:    "_prores4444"
        },
        {
            label:     "ProRes 4444 + Alpha",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -qscale:v 9 -pix_fmt yuva444p10le -vendor apl0 -colorspace bt709 -color_primaries bt709 -color_trc bt709",
            suffix:    "_prores4444a"
        },
        {
            label:     "H.264",
            ext:       "mp4",
            codecArgs: "-c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709 -movflags +faststart",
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

    // Build the complete ffmpeg argument string for a queue item + preset
    function buildFfmpegArgs(d, preset, halfRes, outputDir) {
        var cleanPath  = stripTrailingFrameNumber(d.outputPath);
        var inputPat   = bracketsToFfmpegPattern(cleanPath.replace(/\\/g, "/"));

        // Derive base name: strip extension and bracket padding
        var cleanFwd   = cleanPath.replace(/\\/g, "/");
        var lastSlash  = cleanFwd.lastIndexOf("/");
        var fname      = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;
        // Strip bracket padding and extension to get clean base name.
        // Handles both "Shot.[####].exr" and "Shot_[####].exr" conventions.
        var bracketIdx = fname.indexOf(".[");
        if (bracketIdx < 0) bracketIdx = fname.indexOf("_[");
        var dotIdx     = fname.lastIndexOf(".");
        var baseName   = bracketIdx >= 0 ? fname.substring(0, bracketIdx)
                       : (dotIdx >= 0    ? fname.substring(0, dotIdx) : fname);

        // Output directory: custom path, or one level above the sequence folder.
        // e.g. //server/renders/Shot_v001/Shot_v001.[####].exr → //server/renders/
        var seqFolder  = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";
        var defaultDir = (function() {
            var up = seqFolder.lastIndexOf("/");
            return up >= 0 ? seqFolder.substring(0, up) : seqFolder;
        }());
        var outDirFwd  = (outputDir != "" ? outputDir : defaultDir);
        outDirFwd = outDirFwd.replace(/\\/g, "/");
        // Trim trailing slash
        if (outDirFwd.charAt(outDirFwd.length - 1) == "/") outDirFwd = outDirFwd.substring(0, outDirFwd.length - 1);

        var outputFile = outDirFwd + "/" + baseName + "." + preset.ext;
        var scaleArg   = halfRes ? "-vf scale=iw/2:ih/2 " : "";
        var fps        = d.fps + "";
        var sf         = d.startFrame + "";

        // EXR sequences are linear light — apply Rec709 transfer function on input
        // so the encode looks correct without double-gamma on non-linear sources.
        var srcExt    = cleanFwd.substring(cleanFwd.lastIndexOf(".") + 1).toLowerCase();
        var linearArg = (srcExt == "exr") ? "-apply_trc iec61966_2_1 " : "";

        return "-y -framerate " + fps + " -start_number " + sf
             + " " + linearArg
             + "-i \"" + inputPat + "\" "
             + scaleArg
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

    function collectQueueItems(seqMode, taskCount) {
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

            var outputPath     = rq.outputModule(1).file.fsName;
            var outputFilename = getOutputFilename(outputPath);
            var encodeLabel    = (initEncodeEnabled && (!isMovie || !initEncodeSeqOnly)) ? initEncodePreset : "\u2014";

            if (!isMovie && seqMode == "batch") {
                // Batch mode: split full frame range into N hard-assigned slices
                var totalFrames   = ef - sf + 1;
                var numSlices     = clampValue(taskCount, 1, Math.min(totalFrames, 20)); // never more slices than frames
                var sliceSize     = Math.floor(totalFrames / numSlices);
                var remainder     = totalFrames % numSlices;
                var modeLabel     = "Batch \u00d7" + numSlices;

                for (var t = 0; t < numSlices; t++) {
                    var sliceSf = sf + (t * sliceSize);
                    var sliceEf = sliceSf + sliceSize - 1;
                    if (t == numSlices - 1) sliceEf += remainder; // last slice absorbs remainder

                    items.push({
                        rqIndex:          i,
                        compName:         rq.comp.name,
                        fps:              rq.comp.frameRate,
                        startFrame:       sliceSf,
                        endFrame:         sliceEf,
                        compStartFrame:   sf,
                        compEndFrame:     ef,
                        outputPath:       outputPath,
                        outputFilename:   outputFilename,
                        numOutputModules: rq.numOutputModules,
                        isMovie:          false,
                        isMmr:            false,
                        mode:             modeLabel,
                        encodeLabel:      encodeLabel,
                        taskCount:        numSlices,
                        sliceIndex:       t,
                        isBatchSlice:     true
                    });
                }
            } else {
                // MMR or fallback — one item per render queue entry
                var mode = isMovie ? "Movie" : ("Multi-Machine \u00d7" + taskCount);

                items.push({
                    rqIndex:          i,
                    compName:         rq.comp.name,
                    fps:              rq.comp.frameRate,
                    startFrame:       sf,
                    endFrame:         ef,
                    compStartFrame:   sf,
                    compEndFrame:     ef,
                    outputPath:       outputPath,
                    outputFilename:   outputFilename,
                    numOutputModules: rq.numOutputModules,
                    isMovie:          isMovie,
                    isMmr:            !isMovie,   // true for MMR, false for Movie
                    mode:             mode,
                    encodeLabel:      encodeLabel,
                    taskCount:        taskCount,
                    sliceIndex:       0,
                    isBatchSlice:     false
                });
            }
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

    var stVersion = toolbar.add("statictext", undefined, SCRIPT_VERSION);
    stVersion.alignment = ["right", "center"];
    stVersion.justify   = "right";
    stVersion.graphics.foregroundColor = stVersion.graphics.newPen(
        stVersion.graphics.PenType.SOLID_COLOR, [0.35, 0.35, 0.35], 1);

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

    // Name row — user edits are preserved; tick only resets if user hasn't touched it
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
    jobNameEdit.helpTip   = "Batch name. Each item submits as \"<name> [RQ#]\".";
    jobNameEdit.onChanging = function() { userEditedJobName = true; };

    // Priority row
    var priRow = jobP.add("group");
    priRow.orientation   = "row";
    priRow.alignChildren = ["left", "center"];
    priRow.alignment     = ["fill", "top"];
    priRow.spacing       = 6;
    var stPriLabel = priRow.add("statictext", undefined, "Priority");
    stPriLabel.size = [54, 20];
    var etPri = priRow.add("edittext", undefined, initPriority + "");
    etPri.size    = [40, 20];
    etPri.helpTip = "Job priority 0\u2013100 (0 = lowest).";
    etPri.onChange = function() {
        this.text = clampValue(parseInt(this.text), 0, maximumPriority) + "";
    };


    // ── Image Sequence Settings panel ─────────────────────────────────────────
    // Mode + Task Count promoted from Settings dialog to main panel.
    // Only applies to image sequence items; movie items are always single-machine.

    var seqP = panel.add("panel", undefined, "Image Sequence Settings");
    seqP.orientation   = "column";
    seqP.alignChildren = ["fill", "top"];
    seqP.margins       = [10, 16, 10, 8];
    seqP.spacing       = 6;

    var seqModeRow = seqP.add("group");
    seqModeRow.orientation   = "row";
    seqModeRow.alignChildren = ["left", "center"];
    seqModeRow.alignment     = ["fill", "top"];
    seqModeRow.spacing       = 8;

    var ddSeqMode = seqModeRow.add("dropdownlist", undefined, ["Multi-Machine", "Batch"]);
    ddSeqMode.alignment = ["fill", "center"];
    ddSeqMode.helpTip   = "Multi-Machine: all workers render the full range simultaneously, each skipping frames claimed by others.\n"
                        + "Requires \u201cSkip Existing Files\u201d in Render Settings.\n\n"
                        + "Batch: frame range split into N hard-assigned slices, one Deadline job per slice.\n"
                        + "No Skip Existing Files required. Cleaner failure isolation.";
    ddSeqMode.selection = 0;
    for (var i = 0; i < ddSeqMode.items.length; i++) {
        var _lbl = ddSeqMode.items[i].text.toLowerCase();
        if (_lbl == "multi-machine") _lbl = "mmr";
        if (_lbl == initSeqMode) { ddSeqMode.selection = i; break; }
    }

    var stTaskLabel = seqModeRow.add("statictext", undefined, "Tasks");
    stTaskLabel.helpTip = "Number of workers (MMR) or frame slices (Batch). Clamped 1\u201320.";

    var etTaskCount = seqModeRow.add("edittext", undefined, clampValue(initMMRTaskCount, 1, 20) + "");
    etTaskCount.size    = [40, 20];
    etTaskCount.helpTip = "Number of workers (MMR) or frame slices (Batch). Clamped 1\u201320.";
    etTaskCount.onChange = function() {
        initMMRTaskCount = clampValue(parseInt(this.text), 1, 20);
        this.text = initMMRTaskCount + "";
        setIniSetting("MMRTaskCount", initMMRTaskCount + "");
        reloadQueue();
    };

    ddSeqMode.onChange = function() {
        if (!this.selection) return;
        // Map display label to stable INI key
        initSeqMode = (this.selection.text == "Multi-Machine") ? "mmr" : "batch";
        setIniSetting("SeqMode", initSeqMode);
        reloadQueue();
    };


    // ── Queue panel ───────────────────────────────────────────────────────────
    // 4-column list with headers: Name | Frames | Type | Post-Render.
    // Click-to-select in AE render queue panel is preserved.

    var queueP = panel.add("panel", undefined, "Queue");
    queueP.orientation   = "column";
    queueP.alignChildren = ["fill", "top"];
    queueP.margins       = [10, 16, 10, 8];
    queueP.spacing       = 4;

    var queueList = queueP.add("listbox", undefined, undefined, {
        numberOfColumns: 4,
        showHeaders:     true,
        columnTitles:    ["Name", "Frames", "Type", "Post-Render"],
        columnWidths:    [140, 58, 100, 86]
    });
    queueList.alignment     = ["fill", "fill"];
    queueList.preferredSize = [-1, 80];

    var queueRefreshing = false; // guard: true while removeAll/repopulate is running

    function refreshQueueList() {
        var selIdx = queueList.selection ? queueList.selection.index : undefined;
        queueRefreshing = true;
        queueList.removeAll();

        // One display row per unique rqIndex — batch slices collapse to first entry
        var seen = {};
        var rows = [];
        for (var i = 0; i < itemData.length; i++) {
            var d = itemData[i];
            if (!seen[d.rqIndex]) { seen[d.rqIndex] = true; rows.push(d); }
        }

        for (var i = 0; i < rows.length; i++) {
            var d  = rows[i];
            var li = queueList.add("item", d.outputFilename);
            li.subItems[0].text = d.compStartFrame + "\u2013" + d.compEndFrame;
            li.subItems[1].text = d.mode;
            li.subItems[2].text = d.encodeLabel;
        }

        if (selIdx != undefined && selIdx >= 0 && selIdx < rows.length)
            queueList.selection = selIdx;
        queueRefreshing = false;
    }

    // Click a queue row to select its comp in AE's render queue panel.
    // queueRefreshing guard prevents showWindow firing during programmatic repopulation.
    queueList.onChange = function() {
        if (queueRefreshing || !this.selection) return;
        var displayIdx = 0;
        var seen = {};
        for (var i = 0; i < itemData.length; i++) {
            var d = itemData[i];
            if (!seen[d.rqIndex]) {
                seen[d.rqIndex] = true;
                if (displayIdx == this.selection.index) {
                    try {
                        app.project.renderQueue.showWindow(true);
                        var rqItem = app.project.renderQueue.item(d.rqIndex);
                        if (rqItem) rqItem.comp.selected = true;
                    } catch(e) {}
                    break;
                }
                displayIdx++;
            }
        }
    };

    var updateRow = queueP.add("group");
    updateRow.orientation   = "row";
    updateRow.alignChildren = ["right", "center"];
    updateRow.alignment     = ["fill", "top"];
    var stLastUpdate       = updateRow.add("statictext", undefined, "");
    stLastUpdate.alignment = ["right", "center"];
    stLastUpdate.graphics.foregroundColor = stLastUpdate.graphics.newPen(
        stLastUpdate.graphics.PenType.SOLID_COLOR, [0.4, 0.4, 0.4], 1);


    // ── Post-Render panel ─────────────────────────────────────────────────────
    // Checkbox + codec dropdown always visible. Edit... for output path / separate batch.

    var encodeP = panel.add("panel", undefined, "Post-Render");
    encodeP.orientation   = "column";
    encodeP.alignChildren = ["fill", "top"];
    encodeP.margins       = [10, 16, 10, 8];
    encodeP.spacing       = 6;

    var encodeRow = encodeP.add("group");
    encodeRow.orientation   = "row";
    encodeRow.alignChildren = ["left", "center"];
    encodeRow.alignment     = ["fill", "top"];
    encodeRow.spacing       = 8;

    // "None" is the first item — selecting it disables encode (no separate checkbox needed)
    var ddEncodePreset = encodeRow.add("dropdownlist", undefined);
    ddEncodePreset.alignment = ["fill", "center"];
    ddEncodePreset.helpTip   = "Select a codec to enable post-render encoding.\n"
                             + "ProRes variants output 10-bit .mov; H.264 outputs 8-bit .mp4.\n"
                             + "Click Edit\u2026 to configure output path and resolution.";
    var presetLabels = getPresetLabels();
    for (var i = 0; i < presetLabels.length; i++) ddEncodePreset.add("item", presetLabels[i]);
    ddEncodePreset.selection = 0;
    for (var i = 0; i < ddEncodePreset.items.length; i++)
        if (ddEncodePreset.items[i].text == initEncodePreset) { ddEncodePreset.selection = i; break; }

    var btnEncodeEdit = encodeRow.add("button", undefined, "Edit\u2026");
    btnEncodeEdit.size    = [46, 20];
    btnEncodeEdit.helpTip = "Configure output destination, resolution, and batch options.";
    btnEncodeEdit.enabled = initEncodeEnabled;
    btnEncodeEdit.onClick = function() { openEncodeDialog(); };

    ddEncodePreset.onChange = function() {
        if (!this.selection) return;
        initEncodePreset        = this.selection.text;
        initEncodeEnabled       = (initEncodePreset != "None");
        btnEncodeEdit.enabled = initEncodeEnabled;
        saveEncodeSettings();
        reloadQueue();
    };

    // updateEncodeSummary: resyncs dropdown + Edit button state after encode dialog closes.
    function updateEncodeSummary() {
        for (var i = 0; i < ddEncodePreset.items.length; i++)
            if (ddEncodePreset.items[i].text == initEncodePreset) { ddEncodePreset.selection = i; break; }
        initEncodeEnabled     = (initEncodePreset != "None");
        btnEncodeEdit.enabled = initEncodeEnabled;
    }


    // ── Status bar helpers (element added after Submit button) ──────────────────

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

    // ── Status bar ────────────────────────────────────────────────────────────

    var stStatus = panel.add("statictext", undefined, "");
    stStatus.alignment = ["fill", "top"];
    stStatus.justify   = "center";
    stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
        stStatus.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);


    // ── Queue reload ──────────────────────────────────────────────────────────

    function reloadQueue() {
        try {
            var prevCount = itemData.length;
            itemData = collectQueueItems(initSeqMode, initMMRTaskCount);

            if (app.project && app.project.file && !userEditedJobName)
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
        } catch(e) {}
    }

    // ── Encode config dialog ──────────────────────────────────────────────────
    // Focused mini-dialog: codec, resolution, output destination.
    // Opens from the Edit button in the Queue panel.

    function openEncodeDialog() {
        var dlg = new Window("dialog", "Post-Render Encoding", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing       = 8;
        dlg.margins       = 14;

        function makeSubPanel(parent, title) {
            var p = parent.add("panel", undefined, title);
            p.orientation   = "column";
            p.alignChildren = ["fill", "top"];
            p.margins       = [10, 16, 10, 8];
            p.spacing       = 6;
            p.alignment     = ["fill", "top"];
            return p;
        }
        function makeRow(parent) {
            var g = parent.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.alignment     = ["fill", "top"];
            g.spacing       = 8;
            return g;
        }

        // ── Render Settings ───────────────────────────────────────────────
        var renderP = makeSubPanel(dlg, "Render Settings");

        var codecRow = makeRow(renderP);
        var stCodecLabel = codecRow.add("statictext", undefined, "Codec");
        stCodecLabel.size = [70, 20];
        var ddPreset = codecRow.add("dropdownlist", undefined);
        ddPreset.alignment = ["fill", "center"];
        ddPreset.helpTip   = "ProRes variants output 10-bit .mov via ffmpeg prores_ks encoder.\n"
                           + "H.264 outputs 8-bit .mp4 via libx264.\n"
                           + "ProRes 4444 + Alpha preserves a real alpha channel if present in source.\n"
                           + "ffmpeg resolved per platform: Program Files on Windows, /Applications on macOS.";
        var labels = getPresetLabels();
        // Skip "None" in the dialog dropdown — it should never be set here
        for (var i = 0; i < labels.length; i++)
            if (labels[i] != "None") ddPreset.add("item", labels[i]);
        ddPreset.selection = 0;
        for (var i = 0; i < ddPreset.items.length; i++)
            if (ddPreset.items[i].text == initEncodePreset) { ddPreset.selection = i; break; }

        var resRow = makeRow(renderP);
        var stResLabel = resRow.add("statictext", undefined, "Output");
        stResLabel.size = [70, 20];
        var rbFull = resRow.add("radiobutton", undefined, "Full");
        var rbHalf = resRow.add("radiobutton", undefined, "Half");
        rbFull.value = !initEncodeHalf;
        rbHalf.value =  initEncodeHalf;
        rbHalf.helpTip = "Scales output to 50% of source resolution via ffmpeg -vf scale=iw/2:ih/2.";

        // ── Destination ───────────────────────────────────────────────────
        var destP = makeSubPanel(dlg, "Destination");

        var rbSame   = destP.add("radiobutton", undefined, "Next to file");
        var rbCustom = destP.add("radiobutton", undefined, "Choose path");
        rbSame.value   = (initEncodeOutputMode == "same");
        rbCustom.value = (initEncodeOutputMode == "custom");
        rbSame.helpTip   = "Encoded file is written one level above the image sequence folder.";
        rbCustom.helpTip = "Write encoded file to a specified folder.";

        var customRow = makeRow(destP);
        var etCustomPath = customRow.add("edittext", undefined, initEncodeOutputPath);
        etCustomPath.alignment = ["fill", "center"];
        etCustomPath.helpTip   = "Destination folder for encoded files.";
        var btnBrowse = customRow.add("button", undefined, "\u2026");
        btnBrowse.size    = [28, 20];
        btnBrowse.helpTip = "Browse for output folder.";

        etCustomPath.enabled = (initEncodeOutputMode == "custom");
        btnBrowse.enabled    = (initEncodeOutputMode == "custom");

        rbSame.onClick = function() {
            etCustomPath.enabled = false;
            btnBrowse.enabled    = false;
        };
        rbCustom.onClick = function() {
            etCustomPath.enabled = true;
            btnBrowse.enabled    = true;
        };
        btnBrowse.onClick = function() {
            var folder = Folder.selectDialog("Select output folder for encoded files");
            if (folder) etCustomPath.text = folder.fsName;
        };

        // ── Options ───────────────────────────────────────────────────────
        var optP = makeSubPanel(dlg, "Options");

        var cbSepBatch = optP.add("checkbox", undefined, "Submit as separate batch");
        cbSepBatch.value   = initEncodeSeparateBatch;
        cbSepBatch.helpTip = "When on, encode jobs are grouped in their own batch (\"Project - Encoding\").\n"
                           + "When off, encode jobs share the same batch as the AE render jobs.";

        var cbSeqOnly = optP.add("checkbox", undefined, "Image sequences only");
        cbSeqOnly.value   = initEncodeSeqOnly;
        cbSeqOnly.helpTip = "When on, encode jobs are only submitted for image sequence items.\nMovie output items are skipped.";

        // ── Buttons ───────────────────────────────────────────────────────
        var btnRow = dlg.add("group");
        btnRow.orientation   = "row";
        btnRow.alignment     = ["fill", "bottom"];
        btnRow.alignChildren = ["right", "center"];
        btnRow.spacing       = 6;
        btnRow.add("button", undefined, "Cancel", { name: "cancel" }).onClick =
            function() { dlg.close(0); };
        var btnApply = btnRow.add("button", undefined, "Apply", { name: "ok" });

        btnApply.onClick = function() {
            initEncodePreset        = ddPreset.selection ? ddPreset.selection.text : initEncodePreset;
            initEncodeHalf          = rbHalf.value;
            initEncodeOutputMode    = rbCustom.value ? "custom" : "same";
            initEncodeOutputPath    = rbCustom.value ? trim(etCustomPath.text) : "";
            initEncodeSeparateBatch = cbSepBatch.value;
            initEncodeSeqOnly       = cbSeqOnly.value;
            saveEncodeSettings();
            dlg.close(1);
        };

        dlg.center();
        var result = dlg.show();
        if (result == 1) updateEncodeSummary();
        return result;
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

        // ── 1. Workers ─────────────────────────────────────────────────────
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

        var flagRow = makeRow(workP); flagRow.spacing = 14;
        var cbDenyList  = flagRow.add("checkbox", undefined, "Machine list is deny list");
        cbDenyList.value  = initIsBlacklist;
        var cbSuspended = flagRow.add("checkbox", undefined, "Submit as suspended");
        cbSuspended.value = initSubmitSuspended;

        // ── 2. Job Details ─────────────────────────────────────────────────
        var detP = dlg.add("panel", undefined, "Job Details");
        detP.orientation = "column"; detP.alignChildren = ["fill", "top"];
        detP.margins = [10, 16, 10, 8]; detP.spacing = 6;

        var ddPool    = makeDropdownRow(detP, "Pool", poolList, initPool);

        var commentRow = makeRow(detP);
        commentRow.add("statictext", undefined, "Comment");
        var etComment = commentRow.add("edittext", undefined, initComment);
        etComment.alignment = ["fill", "center"];
        etComment.helpTip   = "Optional comment attached to all jobs in this submission.";

        var cbMissing    = detP.add("checkbox", undefined, "Continue on missing footage");
        cbMissing.value   = initMissingFootage;
        cbMissing.helpTip = "Allow aerender to continue if footage files are missing on the worker.";

        // ── 3. Deadline Connection ─────────────────────────────────────────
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
            initPool            = ddPool.selection ? ddPool.selection.text : initPool;
            initMissingFootage  = cbMissing.value;
            initMachineList     = etMachList.text;
            initIsBlacklist     = cbDenyList.value;
            initSubmitSuspended = cbSuspended.value;
            initComment         = etComment.text;
            setIniSetting("AutoConnect",     toBooleanString(initAutoConnect));
            setIniSetting("Pool",            initPool);
            setIniSetting("Comment",         initComment);
            setIniSetting("Priority",        clampValue(parseInt(etPri.text), 0, maximumPriority) + "");
            setIniSetting("MissingFootage",  toBooleanString(initMissingFootage));
            setIniSetting("MachineList",     initMachineList);
            setIniSetting("IsBlacklist",     toBooleanString(initIsBlacklist));
            setIniSetting("SubmitSuspended", toBooleanString(initSubmitSuspended));

            dlg.close(1);
        };

        dlg.center();
        var result = dlg.show();
        updateConnStatus();
        reloadQueue();
        return result;
    }


    // ── Submit encode job ─────────────────────────────────────────────────────

    function submitEncodeJob(jobIds, d, batchName, pri) {
        var preset      = getPresetByLabel(initEncodePreset);
        var outputDir   = (initEncodeOutputMode == "custom" && initEncodeOutputPath != "")
                        ? initEncodeOutputPath : "";
        var ffArgs      = buildFfmpegArgs(d, preset, initEncodeHalf, outputDir);
        var tf          = getTempFolder();
        var outDirForJob = outputDir != ""
                        ? outputDir
                        : File(stripTrailingFrameNumber(d.outputPath)).parent.fsName;

        var encJobName = d.compName + " [" + d.rqIndex + "] - " + preset.label
                       + (initEncodeHalf ? " Half" : "");

        // JobInfo — CommandLine plugin, depends on the AE render job
        var si = File(tf + "ae_enc_submit_" + d.rqIndex + ".job");
        si.open("w");
        si.writeln("Plugin=CommandLine");
        si.writeln("Name="            + encJobName);
        si.writeln("BatchName="       + batchName);
        si.writeln("Comment="         + initComment);
        si.writeln("Group=none");
        si.writeln("Pool="            + initPool);
        si.writeln("Priority="        + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("JobDependencies=" + jobIds);
        si.writeln(initIsBlacklist ? "Blacklist=" + initMachineList : "Whitelist=" + initMachineList);
        if (initSubmitSuspended) si.writeln("InitialStatus=Suspended");
        si.close();

        // PluginInfo — platform-resolved ffmpeg path (CommandLine plugin)
        var ffmpegExe = (system.osName == "MacOS")
            ? "/Applications/FFmpeg/FFmpeg.app/Contents/MacOS/FFmpeg"
            : "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe";

        var pi = File(tf + "ae_enc_plugin_" + d.rqIndex + ".job");
        pi.open("w");
        pi.writeln("Executable=" + ffmpegExe);
        pi.writeln("Arguments="        + ffArgs);
        pi.writeln("StartupDirectory=" + outDirForJob);
        pi.writeln("Shell=default");
        pi.writeln("ShellExecute=false");
        pi.close();

        callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
    }


    // ── Submit logic ──────────────────────────────────────────────────────────

    function submitMain() {
        statusLocked = false;
        reloadQueue();

        if (!app.project)      { alert("A project must be open."); return; }
        if (!app.project.file) { alert("Save the project before submitting."); return; }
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

        // Validate custom encode output path is reachable before submitting anything
        if (initEncodeEnabled && initEncodeOutputMode == "custom" && initEncodeOutputPath != "") {
            if (!Folder(initEncodeOutputPath).exists) {
                if (!confirm("Custom encode output folder does not exist:\n" + initEncodeOutputPath + "\n\nContinue anyway?"))
                    return;
            }
        }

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
        // When SeparateBatch is on, batch is built per-item inside the loop
        var sharedBatch = pname + " (" + stamp + ")";
        // Encode jobs go to their own batch or share the render batch, per user setting
        var encodeBatch = initEncodeSeparateBatch
            ? pname + " - Encoding (" + stamp + ")"
            : sharedBatch;

        var aeVer = app.version.substring(0, app.version.indexOf("x"));
        while (aeVer.indexOf(".") != aeVer.lastIndexOf("."))
            aeVer = aeVer.substring(0, aeVer.lastIndexOf("."));

        var pri    = clampValue(parseInt(etPri.text), 0, maximumPriority);
        var numOK  = 0;
        var numEnc = 0;

        setStatus("Submitting " + itemData.length + " job" + (itemData.length == 1 ? "" : "s") + "\u2026", "running");

        // encodeMap: keyed by outputPath, accumulates jobIds for all slices of that sequence.
        // After the AE render loop, one encode job is submitted per unique outputPath
        // with all slice jobIds as comma-separated JobDependencies.
        var encodeMap = {};   // { outputPath: { d: itemData, jobIds: [] } }

        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var rq = app.project.renderQueue.item(d.rqIndex);
            if (rq.status != RQItemStatus.QUEUED) continue;

            var batch = sharedBatch;

            // Job name — include slice info for Batch mode
            var jn = d.compName + " [" + d.rqIndex + "]";
            if (d.isMmr)
                jn += " (Multi-Machine " + d.startFrame + "-" + d.endFrame + ")";
            else if (d.isBatchSlice)
                jn += " (Batch " + (d.sliceIndex + 1) + "/" + d.taskCount
                    + " \u2014 frames " + d.startFrame + "-" + d.endFrame + ")";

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
            } else if (d.isMmr) {
                si.writeln("Frames=1-"  + d.taskCount);
                si.writeln("ChunkSize=1");
                si.writeln("MachineLimit=0");
                si.writeln("ExtraInfoKeyValue0=FrameRangeOverride=" + d.startFrame + "-" + d.endFrame);
            } else {
                // Hard-assigned frame range — renders sequentially on one machine
                var sliceLen = d.endFrame - d.startFrame + 1;
                si.writeln("Frames="    + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize=" + sliceLen);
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
            if (d.isMmr) {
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
            if (!d.isMmr) {
                pi.writeln("MinFileSize=0");
                pi.writeln("DeleteFilesUnderMinSize=false");
                pi.writeln("LocalRendering=false");
            }
            pi.close();

            var renderResult = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');

            if (renderResult.indexOf("Result=Success") >= 0) {
                numOK++;

                // Accumulate JobIDs for encode deduplication — one encode job per unique outputPath
                if (initEncodeEnabled && (!d.isMovie || !initEncodeSeqOnly)) {
                    var jobId = parseJobId(renderResult);
                    if (jobId != "") {
                        if (!encodeMap[d.outputPath]) {
                            encodeMap[d.outputPath] = { d: d, jobIds: [] };
                        }
                        encodeMap[d.outputPath].jobIds.push(jobId);
                    }
                }
            }
        }

        // ── Submit one encode job per unique output sequence ───────────────
        // JobDependencies = all slice jobIds comma-joined, so ffmpeg fires only
        // after every slice of the sequence has completed on the farm.
        for (var outPath in encodeMap) {
            var entry     = encodeMap[outPath];
            var allJobIds = entry.jobIds.join(",");
            try {
                submitEncodeJob(allJobIds, entry.d, encodeBatch, pri);
                numEnc++;
            } catch (encErr) {
                setStatus("Warning: encode job failed for " + entry.d.compName, "error");
            }
        }

        // Status summary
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

    itemData = collectQueueItems(initSeqMode, initMMRTaskCount);
    refreshQueueList();
    updateQueueStatus();
    updateConnStatus();
    updateEncodeSummary();

    panel.layout.layout(true);
    panel.layout.resize();
    panel.onResizing = panel.onResize = function() { this.layout.resize(); };

    if (panel instanceof Window) {
        panel.minimumSize = [400, panel.preferredSize.height];
        panel.center();
        panel.show();
    }

    return panel;

}(this));
