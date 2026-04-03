// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
//
// Post-render encoding: optional dependent job submitted per render item.
//   FFmpeg presets (ProRes, H.264): Plugin=FFmpeg, targets "ae" pool.
//   NotchLC preset: Plugin=CommandLine, targets "notch" pool (Windows + GPU).
//
// v0.8.0 — Compile Movie panel replaced with two-button layout: "Render Settings…" dialog
//           and "Destination…" picker. Settings summary shown inline next to each button.
//           Job panel Name/Priority labels now share a fixed width so inputs are aligned.
// v0.8.2 — Encode jobs switched from Plugin=CommandLine to Plugin=FFmpeg.
//           buildFfmpegArgs() replaced by buildFfmpegPluginInfo(); hardcoded exe
//           paths removed. Deadline path-maps InputFile0/OutputFile cross-platform.
// v0.9.0 — Workers field removed. MMR task count auto-detected at submit time
//           from pool/whitelist. Removed MMRTaskCount INI key.
// v0.9.1 — Comment field removed. Job names now use output filename stem:
//           "CompName - OutputBaseName" (render jobs), "OutputBaseName - Codec" (encode jobs).
//           Encode destination picker seeds at render output folder; × button resets to default.
//           Deadline connection panel removed; connection is lazy (on first submit only).
//           Auto-connect scheduleTask removed.
// v1.0-notch — NotchLC Optimal encode preset added. Submits as Plugin=CommandLine
//           dependent job to "notch" pool. Always passes -alpha. EXR sources get
//           -colourspace rec709 -metacolorprofile rec709 to prevent darkening.
//           Resolution and Audio controls disabled when NotchLC is selected.
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME    = "AE Deadline Submitter";
    var SCRIPT_VERSION = "v1.0";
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

    // Returns clean stem for use in job names: strips bracket padding block and extension.
    // "RenderItem_v003_[####].exr" → "RenderItem_v003"
    // "RenderItem_v004.mov"        → "RenderItem_v004"
    function outputBaseName(fsName) {
        var p = fsName.replace(/\\/g, "/");
        var fname = p.substring(p.lastIndexOf("/") + 1);
        // Strip bracket block: _[###] or [###]
        fname = fname.replace(/[_\s]*\[#+\]/g, "");
        // Strip extension
        var dot = fname.lastIndexOf(".");
        if (dot > 0) fname = fname.substring(0, dot);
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
        setIniSetting("EncodeSeqOnly",       toBooleanString(initEncodeSeqOnly));
        setIniSetting("EncodeSeparateBatch", toBooleanString(initEncodeSeparateBatch));
        setIniSetting("EncodeAudio",          toBooleanString(initEncodeAudio));
    }


    // ── Load settings from INI ────────────────────────────────────────────────

    var initPriority        = clampValue(parseInt(getIniSetting("Priority",     "50")),  0,   100);
    var initComment         = getIniSetting("Comment", "");
    var initMachineList     = getIniSetting("MachineList",     "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initIgnoreMissingFx = parseBool(getIniSetting("IgnoreMissingFx", "false"));
    var initWorkerLimit     = clampValue(parseInt(getIniSetting("WorkerLimit",    "0")), 0, 999);

    // OnJobComplete hardcoded; SeqMode always Multi Machine (use Machine Limit to constrain)
    var initOnJobComplete   = "Nothing";
    var initSeqMode         = "Multi Machine";

    var initEncodeEnabled        = parseBool(getIniSetting("EncodeEnabled",        "false"));
    var initEncodePreset         = getIniSetting("EncodePreset",         "ProRes 422 HQ");
    var initEncodeHalf           = parseBool(getIniSetting("EncodeHalf",           "false"));
    var initEncodeOutputPath     = getIniSetting("EncodeOutputPath",     "");
    var initEncodeSeqOnly        = parseBool(getIniSetting("EncodeSeqOnly",        "true"));
    var initEncodeSeparateBatch  = parseBool(getIniSetting("EncodeSeparateBatch",  "false"));
    var initEncodeAudio          = parseBool(getIniSetting("EncodeAudio",          "true"));

    // Pool is hardcoded
    var POOL = "ae";
    var NOTCH_POOL = "notch";  // NotchLC encode jobs target the notch pool (Windows + GPU + Notch license)

    // NotchLC exe — Windows-only, hardcoded install path
    var NOTCHLC_EXE = "C:\\Program Files\\BitFoundry\\Notch\\NotchLCProcessor.exe";

    poolList = [POOL];


    // ── Encode preset definitions ─────────────────────────────────────────────

    var ENCODE_PRESETS = [
        {
            label:     "ProRes 422 Proxy",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 0 -pix_fmt yuv422p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_proxy"
        },
        {
            label:     "ProRes 422 HQ",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_prores422hq"
        },
        {
            label:     "ProRes 4444",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_prores4444"
        },
        {
            label:     "ProRes 4444 + Alpha",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -bits_per_mb 8000 -quant_mat hq -mbs_per_slice 8 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            suffix:    "_prores4444a"
        },
        {
            label:     "H.264",
            engine:    "ffmpeg",
            ext:       "mp4",
            codecArgs: "-c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +faststart",
            suffix:    "_h264"
        },
        {
            label:     "NotchLC Optimal",
            engine:    "notchlc",
            ext:       "mov",
            quality:   700,
            suffix:    "_notchlc"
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

    // Snaps AE's raw float frame rates to canonical ffmpeg rational strings.
    // AE stores 23.976 as 23.9759979248047 (IEEE 754 of 24000/1001) — passing
    // that float to ffmpeg is sloppy and can cause drift on long sequences.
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
        // Non-standard rate — round to 3 decimal places to avoid float noise
        return (Math.round(f * 1000) / 1000) + "";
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
        var fps      = canonicalizeFps(d.fps);

        return {
            inputFile:  inputFile,
            inputArgs:  "-framerate " + fps + " -start_number " + d.startFrame + gammaArg,
            outputFile: outputFile,
            outputArgs: "-r " + fps + " " + (halfRes ? "-vf scale=iw/2:ih/2 " : "") + preset.codecArgs
        };
    }


    // ── NotchLC helpers ───────────────────────────────────────────────────────

    // Converts bracket notation comp_[####].exr → comp_0001.exr using the
    // actual start frame. NotchLC -is expects the literal first frame filename.
    function buildFirstFramePath(cleanPath, startFrame) {
        var bs = cleanPath.indexOf("[#");
        if (bs < 0) return cleanPath;
        var be = cleanPath.indexOf("#]", bs);
        if (be < 0) return cleanPath;
        var width  = be - bs; // padding width from bracket count
        var numStr = String(startFrame);
        while (numStr.length < width) numStr = "0" + numStr;
        return cleanPath.substring(0, bs) + numStr + cleanPath.substring(be + 2);
    }

    // canonicalizeFps() returns rational strings like "30000/1001" for ffmpeg.
    // NotchLC wants decimal float: -fps 29.97. This converts either form.
    function fpsToDecimal(fpsStr) {
        var slashIdx = fpsStr.indexOf("/");
        if (slashIdx >= 0) {
            var num = parseFloat(fpsStr.substring(0, slashIdx));
            var den = parseFloat(fpsStr.substring(slashIdx + 1));
            if (den > 0) return (Math.round((num / den) * 1000) / 1000) + "";
        }
        return fpsStr;
    }

    // Builds the NotchLC output path using the same logic as buildFfmpegPluginInfo:
    // strip bracket block, swap extension, apply custom output dir if set.
    function buildNotchLCOutputPath(d, preset, outputDir) {
        var cleanPath = stripTrailingFrameNumber(d.outputPath);
        var cleanFwd  = cleanPath.replace(/\\/g, "/");

        var lastSlash  = cleanFwd.lastIndexOf("/");
        var fname      = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;

        // For sequences: strip bracket block to get base name
        // For movies: strip extension to get base name
        var baseName;
        var bracketIdx = fname.indexOf("_[#");
        if (bracketIdx < 0) bracketIdx = fname.indexOf(".[#");
        if (bracketIdx >= 0) {
            baseName = fname.substring(0, bracketIdx);
        } else {
            var dotIdx = fname.lastIndexOf(".");
            baseName = dotIdx > 0 ? fname.substring(0, dotIdx) : fname;
        }

        var seqFolder  = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";
        var defaultDir = (function() {
            var up = seqFolder.lastIndexOf("/");
            return up >= 0 ? seqFolder.substring(0, up) : seqFolder;
        }());
        var outDirFwd = (outputDir != "" ? outputDir : defaultDir).replace(/\\/g, "/");
        if (outDirFwd.charAt(outDirFwd.length - 1) == "/")
            outDirFwd = outDirFwd.substring(0, outDirFwd.length - 1);

        return outDirFwd + "/" + baseName + preset.suffix + "." + preset.ext;
    }

    // Builds the NotchLCProcessor.exe arguments string.
    // Sequences: -fps N [-colourspace rec709 -metacolorprofile rec709] -quality Q -alpha -is "first.exr" S E "out.mov"
    // Movies:    -fps N [-colourspace rec709 -metacolorprofile rec709] -quality Q -alpha "in.mov" "out.mov"
    function buildNotchLCArgs(d, preset, outputDir) {
        var cleanPath = stripTrailingFrameNumber(d.outputPath);
        var cleanFwd  = cleanPath.replace(/\\/g, "/");
        var fps       = fpsToDecimal(canonicalizeFps(d.fps));
        var outFile   = buildNotchLCOutputPath(d, preset, outputDir);

        // Always include alpha — harmless on opaque sources (produces opaque alpha
        // plane), and automatically captures RGBA renders without detection logic.
        //
        // EXR colour: AE exports EXRs as display-referred (Rec.709 gamma). Without
        // colour flags, NotchLC's EXR decoder assumes linear and darkens the output.
        // -colourspace rec709 sets input interpretation; -metacolorprofile rec709
        // tags the output container. Together they produce correct Rec.709 results.
        // Only applied for EXR sources — other formats (PNG, TIFF, MOV) are already
        // gamma-encoded and decode correctly without intervention.
        var srcExt    = cleanFwd.substring(cleanFwd.lastIndexOf(".") + 1).toLowerCase();
        var colorArgs = (srcExt == "exr") ? " -colourspace rec709 -metacolorprofile rec709" : "";

        var args = "";
        if (!d.isMovie) {
            // Image sequence: -is with first frame path and frame range
            var firstFrame = buildFirstFramePath(cleanFwd, d.startFrame);
            args = "-fps " + fps
                 + colorArgs
                 + " -quality " + preset.quality
                 + " -alpha"
                 + " -is \"" + firstFrame + "\" " + d.startFrame + " " + d.endFrame
                 + " \"" + outFile + "\"";
        } else {
            // Movie file: positional input
            args = "-fps " + fps
                 + colorArgs
                 + " -quality " + preset.quality
                 + " -alpha"
                 + " \"" + cleanFwd + "\""
                 + " \"" + outFile + "\"";
        }
        return { args: args, outputFile: outFile };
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

    // ── Audio detection ──────────────────────────────────────────────────────

    // Returns the filesystem path of the first enabled audio layer's source
    // file in the given comp. Only checks top-level layers (not precomps).
    // Returns "" if no audio layer is found or audio detection is off.
    function findCompAudioSource(comp) {
        if (!initEncodeAudio) return "";
        for (var i = 1; i <= comp.numLayers; i++) {
            var layer = comp.layer(i);
            if (!layer.hasAudio) continue;
            // Only the speaker switch matters — eyeball (layer.enabled) controls
            // video visibility, not audio. Artists often disable visibility on
            // reference movies while keeping audio active.
            if (!layer.audioEnabled) continue;
            // Guide layers are reference-only and excluded from renders
            if (layer.guideLayer) continue;
            // Skip precomp layers — audio must be directly in this comp
            if (layer.source && layer.source instanceof CompItem) continue;
            // Must have a file on disk (skip solids, placeholders, etc.)
            if (layer.source && layer.source.file) {
                return layer.source.file.fsName;
            }
        }
        return "";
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
            var itemTaskCount = isMovie ? 1 : (initSeqMode == "Multi Machine" ? Math.min(taskCount, totalFrames) : 1);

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
                isMmr:            !isMovie && (initSeqMode == "Multi Machine"),
                taskCount:        itemTaskCount,
                encodeLabel:      encodeLabel,
                audioPath:        findCompAudioSource(rq.comp)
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
    var LABEL_W = [70, 20];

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
    submitTab.margins       = [10, 10, 8, 10];


    // ── Job panel ─────────────────────────────────────────────────────────────

    var jobP = submitTab.add("panel", undefined, "");
    jobP.orientation   = "column";
    jobP.alignChildren = ["fill", "top"];
    jobP.margins       = [10, 10, 10, 10];
    jobP.spacing       = 5;

    var nameRow = makeRow(jobP);
    addLabel(nameRow, "Job Name");
    var projDisplay = (app.project && app.project.file)
        ? replaceAll(app.project.file.name, "%20", " ").replace(/\.aep$/i, "") : "Untitled";
    var jobNameEdit = nameRow.add("edittext", undefined, projDisplay);
    jobNameEdit.alignment          = ["fill", "center"];
    jobNameEdit.preferredSize.height = 30;
    jobNameEdit.helpTip   = "Job name  - defaults to the project filename.";

    var priRow = makeRow(jobP);
    addLabel(priRow, "Priority");
    var etPri = priRow.add("edittext", undefined, initPriority + "");
    etPri.size    = [40, 30];
    etPri.helpTip = "Job priority 0\u2013100 (0 = lowest).";
    etPri.onChange = function() {
        this.text = clampValue(parseInt(this.text), 0, maximumPriority) + "";
    };


    // ── Post-Render panel ─────────────────────────────────────────────────────

    var encP = submitTab.add("panel", undefined, "");
    encP.orientation   = "column";
    encP.alignChildren = ["fill", "top"];
    encP.margins       = [10, 10, 10, 10];
    encP.spacing       = 5;
    encP.helpTip       = "Encode rendered output to movie files upon completion.";

    function encodeSettingsSummary() {
        var preset = getPresetByLabel(initEncodePreset);
        if (preset.engine == "notchlc") {
            return initEncodePreset;
        }
        var res = initEncodeHalf ? "Half" : "Full";
        var aud = initEncodeAudio ? "Audio On" : "Audio Off";
        return initEncodePreset + " \u00b7 " + res + " \u00b7 " + aud;
    }

    var encBtnRow = makeRow(encP);
    addLabel(encBtnRow, "Post-Render");
    var cbEncEnabled = encBtnRow.add("checkbox", undefined, "");
    cbEncEnabled.value   = initEncodeEnabled;
    cbEncEnabled.helpTip = "Enable post-render encoding.";
    cbEncEnabled.size    = [20, 20];

    var stEncLabel = encBtnRow.add("statictext", undefined, initEncodeEnabled ? encodeSettingsSummary() : "Off");
    stEncLabel.alignment = ["fill", "center"];
    stEncLabel.helpTip   = "Click to configure post-render settings.";

    // Blue tint to signal clickability; lighter on hover like AE render queue
    var ENC_BLUE       = [0.4, 0.6, 1.0];
    var ENC_BLUE_HOVER = [0.6, 0.78, 1.0];
    var ENC_GREY       = [0.6, 0.6, 0.6];
    function setEncLabelColor(c) {
        stEncLabel.graphics.foregroundColor = stEncLabel.graphics.newPen(
            stEncLabel.graphics.PenType.SOLID_COLOR, c, 1
        );
    }
    function tintEncLabel() { setEncLabelColor(initEncodeEnabled ? ENC_BLUE : ENC_GREY); }
    tintEncLabel();

    stEncLabel.addEventListener("mouseover", function() {
        if (initEncodeEnabled) setEncLabelColor(ENC_BLUE_HOVER);
    });
    stEncLabel.addEventListener("mouseout", function() {
        tintEncLabel();
    });

    cbEncEnabled.onClick = function() {
        initEncodeEnabled = cbEncEnabled.value;
        stEncLabel.text   = initEncodeEnabled ? encodeSettingsSummary() : "Off";
        tintEncLabel();
        saveEncodeSettings();
    };

    // Click the label text to open settings
    stEncLabel.addEventListener("click", function() {
        if (openEncodeSettingsDialog(stEncLabel.screenBounds) == 1) {
            cbEncEnabled.value = initEncodeEnabled;
            stEncLabel.text    = initEncodeEnabled ? encodeSettingsSummary() : "Off";
            tintEncLabel();
            encBtnRow.layout.layout(true);
        }
    });


    // ── Encoding settings dialog ──────────────────────────────────────────────

    function openEncodeSettingsDialog(anchorBounds) {
        var dlg = new Window("dialog", "Post-Render Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["center", "top"];
        dlg.spacing       = 10;
        dlg.margins       = [10, 20, 10, 10];

        // All direct children share this width so every row is pixel-identical.
        // Two 150px panels + 10px gap + 10px panel margins each side = 340px content.
        // Add outer panel border (~5px each side) → 355px matches the ref spec.
        var COL_W = 355;  // shared width for every row
        var DD_W  = 150;  // each codec / resolution panel (two fit side-by-side in COL_W)
        var ET_W  = 305;  // destination edittext: COL_W minus panel margins (10) minus browse btn (30) minus spacing (6) minus borders (~4)
        var BTN_W = 70;   // all three bottom buttons

        // ── Codec + Resolution (side by side, equal width) ─────────────────────
        var videoGrp = dlg.add("group");
        videoGrp.orientation          = "row";
        videoGrp.alignChildren        = ["left", "top"];
        videoGrp.spacing              = 10;
        videoGrp.preferredSize.width  = COL_W;

        var codecPnl = videoGrp.add("panel", undefined, "Codec");
        codecPnl.orientation          = "column";
        codecPnl.alignChildren        = ["fill", "top"];
        codecPnl.margins              = 10;
        codecPnl.spacing              = 6;
        codecPnl.preferredSize.width  = DD_W;
        var dlgDdCodec = codecPnl.add("dropdownlist", undefined);
        dlgDdCodec.preferredSize.width = DD_W;
        dlgDdCodec.helpTip   = "Select a codec.\nProRes outputs Trillions; \nH.264 outputs Millions.";
        var pLabels = getPresetLabels();
        for (var i = 0; i < pLabels.length; i++) dlgDdCodec.add("item", pLabels[i]);
        dlgDdCodec.selection = 0;
        for (var i = 0; i < dlgDdCodec.items.length; i++) {
            if (dlgDdCodec.items[i].text == initEncodePreset) { dlgDdCodec.selection = i; break; }
        }

        var resPnl = videoGrp.add("panel", undefined, "Resolution");
        resPnl.orientation            = "column";
        resPnl.alignChildren          = ["fill", "top"];
        resPnl.margins                = 10;
        resPnl.spacing                = 6;
        resPnl.preferredSize.width    = DD_W;
        var dlgDdRes = resPnl.add("dropdownlist", undefined, ["Full", "Half"]);
        dlgDdRes.preferredSize.width  = DD_W;
        dlgDdRes.selection = initEncodeHalf ? 1 : 0;
        dlgDdRes.helpTip   = "Full - match source. \nHalf - shrink resolution 50%";

        // ── Destination ────────────────────────────────────────────────────────
        var destPnl = dlg.add("panel", undefined, "Destination");
        destPnl.orientation          = "row";
        destPnl.alignChildren        = ["left", "center"];
        destPnl.margins              = 10;
        destPnl.spacing              = 6;
        destPnl.preferredSize.width  = COL_W;

        var dlgEtDest = destPnl.add("edittext", undefined, initEncodeOutputPath || "");
        dlgEtDest.preferredSize.width = ET_W;
        dlgEtDest.helpTip   = "Output folder for encoded files. Leave empty to place next to source.";
        dlgEtDest.onChange = function() {
            initEncodeOutputPath = trim(dlgEtDest.text);
        };

        var dlgBtnDestBrowse = destPnl.add("button", undefined, "\u2026");
        dlgBtnDestBrowse.preferredSize = [30, 20];
        dlgBtnDestBrowse.helpTip = "Browse for output folder.";

        dlgBtnDestBrowse.onClick = function() {
            // Seed picker at current custom path, or first queued item's output folder
            var seedPath = trim(dlgEtDest.text);
            if (!seedPath) {
                var rq = app.project ? app.project.renderQueue : null;
                if (rq) {
                    for (var qi = 1; qi <= rq.numItems; qi++) {
                        if (rq.item(qi).status == RQItemStatus.QUEUED) {
                            var qp = rq.item(qi).outputModule(1).file.fsName.replace(/\\/g, "/");
                            seedPath = qp.substring(0, qp.lastIndexOf("/"));
                            break;
                        }
                    }
                }
            }
            var folder = Folder.selectDialog("Select output folder for encoded files",
                             seedPath ? new Folder(seedPath) : undefined);
            if (folder) {
                initEncodeOutputPath = folder.fsName;
                dlgEtDest.text       = initEncodeOutputPath;
            }
        };

        // ── Checkboxes ────────────────────────────────────────────────────────
        var cbGrp = dlg.add("group");
        cbGrp.orientation          = "column";
        cbGrp.alignChildren        = ["left", "center"];
        cbGrp.spacing              = 6;
        cbGrp.preferredSize.width  = COL_W;

        // ── Audio ─────────────────────────────────────────────────────────────
        var dlgCbAudio = cbGrp.add("checkbox", undefined, "Include audio from comps");
        dlgCbAudio.value   = initEncodeAudio;
        dlgCbAudio.helpTip = "Auto-detect audio layers in each comp and mux into the encoded output.\n"
                           + "Uses the topmost enabled audio layer. Precomped audio is ignored.";

        var dlgCbSeqOnly = cbGrp.add("checkbox", undefined, "Only encode image sequences");
        dlgCbSeqOnly.value   = initEncodeSeqOnly;
        dlgCbSeqOnly.helpTip = "If checked, only image sequence outputs are encoded.\n"
                             + "Movie outputs (.mov, .mp4) are skipped.";

        // ── Separate batch ─────────────────────────────────────────────────────
        var dlgCbSepBatch = cbGrp.add("checkbox", undefined, "Submit as separate batch");
        dlgCbSepBatch.value   = initEncodeSeparateBatch;
        dlgCbSepBatch.helpTip = "If checked, encode jobs are grouped into their own batch.\n"
                              + "By default they are grouped with their render job.";

        // ── NotchLC gating: disable inapplicable controls ────────────────────
        // NotchLC does not support half-res scaling or audio muxing.
        function updateNotchLCGating() {
            var sel    = dlgDdCodec.selection ? dlgDdCodec.selection.text : "";
            var preset = getPresetByLabel(sel);
            var isNotch = (preset.engine == "notchlc");
            dlgDdRes.enabled   = !isNotch;
            dlgCbAudio.enabled = !isNotch;
        }
        dlgDdCodec.onChange = updateNotchLCGating;
        updateNotchLCGating(); // set initial state

        // ── Divider ────────────────────────────────────────────────────────────
        var divider = dlg.add("panel");
        divider.preferredSize.width = COL_W;

        // ── Reset / Cancel / Save ──────────────────────────────────────────────
        var btnRow = dlg.add("group");
        btnRow.orientation          = "row";
        btnRow.alignChildren        = ["right", "center"];
        btnRow.spacing              = 10;
        btnRow.preferredSize.width  = COL_W;

        var dlgBtnReset = btnRow.add("button", undefined, "Reset");
        dlgBtnReset.preferredSize.width = BTN_W;
        dlgBtnReset.alignment           = ["left", "center"];
        dlgBtnReset.helpTip = "Clear destination path and restore defaults.";

        var dlgBtnCancel = btnRow.add("button", undefined, "Cancel", { name: "cancel" });
        dlgBtnCancel.preferredSize.width = BTN_W;
        var dlgBtnSave   = btnRow.add("button", undefined, "Save",   { name: "ok"     });
        dlgBtnSave.preferredSize.width   = BTN_W;

        dlgBtnReset.onClick = function() {
            initEncodeOutputPath    = "";
            dlgEtDest.text          = "";
            dlgDdCodec.selection    = 0;
            dlgDdRes.selection      = 0;
            dlgCbAudio.value        = true;
            dlgCbSeqOnly.value      = true;
            dlgCbSepBatch.value     = false;
        };

        dlgBtnSave.onClick = function() {
            if (dlgDdCodec.selection) initEncodePreset = dlgDdCodec.selection.text;
            initEncodeHalf          = (dlgDdRes.selection && dlgDdRes.selection.index == 1);
            initEncodeAudio         = dlgCbAudio.value;
            initEncodeSeqOnly       = dlgCbSeqOnly.value;
            initEncodeSeparateBatch = dlgCbSepBatch.value;
            saveEncodeSettings();
            dlg.close(1);
        };
        dlgBtnCancel.onClick = function() { dlg.close(0); };

        // ── Position near anchor ───────────────────────────────────────────────
        if (anchorBounds) {
            dlg.layout.layout(true);
            var dw = dlg.size.width  || 400;
            var dh = dlg.preferredSize.height || dlg.size.height || 240;
            var sx = 0, sy = 0, sw = 1920, sh = 1080;
            if ($.screens) {
                sx = $.screens[0].left; sy = $.screens[0].top;
                sw = $.screens[0].right; sh = $.screens[0].bottom;
                for (var si = 0; si < $.screens.length; si++) {
                    var sc = $.screens[si];
                    if (anchorBounds.x >= sc.left && anchorBounds.x <= sc.right &&
                        anchorBounds.y >= sc.top  && anchorBounds.y <= sc.bottom) {
                        sx = sc.left; sy = sc.top; sw = sc.right; sh = sc.bottom; break;
                    }
                }
            }
            var dx = anchorBounds.x;
            var dy = anchorBounds.y + anchorBounds.height + 4;
            if (dx + dw > sw) dx = sw - dw;
            if (dy + dh > sh) dy = anchorBounds.y - dh - 4;
            if (dx < sx) dx = sx;
            if (dy < sy) dy = sy;
            dlg.location = [dx, dy];
        } else {
            dlg.center();
        }
        return dlg.show();
    }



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
    settingsTab.margins       = [10, 10, 8, 10];


    // ── Worker Settings ──────────────────────────────────────────────────────

    var detP = settingsTab.add("panel", undefined, "");
    detP.orientation   = "column";
    detP.alignChildren = ["fill", "top"];
    detP.margins       = [10, 10, 10, 10];
    detP.spacing       = 6;

    // On job complete always defaults to Nothing — no UI needed
    var ddOnJobComplete = { selection: { text: "Nothing" } };

    var machRow = makeRow(detP);
    addLabel(machRow, "Machine list");
    var etMachList = machRow.add("edittext", undefined, initMachineList);
    etMachList.alignment           = ["fill", "center"];
    etMachList.preferredSize.height = 30;
    etMachList.helpTip   = "Enable or disable specific workers.";
    var btMachBrowse = machRow.add("button", undefined, "\u2026");
    btMachBrowse.size      = [40, 30];
    btMachBrowse.alignment = ["right", "center"];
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
    etWorkerLimit.size    = [40, 30];
    etWorkerLimit.helpTip = "Maximum number of workers per job. \nLeave empty to use all available AE machines.";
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
    errP.margins       = [10, 10, 10, 10];
    errP.spacing       = 14;

    var cbMissing = errP.add("checkbox", undefined, "Ignore missing footage");
    cbMissing.value   = initMissingFootage;
    cbMissing.helpTip = "Ignore aerender errors due to missing footage.";
    cbMissing.onClick = function() {
        initMissingFootage = cbMissing.value;
        setIniSetting("MissingFootage", toBooleanString(initMissingFootage));
    };

    var cbIgnoreFx = errP.add("checkbox", undefined, "Ignore missing effects");
    cbIgnoreFx.value   = initIgnoreMissingFx;
    cbIgnoreFx.helpTip = "Ignore aerender errors due to missing effects.";
    cbIgnoreFx.onClick = function() {
        initIgnoreMissingFx = cbIgnoreFx.value;
        setIniSetting("IgnoreMissingFx", toBooleanString(initIgnoreMissingFx));
    };


    // ── Help button (bottom-right) ────────────────────────────────────────────
    var btnHelp = settingsTab.add("button", undefined, "?");
    btnHelp.alignment = ["right", "bottom"];
    btnHelp.size      = [30, 30];
    btnHelp.helpTip   = "Open documentation.";
    btnHelp.onClick   = function() {
        var url = "https://docs.google.com/document/d/1YQ2PFCuJUJZ_0tlyDxI3X_0eBztHckcdgc4JBGDrlQ4/edit?usp=sharing";
        if (system.osName == "MacOS") {
            system.callSystem("open \"" + url + "\"");
        } else {
            system.callSystem("cmd /c start \"\" \"" + url + "\"");
        }
    };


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

        var encJobName = outputBaseName(d.outputPath) + " - " + preset.label
                       + (initEncodeHalf ? " Half" : "")
                       + (d.audioPath != "" ? " + Audio" : "");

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
        // OutputDirectory0/OutputFilename0 tell Deadline where the output lives so
        // Right-click > Explore Output (Ctrl+O) works in the Monitor for FFmpeg jobs.
        // info.outputFile is a forward-slash full path — split at the last slash.
        var outFwd       = info.outputFile;
        var lastSlashEnc = outFwd.lastIndexOf("/");
        var encOutDir    = lastSlashEnc >= 0 ? outFwd.substring(0, lastSlashEnc)  : outFwd;
        var encOutFile   = lastSlashEnc >= 0 ? outFwd.substring(lastSlashEnc + 1) : outFwd;
        si.writeln("OutputDirectory0=" + encOutDir);
        si.writeln("OutputFilename0="  + encOutFile);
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
        // Audio: if the comp has an enabled audio layer, pass it as a second input.
        // ReplacePadding1=false is required — without it the plugin tries to parse
        // a frame number from the audio filename. Audio codec args go in OutputArgs.
        var hasAudio = (d.audioPath != "");
        if (hasAudio) {
            pi.writeln("InputFile1="     + d.audioPath.replace(/\\/g, "/"));
            pi.writeln("ReplacePadding1=false");
        }
        // -t forces output duration to match the video exactly:
        // audio longer than the comp is trimmed, audio shorter leaves silence.
        var audioArgs = "";
        if (hasAudio) {
            var totalFrames = d.endFrame - d.startFrame + 1;
            var duration = totalFrames / d.fps;
            // Round to 3 decimal places to avoid floating-point noise
            duration = Math.round(duration * 1000) / 1000;
            audioArgs = " -c:a aac -b:a 320k -t " + duration;
        }
        pi.writeln("OutputFile="    + info.outputFile);
        pi.writeln("OutputArgs="    + info.outputArgs + audioArgs);
        pi.close();

        callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SUBMIT NOTCHLC JOB
    // ══════════════════════════════════════════════════════════════════════════

    function submitNotchLCJob(jobIds, d, batchName, pri) {
        var preset    = getPresetByLabel(initEncodePreset);
        var outputDir = (initEncodeOutputPath != "") ? initEncodeOutputPath : "";
        var info      = buildNotchLCArgs(d, preset, outputDir);
        var tf        = getTempFolder();

        var encJobName = outputBaseName(d.outputPath) + " - " + preset.label;

        // ── JobInfo ───────────────────────────────────────────────────────────
        var si = File(tf + "ae_notch_submit_" + d.rqIndex + ".job");
        si.open("w");
        si.writeln("Plugin=CommandLine");
        si.writeln("Name="            + encJobName);
        si.writeln("BatchName="       + batchName);
        si.writeln("Comment="         + initComment);
        si.writeln("Group=none");
        si.writeln("Pool="            + NOTCH_POOL);
        si.writeln("Priority="        + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("JobDependencies=" + jobIds);
        si.writeln("OnJobComplete="   + initOnJobComplete);
        si.writeln(initIsBlacklist ? "Blacklist=" + initMachineList : "Whitelist=" + initMachineList);
        // OutputDirectory0/OutputFilename0 for Explore Output in Deadline Monitor
        var outFwd       = info.outputFile.replace(/\\/g, "/");
        var lastSlashEnc = outFwd.lastIndexOf("/");
        var encOutDir    = lastSlashEnc >= 0 ? outFwd.substring(0, lastSlashEnc)  : outFwd;
        var encOutFile   = lastSlashEnc >= 0 ? outFwd.substring(lastSlashEnc + 1) : outFwd;
        si.writeln("OutputDirectory0=" + encOutDir);
        si.writeln("OutputFilename0="  + encOutFile);
        si.close();

        // ── PluginInfo ────────────────────────────────────────────────────────
        // CommandLine plugin keys: Executable, Arguments, StartupDirectory,
        // Shell, ShellExecute. No path mapping — Windows-only, literal paths.
        var pi = File(tf + "ae_notch_plugin_" + d.rqIndex + ".job");
        pi.open("w");
        pi.writeln("Executable="       + NOTCHLC_EXE);
        pi.writeln("Arguments="        + info.args);
        pi.writeln("StartupDirectory=");
        pi.writeln("Shell=default");
        pi.writeln("ShellExecute=False");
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
        var pname = replaceAll(app.project.file.name, "%20", " ").replace(/\.aepx?$/i, "");
        var jobPrefix = trim(jobNameEdit.text) || pname;
        var now   = new Date();
        var stamp = now.getFullYear() + "-"
            + ("0" + (now.getMonth() + 1)).slice(-2) + "-"
            + ("0" + now.getDate()).slice(-2) + " "
            + ("0" + now.getHours()).slice(-2) + ":"
            + ("0" + now.getMinutes()).slice(-2);
        var sharedBatch = jobPrefix + " (" + stamp + ")";
        var encodeBatch = jobPrefix + " - Encoding (" + stamp + ")";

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

            var jn = d.compName;
            if (d.isMmr)
                jn += " (Multi-Machine) " + d.startFrame + "-" + d.endFrame + " frames";
            else
                jn += " (Movie) " + d.startFrame + "-" + d.endFrame + " frames";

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
        var encPreset = getPresetByLabel(initEncodePreset);
        for (var outPath in encodeMap) {
            var entry     = encodeMap[outPath];
            var allJobIds = entry.jobIds.join(",");
            try {
                if (encPreset.engine == "notchlc") {
                    submitNotchLCJob(allJobIds, entry.d, initEncodeSeparateBatch ? encodeBatch : sharedBatch, pri);
                } else {
                    submitEncodeJob(allJobIds, entry.d, initEncodeSeparateBatch ? encodeBatch : sharedBatch, pri);
                }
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




    // ── Finalize ──────────────────────────────────────────────────────────────

    panel.layout.layout(true);
    panel.layout.resize();
    panel.onResizing = panel.onResize = function() { this.layout.resize(); };

    if (panel instanceof Window) {
        panel.minimumSize = [500, panel.preferredSize.height];
        panel.center();
        panel.show();
    }

    return panel;

}(this));
