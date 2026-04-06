// ── Notch Encoder ─────────────────────────────────────────────────────────────
// Standalone dockable ScriptUI panel for After Effects.
// Submits image sequences and movie files to Deadline for encoding:
//   NotchLC  → Plugin=CommandLine, "notch" pool (Windows + GPU)
//   ProRes4444 Alpha → Plugin=FFmpeg, "ae" pool
//
// Hardcoded: Rec.709 colorspace, alpha always on, default 29.97 fps.
// v1.0
// ──────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    var SCRIPT_NAME    = "Notch Encoder";
    var SCRIPT_VERSION = "v1.0";
    var INI_FILE       = "";
    var tempFolder     = "";
    var maximumPriority = 100;
    var isConnected    = false;
    var submitBusy     = false;

    var NOTCH_POOL  = "notch";
    var AE_POOL     = "ae";
    var NOTCHLC_EXE = "C:\\Program Files\\BitFoundry\\Notch\\NotchLCProcessor.exe";

    var SEQ_EXTENSIONS = ["exr", "png", "tiff", "tif", "jpeg", "jpg", "bmp"];
    var MOV_EXTENSIONS = ["mov", "avi", "mp4", "mxf"];

    var QUALITY_BANDS = [
        { label: "Good",      value: 100  },
        { label: "Very Good", value: 300  },
        { label: "Excellent", value: 500  },
        { label: "Optimal",   value: 700  },
        { label: "Best",      value: 900  }
    ];
    var DEFAULT_QUALITY_INDEX = 3;

    var FPS_OPTIONS = ["29.97", "23.976", "24", "25", "30", "48", "59.94", "60"];

    var PRORES_CODEC_ARGS = "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709";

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
    function isMovExt(ext) {
        for (var i = 0; i < MOV_EXTENSIONS.length; i++) if (MOV_EXTENSIONS[i] == ext) return true;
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

    var initPriority    = clampValue(parseInt(getIniSetting("Priority", "50")), 0, 100);
    var initQualityIdx  = clampValue(parseInt(getIniSetting("QualityIndex", String(DEFAULT_QUALITY_INDEX))), 0, QUALITY_BANDS.length - 1);
    var initFpsIdx      = clampValue(parseInt(getIniSetting("FpsIndex", "0")), 0, FPS_OPTIONS.length - 1);
    var initOutputPath  = getIniSetting("OutputPath", "");
    var initAppendCodec = parseBool(getIniSetting("AppendCodec", "true"));
    var initBatchName   = getIniSetting("BatchName", "Notch Encode");
    var initNotchLC     = parseBool(getIniSetting("NotchLC", "true"));
    var initProRes      = parseBool(getIniSetting("ProRes", "true"));


    // ── Sequence detection ────────────────────────────────────────────────────

    // Scans a single folder for image sequences and movie files.
    function scanSingleFolder(folderPath) {
        var folder = Folder(folderPath);
        if (!folder.exists) return [];
        var files = folder.getFiles();
        if (!files || files.length == 0) return [];
        var seqBuckets = {};
        var movies = [];
        for (var i = 0; i < files.length; i++) {
            if (files[i] instanceof Folder) continue;
            var name = files[i].displayName;
            var ext  = getExtension(name);
            if (isMovExt(ext)) { movies.push(files[i]); continue; }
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
            results.push({
                name:       key.substring(0, dotPos) + "[" + padNumber(first.num, first.padding) + "-" + padNumber(last.num, first.padding) + "]." + key.substring(dotPos + 1),
                sourcePath: first.file.fsName, sourceDir: folderPath,
                isSequence: true, firstFrame: first.file.fsName,
                startFrame: first.num, endFrame: last.num, padding: first.padding,
                fps: 0, width: 0, height: 0, frameCount: bucket.length
            });
        }
        for (var m = 0; m < movies.length; m++) {
            var fwd = movies[m].fsName.replace(/\\/g, "/");
            results.push({
                name: movies[m].displayName, sourcePath: movies[m].fsName,
                sourceDir: fwd.substring(0, fwd.lastIndexOf("/")),
                isSequence: false, firstFrame: movies[m].fsName,
                startFrame: 0, endFrame: 0, padding: 0, fps: 0, width: 0, height: 0, frameCount: 0
            });
        }
        return results;
    }

    // Recursively scans all folders under the given root.
    function scanFolderRecursive(rootPath) {
        var allResults = [];
        var stack = [Folder(rootPath)];
        while (stack.length > 0) {
            var current = stack.pop();
            if (!current.exists) continue;
            // Scan this folder for sequences/movies
            var found = scanSingleFolder(current.fsName);
            for (var i = 0; i < found.length; i++) allResults.push(found[i]);
            // Push child folders onto stack
            var children = current.getFiles();
            if (children) {
                for (var j = 0; j < children.length; j++) {
                    if (children[j] instanceof Folder) stack.push(children[j]);
                }
            }
        }
        return allResults;
    }

    // Scans SELECTED footage items in the AE project panel.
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
            if (isSeqExt(ext)) {
                var fps = item.frameRate || 0;
                var totalFrames = Math.round(item.duration * fps);
                var nameNoExt = item.file.displayName;
                var dotIdx = nameNoExt.lastIndexOf(".");
                nameNoExt = nameNoExt.substring(0, dotIdx);
                var parsed = parseFrameNumber(nameNoExt);
                var sf = parsed ? parsed.num : 0;
                var fwd = filePath.replace(/\\/g, "/");
                results.push({
                    name: item.name + " [" + sf + "-" + (sf + totalFrames - 1) + "]",
                    sourcePath: filePath, sourceDir: fwd.substring(0, fwd.lastIndexOf("/")),
                    isSequence: true, firstFrame: filePath,
                    startFrame: sf, endFrame: sf + totalFrames - 1,
                    padding: parsed ? parsed.padding : 4,
                    fps: fps, width: item.width, height: item.height, frameCount: totalFrames
                });
            } else if (isMovExt(ext)) {
                var fwd2 = filePath.replace(/\\/g, "/");
                results.push({
                    name: item.name, sourcePath: filePath,
                    sourceDir: fwd2.substring(0, fwd2.lastIndexOf("/")),
                    isSequence: false, firstFrame: filePath,
                    startFrame: 0, endFrame: 0, padding: 0,
                    fps: item.frameRate || 0, width: item.width, height: item.height, frameCount: 0
                });
            }
        }
        return results;
    }


    // ── FPS helpers ───────────────────────────────────────────────────────────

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
        return ddFps.selection ? ddFps.selection.text : "29.97";
    }


    // ── Output path builders ──────────────────────────────────────────────────

    function sourceBaseName(item) {
        var fwd = item.sourcePath.replace(/\\/g, "/");
        var lastSlash = fwd.lastIndexOf("/");
        var fname = lastSlash >= 0 ? fwd.substring(lastSlash + 1) : fwd;
        var dotIdx = fname.lastIndexOf(".");
        var nameNoExt = dotIdx > 0 ? fname.substring(0, dotIdx) : fname;
        if (item.isSequence) {
            var parsed = parseFrameNumber(nameNoExt);
            if (parsed) nameNoExt = parsed.prefix;
            if (nameNoExt.length > 0) {
                var lc = nameNoExt.charAt(nameNoExt.length - 1);
                if (lc == "_" || lc == ".") nameNoExt = nameNoExt.substring(0, nameNoExt.length - 1);
            }
        }
        return nameNoExt;
    }

    function resolveOutputDir(item) {
        var customPath = trim(etOutputPath.text);
        var outDir = customPath != "" ? customPath.replace(/\\/g, "/") : item.sourceDir.replace(/\\/g, "/");
        if (outDir.charAt(outDir.length - 1) == "/") outDir = outDir.substring(0, outDir.length - 1);
        return outDir;
    }

    function buildOutputPath(item, codecSuffix, ext) {
        var stem = sourceBaseName(item);
        if (cbAppendCodec.value) stem += codecSuffix;
        return resolveOutputDir(item) + "/" + stem + "." + ext;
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


    // ── NotchLC argument builder ──────────────────────────────────────────────

    function buildNotchArgs(item) {
        var fps     = fpsToDecimal(canonicalizeFps(resolveItemFps(item)));
        var outFile = buildOutputPath(item, "_Notch", "mov");
        var quality = QUALITY_BANDS[ddQuality.selection ? ddQuality.selection.index : DEFAULT_QUALITY_INDEX].value;

        var args = "-fps " + fps
            + " -colourspace rec709 -metacolorprofile rec709"
            + " -quality " + quality
            + " -alpha -benchmark";

        if (item.isSequence) {
            args += " -is \"" + item.firstFrame.replace(/\\/g, "/") + "\" " + item.startFrame + " " + item.endFrame;
        } else {
            args += " \"" + item.sourcePath.replace(/\\/g, "/") + "\"";
        }
        args += " \"" + outFile + "\"";
        return { args: args, outputFile: outFile };
    }


    // ── ProRes FFmpeg PluginInfo builder ───────────────────────────────────────

    function buildProResInfo(item) {
        var fps     = canonicalizeFps(resolveItemFps(item));
        var outFile = buildOutputPath(item, "_ProRes", "mov");

        var srcExt   = getExtension(item.sourcePath);
        var gammaArg = (srcExt == "exr") ? " -gamma 2.4" : "";

        var inputFile, inputArgs;
        if (item.isSequence) {
            inputFile = sourceToFfmpegPattern(item);
            inputArgs = "-framerate " + fps + " -start_number " + item.startFrame + gammaArg;
        } else {
            inputFile = item.sourcePath.replace(/\\/g, "/");
            inputArgs = gammaArg;
        }

        return {
            inputFile:  inputFile,
            inputArgs:  inputArgs,
            outputFile: outFile,
            outputArgs: "-r " + fps + " " + PRORES_CODEC_ARGS
        };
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
    panel.margins       = 8;

    var PNL_MARGINS = [10, 10, 10, 10];

    function makeRow(parent) {
        var g = parent.add("group");
        g.orientation = "row"; g.alignChildren = ["left", "center"];
        g.alignment = ["fill", "top"]; g.spacing = 6;
        return g;
    }


    // ── Job ───────────────────────────────────────────────────────────────────

    var jobP = panel.add("panel", undefined, "");
    jobP.orientation = "column"; jobP.alignChildren = ["fill", "top"];
    jobP.margins = PNL_MARGINS; jobP.spacing = 5;

    var jobRow = makeRow(jobP);
    var stBatch = jobRow.add("statictext", undefined, "Batch");
    stBatch.size = [40, 20];
    var etBatchName = jobRow.add("edittext", undefined, initBatchName);
    etBatchName.alignment = ["fill", "center"];
    etBatchName.helpTip = "Batch name in Deadline Monitor.";
    var stPri = jobRow.add("statictext", undefined, "Priority");
    stPri.size = [45, 20];
    var etPri = jobRow.add("edittext", undefined, String(initPriority));
    etPri.size = [35, 20];
    etPri.helpTip = "0\u2013100 (0 = lowest).";
    etPri.onChange = function() { this.text = clampValue(parseInt(this.text), 0, maximumPriority) + ""; };


    // ── Source ─────────────────────────────────────────────────────────────────

    var srcP = panel.add("panel", undefined, "Source");
    srcP.orientation = "column"; srcP.alignChildren = ["fill", "fill"];
    srcP.alignment = ["fill", "fill"]; srcP.margins = PNL_MARGINS; srcP.spacing = 4;

    var lbQueue = srcP.add("listbox", undefined, [], {
        multiselect: true, numberOfColumns: 3, showHeaders: true,
        columnTitles: ["Name", "Frames", "FPS"], columnWidths: [200, 70, 45]
    });
    lbQueue.alignment = ["fill", "fill"]; lbQueue.preferredSize.height = 100;

    var srcBtnRow = srcP.add("group");
    srcBtnRow.orientation = "row"; srcBtnRow.alignChildren = ["left", "center"];
    srcBtnRow.alignment = ["fill", "top"]; srcBtnRow.spacing = 4;
    var btnBrowse      = srcBtnRow.add("button", undefined, "+ Folder\u2026");
    btnBrowse.helpTip  = "Select a parent folder \u2014 recursively scans all subfolders.";
    var btnFromProject = srcBtnRow.add("button", undefined, "+ Project");
    btnFromProject.helpTip = "Add selected footage items from the AE project panel.";
    var btnRemove      = srcBtnRow.add("button", undefined, "Remove");
    var btnClearQueue  = srcBtnRow.add("button", undefined, "Clear");


    // ── Encode ────────────────────────────────────────────────────────────────

    var encP = panel.add("panel", undefined, "Encode");
    encP.orientation = "column"; encP.alignChildren = ["fill", "top"];
    encP.margins = PNL_MARGINS; encP.spacing = 5;

    var encRow1 = makeRow(encP);
    var cbNotchLC = encRow1.add("checkbox", undefined, "NotchLC");
    cbNotchLC.value = initNotchLC;
    cbNotchLC.helpTip = "Encode to NotchLC .mov via GPU (notch pool).";
    var cbProRes = encRow1.add("checkbox", undefined, "ProRes 4444");
    cbProRes.value = initProRes;
    cbProRes.helpTip = "Encode to ProRes 4444 Alpha .mov via FFmpeg (ae pool).";

    var encRow2 = makeRow(encP);
    var stFps = encRow2.add("statictext", undefined, "FPS");
    stFps.size = [25, 20];
    var ddFps = encRow2.add("dropdownlist", undefined, FPS_OPTIONS);
    ddFps.selection = initFpsIdx; ddFps.preferredSize.width = 70;
    ddFps.helpTip = "Fallback frame rate when source FPS is unknown.";
    encRow2.add("statictext", undefined, "").preferredSize.width = 8;
    var stQual = encRow2.add("statictext", undefined, "Quality");
    stQual.size = [42, 20];
    var ddQuality = encRow2.add("dropdownlist", undefined);
    for (var q = 0; q < QUALITY_BANDS.length; q++) ddQuality.add("item", QUALITY_BANDS[q].label);
    ddQuality.selection = initQualityIdx; ddQuality.preferredSize.width = 80;
    ddQuality.helpTip = "NotchLC quality band (does not affect ProRes).";


    // ── Output ────────────────────────────────────────────────────────────────

    var outP = panel.add("panel", undefined, "Output");
    outP.orientation = "column"; outP.alignChildren = ["fill", "top"];
    outP.margins = PNL_MARGINS; outP.spacing = 5;

    var outRow1 = makeRow(outP);
    var stPath = outRow1.add("statictext", undefined, "Path");
    stPath.size = [30, 20];
    var etOutputPath = outRow1.add("edittext", undefined, initOutputPath);
    etOutputPath.alignment = ["fill", "center"];
    etOutputPath.helpTip = "Output folder. Leave empty to output next to source.";
    var btnDestBrowse = outRow1.add("button", undefined, "\u2026");
    btnDestBrowse.preferredSize = [25, 20];
    btnDestBrowse.alignment = ["right", "center"];
    var btnDestClear  = outRow1.add("button", undefined, "\u00d7");
    btnDestClear.preferredSize = [20, 20];
    btnDestClear.alignment = ["right", "center"];

    var outRow2 = makeRow(outP);
    var cbAppendCodec = outRow2.add("checkbox", undefined, "Append codec to filename");
    cbAppendCodec.value = initAppendCodec;
    cbAppendCodec.helpTip = "NotchLC \u2192 _Notch    ProRes \u2192 _ProRes\nExample: CompName_Notch.mov, CompName_ProRes.mov";


    // ── Submit + Status ───────────────────────────────────────────────────────

    var btnSubmit = panel.add("button", undefined, "Submit to Deadline");
    btnSubmit.alignment = ["fill", "bottom"];

    var stStatus = panel.add("statictext", undefined, "Ready.");
    stStatus.alignment = ["fill", "bottom"]; stStatus.justify = "center";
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


    // ══════════════════════════════════════════════════════════════════════════
    // ██  EVENT WIRING
    // ══════════════════════════════════════════════════════════════════════════

    function refreshQueueList() {
        lbQueue.removeAll();
        for (var i = 0; i < queueItems.length; i++) {
            var item = queueItems[i];
            var row = lbQueue.add("item", item.name);
            row.subItems[0].text = item.isSequence ? (item.startFrame + "-" + item.endFrame) : "movie";
            row.subItems[1].text = item.fps > 0 ? (Math.round(item.fps * 100) / 100 + "") : "auto";
        }
        setStatus(queueItems.length + " item" + (queueItems.length == 1 ? "" : "s") + " in queue.", "idle");
    }
    function isDuplicate(sp) {
        for (var i = 0; i < queueItems.length; i++) if (queueItems[i].sourcePath == sp) return true;
        return false;
    }

    btnBrowse.onClick = function() {
        var folder = Folder.selectDialog("Select parent folder (scans all subfolders)");
        if (!folder) return;
        setStatus("Scanning\u2026", "running");
        var found = scanFolderRecursive(folder.fsName);
        if (found.length == 0) { setStatus("No sequences or movies found.", "error"); return; }
        var added = 0;
        for (var i = 0; i < found.length; i++) if (!isDuplicate(found[i].sourcePath)) { queueItems.push(found[i]); added++; }
        refreshQueueList();
        setStatus("Added " + added + " item" + (added == 1 ? "" : "s") + ".", "success");
    };
    btnFromProject.onClick = function() {
        if (!app.project) { setStatus("No project open.", "error"); return; }
        var found = scanSelectedProjectItems();
        if (found.length == 0) { setStatus("No footage items selected.", "error"); return; }
        var added = 0;
        for (var i = 0; i < found.length; i++) if (!isDuplicate(found[i].sourcePath)) { queueItems.push(found[i]); added++; }
        refreshQueueList();
        setStatus("Added " + added + " from project.", "success");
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
    btnClearQueue.onClick = function() { queueItems = []; refreshQueueList(); };

    btnDestBrowse.onClick = function() {
        var seed = trim(etOutputPath.text);
        var folder = Folder.selectDialog("Select output folder", seed ? Folder(seed) : undefined);
        if (folder) etOutputPath.text = folder.fsName;
    };
    btnDestClear.onClick = function() { etOutputPath.text = ""; };


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SAVE / SUBMIT
    // ══════════════════════════════════════════════════════════════════════════

    function saveSettings() {
        setIniSetting("Priority",     etPri.text);
        setIniSetting("QualityIndex", String(ddQuality.selection ? ddQuality.selection.index : DEFAULT_QUALITY_INDEX));
        setIniSetting("FpsIndex",     String(ddFps.selection ? ddFps.selection.index : 0));
        setIniSetting("OutputPath",   etOutputPath.text);
        setIniSetting("AppendCodec",  toBoolStr(cbAppendCodec.value));
        setIniSetting("BatchName",    etBatchName.text);
        setIniSetting("NotchLC",      toBoolStr(cbNotchLC.value));
        setIniSetting("ProRes",       toBoolStr(cbProRes.value));
    }

    function submitMain() {
        if (submitBusy) return;
        submitBusy = true;
        try {

        if (queueItems.length == 0) { setStatus("Queue is empty.", "error"); return; }
        if (!cbNotchLC.value && !cbProRes.value) { setStatus("No codecs selected.", "error"); return; }

        // Warn if both codecs on but no codec suffix — files will overwrite each other
        if (cbNotchLC.value && cbProRes.value && !cbAppendCodec.value) {
            if (!confirm("Both codecs are enabled but \"Append codec to filename\" is off.\nOutput files will overwrite each other.\n\nContinue?")) return;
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

        // Lazy connect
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
        var numNotch = 0, numProRes = 0;

        var totalJobs = queueItems.length * ((cbNotchLC.value ? 1 : 0) + (cbProRes.value ? 1 : 0));
        setStatus("Submitting " + totalJobs + " job" + (totalJobs == 1 ? "" : "s") + "\u2026", "running");

        for (var i = 0; i < queueItems.length; i++) {
            var item = queueItems[i];

            // ── NotchLC ───────────────────────────────────────────────────
            if (cbNotchLC.value) {
                var notch = buildNotchArgs(item);
                var nOutFwd    = notch.outputFile.replace(/\\/g, "/");
                var nLastSlash = nOutFwd.lastIndexOf("/");
                var nOutFname  = nLastSlash >= 0 ? nOutFwd.substring(nLastSlash + 1) : nOutFwd;
                var nDotIdx    = nOutFname.lastIndexOf(".");
                var nJobName   = nDotIdx > 0 ? nOutFname.substring(0, nDotIdx) : nOutFname;

                var nsi = File(tf + "notch_si_" + i + ".job"); nsi.open("w");
                nsi.writeln("Plugin=CommandLine");
                nsi.writeln("Name=" + nJobName);
                nsi.writeln("BatchName=" + sharedBatch);
                nsi.writeln("Comment=Notch Encoder " + SCRIPT_VERSION);
                nsi.writeln("Group=none");
                nsi.writeln("Pool=" + NOTCH_POOL);
                nsi.writeln("Priority=" + pri);
                nsi.writeln("Frames=0");
                nsi.writeln("ChunkSize=1");
                nsi.writeln("MachineLimit=1");
                nsi.writeln("ConcurrentTasks=1");
                nsi.writeln("OnJobComplete=Nothing");
                var nOutDir  = nLastSlash >= 0 ? nOutFwd.substring(0, nLastSlash) : nOutFwd;
                var nOutFile = nLastSlash >= 0 ? nOutFwd.substring(nLastSlash + 1) : nOutFwd;
                nsi.writeln("OutputDirectory0=" + nOutDir);
                nsi.writeln("OutputFilename0=" + nOutFile);
                nsi.close();

                var npi = File(tf + "notch_pi_" + i + ".job"); npi.open("w");
                npi.writeln("Executable=" + NOTCHLC_EXE);
                npi.writeln("Arguments=" + notch.args);
                npi.writeln("StartupDirectory=");
                npi.writeln("Shell=default");
                npi.writeln("ShellExecute=False");
                npi.close();

                var nResult = callDeadlineCommand('"' + nsi.fsName + '" "' + npi.fsName + '"');
                if (nResult.indexOf("Result=Success") >= 0) numNotch++;
            }

            // ── ProRes4444 Alpha ──────────────────────────────────────────
            if (cbProRes.value) {
                var pr = buildProResInfo(item);
                var pOutFwd    = pr.outputFile.replace(/\\/g, "/");
                var pLastSlash = pOutFwd.lastIndexOf("/");
                var pOutFname  = pLastSlash >= 0 ? pOutFwd.substring(pLastSlash + 1) : pOutFwd;
                var pDotIdx    = pOutFname.lastIndexOf(".");
                var pJobName   = pDotIdx > 0 ? pOutFname.substring(0, pDotIdx) : pOutFname;

                var psi = File(tf + "prores_si_" + i + ".job"); psi.open("w");
                psi.writeln("Plugin=FFmpeg");
                psi.writeln("Name=" + pJobName);
                psi.writeln("BatchName=" + sharedBatch);
                psi.writeln("Comment=Notch Encoder " + SCRIPT_VERSION);
                psi.writeln("Group=none");
                psi.writeln("Pool=" + AE_POOL);
                psi.writeln("Priority=" + pri);
                psi.writeln("Frames=0");
                psi.writeln("ChunkSize=1");
                psi.writeln("MachineLimit=1");
                psi.writeln("ConcurrentTasks=1");
                psi.writeln("OnJobComplete=Nothing");
                var pOutDir  = pLastSlash >= 0 ? pOutFwd.substring(0, pLastSlash) : pOutFwd;
                var pOutFile = pLastSlash >= 0 ? pOutFwd.substring(pLastSlash + 1) : pOutFwd;
                psi.writeln("OutputDirectory0=" + pOutDir);
                psi.writeln("OutputFilename0=" + pOutFile);
                psi.close();

                var ppi = File(tf + "prores_pi_" + i + ".job"); ppi.open("w");
                ppi.writeln("InputFile0=" + pr.inputFile);
                ppi.writeln("InputArgs0=" + pr.inputArgs);
                ppi.writeln("ReplacePadding0=false");
                ppi.writeln("OutputFile=" + pr.outputFile);
                ppi.writeln("OutputArgs=" + pr.outputArgs);
                ppi.close();

                var pResult = callDeadlineCommand('"' + psi.fsName + '" "' + ppi.fsName + '"');
                if (pResult.indexOf("Result=Success") >= 0) numProRes++;
            }
        }

        var numOK  = numNotch + numProRes;
        var failed = totalJobs - numOK;
        var parts  = [];
        if (numNotch > 0)  parts.push(numNotch + " NotchLC");
        if (numProRes > 0) parts.push(numProRes + " ProRes");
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
    if (panel instanceof Window) {
        panel.minimumSize = [400, panel.preferredSize.height];
        panel.center();
        panel.show();
    }
    return panel;

}(this));
