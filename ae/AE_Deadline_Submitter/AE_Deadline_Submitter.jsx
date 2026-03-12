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
// v0.6.2 — Tab refinements
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME    = "AE Deadline Submitter";
    var SCRIPT_VERSION = "v0.6.8";
    var INI_FILE       = "";
    var tempFolder     = "";
    var maximumPriority = 100;
    var isConnected    = false;
    var itemData       = [];
    var statusLocked   = false;
    var jobNameDirty   = false;
    var reloadBusy     = false;  // re-entrancy guard for scheduleTask tick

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
        var lines = result.replace(/\r/g, "").split("\n");
        for (var k = 0; k < lines.length; k++) {
            var idx = lines[k].indexOf("JobID=");
            if (idx >= 0) return trim(lines[k].substring(idx + 6));
        }
        return "";
    }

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

    function bracketsToFfmpegPattern(p) {
        var bs = p.indexOf("[#");
        if (bs < 0) return p;
        var be = p.indexOf("#]", bs);
        if (be < 0) return p;
        var count = be - bs;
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
        setIniSetting("EncodeEnabled",       toBooleanString(initEncodeEnabled));
        setIniSetting("EncodePreset",        initEncodePreset);
        setIniSetting("EncodeHalf",          toBooleanString(initEncodeHalf));
        setIniSetting("EncodeOutputPath",    initEncodeOutputPath);
        setIniSetting("EncodeSeparateBatch", toBooleanString(initEncodeSeparateBatch));
    }


    // ── Load settings from INI ────────────────────────────────────────────────

    var initComment         = getIniSetting("Comment",         "");
    var initPriority        = clampValue(parseInt(getIniSetting("Priority",     "50")),  0,   100);
    var initMachineList     = getIniSetting("MachineList",     "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initSubmitSuspended = parseBool(getIniSetting("SubmitSuspended", "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initIgnoreMissingFx = parseBool(getIniSetting("IgnoreMissingFx", "false"));
    var initAutoConnect     = parseBool(getIniSetting("AutoConnect",     "true"));
    var initSeqMode         = getIniSetting("SeqMode", "mmr");
    if (initSeqMode != "mmr" && initSeqMode != "batch") initSeqMode = "mmr";
    var initMMRTaskCount    = clampValue(parseInt(getIniSetting("MMRTaskCount", "5")), 1, 20);
    var initOnJobComplete   = getIniSetting("OnJobComplete", "Nothing");
    if (initOnJobComplete != "Nothing" && initOnJobComplete != "Archive" && initOnJobComplete != "Delete")
        initOnJobComplete = "Nothing";

    var initEncodeEnabled      = parseBool(getIniSetting("EncodeEnabled",      "false"));
    var initEncodePreset       = getIniSetting("EncodePreset",       "ProRes 422 HQ");
    var initEncodeHalf         = parseBool(getIniSetting("EncodeHalf",         "false"));
    var initEncodeOutputPath   = getIniSetting("EncodeOutputPath",   "");
    var initEncodeSeparateBatch = parseBool(getIniSetting("EncodeSeparateBatch", "true"));

    // Pool is hardcoded
    var POOL = "ae";

    poolList = [POOL];


    // ── Encode preset definitions ─────────────────────────────────────────────

    var ENCODE_PRESETS = [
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
        return ENCODE_PRESETS[1];
    }

    function getPresetLabels() {
        var labels = [];
        for (var i = 0; i < ENCODE_PRESETS.length; i++) labels.push(ENCODE_PRESETS[i].label);
        return labels;
    }

    function buildFfmpegArgs(d, preset, halfRes, outputDir) {
        var cleanPath  = stripTrailingFrameNumber(d.outputPath);
        var inputPat   = bracketsToFfmpegPattern(cleanPath.replace(/\\/g, "/"));

        var cleanFwd   = cleanPath.replace(/\\/g, "/");
        var lastSlash  = cleanFwd.lastIndexOf("/");
        var fname      = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;
        var bracketIdx = fname.indexOf(".[");
        if (bracketIdx < 0) bracketIdx = fname.indexOf("_[");
        var dotIdx     = fname.lastIndexOf(".");
        var baseName   = bracketIdx >= 0 ? fname.substring(0, bracketIdx)
                       : (dotIdx >= 0    ? fname.substring(0, dotIdx) : fname);

        var seqFolder  = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";
        var defaultDir = (function() {
            var up = seqFolder.lastIndexOf("/");
            return up >= 0 ? seqFolder.substring(0, up) : seqFolder;
        }());
        var outDirFwd  = (outputDir != "" ? outputDir : defaultDir);
        outDirFwd = outDirFwd.replace(/\\/g, "/");
        if (outDirFwd.charAt(outDirFwd.length - 1) == "/") outDirFwd = outDirFwd.substring(0, outDirFwd.length - 1);

        var outputFile = outDirFwd + "/" + baseName + "." + preset.ext;
        var scaleArg   = halfRes ? "-vf scale=iw/2:ih/2 " : "";
        var fps        = d.fps + "";
        var sf         = d.startFrame + "";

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

    // Count image sequence items currently queued
    function hasImageSequences() {
        if (!app.project) return false;
        for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
            var rq = app.project.renderQueue.item(i);
            if (rq.status != RQItemStatus.QUEUED) continue;
            var isMovie = false;
            for (var j = 1; j <= rq.numOutputModules; j++) {
                var p   = rq.outputModule(j).file.fsName;
                var dot = p.lastIndexOf(".");
                var ext = dot >= 0 ? p.substring(dot + 1) : "";
                if (IsMovieFormat(ext)) { isMovie = true; break; }
            }
            if (!isMovie) return true;
        }
        return false;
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
            var encodeLabel    = (!isMovie && initEncodeEnabled) ? "\u2713" : "\u2014";

            if (!isMovie && seqMode == "batch") {
                var totalFrames   = ef - sf + 1;
                var numSlices     = clampValue(taskCount, 1, totalFrames);
                var sliceSize     = Math.floor(totalFrames / numSlices);
                var remainder     = totalFrames % numSlices;
                var modeLabel     = "Split \u00d7" + numSlices;

                for (var t = 0; t < numSlices; t++) {
                    var sliceSf = sf + (t * sliceSize);
                    var sliceEf = sliceSf + sliceSize - 1;
                    if (t == numSlices - 1) sliceEf += remainder;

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
                var mode = isMovie ? "Single" : ("MMR \u00d7" + taskCount);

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
                    isMmr:            !isMovie,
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


    // ══════════════════════════════════════════════════════════════════════════
    // ██  BUILD PANEL
    // ══════════════════════════════════════════════════════════════════════════

    var panel = (thisObj instanceof Panel)
        ? thisObj
        : new Window("palette", SCRIPT_NAME, undefined, { resizeable: true });

    panel.orientation   = "column";
    panel.alignChildren = ["fill", "fill"];
    panel.spacing       = 4;
    panel.margins       = 6;


    // ── Tabbed panel ──────────────────────────────────────────────────────────

    var tabPanel = panel.add("tabbedpanel");
    tabPanel.alignChildren = ["fill", "fill"];
    tabPanel.alignment     = ["fill", "fill"];


    // ── Shared row helpers ────────────────────────────────────────────────────
    var TAB_LABEL_SIZE = [100, 20];

    function makeRow(parent) {
        var g = parent.add("group");
        g.orientation   = "row";
        g.alignChildren = ["left", "center"];
        g.alignment     = ["fill", "top"];
        g.spacing       = 8;
        return g;
    }
    function addLabel(g, text) {
        var st = g.add("statictext", undefined, text);
        st.size = TAB_LABEL_SIZE;
        return st;
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  TAB 1 — SUBMIT
    // ══════════════════════════════════════════════════════════════════════════

    var submitTab = tabPanel.add("tab", undefined, "Submit");
    submitTab.orientation   = "column";
    submitTab.alignChildren = ["fill", "top"];
    submitTab.spacing       = 4;
    submitTab.margins       = [8, 10, 8, 8];


    // ── Job panel ─────────────────────────────────────────────────────────────

    var jobP = submitTab.add("panel", undefined, "Job");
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
    jobNameEdit.helpTip   = "Job name prefix. Each item submits as \"<name> [RQ#]\".\nDefaults to the project filename. Edit to override.";
    jobNameEdit.onChanging = function() { jobNameDirty = true; };

    var priRow = jobP.add("group");
    priRow.orientation   = "row";
    priRow.alignChildren = ["left", "center"];
    priRow.alignment     = ["fill", "top"];
    priRow.spacing       = 4;
    var stPriLabel = priRow.add("statictext", undefined, "Priority");
    stPriLabel.size = [54, 20];
    var etPri = priRow.add("edittext", undefined, initPriority + "");
    etPri.size    = [40, 20];
    etPri.helpTip = "Job priority 0\u2013100 (0 = lowest).";
    etPri.onChange = function() {
        this.text = clampValue(parseInt(this.text), 0, maximumPriority) + "";
    };

    var stTaskLabel = priRow.add("statictext", undefined, "Tasks");
    stTaskLabel.size    = [36, 20];
    stTaskLabel.helpTip = "Number of machines assigned to each image sequence render.\nApplies to both Multi-Machine Render and Split Range modes.";
    var etTaskCount = priRow.add("edittext", undefined, clampValue(initMMRTaskCount, 1, 20) + "");
    etTaskCount.size    = [40, 20];
    etTaskCount.helpTip = "Number of workers (MMR) or frame slices (Split Range). Clamped 1\u201320.";
    etTaskCount.onChange = function() {
        this.text = clampValue(parseInt(this.text), 1, 20) + "";
        initMMRTaskCount = parseInt(this.text);
        setIniSetting("MMRTaskCount", initMMRTaskCount + "");
        reloadQueue();
    };


    // ── Queue panel ───────────────────────────────────────────────────────────

    var queueP = submitTab.add("panel", undefined, "Queue");
    queueP.orientation   = "column";
    queueP.alignChildren = ["fill", "top"];
    queueP.margins       = [10, 16, 10, 8];
    queueP.spacing       = 4;

    var queueList = queueP.add("listbox", undefined, undefined, {
        numberOfColumns: 6,
        showHeaders:     true,
        columnTitles:    ["#", "Comp", "Frames", "Type", "Submit", "Encode"],
        columnWidths:    [24, 140, 60, 38, 70, 50]
    });
    queueList.alignment     = ["fill", "fill"];
    queueList.preferredSize = [-1, 180];

    function refreshQueueList() {
        var selIdx = queueList.selection ? queueList.selection.index : undefined;
        queueList.removeAll();

        var seen   = {};
        var rows   = [];
        for (var i = 0; i < itemData.length; i++) {
            var d = itemData[i];
            if (!seen[d.rqIndex]) {
                seen[d.rqIndex] = true;
                rows.push(d);
            }
        }

        for (var i = 0; i < rows.length; i++) {
            var d  = rows[i];
            var li = queueList.add("item", (i + 1) + "");
            li.subItems[0].text = d.compName;
            li.subItems[1].text = d.compStartFrame + "-" + d.compEndFrame;
            li.subItems[2].text = d.isMovie ? "MOV" : "IMG";
            li.subItems[3].text = d.mode;
            li.subItems[4].text = d.encodeLabel;
        }

        if (selIdx != undefined && selIdx >= 0 && selIdx < rows.length)
            queueList.selection = selIdx;
    }

    queueList.onChange = function() {
        if (!this.selection) return;
        var d = itemData[this.selection.index];
        if (!d) return;
        try {
            app.project.renderQueue.showWindow(true);
            var rqItem = app.project.renderQueue.item(d.rqIndex);
            if (rqItem) rqItem.comp.selected = true;
        } catch(e) {}
    };

    var updateRow = queueP.add("group");
    updateRow.orientation   = "row";
    updateRow.alignChildren = ["right", "center"];
    updateRow.alignment     = ["fill", "top"];
    var stLastUpdate       = updateRow.add("statictext", undefined, "");
    stLastUpdate.alignment = ["right", "center"];
    stLastUpdate.graphics.foregroundColor = stLastUpdate.graphics.newPen(
        stLastUpdate.graphics.PenType.SOLID_COLOR, [0.4, 0.4, 0.4], 1);


    // ── Submit button ─────────────────────────────────────────────────────────

    var btnSubmit = submitTab.add("button", undefined, "Submit to Deadline");
    btnSubmit.alignment = ["fill", "top"];
    btnSubmit.helpTip   = "Save project and submit all queued render queue items to Deadline.";
    btnSubmit.onClick   = function() {
        try { submitMain(); } catch (e) {
            setStatus("Submit error: " + e.message, "error");
            alert(SCRIPT_NAME + " \u2014 submit error:\n" + e.message + "\n(line " + e.line + ")");
        }
    };


    // ── Status bar (center) + version (right) ─────────────────────────────────

    var statusRow = submitTab.add("group");
    statusRow.orientation   = "row";
    statusRow.alignChildren = ["left", "center"];
    statusRow.alignment     = ["fill", "top"];
    statusRow.margins       = [0, 0, 0, 0];
    statusRow.spacing       = 4;

    var stStatus = statusRow.add("statictext", undefined, "");
    stStatus.alignment = ["fill", "center"];
    stStatus.justify   = "center";
    stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
        stStatus.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

    var stVersion = statusRow.add("statictext", undefined, SCRIPT_VERSION);
    stVersion.alignment = ["right", "center"];
    stVersion.justify   = "right";
    stVersion.graphics.foregroundColor = stVersion.graphics.newPen(
        stVersion.graphics.PenType.SOLID_COLOR, [0.35, 0.35, 0.35], 1);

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


    // ══════════════════════════════════════════════════════════════════════════
    // ██  TAB 2 — RENDER SETTINGS
    // ══════════════════════════════════════════════════════════════════════════

    var renderTab = tabPanel.add("tab", undefined, "Render");
    renderTab.orientation   = "column";
    renderTab.alignChildren = ["fill", "top"];
    renderTab.spacing       = 6;
    renderTab.margins       = [8, 10, 8, 8];


    // ── Image Sequence Handling ───────────────────────────────────────────────

    var seqP = renderTab.add("panel", undefined, "Image Sequence Handling");
    seqP.orientation   = "column";
    seqP.alignChildren = ["fill", "top"];
    seqP.margins       = [10, 16, 10, 8];
    seqP.spacing       = 6;

    var modeRow = makeRow(seqP);
    addLabel(modeRow, "Render method");
    var ddSeqMode = modeRow.add("dropdownlist", undefined, ["Multi-Machine Render", "Split Range"]);
    ddSeqMode.alignment = ["fill", "center"];
    ddSeqMode.helpTip   = "Multi-Machine Render: all workers render the full range simultaneously,\n"
                        + "each skipping frames claimed by others.\n"
                        + "Requires \"Skip Existing Files\" in Render Settings.\n\n"
                        + "Split Range: frame range divided into N hard-assigned slices,\n"
                        + "one Deadline job per slice. No Skip Existing Files required.";
    ddSeqMode.selection = 0;
    if (initSeqMode == "batch") ddSeqMode.selection = 1;

    function updateSeqPanel() {
        var hasSeq = hasImageSequences();
        stSeqNote.visible    = !hasSeq;
        ddSeqMode.enabled    = hasSeq;
        // Also update encode panel — greyed out when no image sequences
        updateEncodeControlsEnabled();
    }

    function getSeqModeKey() {
        if (ddSeqMode.selection && ddSeqMode.selection.index == 1) return "batch";
        return "mmr";
    }

    ddSeqMode.onChange = function() {
        initSeqMode = getSeqModeKey();
        setIniSetting("SeqMode", initSeqMode);
        updateSeqPanel();
        reloadQueue();
    };


    // ── Image Sequence Encoding ──────────────────────────────────────────────

    var encP = renderTab.add("panel", undefined, "Compile Video");
    encP.orientation   = "column";
    encP.alignChildren = ["fill", "top"];
    encP.margins       = [10, 16, 10, 8];
    encP.spacing       = 6;

    // Codec dropdown — "None" disables encoding
    var codecRow = makeRow(encP);
    addLabel(codecRow, "Codec");
    var ddCodec = codecRow.add("dropdownlist", undefined);
    ddCodec.alignment = ["fill", "center"];
    ddCodec.helpTip   = "Select a codec for post-render encoding, or \"None\" to disable.\n"
                      + "ProRes variants output 10-bit .mov via ffmpeg prores_ks encoder.\n"
                      + "H.264 outputs 8-bit .mp4 via libx264.";

    ddCodec.add("item", "None");
    var presetLabels = getPresetLabels();
    for (var i = 0; i < presetLabels.length; i++) ddCodec.add("item", presetLabels[i]);

    // Select saved preset, or "None" if encoding is disabled
    ddCodec.selection = 0;
    if (initEncodeEnabled) {
        for (var i = 0; i < ddCodec.items.length; i++)
            if (ddCodec.items[i].text == initEncodePreset) { ddCodec.selection = i; break; }
    }

    // Resolution radio
    var resRow = makeRow(encP);
    addLabel(resRow, "Resolution");
    var rbFull = resRow.add("radiobutton", undefined, "Full");
    var rbHalf = resRow.add("radiobutton", undefined, "Half");
    rbFull.value = !initEncodeHalf;
    rbHalf.value =  initEncodeHalf;
    rbHalf.helpTip = "Scales output to 50% via ffmpeg -vf scale=iw/2:ih/2.";

    // Destination — empty = default (parent of sequence folder), filled = custom
    var destRow = makeRow(encP);
    addLabel(destRow, "Destination");
    var etDestPath = destRow.add("edittext", undefined, initEncodeOutputPath);
    etDestPath.alignment = ["fill", "center"];
    etDestPath.helpTip   = "Leave empty to place the encoded file next to the image sequence folder (default).\n"
                         + "Set a path to override the output destination for all encode jobs.";
    var btnDestBrowse = destRow.add("button", undefined, "\u2026");
    btnDestBrowse.size    = [28, 20];
    btnDestBrowse.helpTip = "Browse for output folder.";

    btnDestBrowse.onClick = function() {
        var folder = Folder.selectDialog("Select output folder for encoded files");
        if (folder) etDestPath.text = folder.fsName;
    };

    // Submit as separate batch
    var cbSepBatch = encP.add("checkbox", undefined, "Submit as separate batch");
    cbSepBatch.value   = initEncodeSeparateBatch;
    cbSepBatch.helpTip = "When on, encode jobs are grouped in their own batch (\"Project - Encoding\").\n"
                       + "When off, encode jobs share the same batch as the AE render jobs.";

    // Enable/disable encode sub-controls:
    // - Entire panel greyed out when no image sequences in queue
    // - Sub-controls greyed out when codec is "None"
    function updateEncodeControlsEnabled() {
        var hasSeq      = hasImageSequences();
        var codecActive = (ddCodec.selection && ddCodec.selection.index > 0);
        var subEnabled  = hasSeq && codecActive;
        ddCodec.enabled        = hasSeq;
        rbFull.enabled         = subEnabled;
        rbHalf.enabled         = subEnabled;
        etDestPath.enabled     = subEnabled;
        btnDestBrowse.enabled  = subEnabled;
        cbSepBatch.enabled     = subEnabled;
    }

    updateEncodeControlsEnabled();

    ddCodec.onChange = function() {
        var sel = ddCodec.selection;
        if (sel && sel.index > 0) {
            initEncodeEnabled = true;
            initEncodePreset  = sel.text;
        } else {
            initEncodeEnabled = false;
        }
        updateEncodeControlsEnabled();
        saveEncodeSettings();
        reloadQueue();
    };

    rbFull.onClick = function() {
        initEncodeHalf = false;
        saveEncodeSettings();
    };
    rbHalf.onClick = function() {
        initEncodeHalf = true;
        saveEncodeSettings();
    };
    etDestPath.onChange = function() {
        initEncodeOutputPath = trim(etDestPath.text);
        saveEncodeSettings();
    };
    cbSepBatch.onClick = function() {
        initEncodeSeparateBatch = cbSepBatch.value;
        saveEncodeSettings();
    };


    // ── Error Handling ────────────────────────────────────────────────────────

    var errP = renderTab.add("panel", undefined, "Error Handling");
    errP.orientation   = "row";
    errP.alignChildren = ["left", "center"];
    errP.margins       = [10, 16, 10, 8];
    errP.spacing       = 14;

    var cbMissing = errP.add("checkbox", undefined, "Ignore missing footage");
    cbMissing.value   = initMissingFootage;
    cbMissing.helpTip = "Allow aerender to continue if footage files are missing on the worker.";
    cbMissing.onClick = function() {
        initMissingFootage = cbMissing.value;
        setIniSetting("MissingFootage", toBooleanString(initMissingFootage));
    };

    var cbIgnoreFx = errP.add("checkbox", undefined, "Ignore missing effects");
    cbIgnoreFx.value   = initIgnoreMissingFx;
    cbIgnoreFx.helpTip = "If enabled, Deadline will ignore errors due to missing effect references on the worker.";
    cbIgnoreFx.onClick = function() {
        initIgnoreMissingFx = cbIgnoreFx.value;
        setIniSetting("IgnoreMissingFx", toBooleanString(initIgnoreMissingFx));
    };

    // Note shown at bottom of Render tab when no image sequences are queued
    var stSeqNote = renderTab.add("statictext", undefined, "No image sequences in queue.");
    stSeqNote.alignment = ["center", "top"];
    stSeqNote.justify   = "center";
    stSeqNote.graphics.foregroundColor = stSeqNote.graphics.newPen(
        stSeqNote.graphics.PenType.SOLID_COLOR, [0.5, 0.5, 0.5], 1);
    stSeqNote.visible = false;


    // ══════════════════════════════════════════════════════════════════════════
    // ██  TAB 3 — DEADLINE
    // ══════════════════════════════════════════════════════════════════════════

    var deadlineTab = tabPanel.add("tab", undefined, "Deadline");
    deadlineTab.orientation   = "column";
    deadlineTab.alignChildren = ["fill", "top"];
    deadlineTab.spacing       = 6;
    deadlineTab.margins       = [8, 10, 8, 8];


    // ── Workers ───────────────────────────────────────────────────────────────

    var workP = deadlineTab.add("panel", undefined, "Machine List");
    workP.orientation   = "column";
    workP.alignChildren = ["fill", "top"];
    workP.margins       = [10, 16, 10, 8];
    workP.spacing       = 6;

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

    etMachList.onChange = function() {
        initMachineList = etMachList.text;
        setIniSetting("MachineList", initMachineList);
    };

    var cbDenyList = workP.add("checkbox", undefined, "Machine list is deny list");
    cbDenyList.value  = initIsBlacklist;
    cbDenyList.onClick = function() {
        initIsBlacklist = cbDenyList.value;
        setIniSetting("IsBlacklist", toBooleanString(initIsBlacklist));
    };


    // ── Job Details ───────────────────────────────────────────────────────────

    var detP = deadlineTab.add("panel", undefined, "Job Details");
    detP.orientation   = "column";
    detP.alignChildren = ["fill", "top"];
    detP.margins       = [10, 16, 10, 8];
    detP.spacing       = 6;

    var commentRow = makeRow(detP);
    addLabel(commentRow, "Comment");
    var etComment = commentRow.add("edittext", undefined, initComment);
    etComment.alignment = ["fill", "center"];
    etComment.onChange = function() {
        initComment = etComment.text;
        setIniSetting("Comment", initComment);
    };

    var ojcRow = makeRow(detP);
    addLabel(ojcRow, "On job complete");
    var ddOnJobComplete = ojcRow.add("dropdownlist", undefined, ["Nothing", "Archive", "Delete"]);
    ddOnJobComplete.alignment = ["fill", "center"];
    ddOnJobComplete.helpTip   = "Action Deadline takes after a job finishes.\n"
                              + "Nothing: job stays in queue.\n"
                              + "Archive: job is moved to archive.\n"
                              + "Delete: job is removed from queue.";
    ddOnJobComplete.selection = 0;
    for (var i = 0; i < ddOnJobComplete.items.length; i++)
        if (ddOnJobComplete.items[i].text == initOnJobComplete) { ddOnJobComplete.selection = i; break; }
    ddOnJobComplete.onChange = function() {
        initOnJobComplete = ddOnJobComplete.selection ? ddOnJobComplete.selection.text : "Nothing";
        setIniSetting("OnJobComplete", initOnJobComplete);
    };

    var cbSuspended = detP.add("checkbox", undefined, "Submit as suspended");
    cbSuspended.value = initSubmitSuspended;
    cbSuspended.onClick = function() {
        initSubmitSuspended = cbSuspended.value;
        setIniSetting("SubmitSuspended", toBooleanString(initSubmitSuspended));
    };


    // ── Deadline Connection ───────────────────────────────────────────────────

    var connP = deadlineTab.add("panel", undefined, "Connection");
    connP.orientation   = "column";
    connP.alignChildren = ["fill", "top"];
    connP.margins       = [10, 16, 10, 8];
    connP.spacing       = 6;

    var connBtnRow = makeRow(connP);
    var btnConnect = connBtnRow.add("button", undefined, "Connect");
    btnConnect.size    = [80, 22];
    btnConnect.helpTip = "Connect to Deadline and verify connectivity.";
    var cbAutoConn = connBtnRow.add("checkbox", undefined, "Auto-Connect on startup");
    cbAutoConn.value   = initAutoConnect;
    cbAutoConn.helpTip = "Automatically connect to Deadline when the panel loads.";
    var stDlConn = connBtnRow.add("statictext", undefined,
        isConnected ? "Connected" : "Not connected");
    stDlConn.alignment = ["fill", "center"];
    stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
        stDlConn.graphics.PenType.SOLID_COLOR,
        isConnected ? [0.2, 0.8, 0.4] : [0.55, 0.55, 0.55], 1);

    var stDeadlinePath = connP.add("statictext", undefined, getDeadlineExePath());
    stDeadlinePath.alignment  = ["fill", "center"];
    stDeadlinePath.helpTip    = "Resolved path to deadlinecommand.";
    stDeadlinePath.graphics.foregroundColor = stDeadlinePath.graphics.newPen(
        stDeadlinePath.graphics.PenType.SOLID_COLOR, [0.45, 0.45, 0.45], 1);

    function updateConnStatus() {
        // Update Deadline tab connection status
        if (isConnected) {
            stDlConn.text = "Connected";
            stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
                stDlConn.graphics.PenType.SOLID_COLOR, [0.2, 0.8, 0.4], 1);
        } else {
            stDlConn.text = "Not connected";
            stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
                stDlConn.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);
        }
    }

    btnConnect.onClick = function() {
        btnConnect.enabled = false;
        stDlConn.text = "Connecting\u2026";
        stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
            stDlConn.graphics.PenType.SOLID_COLOR, [0.4, 0.6, 1.0], 1);
        try {
            var pools = deadlineStringToArray(callDeadlineCommand("-pools"));
            var maxP  = parseInt(callDeadlineCommand("-getmaximumpriority"));
            if (!isNaN(maxP) && maxP > 0) {
                maximumPriority = maxP;
                etPri.text = clampValue(parseInt(etPri.text), 0, maximumPriority) + "";
            }
            poolList = pools;
            stDeadlinePath.text = getDeadlineExePath();
            isConnected = true;
            stDlConn.text = "Connected to Deadline AE pool";
            stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
                stDlConn.graphics.PenType.SOLID_COLOR, [0.2, 0.8, 0.4], 1);
        } catch (e) {
            stDlConn.text = "Error: " + e.message;
            stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
                stDlConn.graphics.PenType.SOLID_COLOR, [1.0, 0.3, 0.3], 1);
        }
        btnConnect.enabled = true;
    };

    cbAutoConn.onClick = function() {
        initAutoConnect = cbAutoConn.value;
        setIniSetting("AutoConnect", toBooleanString(initAutoConnect));
    };


    // ── Set default tab ───────────────────────────────────────────────────────
    tabPanel.selection = submitTab;


    // ══════════════════════════════════════════════════════════════════════════
    // ██  QUEUE RELOAD
    // ══════════════════════════════════════════════════════════════════════════

    function reloadQueue() {
        // Re-entrancy guard — prevent stacked calls from scheduleTask
        if (reloadBusy) return;
        reloadBusy = true;
        try {
            // Bail if AE is in a state where render queue access could hang
            if (!app.project) { reloadBusy = false; return; }

            var prevCount = itemData.length;
            itemData = collectQueueItems(initSeqMode, initMMRTaskCount);

            if (!jobNameDirty && app.project && app.project.file)
                jobNameEdit.text = replaceAll(app.project.file.name, "%20", " ");

            refreshQueueList();

            if (itemData.length != prevCount) statusLocked = false;
            if (!statusLocked) updateQueueStatus();

            // Update image sequence panel enabled state
            updateSeqPanel();

            var now = new Date();
            var h = now.getHours(), m = now.getMinutes(), s = now.getSeconds();
            stLastUpdate.text = "Updated "
                + (h < 10 ? "0" : "") + h + ":"
                + (m < 10 ? "0" : "") + m + ":"
                + (s < 10 ? "0" : "") + s;
        } catch(e) {}
        reloadBusy = false;
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SUBMIT ENCODE JOB
    // ══════════════════════════════════════════════════════════════════════════

    function submitEncodeJob(jobIds, d, batchName, pri) {
        var preset      = getPresetByLabel(initEncodePreset);
        var outputDir   = (initEncodeOutputPath != "") ? initEncodeOutputPath : "";
        var ffArgs      = buildFfmpegArgs(d, preset, initEncodeHalf, outputDir);
        var tf          = getTempFolder();
        var outDirForJob = outputDir != ""
                        ? outputDir
                        : File(stripTrailingFrameNumber(d.outputPath)).parent.fsName;

        var encJobName = d.compName + " [" + d.rqIndex + "] - " + preset.label
                       + (initEncodeHalf ? " Half" : "");

        var si = File(tf + "ae_enc_submit_" + d.rqIndex + ".job");
        si.open("w");
        si.writeln("Plugin=CommandLine");
        si.writeln("Name="            + encJobName);
        si.writeln("BatchName="       + batchName);
        si.writeln("Comment="         + initComment);
        si.writeln("Group=none");
        si.writeln("Pool="            + POOL);
        si.writeln("Priority="        + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("JobDependencies=" + jobIds);
        si.writeln("OnJobComplete="   + initOnJobComplete);
        si.writeln(initIsBlacklist ? "Blacklist=" + initMachineList : "Whitelist=" + initMachineList);
        if (initSubmitSuspended) si.writeln("InitialStatus=Suspended");
        si.close();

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


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SUBMIT LOGIC
    // ══════════════════════════════════════════════════════════════════════════

    function submitMain() {
        // Lock out the reload tick for the entire submit operation
        reloadBusy = true;
        statusLocked = false;

        // One final queue read before submitting
        try {
            itemData = collectQueueItems(initSeqMode, initMMRTaskCount);
            refreshQueueList();
        } catch(e) {}

        try {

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

        if (initEncodeEnabled && initEncodeOutputPath != "") {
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
        var sharedBatch = pname + " (" + stamp + ")";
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

        var encodeMap = {};

        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var rq = app.project.renderQueue.item(d.rqIndex);
            if (rq.status != RQItemStatus.QUEUED) continue;

            var batch = sharedBatch;

            var jobPrefix = trim(jobNameEdit.text) || pname;
            var jn = d.compName + " [" + d.rqIndex + "]";
            if (d.isMmr)
                jn += " (MMR " + d.startFrame + "-" + d.endFrame + ")";
            else if (d.isBatchSlice)
                jn += " (Split " + (d.sliceIndex + 1) + "/" + d.taskCount
                    + " \u2014 frames " + d.startFrame + "-" + d.endFrame + ")";

            // ── JobInfo ────────────────────────────────────────────────────
            var si = File(tf + "ae_submit_info.job"); si.open("w");
            si.writeln("Plugin=AfterEffects");
            si.writeln("Name="          + jn);
            si.writeln("BatchName="     + batch);
            si.writeln("Comment="       + initComment);
            si.writeln("Group=none");
            si.writeln("Pool="          + POOL);
            si.writeln("Priority="      + pri);
            si.writeln("ConcurrentTasks=1");
            si.writeln("OnJobComplete=" + initOnJobComplete);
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
            pi.writeln("IgnoreMissingEffectReferencesErrors=" + toBooleanString(initIgnoreMissingFx));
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

                // Encode: image sequences only (movie items always skipped)
                if (initEncodeEnabled && !d.isMovie) {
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

        } finally {
            reloadBusy = false;
        }
    }


    // ── Auto-reload render queue every second ─────────────────────────────────

    app.__aeSubmitReload = reloadQueue;
    var reloadTaskId = app.scheduleTask(
        "try { if (typeof app.__aeSubmitReload === 'function') app.__aeSubmitReload(); } catch(e) {}",
        1000, true);


    // ── Auto-connect on load ──────────────────────────────────────────────────

    app.__aeSubmitAutoConnect = function() {
        if (!initAutoConnect) { updateConnStatus(); return; }
        reloadBusy = true;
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
        reloadBusy = false;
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
    updateSeqPanel();

    panel.layout.layout(true);
    panel.layout.resize();
    panel.onResizing = panel.onResize = function() { this.layout.resize(); };

    if (panel instanceof Window) {
        panel.minimumSize = [520, panel.preferredSize.height];
        panel.center();
        panel.show();
    }

    return panel;

}(this));
