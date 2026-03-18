// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
//
// Post-render encoding: optional ffmpeg job submitted as a Deadline dependent
// job using the Deadline FFmpeg plugin (Plugin=FFmpeg). The plugin resolves the
// ffmpeg binary from its own repo configuration — no hardcoded exe paths needed.
// Applies to image sequence items only; movie items are skipped silently.
//
// v0.8.0 — Compile Movie panel replaced with two-button layout: "Render Settings…" dialog
//           and "Destination…" picker. Settings summary shown inline next to each button.
//           Job panel Name/Priority labels now share a fixed width so inputs are aligned.
// v0.8.2 — Encode jobs switched from Plugin=CommandLine to Plugin=FFmpeg.
//           buildFfmpegArgs() replaced by buildFfmpegPluginInfo(); hardcoded exe
//           paths removed. Deadline path-maps InputFile0/OutputFile cross-platform.
// v0.9.0 — Workers field removed. MMR task count auto-detected at submit time
//           from pool/whitelist. Removed MMRTaskCount INI key.
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME    = "AE Deadline Submitter";
    var SCRIPT_VERSION = "v0.9.0";
    var INI_FILE       = "";
    var tempFolder     = "";
    var maximumPriority = 100;
    var isConnected    = false;
    var reloadBusy     = false;  // double-click guard for submit

    var poolList = [];
    var DEFAULT_TASK_COUNT = 5;  // fallback when pool query fails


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

    // Checks the resolved exe path actually exists on disk.
    // Returns true if OK; shows an informative alert and returns false if not.
    function validateDeadlineExe() {
        var exe = getDeadlineExePath();
        // "deadlinecommand" with no path means env var was not set — always treat as missing
        if (exe == "deadlinecommand" || !File(exe).exists) {
            var mac = "/Applications/Thinkbox/Deadline10/DeadlineCommand10.app/Contents/MacOS/DeadlineCommand10\n"
                    + "  (or set the DEADLINE_PATH environment variable)";
            var win = "C:\\Program Files\\Thinkbox\\Deadline10\\bin\\deadlinecommand.exe\n"
                    + "  (or set the DEADLINE_PATH environment variable)";
            alert("Deadline executable not found.\n\n"
                + "Looked for:\n  " + exe + "\n\n"
                + "Expected locations:\n"
                + "  Windows: " + win + "\n"
                + "  macOS:   " + mac);
            return false;
        }
        return true;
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

    // system.callSystem never throws — it returns shell error text on failure.
    // We scrub noise lines then check for known failure signatures and throw
    // so callers can treat any Deadline error as a real exception.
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

        // Detect shell-level failures that system.callSystem swallows silently
        var lower = result.toLowerCase();
        if (lower.indexOf("no such file") >= 0 ||
            lower.indexOf("not found")    >= 0 ||
            lower.indexOf("cannot find")  >= 0 ||
            lower.indexOf("command not found") >= 0) {
            throw new Error("deadlinecommand not found at: " + exe);
        }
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
        setIniSetting("EncodeSeqOnly",      toBooleanString(initEncodeSeqOnly));
    }


    // ── Load settings from INI ────────────────────────────────────────────────

    var initComment         = getIniSetting("Comment",         "");
    var initPriority        = clampValue(parseInt(getIniSetting("Priority",     "50")),  0,   100);
    var initMachineList     = getIniSetting("MachineList",     "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initIgnoreMissingFx = parseBool(getIniSetting("IgnoreMissingFx", "false"));
    var initAutoConnect     = parseBool(getIniSetting("AutoConnect",     "true"));
    var initWorkerLimit     = clampValue(parseInt(getIniSetting("WorkerLimit",    "0")), 0, 999);

    // OnJobComplete hardcoded; SeqMode removed — MMR always used for image sequences
    var initOnJobComplete   = "Nothing";

    var initEncodeEnabled      = parseBool(getIniSetting("EncodeEnabled",      "false"));
    var initEncodePreset       = getIniSetting("EncodePreset",       "ProRes 422 HQ");
    var initEncodeHalf         = parseBool(getIniSetting("EncodeHalf",         "false"));
    var initEncodeOutputPath   = getIniSetting("EncodeOutputPath",   "");
    var initEncodeSeparateBatch = parseBool(getIniSetting("EncodeSeparateBatch", "true"));
    var initEncodeSeqOnly       = parseBool(getIniSetting("EncodeSeqOnly",      "true"));

    // Pool is hardcoded
    var POOL = "ae";

    poolList = [POOL];


    // ── Encode preset definitions ─────────────────────────────────────────────

    var ENCODE_PRESETS = [
        {
            label:     "ProRes 422 Proxy",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 0 -pix_fmt yuv422p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_proxy"
        },
        {
            label:     "ProRes 422 HQ",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_prores422hq"
        },
        {
            label:     "ProRes 4444",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_prores4444"
        },
        {
            label:     "ProRes 4444 + Alpha",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_prores4444a"
        },
        {
            label:     "H.264",
            ext:       "mp4",
            codecArgs: "-c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +faststart",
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

    function bracketsToDeadlinePadding(p) {
        // Converts AE bracket notation _[####] or .[####] to ffmpeg %0Nd pattern
        // e.g. Project_Comp_[####].exr -> Project_Comp_%04d.exr
        var bs = p.indexOf("[#");
        if (bs < 0) return p;
        var be = p.indexOf("#]", bs);
        if (be < 0) return p;
        var count = be - bs;   // number of # chars = padding width
        return p.substring(0, bs) + "%" + "0" + count + "d" + p.substring(be + 2);
    }

    function buildFfmpegPluginInfo(d, preset, halfRes, outputDir) {
        var cleanPath = stripTrailingFrameNumber(d.outputPath);
        var cleanFwd  = cleanPath.replace(/\\/g, "/");

        // InputFile0: convert _[####] -> _%04d (ffmpeg sequence pattern)
        var inputFile = bracketsToDeadlinePadding(cleanFwd);

        // Output filename: strip _[####] block entirely, swap extension
        var lastSlash  = cleanFwd.lastIndexOf("/");
        var fname      = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;
        var bracketIdx = fname.indexOf("_[#");
        if (bracketIdx < 0) bracketIdx = fname.indexOf(".[#");
        var baseName   = bracketIdx >= 0 ? fname.substring(0, bracketIdx) : fname;

        var seqFolder  = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";
        var defaultDir = (function() {
            var up = seqFolder.lastIndexOf("/");
            return up >= 0 ? seqFolder.substring(0, up) : seqFolder;
        }());
        var outDirFwd = (outputDir != "" ? outputDir : defaultDir).replace(/\\/g, "/");
        if (outDirFwd.charAt(outDirFwd.length - 1) == "/")
            outDirFwd = outDirFwd.substring(0, outDirFwd.length - 1);

        var outputFile = outDirFwd + "/" + baseName + "." + preset.ext;

        // Plugin command order (confirmed from FFmpeg.py source):
        //   [InputArgs0]  -i [InputFile0]  [OutputArgs]  -y [OutputFile]
        // -framerate, -start_number and -gamma are pre-i demuxer/input flags
        // so they all go in InputArgs0.
        // -y is hardcoded by the plugin -- do not write it.
        //
        // EXR gamma: -gamma 2.4 is deprecated in ffmpeg 8 but still functional.
        // AE bakes a Rec.709 display transform (gamma ~2.4) into exported EXRs.
        // ffmpeg decodes EXR as linear light by default, which darkens the output.
        // -gamma 2.4 corrects this at the decoder level before colour conversion.
        // The lutrgb alternative contains colons which break the PluginInfo parser.
        var srcExt   = cleanFwd.substring(cleanFwd.lastIndexOf(".") + 1).toLowerCase();
        var gammaArg = (srcExt == "exr") ? " -gamma 2.4" : "";
        var fps      = d.fps + "";

        return {
            inputFile:  inputFile,
            inputArgs:  "-framerate " + fps + " -start_number " + d.startFrame + gammaArg,
            outputFile: outputFile,
            outputArgs: "-r " + fps + " " + (halfRes ? "-vf scale=iw/2:ih/2 " : "") + preset.codecArgs
        };
    }


    // ── Auto-detect MMR task count ────────────────────────────────────────────

    // Returns the number of machines available for MMR tasks.
    // If a whitelist is active, uses the whitelist count.
    // Otherwise queries the pool. Falls back to DEFAULT_TASK_COUNT.
    function detectTaskCount() {
        // Whitelist active: non-empty machine list with deny-list mode OFF
        if (initMachineList != "" && !initIsBlacklist) {
            var machines = initMachineList.split(",");
            var count = 0;
            for (var i = 0; i < machines.length; i++) {
                if (trim(machines[i]) != "") count++;
            }
            if (count > 0) {
                if (initWorkerLimit > 0 && initWorkerLimit < count)
                    count = initWorkerLimit;
                return count;
            }
        }

        // Query pool
        try {
            var result = callDeadlineCommand('-GetSlaveNamesInPool "' + POOL + '"');
            var names  = deadlineStringToArray(result);
            if (names.length > 0) {
                var poolCount = names.length;
                if (initWorkerLimit > 0 && initWorkerLimit < poolCount)
                    poolCount = initWorkerLimit;
                return poolCount;
            }
        } catch (e) {
            // Pool query failed — fall through to default
        }
        return DEFAULT_TASK_COUNT;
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

    function collectQueueItems(taskCount) {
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
            var encodeLabel    = (initEncodeEnabled && (!initEncodeSeqOnly || !isMovie)) ? "\u2713" : "\u2014";

            // Cap MMR task count to total frames — never more tasks than frames
            var totalFrames   = ef - sf + 1;
            var itemTaskCount = isMovie ? 1 : Math.min(taskCount, totalFrames);

            items.push({
                rqIndex:          i,
                compName:         rq.comp.name,
                fps:              rq.comp.frameRate,
                startFrame:       sf,
                endFrame:         ef,
                outputPath:       outputPath,
                outputFilename:   outputFilename,
                numOutputModules: rq.numOutputModules,
                isMovie:          isMovie,
                isMmr:            !isMovie,
                taskCount:        itemTaskCount,
                encodeLabel:      encodeLabel
            });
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
    // Single label width used across ALL panels on the Submit tab so every
    // input/button left-edges align in one consistent column.
    var LABEL_W = [90, 20];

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
        st.size = LABEL_W;
        return st;
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  TAB 1 — SUBMIT
    // ══════════════════════════════════════════════════════════════════════════

    var submitTab = tabPanel.add("tab", undefined, "Submit");
    submitTab.orientation   = "column";
    submitTab.alignChildren = ["fill", "top"];
    submitTab.spacing       = 6;
    submitTab.margins       = [8, 10, 8, 8];


    // ── Job panel ─────────────────────────────────────────────────────────────

    var jobP = submitTab.add("panel", undefined, "Job");
    jobP.orientation   = "column";
    jobP.alignChildren = ["fill", "top"];
    jobP.margins       = [10, 16, 10, 8];
    jobP.spacing       = 5;

    var nameRow = makeRow(jobP);
    addLabel(nameRow, "Name");
    var projDisplay = (app.project && app.project.file)
        ? replaceAll(app.project.file.name, "%20", " ").replace(/\.aep$/i, "") : "Untitled";
    var jobNameEdit = nameRow.add("edittext", undefined, projDisplay);
    jobNameEdit.alignment = ["fill", "center"];
    jobNameEdit.helpTip   = "Job name  - defaults to the project filename.";

    var commentRow = makeRow(jobP);
    addLabel(commentRow, "Comment");
    var etComment = commentRow.add("edittext", undefined, initComment);
    etComment.alignment = ["fill", "center"];
    etComment.helpTip   = "Optional note attached to all jobs in this submission.";
    etComment.onChange = function() {
        initComment = etComment.text;
        setIniSetting("Comment", initComment);
    };

    var priRow = makeRow(jobP);
    addLabel(priRow, "Priority");
    var etPri = priRow.add("edittext", undefined, initPriority + "");
    etPri.size    = [40, 20];
    etPri.helpTip = "Job priority 0\u2013100 (0 = lowest).";
    etPri.onChange = function() {
        this.text = clampValue(parseInt(this.text), 0, maximumPriority) + "";
    };


    // ── Post-Render panel ─────────────────────────────────────────────────────

    var encP = submitTab.add("panel", undefined, "Post-Render");
    encP.orientation   = "column";
    encP.alignChildren = ["fill", "top"];
    encP.margins       = [10, 16, 10, 8];
    encP.spacing       = 5;
    encP.helpTip       = "Encode rendered output to movie files upon completion.";

    // ── Encode summary helpers ────────────────────────────────────────────────
    function encodeSettingsSummary() {
        if (!initEncodeEnabled) return "Off";
        var res = initEncodeHalf ? "Half" : "Full";
        var sep = initEncodeSeparateBatch ? " \u00b7 Separate batch" : "";
        return initEncodePreset + " \u00b7 " + res + sep;
    }

    function encodeDestLabel() {
        if (!initEncodeOutputPath || trim(initEncodeOutputPath) == "") return "Default";
        return truncatePath(initEncodeOutputPath, 38);
    }

    // Helper to sync Destination button enabled state with encode on/off
    function updateDestState() {
        btnDestPick.enabled = initEncodeEnabled;
    }

    // ── Codec row ─────────────────────────────────────────────────────────────
    var encBtnRow = makeRow(encP);
    addLabel(encBtnRow, "Settings");
    var btnEncSettings = encBtnRow.add("button", undefined, encodeSettingsSummary());
    btnEncSettings.alignment = ["fill", "center"];
    btnEncSettings.helpTip   = "Configure post-render codec, resolution and ouput.";

    // ── Destination row ───────────────────────────────────────────────────────
    var destBtnRow = makeRow(encP);
    addLabel(destBtnRow, "Destination");
    var btnDestPick = destBtnRow.add("button", undefined, encodeDestLabel());
    btnDestPick.alignment = ["fill", "center"];
    btnDestPick.helpTip   = "Choose a folder for encoded files.\nDefault places output next to source.";


    // ── Encoding settings dialog ──────────────────────────────────────────────
    function openEncodeSettingsDialog() {
        var dlg = new Window("dialog", "Encoding Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing       = 8;
        dlg.margins       = 14;

        // Codec
        var codecGrp = dlg.add("group");
        codecGrp.orientation   = "row";
        codecGrp.alignChildren = ["left", "center"];
        codecGrp.add("statictext", undefined, "Codec").size = [80, 20];
        var dlgDdCodec = codecGrp.add("dropdownlist", undefined);
        dlgDdCodec.alignment = ["fill", "center"];
        dlgDdCodec.helpTip   = "Select a codec, or \"Off\" to skip post-render encoding.\n"
                             + "ProRes outputs 10-bit .mov; H.264 outputs 8-bit .mp4.";
        dlgDdCodec.add("item", "Off");
        var pLabels = getPresetLabels();
        for (var i = 0; i < pLabels.length; i++) dlgDdCodec.add("item", pLabels[i]);
        dlgDdCodec.selection = 0;
        if (initEncodeEnabled) {
            for (var i = 0; i < dlgDdCodec.items.length; i++)
                if (dlgDdCodec.items[i].text == initEncodePreset) { dlgDdCodec.selection = i; break; }
        }

        // Resolution
        var resGrp = dlg.add("group");
        resGrp.orientation   = "row";
        resGrp.alignChildren = ["left", "center"];
        resGrp.add("statictext", undefined, "Resolution").size = [80, 20];
        var dlgRbFull = resGrp.add("radiobutton", undefined, "Full");
        var dlgRbHalf = resGrp.add("radiobutton", undefined, "Half");
        dlgRbFull.value = !initEncodeHalf;
        dlgRbHalf.value =  initEncodeHalf;
        dlgRbHalf.helpTip = "Scale output to 50% via ffmpeg -vf scale=iw/2:ih/2.";

        // Separate batch
        var dlgCbSepBatch = dlg.add("checkbox", undefined, "Submit as separate batch");
        dlgCbSepBatch.value   = initEncodeSeparateBatch;
        dlgCbSepBatch.helpTip = "Encode jobs grouped in their own batch (\"Project \u2014 Encoding\").\n"
                              + "When off, they share the AE render batch.";

        var dlgCbSeqOnly = dlg.add("checkbox", undefined, "Only encode image sequences");
        dlgCbSeqOnly.value   = initEncodeSeqOnly;
        dlgCbSeqOnly.helpTip = "When checked, only image sequence outputs are encoded.\n"
                             + "When unchecked, all render items are encoded.";

        // Buttons
        var btnRow = dlg.add("group");
        btnRow.orientation   = "row";
        btnRow.alignment     = ["fill", "bottom"];
        btnRow.alignChildren = ["right", "center"];
        var dlgBtnCancel = btnRow.add("button", undefined, "Cancel", { name: "cancel" });
        var dlgBtnSave   = btnRow.add("button", undefined, "Save",   { name: "ok"     });

        dlgBtnSave.onClick = function() {
            var sel = dlgDdCodec.selection;
            if (sel && sel.index > 0) {
                initEncodeEnabled = true;
                initEncodePreset  = sel.text;
            } else {
                initEncodeEnabled = false;
            }
            initEncodeHalf          = dlgRbHalf.value;
            initEncodeSeparateBatch = dlgCbSepBatch.value;
            initEncodeSeqOnly       = dlgCbSeqOnly.value;
            saveEncodeSettings();
            dlg.close(1);
        };
        dlgBtnCancel.onClick = function() { dlg.close(0); };

        dlg.center();
        return dlg.show();
    }

    btnEncSettings.onClick = function() {
        if (openEncodeSettingsDialog() == 1) {
            this.text = encodeSettingsSummary();
            updateDestState();
            this.parent.layout.layout(true);
        }
    };

    btnDestPick.onClick = function() {
        var folder = Folder.selectDialog("Select output folder for encoded files");
        if (folder) {
            initEncodeOutputPath = folder.fsName;
            saveEncodeSettings();
            this.text = encodeDestLabel();
            this.parent.layout.layout(true);
        }
    };

    // Set initial Destination enabled state
    updateDestState();


    // ── Submit button ─────────────────────────────────────────────────────────

    var btnSubmit = submitTab.add("button", undefined, "Submit to Deadline");
    btnSubmit.alignment   = ["fill", "top"];
    btnSubmit.preferredSize.height = 32;
    btnSubmit.helpTip     = "Submit active render queue items to Deadline.";
    btnSubmit.onClick     = function() {
        try { submitMain(); } catch (e) {
            setStatus("Submit error: " + e.message, "error");
            alert(SCRIPT_NAME + " \u2014 submit error:\n" + e.message + "\n(line " + e.line + ")");
        }
    };


    // ── Status bar ────────────────────────────────────────────────────────────

    var statusRow = submitTab.add("group");
    statusRow.orientation   = "row";
    statusRow.alignChildren = ["left", "center"];
    statusRow.alignment     = ["fill", "top"];
    statusRow.margins       = [0, 0, 0, 0];
    statusRow.spacing       = 4;

    var stStatus = statusRow.add("statictext", undefined, "Ready.");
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


    // ══════════════════════════════════════════════════════════════════════════
    // ██  TAB 2 — SETTINGS
    // ══════════════════════════════════════════════════════════════════════════

    var settingsTab = tabPanel.add("tab", undefined, "Settings");
    settingsTab.orientation   = "column";
    settingsTab.alignChildren = ["fill", "top"];
    settingsTab.spacing       = 6;
    settingsTab.margins       = [8, 10, 8, 8];


    // ── Worker Settings ──────────────────────────────────────────────────────

    var detP = settingsTab.add("panel", undefined, "Worker Settings");
    detP.orientation   = "column";
    detP.alignChildren = ["fill", "top"];
    detP.margins       = [10, 16, 10, 8];
    detP.spacing       = 6;

    // On job complete always defaults to Nothing — no UI needed
    var ddOnJobComplete = { selection: { text: "Nothing" } };

    var machRow = makeRow(detP);
    addLabel(machRow, "Machine list");
    var etMachList = machRow.add("edittext", undefined, initMachineList);
    etMachList.alignment = ["fill", "center"];
    etMachList.helpTip   = "Enable or disable specific workers.";
    var btMachBrowse = machRow.add("button", undefined, "\u2026");
    btMachBrowse.size    = [28, 20];
    btMachBrowse.helpTip = "Browse Deadline machine list.";
    btMachBrowse.onClick = function() {
        if (!validateDeadlineExe()) return;
        var r = callDeadlineCommand('-selectmachinelist "' + etMachList.text + '"').replace(/[\r\n]/g, "");
        if (r.indexOf("Action was cancelled by user") == -1) etMachList.text = r;
    };
    etMachList.onChange = function() {
        initMachineList = etMachList.text;
        setIniSetting("MachineList", initMachineList);
    };

    var limitRow = makeRow(detP);
    addLabel(limitRow, "Machine limit");
    var etWorkerLimit = limitRow.add("edittext", undefined, initWorkerLimit == 0 ? "" : initWorkerLimit + "");
    etWorkerLimit.size    = [40, 20];
    etWorkerLimit.helpTip = "Maximum number of workers per job. Leave empty to use all available AE machines.";
    etWorkerLimit.onChange = function() {
        var v = parseInt(this.text);
        if (isNaN(v) || v <= 0) {
            initWorkerLimit = 0;
            this.text = "";
        } else {
            initWorkerLimit = v;
            this.text = v + "";
        }
        setIniSetting("WorkerLimit", initWorkerLimit + "");
    };

    var cbDenyList = detP.add("checkbox", undefined, "Machine list is deny list");
    cbDenyList.value   = initIsBlacklist;
    cbDenyList.helpTip = "Treat machine list as a deny list instead of an allow list.";
    cbDenyList.onClick = function() {
        initIsBlacklist = cbDenyList.value;
        setIniSetting("IsBlacklist", toBooleanString(initIsBlacklist));
    };


    // ── Errors ────────────────────────────────────────────────────────────────

    var errP = settingsTab.add("panel", undefined, "Errors");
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
    cbIgnoreFx.helpTip = "Ignore errors due to missing effect references on the worker.";
    cbIgnoreFx.onClick = function() {
        initIgnoreMissingFx = cbIgnoreFx.value;
        setIniSetting("IgnoreMissingFx", toBooleanString(initIgnoreMissingFx));
    };


    // ── Connection ────────────────────────────────────────────────────────────

    var connP = settingsTab.add("panel", undefined, "Deadline");
    connP.orientation   = "column";
    connP.alignChildren = ["fill", "top"];
    connP.margins       = [10, 16, 10, 8];
    connP.spacing       = 5;

    var connBtnRow = connP.add("group");
    connBtnRow.orientation   = "row";
    connBtnRow.alignChildren = ["left", "center"];
    connBtnRow.alignment     = ["fill", "top"];
    connBtnRow.spacing       = 10;

    var btnConnect = connBtnRow.add("button", undefined, "Connect");
    btnConnect.size    = [80, 22];
    btnConnect.helpTip = "Connect to Deadline and verify connectivity.";

    var cbAutoConn = connBtnRow.add("checkbox", undefined, "Auto-Connect");
    cbAutoConn.value   = initAutoConnect;
    cbAutoConn.helpTip = "Automatically connect to Deadline when the panel loads.";

    var stDlConn = connBtnRow.add("statictext", undefined, isConnected ? "Connected" : "Not connected");
    stDlConn.alignment = ["fill", "center"];
    stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
        stDlConn.graphics.PenType.SOLID_COLOR,
        isConnected ? [0.2, 0.8, 0.4] : [0.55, 0.55, 0.55], 1);

    function updateConnStatus() {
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
        if (!validateDeadlineExe()) return;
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
            poolList    = pools;
            isConnected = true;
            stDlConn.text = "Connected";
            stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
                stDlConn.graphics.PenType.SOLID_COLOR, [0.2, 0.8, 0.4], 1);
        } catch (e) {
            isConnected = false;
            stDlConn.text = "Unable to connect";
            stDlConn.graphics.foregroundColor = stDlConn.graphics.newPen(
                stDlConn.graphics.PenType.SOLID_COLOR, [1.0, 0.3, 0.3], 1);
        }
        btnConnect.enabled = true;
    };

    cbAutoConn.onClick = function() {
        initAutoConnect = cbAutoConn.value;
        setIniSetting("AutoConnect", toBooleanString(initAutoConnect));
    };

    // ── Version (bottom-right) ────────────────────────────────────────────────
    var stVersion = settingsTab.add("statictext", undefined, SCRIPT_VERSION);
    stVersion.alignment = ["right", "bottom"];
    stVersion.justify   = "right";
    stVersion.graphics.foregroundColor = stVersion.graphics.newPen(
        stVersion.graphics.PenType.SOLID_COLOR, [0.35, 0.35, 0.35], 1);


    // ── Set default tab ───────────────────────────────────────────────────────
    tabPanel.selection = submitTab;



    // ══════════════════════════════════════════════════════════════════════════
    // ██  SUBMIT ENCODE JOB
    // ══════════════════════════════════════════════════════════════════════════

    function submitEncodeJob(jobIds, d, batchName, pri) {
        var preset    = getPresetByLabel(initEncodePreset);
        var outputDir = (initEncodeOutputPath != "") ? initEncodeOutputPath : "";
        var info      = buildFfmpegPluginInfo(d, preset, initEncodeHalf, outputDir);
        var tf        = getTempFolder();

        var encJobName = d.compName + " [" + d.rqIndex + "] - " + preset.label
                       + (initEncodeHalf ? " Half" : "");

        // ── JobInfo ───────────────────────────────────────────────────────────
        var si = File(tf + "ae_enc_submit_" + d.rqIndex + ".job");
        si.open("w");
        si.writeln("Plugin=FFmpeg");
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
        si.close();

        // ── PluginInfo ────────────────────────────────────────────────────────
        // Key names confirmed from FFmpeg.py source (GetPluginInfoEntryWithDefault).
        // Command order: [InputArgs0] -i [InputFile0] [OutputArgs] -y [OutputFile]
        // Deadline path-maps InputFile0 and OutputFile cross-platform automatically.
        // -y is hardcoded by the plugin; ReplacePadding0=false because we supply
        // the %0Nd pattern ourselves via bracketsToDeadlinePadding().
        var pi = File(tf + "ae_enc_plugin_" + d.rqIndex + ".job");
        pi.open("w");
        pi.writeln("InputFile0="    + info.inputFile);
        pi.writeln("InputArgs0="    + info.inputArgs);
        pi.writeln("ReplacePadding0=false");
        pi.writeln("OutputFile="    + info.outputFile);
        pi.writeln("OutputArgs="    + info.outputArgs);
        pi.close();

        callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SUBMIT LOGIC
    // ══════════════════════════════════════════════════════════════════════════

    function submitMain() {
        // Lock out double-clicks during submit
        reloadBusy = true;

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
            if (!validateDeadlineExe()) return;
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

        // Auto-detect task count (requires connection)
        setStatus("Detecting available workers\u2026", "running");
        var taskCount = detectTaskCount();
        var itemData  = collectQueueItems(taskCount);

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
                jn += " (MMR \u00d7" + d.taskCount + ")";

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
            if (d.isMovie) {
                si.writeln("Frames="    + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize=1000000");
                si.writeln("MachineLimit=1");
            } else {
                // MMR: tasks are virtual 1-N; actual frame range passed via ExtraInfoKeyValue
                si.writeln("Frames=1-"  + d.taskCount);
                si.writeln("ChunkSize=1");
                si.writeln("MachineLimit=0");
                si.writeln("ExtraInfoKeyValue0=FrameRangeOverride=" + d.startFrame + "-" + d.endFrame);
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
            }            pi.writeln("Version="             + aeVer);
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
                if (initEncodeEnabled && (!initEncodeSeqOnly || !d.isMovie)) {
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

        } finally {
            reloadBusy = false;
        }
    }




    // ── Auto-connect on load ──────────────────────────────────────────────────

    app.__aeSubmitAutoConnect = function() {
        if (!initAutoConnect) { updateConnStatus(); return; }
        // Silent check — don't alert on load if exe is missing, just show status
        var exe = getDeadlineExePath();
        if (exe == "deadlinecommand" || !File(exe).exists) {
            isConnected = false;
            updateConnStatus();
            setStatus("Deadline not found. Check Settings > Connection.", "error");
            return;
        }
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
        } catch (e) {
            isConnected = false;
            updateConnStatus();
            setStatus("Unable to connect to Deadline.", "error");
        }
        reloadBusy = false;
    };

    app.scheduleTask(
        "try { if (app.__aeSubmitAutoConnect) { app.__aeSubmitAutoConnect(); delete app.__aeSubmitAutoConnect; } } catch(e) {}",
        400, false);


    // ── Cleanup on close ──────────────────────────────────────────────────────

    if (panel instanceof Window) {
        panel.onClose = function() {
            if (app.__aeSubmitAutoConnect) delete app.__aeSubmitAutoConnect;
        };
    }


    // ── Finalize ──────────────────────────────────────────────────────────────

    updateConnStatus();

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
