// ── Notch Encoder ─────────────────────────────────────────────────────────────
// Floating palette for After Effects.
// Submits image sequences to Deadline for encoding:
//   NotchLC         → Plugin=CommandLine, "notch" pool (Windows + GPU)
//   ProRes4444      → Plugin=FFmpeg, "ae" pool (alpha, 10-bit RGBA)
//   ProRes422 Proxy → Plugin=FFmpeg, "ae" pool (no alpha, lightweight)
//
// Hardcoded: Rec.709 colorspace, 29.97 fps default, Optimal quality for NotchLC.
// Alpha always on for NotchLC and ProRes4444.
// v1.4 — ExtraInfo0 progress bars for NotchLC + FFmpeg jobs in Deadline Monitor.
//         ProRes quality mode fixed to -q:v 7 (fixed quantizer, matches AME output).
//         ProRes encoder metadata tags for correct codec display in AE on import.
// ──────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    var SCRIPT_NAME    = "Notch Encoder";
    var SCRIPT_VERSION = "v1.4";
    var INI_FILE       = "";
    var tempFolder     = "";
    var maximumPriority = 100;
    var isConnected    = false;
    var submitBusy     = false;

    var NOTCH_POOL  = "notch";
    var AE_POOL     = "ae";
    var NOTCHLC_EXE = "C:\\Program Files\\BitFoundry\\Notch\\NotchLCProcessor.exe";

    var DEFAULT_FPS   = "29.97";
    var NOTCH_QUALITY = 700;

    var SEQ_EXTENSIONS = ["exr", "png", "tiff", "tif", "jpeg", "jpg", "bmp"];

    var PRORES4444_ARGS   = "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -q:v 7 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709";
    var PRORES4444_META   = "Apple ProRes 4444";
    var PRORES_PROXY_ARGS = "-c:v prores_ks -profile:v 0 -pix_fmt yuv422p10le -vendor apl0 -q:v 7 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709";
    var PRORES_PROXY_META = "Apple ProRes 422 Proxy";

    var SUBFOLDER_OPTIONS = ["None", "Per codec", "Per render item"];

    // Layout constants
    var RIGHT_W    = 370;
    var PNL_MARGIN = [10, 20, 10, 10];

    var queueItems = [];


    // ── Utilities ─────────────────────────────────────────────────────────────

    function trim(s) { return (s + "").replace(/^\s+|\s+$/g, ""); }
    function parseBool(v) { v = (v + "").toLowerCase(); return v == "1" || v == "t" || v == "true"; }
    function toBoolStr(v) { return v ? "true" : "false"; }
    function clampValue(val, lo, hi) {
        if (isNaN(val) || val < lo) return lo;
        if (val > hi) return hi;
        return Math.round(val);
    }
    function isLocal(path) {
        if (path.length < 2) return false;
        var d = path.charAt(0).toLowerCase();
        return d == "c" || d == "d" || d == "e";
    }
    function padNumber(n, width) {
        var s = String(n);
        while (s.length < width) s = "0" + s;
        return s;
    }
    function deadlineStringToArray(str) {
        str = str.replace(/\r/g, "");
        var tmp = str.split("\n");
        var arr = [];
        for (var i = 0; i < tmp.length - 1; i++) arr.push(tmp[i]);
        return arr;
    }
    function getExtension(name) {
        var dot = name.lastIndexOf(".");
        return dot < 0 ? "" : name.substring(dot + 1).toLowerCase();
    }
    function isSeqExt(ext) {
        for (var i = 0; i < SEQ_EXTENSIONS.length; i++) if (SEQ_EXTENSIONS[i] == ext) return true;
        return false;
    }
    function parseFrameNumber(nameNoExt) {
        var match = nameNoExt.match(/^(.*?)(\d+)$/);
        if (!match) return null;
        return { prefix: match[1], num: parseInt(match[2], 10), padding: match[2].length };
    }


    // ── Deadline CLI ──────────────────────────────────────────────────────────

    function getDeadlineExePath() {
        var bin = trim($.getenv("DEADLINE_PATH") || "");
        if (bin == "" && system.osName == "MacOS")
            bin = trim(system.callSystem("cat /Users/Shared/Thinkbox/DEADLINE_PATH"));
        if (bin == "") return "deadlinecommand";
        return (system.osName == "MacOS") ? bin + "/deadlinecommand" : bin + "\\deadlinecommand.exe";
    }
    function validateDeadlineExe() {
        var exe = getDeadlineExePath();
        if (exe == "deadlinecommand" || !File(exe).exists) {
            alert("Deadline executable not found.\n\nLooked for:\n  " + exe
                + "\n\nSet the DEADLINE_PATH environment variable.");
            return false;
        }
        return true;
    }
    function cleanUpResults(result, txt) {
        var idx = result.indexOf(txt);
        if (idx >= 0) { var eol = result.indexOf("\n", idx); if (eol >= 0) return result.substring(eol + 1); }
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
        var lower = result.toLowerCase();
        if (lower.indexOf("no such file") >= 0 || lower.indexOf("not found") >= 0 ||
            lower.indexOf("cannot find")  >= 0 || lower.indexOf("command not found") >= 0)
            throw new Error("deadlinecommand not found at: " + exe);
        return result;
    }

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
        INI_FILE = base + sep + "ae_notch_encoder.ini";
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
        var fn = getIniFile();
        var existing = "";
        var f = File(fn);
        if (f.exists) { f.open("r"); existing = f.read() + "\n"; f.close(); }
        var lines = deadlineStringToArray(existing);
        var nf = File(fn);
        nf.open("w");
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].length == 0) continue;
            var idx = lines[i].indexOf("=");
            if (idx > 0 && lines[i].substring(0, idx) != key) nf.writeln(lines[i]);
        }
        nf.writeln(key + "=" + value);
        nf.close();
    }

    var initPriority     = clampValue(parseInt(getIniSetting("Priority", "50")), 0, 100);
    var initOutputPath   = getIniSetting("OutputPath", "");
    var initBatchName    = getIniSetting("BatchName", "");
    var initNotchLC      = parseBool(getIniSetting("NotchLC", "true"));
    var initProRes       = parseBool(getIniSetting("ProRes", "true"));
    var initProxy        = parseBool(getIniSetting("Proxy", "false"));
    var initAppendCodec  = parseBool(getIniSetting("AppendCodec", "true"));
    var initSubfolderIdx = clampValue(parseInt(getIniSetting("SubfolderMode", "0")), 0, SUBFOLDER_OPTIONS.length - 1);


    // ── Sequence detection ────────────────────────────────────────────────────

    // Returns a clean stem name from a sequence prefix.
    // "comp_render_" → "comp_render"  (strips trailing separator)
    function cleanStem(prefix) {
        var s = prefix;
        if (s.length > 0) {
            var lc = s.charAt(s.length - 1);
            if (lc == "_" || lc == "." || lc == "-") s = s.substring(0, s.length - 1);
        }
        return s;
    }

    function scanSingleFolder(folderPath) {
        var folder = Folder(folderPath);
        if (!folder.exists) return [];
        var files = folder.getFiles();
        if (!files || files.length == 0) return [];
        var seqBuckets = {};
        for (var i = 0; i < files.length; i++) {
            if (files[i] instanceof Folder) continue;
            var name = files[i].displayName;
            var ext  = getExtension(name);
            if (!isSeqExt(ext)) continue;
            var dotIdx = name.lastIndexOf(".");
            var nameNoExt = name.substring(0, dotIdx);
            var parsed = parseFrameNumber(nameNoExt);
            if (!parsed) continue;
            var key = parsed.prefix + "." + ext;
            if (!seqBuckets[key]) seqBuckets[key] = [];
            seqBuckets[key].push({ num: parsed.num, padding: parsed.padding, file: files[i] });
        }
        var results = [];
        for (var key in seqBuckets) {
            if (!seqBuckets.hasOwnProperty(key)) continue;
            var bucket = seqBuckets[key];
            bucket.sort(function(a, b) { return a.num - b.num; });
            var first = bucket[0], last = bucket[bucket.length - 1];
            var dotPos = key.lastIndexOf(".");
            var prefix = key.substring(0, dotPos);
            var stem   = cleanStem(prefix);
            results.push({
                name:       stem,
                sourcePath: first.file.fsName,
                sourceDir:  folderPath,
                isSequence: true,
                firstFrame: first.file.fsName,
                startFrame: first.num,
                endFrame:   last.num,
                padding:    first.padding,
                fps:        0,
                width:      0,
                height:     0,
                frameCount: bucket.length
            });
        }
        return results;
    }

    function scanFolderOneLevel(rootPath) {
        var allResults = scanSingleFolder(rootPath);
        var root = Folder(rootPath);
        var children = root.getFiles();
        if (children) {
            for (var i = 0; i < children.length; i++) {
                if (children[i] instanceof Folder) {
                    var sub = scanSingleFolder(children[i].fsName);
                    for (var j = 0; j < sub.length; j++) allResults.push(sub[j]);
                }
            }
        }
        return allResults;
    }

    function scanSelectedProjectItems() {
        var results = [];
        if (!app.project) return results;
        var sel = app.project.selection;
        if (!sel || sel.length == 0) return results;
        for (var i = 0; i < sel.length; i++) {
            var item = sel[i];
            if (!(item instanceof FootageItem) || !item.file) continue;
            var src = item.mainSource;
            if (!src || !(src instanceof FileSource) || src.isStill) continue;
            var filePath = item.file.fsName;
            var ext = getExtension(item.file.displayName);
            if (!isSeqExt(ext)) continue;  // sequences only
            var fps = item.frameRate || 0;
            var totalFrames = Math.round(item.duration * fps);
            var nameNoExt = item.file.displayName;
            var dotIdx = nameNoExt.lastIndexOf(".");
            nameNoExt = nameNoExt.substring(0, dotIdx);
            var parsed = parseFrameNumber(nameNoExt);
            var sf = parsed ? parsed.num : 0;
            var fwd = filePath.replace(/\\/g, "/");
            // Clean stem: derive from the actual filename on disk, same as folder scan.
            // AE item.name can be "comp_render_00001.exr" or "comp_render [0000-0999]"
            // — neither is a clean display name. Use parseFrameNumber on the file.
            var displayName = parsed ? cleanStem(parsed.prefix) : nameNoExt;
            results.push({
                name:       displayName,
                sourcePath: filePath,
                sourceDir:  fwd.substring(0, fwd.lastIndexOf("/")),
                isSequence: true,
                firstFrame: filePath,
                startFrame: sf,
                endFrame:   sf + totalFrames - 1,
                padding:    parsed ? parsed.padding : 4,
                fps:        fps,
                width:      item.width,
                height:     item.height,
                frameCount: totalFrames
            });
        }
        return results;
    }


    // ── FPS / path helpers ────────────────────────────────────────────────────

    function canonicalizeFps(fps) {
        var f = parseFloat(fps);
        if      (Math.abs(f - 23.976) < 0.01) return "24000/1001";
        else if (Math.abs(f - 24)     < 0.01) return "24";
        else if (Math.abs(f - 25)     < 0.01) return "25";
        else if (Math.abs(f - 29.97)  < 0.01) return "30000/1001";
        else if (Math.abs(f - 30)     < 0.01) return "30";
        else if (Math.abs(f - 47.952) < 0.01) return "48000/1001";
        else if (Math.abs(f - 48)     < 0.01) return "48";
        else if (Math.abs(f - 59.94)  < 0.01) return "60000/1001";
        else if (Math.abs(f - 60)     < 0.01) return "60";
        return (Math.round(f * 1000) / 1000) + "";
    }
    function fpsToDecimal(fpsStr) {
        var idx = fpsStr.indexOf("/");
        if (idx >= 0) {
            var n = parseFloat(fpsStr.substring(0, idx));
            var d = parseFloat(fpsStr.substring(idx + 1));
            if (d > 0) return (Math.round((n / d) * 1000) / 1000) + "";
        }
        return fpsStr;
    }
    function resolveItemFps(item) {
        if (item.fps > 0) return String(item.fps);
        return DEFAULT_FPS;
    }

    function resolveOutputDir(item, codecFolder) {
        var customPath = trim(etOutputPath.text);
        var outDir = customPath != "" ? customPath.replace(/\\/g, "/") : item.sourceDir.replace(/\\/g, "/");
        if (outDir.charAt(outDir.length - 1) == "/") outDir = outDir.substring(0, outDir.length - 1);
        var subMode = ddSubfolder.selection ? ddSubfolder.selection.index : 0;
        if (subMode == 1) outDir += "/" + codecFolder;
        else if (subMode == 2) outDir += "/" + item.name;
        return outDir;
    }

    function buildOutputPath(item, codecFolder, codecSuffix, ext) {
        var stem = item.name;
        if (cbAppendCodec.value) stem += codecSuffix;
        return resolveOutputDir(item, codecFolder) + "/" + stem + "." + ext;
    }

    function sourceToFfmpegPattern(item) {
        var fwd = item.sourcePath.replace(/\\/g, "/");
        var lastSlash = fwd.lastIndexOf("/");
        var dir   = lastSlash >= 0 ? fwd.substring(0, lastSlash) : ".";
        var fname = lastSlash >= 0 ? fwd.substring(lastSlash + 1) : fwd;
        var dotIdx = fname.lastIndexOf(".");
        var nameNoExt = fname.substring(0, dotIdx);
        var ext = fname.substring(dotIdx);
        var parsed = parseFrameNumber(nameNoExt);
        if (!parsed) return fwd;
        return dir + "/" + parsed.prefix + "%" + "0" + parsed.padding + "d" + ext;
    }


    // ── Argument builders ─────────────────────────────────────────────────────

    function buildNotchArgs(item) {
        var fps     = fpsToDecimal(canonicalizeFps(resolveItemFps(item)));
        var outFile = buildOutputPath(item, "NotchLC", "_Notch", "mov");
        var args = "-fps " + fps
            + " -metacolorprofile rec709"
            + " -quality " + NOTCH_QUALITY
            + " -alpha -benchmark"
            + " -is \"" + item.firstFrame.replace(/\\/g, "/") + "\" " + item.startFrame + " " + item.endFrame
            + " \"" + outFile + "\"";
        return { args: args, outputFile: outFile };
    }

    function buildFfmpegInfo(item, codecArgs, codecFolder, codecSuffix, metadata) {
        var fps     = canonicalizeFps(resolveItemFps(item));
        var outFile = buildOutputPath(item, codecFolder, codecSuffix, "mov");
        var srcExt   = getExtension(item.sourcePath);
        var gammaArg = (srcExt == "exr") ? " -gamma 2.4" : "";
        var inputFile = sourceToFfmpegPattern(item);
        var inputArgs = "-framerate " + fps + " -start_number " + item.startFrame;
        var metaArg = metadata ? " -metadata:s:v encoder=\"" + metadata + "\"" : "";
        return {
            inputFile: inputFile, inputArgs: inputArgs,
            outputFile: outFile, outputArgs: "-r " + fps + " " + codecArgs + metaArg
        };
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  BUILD PANEL
    // ══════════════════════════════════════════════════════════════════════════

    var panel = new Window("palette", SCRIPT_NAME, undefined, { resizeable: true });
    panel.orientation   = "row";
    panel.alignChildren = ["left", "top"];
    panel.spacing       = 10;
    panel.margins       = [10, 10, 10, 10];


    // ── LEFT COLUMN — Queue ───────────────────────────────────────────────────

    var colLeft = panel.add("group");
    colLeft.preferredSize.height = 380;
    colLeft.orientation   = "column";
    colLeft.alignChildren = ["fill", "bottom"];
    colLeft.spacing       = 0;

    var queueP = colLeft.add("panel", undefined, "Queue");
    queueP.orientation   = "column";
    queueP.alignChildren = ["fill", "top"];
    queueP.spacing       = 10;
    queueP.margins       = PNL_MARGIN;

    var lbQueue = queueP.add("listbox", undefined, [], {
        multiselect: true,
        numberOfColumns: 3,
        showHeaders:     true,
        columnTitles:    ["Name", "Length", "FPS"],
        columnWidths:    [220, 80, 60]
    });
    lbQueue.preferredSize.width  = 380;
    lbQueue.preferredSize.height = 250;

    // Button bar
    var btnBarP = colLeft.add("panel", undefined, "");
    btnBarP.orientation   = "column";
    btnBarP.alignChildren = ["fill", "top"];
    btnBarP.spacing       = 10;
    btnBarP.margins       = 10;

    var btnBarRow = btnBarP.add("group");
    btnBarRow.orientation   = "row";
    btnBarRow.alignChildren = ["left", "bottom"];
    btnBarRow.spacing       = 50;

    var btnGrpL = btnBarRow.add("group");
    btnGrpL.orientation = "row"; btnGrpL.spacing = 10;
    var btnFile    = btnGrpL.add("button", undefined, "+ File");
    btnFile.preferredSize.width = 80;
    btnFile.helpTip = "Select a folder \u2014 scans it and immediate subfolders.";
    var btnProject = btnGrpL.add("button", undefined, "+ Project");
    btnProject.preferredSize.width = 80;
    btnProject.helpTip = "Add selected footage from the AE project panel.";

    var btnGrpR = btnBarRow.add("group");
    btnGrpR.orientation = "row"; btnGrpR.spacing = 10;
    var btnRemove = btnGrpR.add("button", undefined, "Remove");
    btnRemove.preferredSize.width = 80;
    var btnClear  = btnGrpR.add("button", undefined, "Clear");
    btnClear.preferredSize.width = 80;


    // ── RIGHT COLUMN ──────────────────────────────────────────────────────────

    var colRight = panel.add("group");
    colRight.orientation   = "column";
    colRight.alignChildren = ["fill", "center"];
    colRight.spacing       = 0;

    // ── Render Settings ───────────────────────────────────────────────────────

    var renderP = colRight.add("panel", undefined, "Render Settings");
    renderP.preferredSize.width = RIGHT_W;
    renderP.orientation   = "row";
    renderP.alignChildren = ["left", "top"];
    renderP.spacing       = 20;
    renderP.margins       = PNL_MARGIN;

    var batchGrp = renderP.add("group");
    batchGrp.orientation   = "column";
    batchGrp.alignChildren = ["left", "center"];
    batchGrp.spacing       = 5;
    batchGrp.add("statictext", undefined, "Batch Name");
    var etBatchName = batchGrp.add("edittext", undefined, initBatchName);
    etBatchName.preferredSize.width  = 260;
    etBatchName.preferredSize.height = 26;
    etBatchName.helpTip = "Leave empty for auto-generated name.";

    var priGrp = renderP.add("group");
    priGrp.orientation   = "column";
    priGrp.alignChildren = ["left", "center"];
    priGrp.spacing       = 5;
    priGrp.add("statictext", undefined, "Priority");
    var etPri = priGrp.add("edittext {justify: 'center'}", undefined, String(initPriority));
    etPri.preferredSize.width  = 40;
    etPri.preferredSize.height = 26;
    etPri.helpTip = "0\u2013100 (0 = lowest).";
    etPri.onChange = function() { this.text = clampValue(parseInt(this.text), 0, maximumPriority) + ""; };

    // ── Output ────────────────────────────────────────────────────────────────

    var outputP = colRight.add("panel", undefined, "Output");
    outputP.preferredSize.width = RIGHT_W;
    outputP.orientation   = "column";
    outputP.alignChildren = ["fill", "top"];
    outputP.spacing       = 10;
    outputP.margins       = PNL_MARGIN;

    var codecGrp = outputP.add("group");
    codecGrp.orientation   = "row";
    codecGrp.alignChildren = ["left", "center"];
    codecGrp.spacing       = 30;
    var cbNotchLC = codecGrp.add("checkbox", undefined, "NotchLC");
    cbNotchLC.value = initNotchLC;
    var cbProRes  = codecGrp.add("checkbox", undefined, "ProRes4444");
    cbProRes.value = initProRes;
    var cbProxy   = codecGrp.add("checkbox", undefined, "Proxy");
    cbProxy.value  = initProxy;

    var destGrp = outputP.add("group");
    destGrp.orientation   = "row";
    destGrp.alignChildren = ["left", "center"];
    destGrp.spacing       = 6;
    var etOutputPath = destGrp.add("edittext", undefined, initOutputPath);
    etOutputPath.preferredSize.width  = 300;
    etOutputPath.preferredSize.height = 26;
    etOutputPath.helpTip = "Output folder. Leave empty to output next to source.";
    var btnDestBrowse = destGrp.add("button", undefined, "\u2026");
    btnDestBrowse.preferredSize = [28, 26];

    // ── Settings ──────────────────────────────────────────────────────────────

    var settingsP = colRight.add("panel", undefined, "Settings");
    settingsP.preferredSize.width = RIGHT_W;
    settingsP.orientation   = "column";
    settingsP.alignChildren = ["fill", "top"];
    settingsP.spacing       = 10;
    settingsP.margins       = PNL_MARGIN;

    var cbAppendCodec = settingsP.add("checkbox", undefined, "Append codec name to filename");
    cbAppendCodec.value = initAppendCodec;
    cbAppendCodec.helpTip = "NotchLC \u2192 _Notch   ProRes4444 \u2192 _ProRes   Proxy \u2192 _Proxy";

    var subGrp = settingsP.add("group");
    subGrp.orientation   = "row";
    subGrp.alignChildren = ["left", "center"];
    subGrp.spacing       = 10;
    subGrp.add("statictext", undefined, "Subfolders");
    var ddSubfolder = subGrp.add("dropdownlist", undefined, SUBFOLDER_OPTIONS);
    ddSubfolder.selection = initSubfolderIdx;
    ddSubfolder.preferredSize.width = 150;
    ddSubfolder.helpTip = "None: flat output.\nPer codec: NotchLC/, ProRes4444/, Proxy/.\nPer render item: subfolder per source.";

    // ── Submit ────────────────────────────────────────────────────────────────

    var submitP = colRight.add("panel", undefined, "");
    submitP.preferredSize.width = RIGHT_W;
    submitP.orientation   = "row";
    submitP.alignChildren = ["center", "top"];
    submitP.spacing       = 10;
    submitP.margins       = 10;

    var btnSubmit = submitP.add("button", undefined, "Submit to Deadline");
    btnSubmit.preferredSize.width  = 340;
    btnSubmit.preferredSize.height = 36;

    // ── Status ────────────────────────────────────────────────────────────────

    var stStatus = colRight.add("statictext", undefined, "Ready.");
    stStatus.preferredSize.width = RIGHT_W;
    stStatus.justify = "center";
    stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
        stStatus.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

    function setStatus(msg, state) {
        stStatus.text = msg;
        var col = [0.55, 0.55, 0.55];
        if      (state == "running") col = [0.4, 0.6, 1.0];
        else if (state == "success") col = [0.2, 0.8, 0.4];
        else if (state == "error")   col = [1.0, 0.3, 0.3];
        stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
            stStatus.graphics.PenType.SOLID_COLOR, col, 1);
    }

    // Builds a detailed status string showing loaded count and queued jobs.
    function buildQueueStatus() {
        if (queueItems.length == 0) return "Ready.";
        var parts = [];
        if (cbNotchLC.value) parts.push(queueItems.length + " NotchLC");
        if (cbProRes.value)  parts.push(queueItems.length + " ProRes");
        if (cbProxy.value)   parts.push(queueItems.length + " Proxy");
        if (parts.length == 0) return queueItems.length + " loaded, no codecs selected.";
        return queueItems.length + " loaded  \u2014  " + parts.join(" + ") + " queued";
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  EVENT WIRING
    // ══════════════════════════════════════════════════════════════════════════

    function refreshQueueList() {
        lbQueue.removeAll();
        for (var i = 0; i < queueItems.length; i++) {
            var item = queueItems[i];
            var row  = lbQueue.add("item", item.name);
            row.subItems[0].text = item.frameCount + " frames";
            var fpsVal = item.fps > 0 ? (Math.round(item.fps * 100) / 100) : parseFloat(DEFAULT_FPS);
            row.subItems[1].text = fpsVal + "";
        }
        setStatus(buildQueueStatus(), "idle");
    }

    function isDuplicate(sp) {
        for (var i = 0; i < queueItems.length; i++) if (queueItems[i].sourcePath == sp) return true;
        return false;
    }

    cbNotchLC.onClick = cbProRes.onClick = cbProxy.onClick = function() {
        setStatus(buildQueueStatus(), "idle");
    };

    btnFile.onClick = function() {
        var folder = Folder.selectDialog("Select folder (scans folder and immediate subfolders)");
        if (!folder) return;
        setStatus("Scanning\u2026", "running");
        var found = scanFolderOneLevel(folder.fsName);
        if (found.length == 0) { setStatus("No image sequences found.", "error"); return; }
        var added = 0;
        for (var i = 0; i < found.length; i++) if (!isDuplicate(found[i].sourcePath)) { queueItems.push(found[i]); added++; }
        refreshQueueList();
        if (added > 0) setStatus("Added " + added + " sequence" + (added == 1 ? "" : "s") + ".  " + buildQueueStatus(), "success");
        else setStatus("All sequences already in queue.", "idle");
    };

    btnProject.onClick = function() {
        if (!app.project) { setStatus("No project open.", "error"); return; }
        var found = scanSelectedProjectItems();
        if (found.length == 0) { setStatus("No sequences selected in project.", "error"); return; }
        var added = 0;
        for (var i = 0; i < found.length; i++) if (!isDuplicate(found[i].sourcePath)) { queueItems.push(found[i]); added++; }
        refreshQueueList();
        if (added > 0) setStatus("Added " + added + " from project.  " + buildQueueStatus(), "success");
        else setStatus("All items already in queue.", "idle");
    };

    btnRemove.onClick = function() {
        var sel = lbQueue.selection;
        if (!sel || sel.length == 0) return;
        var idx = [];
        for (var i = 0; i < sel.length; i++) idx.push(sel[i].index);
        idx.sort(function(a, b) { return b - a; });
        for (var i = 0; i < idx.length; i++) queueItems.splice(idx[i], 1);
        refreshQueueList();
    };
    btnClear.onClick = function() { queueItems = []; refreshQueueList(); };

    btnDestBrowse.onClick = function() {
        var seed = trim(etOutputPath.text);
        var folder = Folder.selectDialog("Select output folder", seed ? Folder(seed) : undefined);
        if (folder) etOutputPath.text = folder.fsName;
    };


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SAVE / SUBMIT
    // ══════════════════════════════════════════════════════════════════════════

    function saveSettings() {
        setIniSetting("Priority",      etPri.text);
        setIniSetting("OutputPath",    etOutputPath.text);
        setIniSetting("BatchName",     etBatchName.text);
        setIniSetting("NotchLC",       toBoolStr(cbNotchLC.value));
        setIniSetting("ProRes",        toBoolStr(cbProRes.value));
        setIniSetting("Proxy",         toBoolStr(cbProxy.value));
        setIniSetting("AppendCodec",   toBoolStr(cbAppendCodec.value));
        setIniSetting("SubfolderMode", String(ddSubfolder.selection ? ddSubfolder.selection.index : 0));
    }

    function submitNotchJob(item, idx, batch, pri, tf) {
        var info = buildNotchArgs(item);
        var outFwd    = info.outputFile.replace(/\\/g, "/");
        var lastSlash = outFwd.lastIndexOf("/");
        var outFname  = lastSlash >= 0 ? outFwd.substring(lastSlash + 1) : outFwd;
        var dotIdx    = outFname.lastIndexOf(".");
        var jobName   = dotIdx > 0 ? outFname.substring(0, dotIdx) : outFname;

        var si = File(tf + "notch_si_" + idx + ".job"); si.open("w");
        si.writeln("Plugin=CommandLine");
        si.writeln("Name=" + jobName);
        si.writeln("BatchName=" + batch);
        si.writeln("Comment=Notch Encoder " + SCRIPT_VERSION);
        si.writeln("Group=none");
        si.writeln("Pool=" + NOTCH_POOL);
        si.writeln("Priority=" + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("OnJobComplete=Nothing");
        var oDir  = lastSlash >= 0 ? outFwd.substring(0, lastSlash) : outFwd;
        var oFile = lastSlash >= 0 ? outFwd.substring(lastSlash + 1) : outFwd;
        si.writeln("OutputDirectory0=" + oDir);
        si.writeln("OutputFilename0=" + oFile);
        // ExtraInfo0: frame range used by CommandLine.py progress handler
        si.writeln("ExtraInfo0=" + item.startFrame + "-" + item.endFrame);
        si.close();

        var pi = File(tf + "notch_pi_" + idx + ".job"); pi.open("w");
        pi.writeln("Executable=" + NOTCHLC_EXE);
        pi.writeln("Arguments=" + info.args);
        pi.writeln("StartupDirectory=");
        pi.writeln("Shell=default");
        pi.writeln("ShellExecute=False");
        pi.close();

        var result = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
        return (result.indexOf("Result=Success") >= 0);
    }

    function submitFfmpegJob(item, idx, codecArgs, metadata, codecFolder, codecSuffix, tag, batch, pri, tf) {
        var info = buildFfmpegInfo(item, codecArgs, codecFolder, codecSuffix, metadata);
        var outFwd    = info.outputFile.replace(/\\/g, "/");
        var lastSlash = outFwd.lastIndexOf("/");
        var outFname  = lastSlash >= 0 ? outFwd.substring(lastSlash + 1) : outFwd;
        var dotIdx    = outFname.lastIndexOf(".");
        var jobName   = dotIdx > 0 ? outFname.substring(0, dotIdx) : outFname;

        var si = File(tf + tag + "_si_" + idx + ".job"); si.open("w");
        si.writeln("Plugin=FFmpeg");
        si.writeln("Name=" + jobName);
        si.writeln("BatchName=" + batch);
        si.writeln("Comment=Notch Encoder " + SCRIPT_VERSION);
        si.writeln("Group=none");
        si.writeln("Pool=" + AE_POOL);
        si.writeln("Priority=" + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("OnJobComplete=Nothing");
        var oDir  = lastSlash >= 0 ? outFwd.substring(0, lastSlash) : outFwd;
        var oFile = lastSlash >= 0 ? outFwd.substring(lastSlash + 1) : outFwd;
        si.writeln("OutputDirectory0=" + oDir);
        si.writeln("OutputFilename0=" + oFile);
        // ExtraInfo0: frame range used by FFmpeg.py progress handler
        si.writeln("ExtraInfo0=" + item.startFrame + "-" + item.endFrame);
        si.close();

        var pi = File(tf + tag + "_pi_" + idx + ".job"); pi.open("w");
        pi.writeln("InputFile0=" + info.inputFile);
        pi.writeln("InputArgs0=" + info.inputArgs);
        pi.writeln("ReplacePadding0=false");
        pi.writeln("OutputFile=" + info.outputFile);
        pi.writeln("OutputArgs=" + info.outputArgs);
        pi.close();

        var result = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
        return (result.indexOf("Result=Success") >= 0);
    }

    function submitMain() {
        if (submitBusy) return;
        submitBusy = true;
        try {

        if (queueItems.length == 0) { setStatus("Queue is empty.", "error"); return; }
        if (!cbNotchLC.value && !cbProRes.value && !cbProxy.value) { setStatus("No codecs selected.", "error"); return; }

        var codecCount = (cbNotchLC.value ? 1 : 0) + (cbProRes.value ? 1 : 0) + (cbProxy.value ? 1 : 0);
        var subMode = ddSubfolder.selection ? ddSubfolder.selection.index : 0;
        if (codecCount > 1 && !cbAppendCodec.value && subMode != 1) {
            if (!confirm("Multiple codecs enabled without codec suffix or per-codec subfolders.\nOutput files may overwrite each other.\n\nContinue?")) return;
        }

        for (var i = 0; i < queueItems.length; i++) {
            if (isLocal(queueItems[i].sourcePath)) {
                if (!confirm("Source \"" + queueItems[i].name + "\" appears local.\nContinue?")) return;
                break;
            }
        }
        var customOut = trim(etOutputPath.text);
        if (customOut != "" && isLocal(customOut)) { if (!confirm("Output path appears local.\nContinue?")) return; }
        if (customOut != "" && !Folder(customOut).exists) { if (!confirm("Output folder does not exist:\n" + customOut + "\n\nContinue?")) return; }

        if (!isConnected) {
            if (!validateDeadlineExe()) return;
            setStatus("Connecting\u2026", "running");
            try {
                var maxP = parseInt(callDeadlineCommand("-getmaximumpriority"));
                if (!isNaN(maxP) && maxP > 0) { maximumPriority = maxP; etPri.text = clampValue(parseInt(etPri.text), 0, maximumPriority) + ""; }
                isConnected = true;
            } catch (e) { setStatus("Cannot connect: " + e.message, "error"); return; }
        }

        saveSettings();
        var pri = clampValue(parseInt(etPri.text), 0, maximumPriority);
        var batchName = trim(etBatchName.text) || "Notch Encode";
        var now = new Date();
        var stamp = now.getFullYear() + "-" + ("0" + (now.getMonth() + 1)).slice(-2) + "-"
            + ("0" + now.getDate()).slice(-2) + " " + ("0" + now.getHours()).slice(-2) + ":"
            + ("0" + now.getMinutes()).slice(-2);
        var sharedBatch = batchName + " (" + stamp + ")";
        var tf = getTempFolder();
        var numNotch = 0, numProRes = 0, numProxy = 0;

        var totalJobs = queueItems.length * codecCount;

        // Pre-create output directories — neither NotchLC nor ffmpeg create them
        setStatus("Creating output directories\u2026", "running");
        for (var d = 0; d < queueItems.length; d++) {
            var dItem = queueItems[d];
            if (cbNotchLC.value) Folder(resolveOutputDir(dItem, "NotchLC")).create();
            if (cbProRes.value)  Folder(resolveOutputDir(dItem, "ProRes4444")).create();
            if (cbProxy.value)   Folder(resolveOutputDir(dItem, "Proxy")).create();
        }

        setStatus("Submitting " + totalJobs + " job" + (totalJobs == 1 ? "" : "s") + "\u2026", "running");

        for (var i = 0; i < queueItems.length; i++) {
            var item = queueItems[i];
            if (cbNotchLC.value) { if (submitNotchJob(item, i, sharedBatch, pri, tf)) numNotch++; }
            if (cbProRes.value)  { if (submitFfmpegJob(item, i, PRORES4444_ARGS, PRORES4444_META, "ProRes4444", "_ProRes", "prores", sharedBatch, pri, tf)) numProRes++; }
            if (cbProxy.value)   { if (submitFfmpegJob(item, i, PRORES_PROXY_ARGS, PRORES_PROXY_META, "Proxy", "_Proxy", "proxy", sharedBatch, pri, tf)) numProxy++; }
        }

        var numOK  = numNotch + numProRes + numProxy;
        var failed = totalJobs - numOK;
        var parts  = [];
        if (numNotch > 0)  parts.push(numNotch + " NotchLC");
        if (numProRes > 0) parts.push(numProRes + " ProRes");
        if (numProxy > 0)  parts.push(numProxy + " Proxy");
        if (numOK == totalJobs) setStatus(parts.join(" + ") + " submitted.", "success");
        else if (numOK == 0) setStatus("All " + totalJobs + " jobs failed.", "error");
        else setStatus(parts.join(" + ") + " submitted, " + failed + " failed.", "error");

        } finally { submitBusy = false; }
    }

    btnSubmit.onClick = function() {
        try { submitMain(); } catch (e) {
            setStatus("Error: " + e.message, "error");
            alert(SCRIPT_NAME + " \u2014 error:\n" + e.message + "\n(line " + e.line + ")");
        }
    };


    // ── Finalize ──────────────────────────────────────────────────────────────

    panel.layout.layout(true);
    panel.layout.resize();
    panel.onResizing = panel.onResize = function() { this.layout.resize(); };
    panel.minimumSize = [800, 420];
    panel.center();
    panel.show();

}(this));
