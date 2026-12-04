// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
//
// Post-render encoding: optional dependent job per render item.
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
// v1.6   — Fixed machine list allow/deny: browse button now syncs initMachineList
//           (ScriptUI onChange doesn't fire on programmatic .text assignment).
//           Submit re-reads machine list and deny-list flag from live UI controls.
//           Deadline job info keys updated from Blacklist/Whitelist to Denylist/Allowlist.
// v1.7   — Added "Fail on missing fonts" checkbox in Settings > Error Handling.
//           Writes FailOnMissingFonts=true to PluginInfo; AfterEffects.py checks it
//           in HandleStdoutWarning and fails the worker immediately.
//           AE render jobs write ExtraInfo0 with a deduplicated list of font families
//           and styles used in the project (AE 24.0+). Visible in Deadline Monitor
//           job properties as "Fonts Used: Family Style, Family Style, ...".
// v1.8   — Batch submission: replaced per-job deadlinecommand process spawns with
//           Deadline's -SubmitMultipleJobs mode. All render jobs submit in one call,
//           all encode jobs in a second call. Eliminates the ~1.5s-per-job overhead.
//           Removed -GetSlaveNamesInPool pool query (another process spawn); task
//           count now falls back to DEFAULT_TASK_COUNT when no limit/allowlist is set.
// v1.96   — List all 3rd part effects in project. "Add Suffix" added to post-render
// v1.96   — List all 3rd part effects in project. "Add Suffix" added to post-render.
// v1.97   — FFmpeg Post-Renders sent to ffmpeg pool, not ae. Fixed error with date template tokens in folder creation.
//v1.98 - Added HAP encoders
//v1.99 - Post-render Resolution dropdown (Full/Half/Third/Quarter) for proxies/previews. "Add audio" rename.
//v1.99.04 - Add MFR capability
//v1.99.05 - Settings > 3rd Party Effects: "Scan on submission" + "Scan project" check which AE-pool workers have
//           the queued items' 3rd-party effects (AEPluginInventory manifests); can set them as the machine list.
//           Machine list now applies to AE render jobs only; post-render (FFmpeg/NotchLC) jobs ignore it.
//           MFR panel hidden (SHOW_MFR_PANEL); render jobs always submit MFR ON at 90% CPU.
//v1.99.06 - Version number shown bottom-right of the Settings tab, left of the "?" button.
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {
    // If launched via bootstrap loader, pick up the panel context
    if (!(thisObj instanceof Panel)) {
        try {
            if ($.global.__deadlineSubmitterPanel instanceof Panel) {
                thisObj = $.global.__deadlineSubmitterPanel;
            }
        } catch(e) { /* solo launch — no panel context, proceed as Window */ }
    }

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME    = "AE Deadline Submitter";
// v1.4 — FFmpeg encode jobs write ExtraInfo0=startFrame-endFrame for progress bar support.
//         ProRes presets append -metadata:s:v encoder="Apple ProRes <variant>" so codec
//         name reads correctly in After Effects and other tools.
    var SCRIPT_VERSION = "v1.99.06";
    var INI_FILE       = "";
    var tempFolder     = "";
    var maximumPriority = 100;
    var isConnected    = false;
    var reloadBusy     = false;  // double-click guard for submit

    var poolList = [];
    var DEFAULT_TASK_COUNT = 10;  // fallback when pool query fails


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

    // Resolves AE File Name Template tokens in the DIRECTORY portion only.
    // aerender templates the filename portion of -output correctly but treats
    // the directory as a literal path, so folder tokens (e.g. [dateMonth]) must
    // be resolved at submit time or Deadline creates a literal "[dateMonth]..."
    // folder. The filename is returned untouched so frame-padding tokens and
    // aerender's own filename templating are unaffected. `now` is passed in so
    // every path in a submission resolves against a single timestamp.
    function resolveDirTokens(fullPath, compName, now) {
        var lastSlash = Math.max(fullPath.lastIndexOf("\\"), fullPath.lastIndexOf("/"));
        if (lastSlash < 0) return fullPath;              // no directory to resolve

        var dir  = fullPath.substring(0, lastSlash);
        var file = fullPath.substring(lastSlash);        // keeps separator + filename tokens intact

        function pad2(n) { return (n < 10 ? "0" : "") + n; }

        var projName = "";
        if (app.project.file)
            projName = decodeURI(app.project.file.name).replace(/\.[^.]+$/, "");

        // Folder tokens only. Note: literal text like the "26" in "[dateMonth][dateDay]26"
        // is not a token and is left as-is. Add more tokens here if used in folder paths.
        var map = {
            "[dateYear]":    String(now.getFullYear()),
            "[dateMonth]":   pad2(now.getMonth() + 1),
            "[dateDay]":     pad2(now.getDate()),
            "[projectName]": projName,
            "[compName]":    compName
        };

        for (var token in map)
            dir = dir.split(token).join(map[token]);     // global, ExtendScript-safe replace

        return dir + file;
    }

    function parseJobId(result) {
        var lines = result.replace(/\r/g, "").split("\n");
        for (var k = 0; k < lines.length; k++) {
            var idx = lines[k].indexOf("JobID=");
            if (idx >= 0) return trim(lines[k].substring(idx + 6));
        }
        return "";
    }

    // Parses all JobIDs from a -SubmitMultipleJobs result blob.
    // Returns an array of ID strings in submission order.
    function parseAllJobIds(result) {
        var ids   = [];
        var lines = result.replace(/\r/g, "").split("\n");
        for (var k = 0; k < lines.length; k++) {
            var idx = lines[k].indexOf("JobID=");
            if (idx >= 0) ids.push(trim(lines[k].substring(idx + 6)));
        }
        return ids;
    }

    // Counts "Result=Success" occurrences in a batch submission result.
    function countSuccesses(result) {
        var count = 0;
        var pos   = 0;
        while (true) {
            pos = result.indexOf("Result=Success", pos);
            if (pos < 0) break;
            count++;
            pos += 14;
        }
        return count;
    }

    // Writes a -SubmitMultipleJobs args file referencing the given job file pairs.
    // pairs: array of { jobInfo: File, pluginInfo: File }
    // Returns the args File object.
    function writeBatchArgsFile(tf, pairs, tag) {
        var af = File(tf + "ae_batch_" + tag + ".txt");
        af.open("w");
        af.writeln("-SubmitMultipleJobs");
        for (var i = 0; i < pairs.length; i++) {
            af.writeln("-job");
            af.writeln(pairs[i].jobInfo.fsName);
            af.writeln(pairs[i].pluginInfo.fsName);
        }
        af.close();
        return af;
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

    // First folder below the share root: J:\_proj\..., /Volumes/J/_proj/..., \\server\J\_proj\...
    function getProjectDept(fsName) {
        var p = String(fsName).replace(/\\/g, "/");
        if (/^[A-Za-z]:\//.test(p))          p = p.substring(3);
        else if (p.indexOf("//") === 0)      p = p.replace(/^\/\/[^\/]+\/[^\/]+\/?/, "");
        else if (/^\/Volumes\//i.test(p))    p = p.replace(/^\/Volumes\/[^\/]+\/?/i, "");
        var parts = p.split("/");
        return (parts.length > 1) ? parts[0] : "";  // empty if the .aep sits at the share root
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
        setIniSetting("EncodeSlotCount", encodeSlots.length + "");
        for (var s = 0; s < encodeSlots.length; s++) {
            var sl = encodeSlots[s];
            var p  = "Encode_" + s + "_";
            setIniSetting(p + "Enabled",       toBooleanString(sl.enabled));
            setIniSetting(p + "Preset",        sl.preset);
            setIniSetting(p + "ScaleDiv",      sl.scaleDiv + "");
            setIniSetting(p + "OutputPath",    sl.outputPath);
            setIniSetting(p + "CreateFolder",  sl.createFolder);
            setIniSetting(p + "CustomSuffix",  sl.customSuffix);
            setIniSetting(p + "Audio",         toBooleanString(sl.audio));
        }
    }


    // ── Load settings from INI ────────────────────────────────────────────────

    var initPriority        = clampValue(parseInt(getIniSetting("Priority",     "50")),  0,   100);
    var initComment         = getIniSetting("Comment", "");
    var jobDept             = "";   // project folder at NAS root, set in submitMain(); written as Department
    var initMachineList     = getIniSetting("MachineList",     "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initSubmitSuspended = parseBool(getIniSetting("SubmitSuspended", "false"));
    var initFailFootage = parseBool(getIniSetting("FailOnMissingFootage", "true"));
    var initFailEffects = parseBool(getIniSetting("FailOnMissingEffects", "true"));
    var initFailFonts   = parseBool(getIniSetting("FailOnMissingFonts",   "true"));
    var initScanPlugins = parseBool(getIniSetting("ScanPluginsOnSubmit",  "true"));
    var initWorkerLimit     = clampValue(parseInt(getIniSetting("WorkerLimit",    "0")), 0, 999);
    var initMfrEnabled      = parseBool(getIniSetting("MFREnabled", "true"));
    var initMfrCpu          = clampValue(parseInt(getIniSetting("MFRMaxCPU", "100")), 1, 100);
    // MFR panel hidden: fixed values, INI ignored. Set SHOW_MFR_PANEL = true to bring the panel back.
    // Artists can still change MFR per job in Deadline Monitor (the keys are always written).
    var SHOW_MFR_PANEL      = false;
    if (!SHOW_MFR_PANEL) { initMfrEnabled = true; initMfrCpu = 90; }

    // OnJobComplete hardcoded; SeqMode always Multi Machine (use Machine Limit to constrain)
    var initOnJobComplete   = "Nothing";
    var initSeqMode         = "Multi Machine";

    // ── Encode slots ──────────────────────────────────────────────────────────
    // Each slot is an independent encode config. Replaces the old flat initEncode* scalars.

    var MAX_ENCODE_SLOTS = 5;

    function makeDefaultSlot() {
        return {
            enabled:       false,
            preset:        "ProRes422HQ",
            scaleDiv:      1,            // 1=Full, 2=Half, 3=Third, 4=Quarter
            outputPath:    "",
            createFolder:  "",
            customSuffix:  "",
            audio:         true
        };
    }

    function cloneSlot(src) {
        return {
            enabled:       src.enabled,
            preset:        src.preset,
            scaleDiv:      src.scaleDiv,
            outputPath:    src.outputPath,
            createFolder:  src.createFolder,
            customSuffix:  src.customSuffix,
            audio:         src.audio
        };
    }

    function loadEncodeSlots() {
        var count = parseInt(getIniSetting("EncodeSlotCount", "0"));
        if (count > 0) {
            // New indexed-key format
            var slots = [];
            for (var s = 0; s < count && s < MAX_ENCODE_SLOTS; s++) {
                var p = "Encode_" + s + "_";
                slots.push({
                    enabled:       parseBool(getIniSetting(p + "Enabled",       "false")),
                    preset:        getIniSetting(p + "Preset",                  "ProRes422HQ"),
                    scaleDiv:      clampDiv(getIniSetting(p + "ScaleDiv",       "1")),
                    outputPath:    getIniSetting(p + "OutputPath",              ""),
                    createFolder:  getIniSetting(p + "CreateFolder",            ""),
                    customSuffix:  getIniSetting(p + "CustomSuffix",  ""),
                    audio:         parseBool(getIniSetting(p + "Audio",         "true"))
                });
            }
            return slots;
        }
        // Backward compat: migrate old flat keys into slot 0
        var legacy = getIniSetting("EncodeEnabled", "");
        if (legacy != "") {
            return [{
                enabled:       parseBool(getIniSetting("EncodeEnabled",       "false")),
                preset:        getIniSetting("EncodePreset",                  "ProRes422HQ"),
                scaleDiv:      parseBool(getIniSetting("EncodeHalf", "false")) ? 2 : 1,
                outputPath:    getIniSetting("EncodeOutputPath",              ""),
                createFolder:  "",
                customSuffix:  "",
                audio:         parseBool(getIniSetting("EncodeAudio",         "true"))
            }];
        }
        // Fresh install: one default slot
        return [makeDefaultSlot()];
    }

    var encodeSlots = loadEncodeSlots();

    // Pool is hardcoded
    var POOL = "ae";
    var FFMPEG_POOL = "ffmpeg";
    var NOTCH_POOL = "notch";  // NotchLC encode jobs target the notch pool (Windows + GPU + Notch license)

    // NotchLC exe — Windows-only, hardcoded install path
    var NOTCHLC_EXE = "C:\\Program Files\\BitFoundry\\Notch\\NotchLCProcessor.exe";

    poolList = [POOL];


    // ── Encode preset definitions ─────────────────────────────────────────────

    var ENCODE_PRESETS = [
        {
            label:     "H264",
            engine:    "ffmpeg",
            ext:       "mp4",
            codecArgs: "-c:v libx264 -preset medium -crf 25 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +faststart",
            suffix:    "_H264"
        },
        {
            label:     "ProRes422 Proxy",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 0 -pix_fmt yuv422p10le -vendor apl0 -q:v 9 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            metadata:  "Apple ProRes 422 Proxy",
            suffix:    "_ProRes422Proxy"
        },
        {
            label:     "ProRes422HQ",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le -vendor apl0 -q:v 7 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            metadata:  "Apple ProRes 422 HQ",
            suffix:    "_ProRes422HQ"
        },
        {
            label:     "ProRes4444",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 -q:v 6 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            metadata:  "Apple ProRes 4444",
            suffix:    "_ProRes4444"
        },
        {
            label:     "ProRes4444 XQ",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v prores_ks -profile:v 5 -pix_fmt yuva444p10le -vendor apl0 -q:v 6 -alpha_bits 16 -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709",
            metadata:  "Apple ProRes 4444 XQ",
            suffix:    "_ProRes4444XQ"
        },
        {
            label:     "NotchLC",
            engine:    "notchlc",
            ext:       "mov",
            quality:   700,
            suffix:    "_Notch"
        },
        {
            label:     "HAP-Q",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v hap -format hap_q -pix_fmt rgba",
            suffix:    "_HAPQ"
        },
        {
            label:     "HAP Alpha",
            engine:    "ffmpeg",
            ext:       "mov",
            codecArgs: "-c:v hap -format hap_alpha -pix_fmt rgba",
            suffix:    "_HAPAlpha"
        }
    ];

    function getPresetByLabel(label) {
        for (var i = 0; i < ENCODE_PRESETS.length; i++)
            if (ENCODE_PRESETS[i].label == label) return ENCODE_PRESETS[i];
        return ENCODE_PRESETS[2];  // fallback: ProRes422HQ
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

    // ── Resolution helpers (proxy/preview downscale) ──────────────────────────
    // scaleDiv: 1=Full, 2=Half, 3=Third, 4=Quarter. Fractions are relative to source.
    function clampDiv(n) { n = parseInt(n, 10); return (n >= 2 && n <= 4) ? n : 1; }

    function resLabel(scaleDiv) {
        scaleDiv = clampDiv(scaleDiv);
        if (scaleDiv == 2) return "Half";
        if (scaleDiv == 3) return "Third";
        if (scaleDiv == 4) return "Quarter";
        return "Full";
    }

    // Map a Resolution dropdown label to its divisor. Read .selection.text, never .index
    // (ScriptUI ListItem.index is unreliable here; the displayed text is authoritative).
    function resDivFromLabel(t) {
        if (t == "Half")    return 2;
        if (t == "Third")   return 3;
        if (t == "Quarter") return 4;
        return 1;
    }

    // Returns an FFmpeg "-vf scale=... " fragment (trailing space) or "" for full res.
    // trunc(iw/N/2)*2 forces even dimensions so yuv420p (H.264) / yuv422p (ProRes) accept them.
    // No spaces inside the filter -> survives as a single argv token through the FFmpeg plugin.
    function encodeScaleVf(scaleDiv) {
        scaleDiv = clampDiv(scaleDiv);
        if (scaleDiv <= 1) return "";
        return "-vf scale=trunc(iw/" + scaleDiv + "/2)*2:trunc(ih/" + scaleDiv + "/2)*2 ";
    }

    function buildFfmpegPluginInfo(d, preset, scaleDiv, outputDir, customSuffix, createFolder) {
        var cleanPath = stripTrailingFrameNumber(d.outputPath);
        var cleanFwd  = cleanPath.replace(/\\/g, "/");

        // InputFile0: convert _[####] -> _%04d (ffmpeg sequence pattern)
        var inputFile = bracketsToDeadlinePadding(cleanFwd);

        // Output filename: strip _[####] block entirely, swap extension
        var lastSlash  = cleanFwd.lastIndexOf("/");
        var fname      = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;
        var bracketIdx = fname.indexOf("_[#");
        if (bracketIdx < 0) bracketIdx = fname.indexOf(".[#");
        var baseName;
        if (bracketIdx >= 0) {
            baseName = fname.substring(0, bracketIdx);
        } else {
            // Movie file: strip original extension to avoid .mov.mp4
            var dotIdx = fname.lastIndexOf(".");
            baseName = dotIdx > 0 ? fname.substring(0, dotIdx) : fname;
        }

        // Append codec suffix to prevent overwrites between encode slots
        if (customSuffix) baseName += customSuffix;

        var seqFolder  = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";
        var defaultDir = (function() {
            var up = seqFolder.lastIndexOf("/");
            return up >= 0 ? seqFolder.substring(0, up) : seqFolder;
        }());
        var outDirFwd = (outputDir != "" ? outputDir : defaultDir).replace(/\\/g, "/");
        if (outDirFwd.charAt(outDirFwd.length - 1) == "/")
            outDirFwd = outDirFwd.substring(0, outDirFwd.length - 1);
        if (createFolder) outDirFwd += "/" + createFolder;   // Create Folder subfolder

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
        var fps      = canonicalizeFps(d.fps);

        // Append encoder metadata tag so AE and other tools read the correct codec name.
        // Only ProRes presets carry a metadata field; H.264 does not.
        var metaArg = preset.metadata ? " -metadata:s:v encoder=\"" + preset.metadata + "\"" : "";

        return {
            inputFile:  inputFile,
            inputArgs:  "-framerate " + fps + " -start_number " + d.startFrame,
            outputFile: outputFile,
            outputArgs: "-r " + fps + " " + encodeScaleVf(scaleDiv) + preset.codecArgs + metaArg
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

    // Builds the NotchLC output path: strip bracket block, swap extension,
    // apply custom output dir and codec suffix if set.
    function buildNotchLCOutputPath(d, preset, outputDir, customSuffix, createFolder) {
        var cleanPath = stripTrailingFrameNumber(d.outputPath);
        var cleanFwd  = cleanPath.replace(/\\/g, "/");

        var lastSlash  = cleanFwd.lastIndexOf("/");
        var fname      = lastSlash >= 0 ? cleanFwd.substring(lastSlash + 1) : cleanFwd;

        var baseName;
        var bracketIdx = fname.indexOf("_[#");
        if (bracketIdx < 0) bracketIdx = fname.indexOf(".[#");
        if (bracketIdx >= 0) {
            baseName = fname.substring(0, bracketIdx);
        } else {
            var dotIdx = fname.lastIndexOf(".");
            baseName = dotIdx > 0 ? fname.substring(0, dotIdx) : fname;
        }

        // Append codec suffix to prevent overwrites between encode slots
        if (customSuffix) baseName += customSuffix;

        var seqFolder  = lastSlash >= 0 ? cleanFwd.substring(0, lastSlash) : ".";
        var defaultDir = (function() {
            var up = seqFolder.lastIndexOf("/");
            return up >= 0 ? seqFolder.substring(0, up) : seqFolder;
        }());
        var outDirFwd = (outputDir != "" ? outputDir : defaultDir).replace(/\\/g, "/");
        if (outDirFwd.charAt(outDirFwd.length - 1) == "/")
            outDirFwd = outDirFwd.substring(0, outDirFwd.length - 1);
        if (createFolder) outDirFwd += "/" + createFolder;   // Create Folder subfolder

        return outDirFwd + "/" + baseName + "." + preset.ext;
    }

    // Builds the NotchLCProcessor.exe arguments string.
    // Sequences: -fps N [-colourspace rec709 -metacolorprofile rec709] -quality Q -alpha [-resize W H] -benchmark -is "first.exr" S E "out.mov"
    // Movies:    -fps N [-colourspace rec709 -metacolorprofile rec709] -quality Q -alpha [-resize W H] -benchmark "in.mov" "out.mov"
    // FPS is always inherited from the comp via d.fps — never hardcoded.
    // halfRes uses NotchLC's native -resize flag (requires comp dimensions from d).
    // Audio: NotchLC has no audio muxing — audio slot setting is silently ignored.
    function buildNotchLCArgs(d, preset, outputDir, customSuffix, scaleDiv, createFolder) {
        var cleanPath = stripTrailingFrameNumber(d.outputPath);
        var cleanFwd  = cleanPath.replace(/\\/g, "/");
        var fps       = fpsToDecimal(canonicalizeFps(d.fps));
        var outFile   = buildNotchLCOutputPath(d, preset, outputDir, customSuffix, createFolder);

        // Always -alpha: harmless on opaque sources, automatically captures RGBA.
        //
        // EXR colour: AE exports EXRs as display-referred (Rec.709 gamma). Without
        // colour flags, NotchLC's EXR decoder assumes linear and darkens the output.
        // -colourspace rec709 sets input interpretation; -metacolorprofile rec709
        // tags the output container. Only applied for EXR sources.
        var srcExt    = cleanFwd.substring(cleanFwd.lastIndexOf(".") + 1).toLowerCase();
        var colorArgs = (srcExt == "exr") ? " -metacolorprofile rec709" : "";

        // Downscale (proxy/preview): NotchLC's native -resize with divided comp dims.
        // d.compWidth / d.compHeight are set by collectQueueItems(). Dimensions forced even.
        scaleDiv = clampDiv(scaleDiv);
        var resizeArgs = "";
        if (scaleDiv > 1 && d.compWidth > 0 && d.compHeight > 0) {
            var rw = Math.round(d.compWidth  / scaleDiv);
            var rh = Math.round(d.compHeight / scaleDiv);
            if (rw % 2) rw -= 1;
            if (rh % 2) rh -= 1;
            resizeArgs = " -resize " + rw + " " + rh;
        }

        var args = "";
        if (!d.isMovie) {
            var firstFrame = buildFirstFramePath(cleanFwd, d.startFrame);
            args = "-fps " + fps
                 + colorArgs
                 + " -quality " + preset.quality
                 + " -alpha"
                 + resizeArgs
                 + " -benchmark"
                 + " -is \"" + firstFrame + "\" " + d.startFrame + " " + d.endFrame
                 + " \"" + outFile + "\"";
        } else {
            args = "-fps " + fps
                 + colorArgs
                 + " -quality " + preset.quality
                 + " -alpha"
                 + resizeArgs
                 + " -benchmark"
                 + " \"" + cleanFwd + "\""
                 + " \"" + outFile + "\"";
        }
        return { args: args, outputFile: outFile };
    }


    // ── Auto-detect MMR task count ────────────────────────────────────────────

    // Returns the number of machines available for MMR tasks.
    // If a machine limit is set, uses it directly.
    // If an allowlist is active, uses the allowlist count.
    // Otherwise falls back to DEFAULT_TASK_COUNT (no pool query).
    function detectTaskCount() {
        if (initWorkerLimit > 0) return initWorkerLimit;

        // Allowlist active: non-empty machine list with deny-list mode OFF
        if (initMachineList != "" && !initIsBlacklist) {
            var machines = initMachineList.split(",");
            var count = 0;
            for (var i = 0; i < machines.length; i++) {
                if (trim(machines[i]) != "") count++;
            }
            if (count > 0) return count;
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
    // Returns "" if no audio layer is found or audioEnabled is false.
    function findCompAudioSource(comp, audioEnabled) {
        if (!audioEnabled) return "";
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

            // Cap MMR task count to total frames — never more tasks than frames
            var totalFrames   = ef - sf + 1;
            var itemTaskCount = isMovie ? 1 : (initSeqMode == "Multi Machine" ? Math.min(taskCount, totalFrames) : 1);

            items.push({
                rqIndex:          i,
                compName:         rq.comp.name,
                fps:              rq.comp.frameRate,
                compWidth:        rq.comp.width,
                compHeight:       rq.comp.height,
                startFrame:       sf,
                endFrame:         ef,
                outputPath:       outputPath,
                outputFilename:   outputFilename,
                numOutputModules: rq.numOutputModules,
                isMovie:          isMovie,
                isMmr:            !isMovie && (initSeqMode == "Multi Machine"),
                taskCount:        itemTaskCount
            });
        }
        return items;
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  3RD-PARTY EFFECTS CHECK (from AE_Plugin_Check v2.0)
    // ══════════════════════════════════════════════════════════════════════════
    // Reads the per-worker manifests published by the AEPluginInventory event plugin
    // (<repo>/custom/AEPluginInventory/manifests/<Worker>.json; only AE-pool workers publish them).
    // Text-searches each manifest for the queued items' effect match names, scoped to
    // "AE <this AE version>" + MediaCore. No Deadline calls.

    var MANIFEST_DIR_WIN = "\\\\10.20.1.5\\DeadlineRepository\\custom\\AEPluginInventory\\manifests";
    var MANIFEST_DIR_MAC = "/Volumes/DeadlineRepository/custom/AEPluginInventory/manifests";   // check mount name
    var SKIP_PREFIX = "ADBE ";    // Adobe built-ins; never in the manifests
    var PC_TITLE    = "AE Plugin Check";

    var isMac = (system.osName == "MacOS");

    // "2026" from the running AE's install folder (handles e.g. "2026 (Beta)"); falls back to app.version
    function aeVersionLabel() {
        var m = String(Folder.appPackage.fsName).match(/Adobe After Effects ([^\\\/]+?)(\.app)?(?=[\\\/]|$)/);
        if (m) return m[1];
        return String(2000 + parseInt(app.version, 10));
    }

    function readText(file) {
        file.encoding = "UTF-8";
        if (!file.open("r")) return null;
        var text = file.read();
        file.close();
        return text;
    }

    // Same escaping as Python json.dumps (ensure_ascii), so the needle matches the file text
    function jsonEscape(s) {
        var out = "";
        for (var i = 0; i < s.length; i++) {
            var c = s.charAt(i), code = s.charCodeAt(i);
            if (c == "\\" || c == "\"") out += "\\" + c;
            else if (code > 126) out += "\\u" + ("000" + code.toString(16)).slice(-4);
            else out += c;
        }
        return out;
    }

    function scanComp(comp, result, visited, names) {
        if (visited[comp.id]) return;
        visited[comp.id] = true;
        for (var i = 1; i <= comp.numLayers; i++) {
            var layer = comp.layer(i);
            var src = null;
            try { src = layer.source; } catch (e) {}   // cameras / lights have no source
            if (src instanceof CompItem) scanComp(src, result, visited, names);

            var parade = layer.property("ADBE Effect Parade");
            if (!parade) continue;
            for (var j = 1; j <= parade.numProperties; j++) {
                var eff = parade.property(j);
                var mn = eff.matchName;
                if (mn.indexOf(SKIP_PREFIX) == 0 || result.found.hasOwnProperty(mn)) continue;
                result.found[mn] = names[mn] || eff.name;
                result.order.push(mn);
            }
        }
    }

    function collectEffects() {
        var names = {};
        var fx = app.effects;   // AE re-enumerates every installed effect on each app.effects access: read once
        for (var k = 0; k < fx.length; k++) names[fx[k].matchName] = fx[k].displayName;

        var rq = app.project.renderQueue;
        var result = { queued: 0, found: {}, order: [] };
        var visited = {};
        for (var i = 1; i <= rq.numItems; i++) {
            var item = rq.item(i);
            if (item.status !== RQItemStatus.QUEUED) continue;
            result.queued++;
            scanComp(item.comp, result, visited, names);
        }
        return result;
    }

    // Group of the plugins[] entry containing pos. json.dumps(indent=1) puts every entry on its own
    // "  {" ... "  }" lines with "group" at 3 spaces, whatever the key order (Python 2 Mac workers).
    function groupAt(text, pos) {
        var start = text.lastIndexOf("\n  {", pos);
        var end = text.indexOf("\n  }", pos);
        if (start < 0 || end < 0) return "";
        var m = text.substring(start, end).match(/\n   "group": "([^"]*)"/);
        return m ? m[1] : "";
    }

    function hasAEVersion(text, ver) {
        var m = text.match(/"ae_versions": \[([^\]]*)\]/);
        return !!m && m[1].indexOf("\"" + jsonEscape(ver) + "\"") >= 0;
    }

    // -> { state: "ok" | "noae" | "nodata", set: {match: true} } ; all: needles found in any group
    function workerInventory(text, scope, needles, all) {
        if (text === null) return { state: "nodata", set: {} };
        var set = {};
        for (var n = 0; n < needles.length; n++) {
            var mn = needles[n], key = "\"match\": \"" + jsonEscape(mn) + "\"";
            var pos = text.indexOf(key);
            while (pos >= 0) {
                all[mn] = true;
                var g = groupAt(text, pos);
                if (g == scope || g == "MediaCore") { set[mn] = true; break; }
                pos = text.indexOf(key, pos + key.length);
            }
        }
        return { state: hasAEVersion(text, scope.substring(3)) ? "ok" : "noae", set: set };
    }

    function analyze() {
        var effects = collectEffects();
        if (effects.queued == 0) throw new Error("No queued items in the render queue.");

        var dir = new Folder(isMac ? MANIFEST_DIR_MAC : MANIFEST_DIR_WIN);
        if (!dir.exists) throw new Error("Manifest folder not found: " + dir.fsName);
        var files = dir.getFiles("*.json");
        if (files.length == 0) throw new Error("No manifests in " + dir.fsName);
        files.sort(function(a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });

        var ver = aeVersionLabel(), scope = "AE " + ver;
        var all = {}, inv = [], workers = [];
        for (var i = 0; i < files.length; i++) {
            if (!(files[i] instanceof File) || files[i].name.indexOf("._") == 0) continue;   // macOS AppleDouble
            workers.push(decodeURI(files[i].name).replace(/\.json$/i, ""));   // file name = worker name
            inv.push(workerInventory(readText(files[i]), scope, effects.order, all));
        }

        // Effects in no manifest at all are not inventoried (Adobe-bundled) and don't count against workers
        var tracked = [], untracked = [];
        for (var e = 0; e < effects.order.length; e++)
            (all[effects.order[e]] ? tracked : untracked).push(effects.order[e]);

        var rows = [];
        for (var w = 0; w < workers.length; w++) {
            var missing = [];
            if (inv[w].state == "ok")
                for (var t = 0; t < tracked.length; t++)
                    if (!inv[w].set[tracked[t]]) missing.push(effects.found[tracked[t]]);
            rows.push({ name: workers[w], state: inv[w].state, missing: missing, set: inv[w].set });
        }

        return { ver: ver, effects: effects, tracked: tracked, untracked: untracked, workers: rows, inv: inv };
    }

    function workerRank(r) {
        if (r.state == "nodata") return 100000;
        if (r.state == "noae") return 50000;
        return r.missing.length;
    }

    function sortedNames(names) {
        var out = names.slice(0);
        out.sort(function(a, b) {
            var x = a.toLowerCase(), y = b.toLowerCase();
            return x < y ? -1 : (x > y ? 1 : 0);
        });
        return out;
    }

    function buildReport(res) {
        var rows = res.workers.slice(0);
        rows.sort(function(a, b) {
            var d = workerRank(a) - workerRank(b);
            return d != 0 ? d : (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0));
        });

        var effects = [];
        for (var e = 0; e < res.tracked.length; e++) effects.push(res.effects.found[res.tracked[e]]);

        var safe = [], bad = [], missing = [];
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            if (r.state == "ok" && r.missing.length == 0) { safe.push(r.name); continue; }
            bad.push(r.name);
            missing.push({ name: r.name, detail: r.state == "nodata" ? "No inventory"
                : r.state == "noae" ? "No AE " + res.ver
                : sortedNames(r.missing).join(", ") });
        }
        return { effects: sortedNames(effects), safe: safe, bad: bad, missing: missing };
    }

    // Breaks a ", "-separated string into lines of at most PC_WRAP characters (ScriptUI statictext doesn't wrap)
    var PC_WRAP = 80;
    function wrapList(line) {
        var parts = line.split(", "), out = [], cur = "";
        for (var i = 0; i < parts.length; i++) {
            var piece = parts[i] + (i < parts.length - 1 ? "," : "");
            if (cur != "" && (cur + " " + piece).length > PC_WRAP) { out.push(cur); cur = piece; }
            else cur = (cur == "" ? piece : cur + " " + piece);
        }
        out.push(cur);
        return out;
    }

    var PC_GREEN = [0.2, 0.8, 0.4];
    var PC_RED   = [1.0, 0.3, 0.3];
    var PC_DIM   = [0.9, 0.5, 0.5];

    // Report dialog: bold colored section headers, indented lists, custom buttons (left to right).
    // Returns the clicked label, "" if closed.
    function pluginDialog(report, question, buttons) {
        var dlg = new Window("dialog", PC_TITLE);
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.margins       = 16;
        dlg.spacing       = 14;

        function tint(st, rgb) {
            st.graphics.foregroundColor = st.graphics.newPen(st.graphics.PenType.SOLID_COLOR, rgb, 1);
        }
        function section(title, rgb) {
            var g = dlg.add("group");
            g.orientation   = "column";
            g.alignChildren = ["left", "top"];
            g.spacing       = 4;
            var st = g.add("statictext", undefined, title);
            st.graphics.font = ScriptUI.newFont(st.graphics.font.name, "BOLD", st.graphics.font.size);
            if (rgb) tint(st, rgb);
            var list = g.add("group");
            list.orientation   = "column";
            list.alignChildren = ["left", "top"];
            list.margins       = [14, 0, 0, 0];   // indent under the header
            list.spacing       = 2;
            return list;
        }
        function plural(n) { return n + " machine" + (n == 1 ? "" : "s"); }

        var i, lines;

        // Effects
        var fxList = section("3rd-Party Effects in queued items:");
        lines = wrapList(report.effects.join(", "));
        for (i = 0; i < lines.length; i++) fxList.add("statictext", undefined, lines[i]);

        // Machines with all effects: one per line
        var nSafe = report.safe.length;
        var safeList = section(plural(nSafe) + " with all effects installed" + (nSafe ? ":" : ""),
                               nSafe ? PC_GREEN : PC_RED);
        for (i = 0; i < nSafe; i++) safeList.add("statictext", undefined, report.safe[i]);

        // Machines missing effects: name column + what's missing
        if (report.missing.length) {
            var badList = section(plural(report.missing.length) + " missing effects:", PC_RED);
            var nameSts = [], nameW = 0;
            for (i = 0; i < report.missing.length; i++) {
                var row = badList.add("group");
                row.orientation   = "row";
                row.alignChildren = ["left", "top"];
                row.spacing       = 12;
                var stName = row.add("statictext", undefined, report.missing[i].name);
                nameSts.push(stName);
                nameW = Math.max(nameW, stName.graphics.measureString(stName.text)[0]);
                var detail = row.add("group");
                detail.orientation   = "column";
                detail.alignChildren = ["left", "top"];
                detail.spacing       = 2;
                lines = wrapList(report.missing[i].detail);
                for (var k = 0; k < lines.length; k++) tint(detail.add("statictext", undefined, lines[k]), PC_DIM);
            }
            for (i = 0; i < nameSts.length; i++) nameSts[i].preferredSize.width = nameW + 4;   // aligned column
        }

        // Question
        if (question) {
            var stQ = dlg.add("statictext", undefined, question);
            stQ.graphics.font = ScriptUI.newFont(stQ.graphics.font.name, "BOLD", stQ.graphics.font.size);
        }

        var btnRow = dlg.add("group");
        btnRow.orientation = "row";
        btnRow.alignment   = ["right", "bottom"];
        btnRow.spacing     = 8;

        var choice = "";
        function makeHandler(label) { return function() { choice = label; dlg.close(); }; }
        for (var b = 0; b < buttons.length; b++) {
            var props = (b == 0) ? { name: "ok" } : (buttons[b] == "Cancel" ? { name: "cancel" } : undefined);
            var btn = btnRow.add("button", undefined, buttons[b], props);
            btn.onClick = makeHandler(buttons[b]);
        }

        dlg.center();
        dlg.show();
        return choice;
    }

    // Does the current machine list already keep the job off every bad machine?
    // Allow list: non-empty and only safe machines. Deny list: contains every bad machine.
    function machineListCovers(report) {
        var list = {}, count = 0;
        var parts = etMachList.text.split(",");
        for (var i = 0; i < parts.length; i++) {
            var n = trim(parts[i]).toLowerCase();
            if (n != "" && !list[n]) { list[n] = true; count++; }
        }
        var k;
        if (cbDenyList.value) {
            for (k = 0; k < report.bad.length; k++)
                if (!list[report.bad[k].toLowerCase()]) return false;
            return true;
        }
        if (count == 0) return report.bad.length == 0;   // empty allow list = every AE machine
        var safeSet = {};
        for (k = 0; k < report.safe.length; k++) safeSet[report.safe[k].toLowerCase()] = true;
        for (var name in list)
            if (list.hasOwnProperty(name) && !safeSet[name]) return false;
        return true;
    }

    // Sets the safe machines as the allow list (also clears the deny-list flag)
    function applySafeMachineList(safe) {
        etMachList.text = safe.join(",");
        // ScriptUI doesn't fire onChange on programmatic .text assignment
        initMachineList = etMachList.text;
        setIniSetting("MachineList", initMachineList);
        cbDenyList.value = false;
        initIsBlacklist  = false;
        setIniSetting("IsBlacklist", toBooleanString(initIsBlacklist));
    }

    // isSubmit: true from submitMain (returns false to cancel the submit), false from "Scan project".
    // Throws on error; the submit path catches and fails open.
    function checkPlugins(isSubmit) {
        var res = analyze();
        if (res.tracked.length == 0) {
            if (!isSubmit) alert("No third-party effects in the queued items.", PC_TITLE);
            return true;
        }
        var report = buildReport(res);
        var choice;
        if (report.safe.length == 0) {
            // Nothing to update to
            if (!isSubmit) { pluginDialog(report, "", ["OK"]); return true; }
            return pluginDialog(report, "", ["Submit without Updating", "Cancel"]) == "Submit without Updating";
        }
        if (isSubmit && machineListCovers(report)) return true;
        if (isSubmit) {
            choice = pluginDialog(report, "Update machine list and submit?",
                                  ["Update and Submit", "Submit without Updating", "Cancel"]);
            if (choice == "Update and Submit") applySafeMachineList(report.safe);
            return choice == "Update and Submit" || choice == "Submit without Updating";
        }
        if (pluginDialog(report, "Update machine list?", ["Update Machines", "Cancel"]) == "Update Machines")
            applySafeMachineList(report.safe);
        return true;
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
    submitTab.margins       = [10, 10, 10, 10];


    // ── Job panel ─────────────────────────────────────────────────────────────

    var jobP = submitTab.add("panel", undefined, "");
    jobP.orientation   = "column";
    jobP.alignChildren = ["fill", "top"];
    jobP.margins       = [10, 10, 10, 10];
    jobP.spacing       = 5;

var nameRow = makeRow(jobP);
    var stJobLabel = addLabel(nameRow, "Job Name");
    stJobLabel.helpTip = "Click to refresh from current project name.";
    var projDisplay = (app.project && app.project.file)
        ? replaceAll(app.project.file.name, "%20", " ").replace(/\.aep$/i, "") : "";
    var jobNameEdit = nameRow.add("edittext", undefined, projDisplay);
    jobNameEdit.alignment          = ["fill", "center"];
    jobNameEdit.helpTip   = "Job name  - defaults to the project filename.";

    // Hover highlight + click-to-refresh on the Job Name label
    var _jlDefaultPen = stJobLabel.graphics.newPen(stJobLabel.graphics.PenType.SOLID_COLOR, [0.7, 0.7, 0.7], 1);
    var _jlHoverPen   = stJobLabel.graphics.newPen(stJobLabel.graphics.PenType.SOLID_COLOR, [1.0, 1.0, 1.0], 1);
    stJobLabel.graphics.foregroundColor = _jlDefaultPen;
    stJobLabel.addEventListener("mouseover", function() {
        stJobLabel.graphics.foregroundColor = _jlHoverPen;
    });
    stJobLabel.addEventListener("mouseout", function() {
        stJobLabel.graphics.foregroundColor = _jlDefaultPen;
    });
    stJobLabel.addEventListener("click", function() {
        var pf = app.project.file;
        jobNameEdit.text = pf
            ? replaceAll(pf.name, "%20", " ").replace(/\.aep$/i, "")
            : "Untitled";
    });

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
    encP.alignment     = ["fill", "top"];
    encP.alignChildren = ["fill", "top"];
    encP.margins       = [10, 20, 10, 0];
    encP.spacing       = 5;
    encP.helpTip       = "Encode rendered output to movie files upon completion.";

    // Blue tint to signal clickability; lighter on hover like AE render queue
    var ENC_BLUE       = [0.4, 0.6, 1.0];
    var ENC_BLUE_HOVER = [0.6, 0.78, 1.0];
    var ENC_GREY       = [0.6, 0.6, 0.6];

    function slotSummary(sl) {
        var preset = getPresetByLabel(sl.preset);
        // NotchLC has no audio muxing, so never tag it (Audio) even if the box is checked.
        var audioTag = (sl.audio && preset.engine != "notchlc") ? " (Audio)" : "";
        return sl.preset + " - " + resLabel(sl.scaleDiv) + audioTag;
    }

    // ── Build pooled rows ────────────────────────────────────────────────────
    // Pre-create MAX_ENCODE_SLOTS rows; hide unused ones via .visible = false.
    // Each row: [checkbox] [summary text] [×] [+]

    var encRows = [];  // array of { grp, cb, label, btnRemove, btnAdd }

    for (var _r = 0; _r < MAX_ENCODE_SLOTS; _r++) {
        (function(rowIdx) {
            var g = encP.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.alignment     = ["fill", "top"];
            g.spacing       = 8;

            var cb = g.add("checkbox", undefined, "");
            cb.size    = [20, 20];
            cb.helpTip = "Enable this encode pass.";

            var stLabel = g.add("statictext", undefined, "Off");
            stLabel.alignment = ["fill", "center"];
            stLabel.helpTip   = "Click to configure this encode pass.";

            var btnRemove = g.add("button", undefined, "\u00d7");
            btnRemove.size      = [20, 20];
            btnRemove.alignment = ["right", "center"];
            btnRemove.helpTip   = "Remove this encode pass.";

            var btnAdd = g.add("button", undefined, "+");
            btnAdd.size      = [20, 20];
            btnAdd.alignment = ["right", "center"];
            btnAdd.helpTip   = "Add another encode pass.";

            // Hide rows beyond current slot count at creation time.
            // Both visible and maximumSize must be set — visible alone does not
            // collapse the row's allocated height in ScriptUI's layout engine.
            if (rowIdx >= encodeSlots.length) {
                g.visible = false;
                g.maximumSize = [9999, 0];
            }

            // ── Event wiring (uses closure over rowIdx) ──────────────────────

            function setLabelColor(c) {
                stLabel.graphics.foregroundColor = stLabel.graphics.newPen(
                    stLabel.graphics.PenType.SOLID_COLOR, c, 1
                );
            }
            function tintLabel() {
                var sl = encodeSlots[rowIdx];
                setLabelColor((sl && sl.enabled) ? ENC_BLUE : ENC_GREY);
            }

            stLabel.addEventListener("mouseover", function() {
                var sl = encodeSlots[rowIdx];
                if (sl && sl.enabled) setLabelColor(ENC_BLUE_HOVER);
            });
            stLabel.addEventListener("mouseout", function() {
                tintLabel();
            });

            cb.onClick = function() {
                if (rowIdx < encodeSlots.length) {
                    encodeSlots[rowIdx].enabled = cb.value;
                    stLabel.text = cb.value ? slotSummary(encodeSlots[rowIdx]) : "Off";
                    tintLabel();
                    saveEncodeSettings();
                }
            };

            stLabel.addEventListener("click", function() {
                if (rowIdx < encodeSlots.length) {
                    if (openEncodeSettingsDialog(rowIdx, stLabel.screenBounds) == 1) {
                        refreshEncodeRows();
                    }
                }
            });

            btnAdd.onClick = function() {
                if (encodeSlots.length < MAX_ENCODE_SLOTS) {
                    // Clone the last slot
                    var src = encodeSlots[encodeSlots.length - 1];
                    encodeSlots.push(cloneSlot(src));
                    saveEncodeSettings();
                    refreshEncodeRows();
                }
            };

            btnRemove.onClick = function() {
                if (encodeSlots.length > 1 && rowIdx < encodeSlots.length) {
                    encodeSlots.splice(rowIdx, 1);
                    saveEncodeSettings();
                    refreshEncodeRows();
                }
            };

            encRows.push({
                grp:       g,
                cb:        cb,
                label:     stLabel,
                btnRemove: btnRemove,
                btnAdd:    btnAdd,
                tint:      tintLabel,
                setColor:  setLabelColor
            });
        })(_r);
    }

    // ── Refresh all rows from encodeSlots state ──────────────────────────────
    function refreshEncodeRows() {
        for (var i = 0; i < MAX_ENCODE_SLOTS; i++) {
            var row = encRows[i];
            if (i < encodeSlots.length) {
                var sl = encodeSlots[i];
                row.grp.visible     = true;
                row.grp.maximumSize = [9999, 9999];  // unconstrain height
                row.cb.value        = sl.enabled;
                row.label.text      = sl.enabled ? slotSummary(sl) : "Off";
                row.tint();
                // × always visible; disabled when only 1 slot
                row.btnRemove.visible = true;
                row.btnRemove.enabled = (encodeSlots.length > 1);
                // + visible on the last active row when room for more
                row.btnAdd.visible = (i == encodeSlots.length - 1 && encodeSlots.length < MAX_ENCODE_SLOTS);
            } else {
                row.grp.visible     = false;
                row.grp.maximumSize = [9999, 0];     // collapse height to zero
            }
        }
        // Reflow panel and parent tab so height adjusts
        encP.layout.layout(true);
        submitTab.layout.layout(true);
    }

    refreshEncodeRows();


    // ── Encoding settings dialog ──────────────────────────────────────────────

    function openEncodeSettingsDialog(slotIndex, anchorBounds) {
        var slot = encodeSlots[slotIndex];
        var dlg = new Window("dialog", "Post-Render Settings" + (encodeSlots.length > 1 ? " [" + (slotIndex + 1) + "]" : ""), undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing       = 10;
        dlg.margins       = 16;

        var LBL_W  = 78;    // label column in the settings panel ("Resolution" fits)
        var DD_W   = 150;   // Codec / Resolution / Audio dropdowns
        var OUT_W  = 300;   // Output Location path field
        var HALF_W = 150;   // Create Folder / Add Suffix fields
        var BTN_W  = 70;    // bottom buttons

        // ── Top: settings panel (left) + output area (right) ────────────────────
        var topRow = dlg.add("group");
        topRow.orientation   = "row";
        topRow.alignChildren = ["left", "top"];
        topRow.spacing       = 12;

        // LEFT: Codec / Resolution / Audio as labeled rows in one bordered panel.
        var setPnl = topRow.add("panel", undefined, "");
        setPnl.orientation   = "column";
        setPnl.alignChildren = ["left", "top"];
        setPnl.margins       = 12;
        setPnl.spacing       = 10;

        var cRow = setPnl.add("group");
        cRow.orientation = "row"; cRow.alignChildren = ["left", "center"]; cRow.spacing = 8;
        var cLbl = cRow.add("statictext", undefined, "Codec");
        cLbl.preferredSize.width = LBL_W;
        var dlgDdCodec = cRow.add("dropdownlist", undefined);
        dlgDdCodec.preferredSize.width = DD_W;
        dlgDdCodec.helpTip = "Select the output codec.";
        var pLabels = getPresetLabels();
        for (var i = 0; i < pLabels.length; i++) dlgDdCodec.add("item", pLabels[i]);
        dlgDdCodec.selection = 0;
        for (var i = 0; i < dlgDdCodec.items.length; i++) {
            if (dlgDdCodec.items[i].text == slot.preset) { dlgDdCodec.selection = i; break; }
        }

        var rRow = setPnl.add("group");
        rRow.orientation = "row"; rRow.alignChildren = ["left", "center"]; rRow.spacing = 8;
        var rLbl = rRow.add("statictext", undefined, "Resolution");
        rLbl.preferredSize.width = LBL_W;
        var resDiv = (slot.scaleDiv >= 2 && slot.scaleDiv <= 4) ? slot.scaleDiv : 1;  // live-captured choice
        var dlgDdRes = rRow.add("dropdownlist", undefined, ["Full", "Half", "Third", "Quarter"]);
        dlgDdRes.preferredSize.width = DD_W;
        dlgDdRes.selection = resDiv - 1;
        dlgDdRes.onChange = function() {
            if (dlgDdRes.selection) resDiv = resDivFromLabel(dlgDdRes.selection.text);
        };
        dlgDdRes.helpTip = "Downscale encoded output for proxies/previews of large-format elements.\n"
                         + "Full = source resolution. Fractions are relative to the source and forced even.";

        var aRow = setPnl.add("group");
        aRow.orientation = "row"; aRow.alignChildren = ["left", "center"]; aRow.spacing = 8;
        var aLbl = aRow.add("statictext", undefined, "Audio");
        aLbl.preferredSize.width = LBL_W;
        var audioOn = slot.audio ? true : false;  // live-captured choice
        var dlgDdAudio = aRow.add("dropdownlist", undefined, ["Disabled", "Enabled"]);
        dlgDdAudio.preferredSize.width = DD_W;
        dlgDdAudio.selection = audioOn ? 1 : 0;
        dlgDdAudio.onChange = function() {
            audioOn = (dlgDdAudio.selection && dlgDdAudio.selection.text == "Enabled") ? true : false;
        };
        dlgDdAudio.helpTip = "Enabled auto-detects the topmost audio layer in each comp and muxes it in.\n"
                           + "Ignored for NotchLC.";

        // RIGHT: Output Location on top; Create Folder + Add Suffix below.
        var rightCol = topRow.add("group");
        rightCol.orientation   = "column";
        rightCol.alignChildren = ["fill", "top"];
        rightCol.spacing       = 10;

        var outPnl = rightCol.add("panel", undefined, "Output Location");
        outPnl.orientation   = "row";
        outPnl.alignChildren = ["left", "center"];
        outPnl.margins       = 10;
        outPnl.spacing       = 8;
        outPnl.alignment     = ["fill", "top"];

        var dlgEtDest = outPnl.add("edittext", undefined, slot.outputPath || "");
        dlgEtDest.preferredSize.width = OUT_W;
        dlgEtDest.alignment           = ["fill", "center"];
        dlgEtDest.minimumSize.width   = 160;
        dlgEtDest.helpTip   = "Base folder for encoded files. Leave empty to place next to the source render.";

        var dlgBtnDestBrowse = outPnl.add("button", undefined, "\u2026");
        dlgBtnDestBrowse.preferredSize = [30, 22];
        dlgBtnDestBrowse.minimumSize   = [30, 22];
        dlgBtnDestBrowse.maximumSize   = [30, 22];
        dlgBtnDestBrowse.alignment     = ["right", "center"];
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
                dlgEtDest.text = folder.fsName;
            }
        };

        var brRow = rightCol.add("group");
        brRow.orientation   = "row";
        brRow.alignChildren = ["fill", "top"];
        brRow.spacing       = 10;

        var createPnl = brRow.add("panel", undefined, "Create Folder");
        createPnl.orientation   = "column";
        createPnl.alignChildren = ["fill", "top"];
        createPnl.margins       = 10;
        createPnl.spacing       = 10;
        createPnl.alignment     = ["fill", "top"];
        var dlgEtCreate = createPnl.add("edittext", undefined, slot.createFolder || "");
        dlgEtCreate.preferredSize.width = HALF_W;
        dlgEtCreate.helpTip = "Optional. A subfolder created inside Output Location at submit;\n"
                            + "encoded files go inside it. Leave empty to write to Output Location directly.";

        var sufPnl = brRow.add("panel", undefined, "Add Suffix");
        sufPnl.orientation   = "column";
        sufPnl.alignChildren = ["fill", "top"];
        sufPnl.margins       = 10;
        sufPnl.spacing       = 10;
        sufPnl.alignment     = ["fill", "top"];
        var dlgEtSuffix = sufPnl.add("edittext", undefined, slot.customSuffix || "");
        dlgEtSuffix.preferredSize.width = HALF_W;
        dlgEtSuffix.helpTip = "Text appended to the output filename before the extension (e.g. _v02).\n"
                            + "Include your own leading underscore. Leave empty for none.";

        // ── Divider ─────────────────────────────────────────────────────────────
        var divider = dlg.add("panel");
        divider.alignment = ["fill", "top"];

        // ── Reset (left)  |  Cancel / Save (right) ───────────────────────────────
        var btnRow = dlg.add("group");
        btnRow.orientation   = "row";
        btnRow.alignChildren = ["right", "center"];
        btnRow.spacing       = 10;
        btnRow.alignment     = ["fill", "top"];

        var BTN_SZ = [BTN_W, 24];

        var dlgBtnReset = btnRow.add("button", undefined, "Reset");
        dlgBtnReset.preferredSize = dlgBtnReset.minimumSize = dlgBtnReset.maximumSize = BTN_SZ;
        dlgBtnReset.alignment = ["left", "center"];
        dlgBtnReset.helpTip = "Restore this slot's settings to defaults (does not save until you click Save).";

        var dlgBtnCancel = btnRow.add("button", undefined, "Cancel");
        dlgBtnCancel.preferredSize = dlgBtnCancel.minimumSize = dlgBtnCancel.maximumSize = BTN_SZ;
        var dlgBtnSave   = btnRow.add("button", undefined, "Save");
        dlgBtnSave.preferredSize = dlgBtnSave.minimumSize = dlgBtnSave.maximumSize = BTN_SZ;

        dlg.cancelElement = dlgBtnCancel;

        dlgBtnReset.onClick = function() {
            dlgDdCodec.selection = 0;
            dlgDdRes.selection   = 0;   resDiv  = 1;      // Full
            dlgDdAudio.selection = 0;   audioOn = false;  // Disabled
            dlgEtDest.text       = "";
            dlgEtCreate.text     = "";
            dlgEtSuffix.text     = "";
        };

        dlgBtnSave.onClick = function() {
            slot.preset        = dlgDdCodec.selection ? dlgDdCodec.selection.text : slot.preset;
            slot.scaleDiv      = resDiv;
            slot.audio         = audioOn;
            slot.outputPath    = trim(dlgEtDest.text);
            slot.createFolder  = trim(dlgEtCreate.text);
            slot.customSuffix  = trim(dlgEtSuffix.text);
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
    settingsTab.margins       = [10, 10, 10,10];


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
    etMachList.helpTip   = "Enable or disable specific workers.";
    var btMachBrowse = machRow.add("button", undefined, "\u2026");
    btMachBrowse.size      = [40, 20];
    btMachBrowse.alignment = ["right", "center"];
    btMachBrowse.helpTip = "Browse Deadline machine list.";
    btMachBrowse.onClick = function() {
        if (!validateDeadlineExe()) return;
        var r = callDeadlineCommand('-selectmachinelist "' + etMachList.text + '"').replace(/[\r\n]/g, "");
        if (r.indexOf("Action was cancelled by user") == -1) {
            etMachList.text = r;
            // ScriptUI doesn't fire onChange on programmatic .text assignment
            initMachineList = r;
            setIniSetting("MachineList", initMachineList);
        }
    };
    etMachList.onChange = function() {
        initMachineList = etMachList.text;
        setIniSetting("MachineList", initMachineList);
    };

    var limitRow = makeRow(detP);
    addLabel(limitRow, "Machine limit");
    var etWorkerLimit = limitRow.add("edittext", undefined, initWorkerLimit == 0 ? "" : initWorkerLimit + "");
    etWorkerLimit.size    = [40, 20];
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

    var chkRow = detP.add("group");
    chkRow.orientation   = "row";
    chkRow.alignChildren = ["left", "center"];
    chkRow.margins      = [0,4,0,0];
    chkRow.spacing       = 20;

    var cbDenyList = chkRow.add("checkbox", undefined, "Machine list is deny list");
    cbDenyList.value   = initIsBlacklist;
    cbDenyList.helpTip = "Treat machine list as a deny list instead of an allow list.";
    cbDenyList.onClick = function() {
        initIsBlacklist = cbDenyList.value;
        setIniSetting("IsBlacklist", toBooleanString(initIsBlacklist));
    };

    var cbSuspended = chkRow.add("checkbox", undefined, "Submit as suspended");
    cbSuspended.value   = initSubmitSuspended;
    cbSuspended.helpTip = "Submit render jobs in a suspended state and require manual start.";
    cbSuspended.onClick = function() {
        initSubmitSuspended = cbSuspended.value;
        setIniSetting("SubmitSuspended", toBooleanString(initSubmitSuspended));
    };

    // ── 3rd Party Effects ────────────────────────────────────────────────────

    var fxScanP = settingsTab.add("panel", undefined, "3rd Party Effects");
    fxScanP.orientation   = "row";
    fxScanP.alignChildren = ["left", "center"];
    fxScanP.margins       = 12;
    fxScanP.spacing       = 10;

    var cbScanPlugins = fxScanP.add("checkbox", undefined, "Scan on submission");
    cbScanPlugins.value   = initScanPlugins;
    cbScanPlugins.helpTip = "On submit, scan project for 3rd party effects and compare with workers on Deadline.";
    cbScanPlugins.onClick = function() {
        initScanPlugins = cbScanPlugins.value;
        setIniSetting("ScanPluginsOnSubmit", toBooleanString(initScanPlugins));
    };

    var btnScanProject = fxScanP.add("button", undefined, "Scan Project");
    btnScanProject.alignment = ["right", "center"];
    btnScanProject.helpTip   = "Scan project for 3rd party effects.";
    btnScanProject.onClick   = function() {
        if (!app.project) { alert("No project is open.", PC_TITLE); return; }
        try { checkPlugins(false); } catch (e) {
            alert("Error: " + e.message + "\nLine: " + e.line, PC_TITLE);
        }
    };

    // ── Multi-Frame Rendering ────────────────────────────────────────────────

    if (SHOW_MFR_PANEL) {
        var mfrP = settingsTab.add("panel", undefined, "");
        mfrP.orientation   = "row";
        mfrP.alignChildren = ["left", "center"];
        mfrP.margins       = 12;
        mfrP.spacing       = 10;

        var cbMfr = mfrP.add("checkbox", undefined, "Multi-frame rendering");
        cbMfr.value   = initMfrEnabled;
        cbMfr.helpTip = "On: After Effects renders multiple frames simultaneously.\nOff: After Effects renders one frame at a time.";

        // Right-aligned CPU group
        var mfrCpuGrp = mfrP.add("group");
        mfrCpuGrp.orientation   = "row";
        mfrCpuGrp.alignChildren = ["left", "center"];
        mfrCpuGrp.alignment     = ["right", "center"];
        mfrCpuGrp.spacing       = 6;

        var etMfrCpu = mfrCpuGrp.add("edittext", undefined, initMfrCpu + "");
        etMfrCpu.size    = [40, 20];
        etMfrCpu.helpTip = "Maximum CPU % for multi-frame rendering (1-100).\nLower it for large, heavy comps or if stability is a concern.";
        var stMfrCpu = mfrCpuGrp.add("statictext", undefined, "% CPU");

        function updateMfrState() {
            etMfrCpu.enabled = cbMfr.value;
            stMfrCpu.enabled = cbMfr.value;
        }
        updateMfrState();

        cbMfr.onClick = function() {
            initMfrEnabled = cbMfr.value;
            updateMfrState();
            setIniSetting("MFREnabled", toBooleanString(initMfrEnabled));
        };
        etMfrCpu.onChange = function() {
            initMfrCpu = clampValue(parseInt(this.text), 1, 100);
            this.text  = initMfrCpu + "";
            setIniSetting("MFRMaxCPU", initMfrCpu + "");
        };
    }

    // ── Fail on Missing ──────────────────────────────────────────────────────

    var failP = settingsTab.add("panel", undefined, "Fail on Missing");
    failP.orientation   = "row";
    failP.alignChildren = ["left", "top"];
    failP.margins       = 12;
    failP.spacing       = 40;

    var cbFailFootage = failP.add("checkbox", undefined, "Footage");
    cbFailFootage.value   = initFailFootage;
    cbFailFootage.helpTip = "Automatically fail render if project has missing footage.";
    cbFailFootage.onClick = function() {
        initFailFootage = cbFailFootage.value;
        setIniSetting("FailOnMissingFootage", toBooleanString(initFailFootage));
    };

    var cbFailEffects = failP.add("checkbox", undefined, "Effects");
    cbFailEffects.value   = initFailEffects;
    cbFailEffects.helpTip = "Automatically fail render if project has missing 3rd-party effects.";
    cbFailEffects.onClick = function() {
        initFailEffects = cbFailEffects.value;
        setIniSetting("FailOnMissingEffects", toBooleanString(initFailEffects));
    };

    var cbFailFonts = failP.add("checkbox", undefined, "Fonts");
    cbFailFonts.value   = initFailFonts;
    cbFailFonts.helpTip = "Automatically fail render if worker is missing fonts.";
    cbFailFonts.onClick = function() {
        initFailFonts = cbFailFonts.value;
        setIniSetting("FailOnMissingFonts", toBooleanString(initFailFonts));
    };

    // ── Help button (bottom-right) ────────────────────────────────────────────
    // Version label sits left of the help button
    var grpHelpRow = settingsTab.add("group");
    grpHelpRow.orientation   = "row";
    grpHelpRow.alignment     = ["right", "bottom"];
    grpHelpRow.alignChildren = ["right", "center"];
    grpHelpRow.spacing       = 8;
    var stVersion = grpHelpRow.add("statictext", undefined, SCRIPT_VERSION);
    stVersion.graphics.foregroundColor = stVersion.graphics.newPen(stVersion.graphics.PenType.SOLID_COLOR, [0.6, 0.6, 0.6], 1);
    var btnHelp = grpHelpRow.add("button", undefined, "?");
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

    // Create an encode output directory (Output Location + optional Create Folder)
    // at submit time so the farm worker can write into it.
    function createEncodeDir(dir) {
        if (!dir) return;
        var f = new Folder(dir);
        if (!f.exists) f.create();
    }

    function submitEncodeJob(jobIds, d, slot, audioPath, batchName, pri) {
        var preset    = getPresetByLabel(slot.preset);
        var outputDir = (slot.outputPath != "") ? slot.outputPath : "";
        var info      = buildFfmpegPluginInfo(d, preset, slot.scaleDiv, outputDir, slot.customSuffix, slot.createFolder);
        var tf        = getTempFolder();

        // For movie inputs, audio is already baked into the rendered .mov by AE's
        // output module. FFmpeg transcodes the single file — no separate audio input.
        // For image sequences, audio must be supplied as a separate InputFile1 from
        // the comp's source audio layer (resolved by findCompAudioSource).
        var movieAudio = d.isMovie && slot.audio;
        var seqAudio   = !d.isMovie && (audioPath != "");

        var encJobName = outputBaseName(d.outputPath) + " - " + preset.label
                       + (slot.scaleDiv > 1 ? " " + resLabel(slot.scaleDiv) : "")
                       + ((movieAudio || seqAudio) ? " + Audio" : "");

        // ── JobInfo ───────────────────────────────────────────────────────────
        var si = File(tf + "ae_enc_submit_" + d.rqIndex + "_" + preset.suffix + ".job");
        si.open("w");
        si.writeln("Plugin=FFmpeg");
        si.writeln("Name="            + encJobName);
        si.writeln("BatchName="       + batchName);
        si.writeln("Comment="         + initComment);
        si.writeln("Department="      + jobDept);
        si.writeln("Group=none");
        si.writeln("Pool="            + FFMPEG_POOL);
        si.writeln("Priority="        + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("JobDependencies=" + jobIds);
        si.writeln("OnJobComplete="   + initOnJobComplete);
        // No Allowlist/Denylist: the machine list applies to aerender jobs only
        var outFwd       = info.outputFile;
        var lastSlashEnc = outFwd.lastIndexOf("/");
        var encOutDir    = lastSlashEnc >= 0 ? outFwd.substring(0, lastSlashEnc)  : outFwd;
        var encOutFile   = lastSlashEnc >= 0 ? outFwd.substring(lastSlashEnc + 1) : outFwd;
        createEncodeDir(encOutDir);   // Output Location + Create Folder, made before the farm writes
        si.writeln("OutputDirectory0=" + encOutDir);
        si.writeln("OutputFilename0="  + encOutFile);
        // ExtraInfo0: frame range used by FFmpeg.py progress handler to compute % complete
        si.writeln("ExtraInfo0="       + d.startFrame + "-" + d.endFrame);
        si.close();

        // ── PluginInfo ────────────────────────────────────────────────────────
        var pi = File(tf + "ae_enc_plugin_" + d.rqIndex + "_" + preset.suffix + ".job");
        pi.open("w");
        pi.writeln("InputFile0="    + info.inputFile);

        if (d.isMovie) {
            // Movie input: FFmpeg reads the rendered .mov directly.
            // No demuxer flags needed — container metadata provides fps/codec info.
            // No -r flag needed — FFmpeg inherits frame rate from the input container.
            // Audio (if present in the .mov) is transcoded automatically.
            pi.writeln("InputArgs0=");
            pi.writeln("ReplacePadding0=false");
            var movieOutputArgs = encodeScaleVf(slot.scaleDiv) + preset.codecArgs;
            var movieAudioArgs = movieAudio ? " -c:a pcm_s16le" : " -an";
            pi.writeln("OutputFile="    + info.outputFile);
            pi.writeln("OutputArgs="    + movieOutputArgs + movieAudioArgs);
        } else {
            // Image sequence: demuxer flags for framerate, start number, EXR gamma.
            // Audio from comp's source layer supplied as separate InputFile1.
            pi.writeln("InputArgs0="    + info.inputArgs);
            pi.writeln("ReplacePadding0=false");
            if (seqAudio) {
                pi.writeln("InputFile1="     + audioPath.replace(/\\/g, "/"));
                pi.writeln("ReplacePadding1=false");
            }
            var seqAudioArgs = "";
            if (seqAudio) {
                var totalFrames = d.endFrame - d.startFrame + 1;
                var duration = totalFrames / d.fps;
                duration = Math.round(duration * 1000) / 1000;
                seqAudioArgs = " -c:a pcm_s16le -t " + duration;
            }
            pi.writeln("OutputFile="    + info.outputFile);
            pi.writeln("OutputArgs="    + info.outputArgs + seqAudioArgs);
        }
        pi.close();

        return { jobInfo: si, pluginInfo: pi };
    }


    // ══════════════════════════════════════════════════════════════════════════
    // ██  SUBMIT NOTCHLC JOB
    // ══════════════════════════════════════════════════════════════════════════

    function submitNotchLCJob(jobIds, d, slot, batchName, pri) {
        var preset    = getPresetByLabel(slot.preset);
        var outputDir = (slot.outputPath != "") ? slot.outputPath : "";
        var info      = buildNotchLCArgs(d, preset, outputDir, slot.customSuffix, slot.scaleDiv, slot.createFolder);
        var tf        = getTempFolder();

        var encJobName = outputBaseName(d.outputPath) + " - " + preset.label
                       + (slot.scaleDiv > 1 ? " " + resLabel(slot.scaleDiv) : "");

        // ── JobInfo ───────────────────────────────────────────────────────────
        var si = File(tf + "ae_notch_submit_" + d.rqIndex + "_" + preset.suffix + ".job");
        si.open("w");
        si.writeln("Plugin=CommandLine");
        si.writeln("Name="            + encJobName);
        si.writeln("BatchName="       + batchName);
        si.writeln("Comment="         + initComment);
        si.writeln("Department="      + jobDept);
        si.writeln("Group=none");
        si.writeln("Pool="            + NOTCH_POOL);
        si.writeln("Priority="        + pri);
        si.writeln("Frames=0");
        si.writeln("ChunkSize=1");
        si.writeln("MachineLimit=1");
        si.writeln("ConcurrentTasks=1");
        si.writeln("JobDependencies=" + jobIds);
        si.writeln("OnJobComplete="   + initOnJobComplete);
        // No Allowlist/Denylist: the machine list applies to aerender jobs only
        // OutputDirectory0/OutputFilename0 for Explore Output in Deadline Monitor
        var outFwd       = info.outputFile.replace(/\\/g, "/");
        var lastSlashEnc = outFwd.lastIndexOf("/");
        var encOutDir    = lastSlashEnc >= 0 ? outFwd.substring(0, lastSlashEnc)  : outFwd;
        var encOutFile   = lastSlashEnc >= 0 ? outFwd.substring(lastSlashEnc + 1) : outFwd;
        createEncodeDir(encOutDir);   // Output Location + Create Folder, made before the farm writes
        si.writeln("OutputDirectory0=" + encOutDir);
        si.writeln("OutputFilename0="  + encOutFile);
        // ExtraInfo0: frame range used by CommandLine.py progress handler to compute % complete
        si.writeln("ExtraInfo0="       + d.startFrame + "-" + d.endFrame);
        si.close();

        // ── PluginInfo ────────────────────────────────────────────────────────
        // CommandLine plugin keys: Executable, Arguments, StartupDirectory,
        // Shell, ShellExecute. No path mapping — Windows-only, literal paths.
        var pi = File(tf + "ae_notch_plugin_" + d.rqIndex + "_" + preset.suffix + ".job");
        pi.open("w");
        pi.writeln("Executable="       + NOTCHLC_EXE);
        pi.writeln("Arguments="        + info.args);
        pi.writeln("StartupDirectory=");
        pi.writeln("Shell=default");
        pi.writeln("ShellExecute=False");
        pi.close();

        return { jobInfo: si, pluginInfo: pi };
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

        // Warn about custom encode output folders that don't exist
        for (var es = 0; es < encodeSlots.length; es++) {
            var esl = encodeSlots[es];
            if (esl.enabled && esl.outputPath != "") {
                if (!Folder(esl.outputPath).exists) {
                    if (!confirm("Encode slot " + (es + 1) + " output folder does not exist:\n" + esl.outputPath + "\n\nContinue anyway?"))
                        return;
                    break;  // only warn once
                }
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

        // 3rd-party effects check. Runs before detectTaskCount() so a machine list set here
        // also sizes the MMR task count. Fails open: an error never blocks the submit.
        if (initScanPlugins) {
            var fxScanOK = true;
            try { fxScanOK = checkPlugins(true); } catch (fxScanErr) {}
            if (!fxScanOK) return;
        }

        // Auto-detect task count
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
        jobDept   = getProjectDept(ppath);
        var pname = replaceAll(app.project.file.name, "%20", " ").replace(/\.aepx?$/i, "");
        var jobPrefix = trim(jobNameEdit.text) || pname;
        var now   = new Date();
        var stamp = ("0" + now.getHours()).slice(-2) + ":"
                        + ("0" + now.getMinutes()).slice(-2);
        var sharedBatch = jobPrefix + " (" + stamp + ")";

        var aeVer = app.version.substring(0, app.version.indexOf("x"));
        while (aeVer.indexOf(".") != aeVer.lastIndexOf("."))
            aeVer = aeVer.substring(0, aeVer.lastIndexOf("."));

        // Collect deduplicated font list for job metadata (AE 24.0+)
        var usedFontStr = "";
        try {
            var uf = app.project.usedFonts;
            if (uf && uf.length) {
                var seen = {};
                var names = [];
                for (var f = 0; f < uf.length; f++) {
                    var fam = uf[f].font.familyName + " " + uf[f].font.styleName;
                    if (!seen[fam]) { seen[fam] = true; names.push(fam); }
                }
                names.sort();
                usedFontStr = "Fonts: " + names.join(", ");
                if (usedFontStr.length > 900)
                    usedFontStr = usedFontStr.substring(0, 900) + "...";
            }
        } catch(e) { /* AE < 24.0 -- usedFonts unavailable, skip silently */ }

// Collect deduplicated 3rd-party effect list for job metadata (project-wide)
        var NATIVE_FX_PREFIXES = ["ADBE ", "APC ", "CS ", "CC ", "Pseudo/"];
        var usedEffectStr = "";
        try {
            var seenFx = {};
            var fxNames = [];
            for (var p = 1; p <= app.project.numItems; p++) {
                var it = app.project.item(p);
                if (!(it instanceof CompItem)) continue;
                for (var L = 1; L <= it.numLayers; L++) {
                    var fxGroup = it.layer(L).property("ADBE Effect Parade");
                    if (!fxGroup) continue; // camera/light layers have no effects group
                    for (var e = 1; e <= fxGroup.numProperties; e++) {
                        var fx = fxGroup.property(e);
                        var mn = fx.matchName;
                        var isNative = false;
                        for (var n = 0; n < NATIVE_FX_PREFIXES.length; n++) {
                            if (mn.indexOf(NATIVE_FX_PREFIXES[n]) === 0) { isNative = true; break; }
                        }
                        if (isNative) continue;
                        var label = fx.name;
                        if (!seenFx[label]) { seenFx[label] = true; fxNames.push(label); }
                    }
                }
            }
            if (fxNames.length) {
                fxNames.sort();
                usedEffectStr = "Plugins: " + fxNames.join(", ");
                if (usedEffectStr.length > 900)
                    usedEffectStr = usedEffectStr.substring(0, 900) + "...";
            }
        } catch(e) { /* effect enumeration failed -- skip silently */ }

        var pri    = clampValue(parseInt(etPri.text), 0, maximumPriority);
        // Re-read machine list from UI in case onChange didn't fire
        initMachineList = etMachList.text;
        initIsBlacklist = cbDenyList.value;
        initSubmitSuspended = cbSuspended.value;
        var numOK  = 0;
        var numEnc = 0;

        setStatus("Submitting " + itemData.length + " job" + (itemData.length == 1 ? "" : "s") + "\u2026", "running");

        // Count how many encode slots are active (for status reporting)
        var enabledSlots = [];
        for (var es = 0; es < encodeSlots.length; es++) {
            if (encodeSlots[es].enabled) enabledSlots.push(es);
        }

        // Resolve folder tokens once, against a single timestamp, so the render
        // output, encode input, and Monitor tracking all point at the same real
        // folder (in-place: encode builders read d.outputPath downstream).
        var SUBMIT_NOW = new Date();
        for (var ri = 0; ri < itemData.length; ri++)
            itemData[ri].outputPath = resolveDirTokens(itemData[ri].outputPath, itemData[ri].compName, SUBMIT_NOW);

        // ── Phase 1: Write all render job files ───────────────────────────
        var renderPairs = [];   // { jobInfo: File, pluginInfo: File }
        var renderItems = [];   // parallel array of itemData entries
        var renderComps = [];   // parallel array of comp references

        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var rq = app.project.renderQueue.item(d.rqIndex);
            if (rq.status != RQItemStatus.QUEUED) continue;

            var jn = d.compName;
            if (d.isMmr)
                jn += " (Image Seq) " + (d.endFrame - d.startFrame + 1) + " frames";
            else
                jn += " (Movie) " + (d.endFrame - d.startFrame + 1) + " frames";

            // ── JobInfo (unique filename per item) ─────────────────────────
            var si = File(tf + "ae_render_ji_" + i + ".job"); si.open("w");
            si.writeln("Plugin=AfterEffects");
            si.writeln("Name="          + jn);
            si.writeln("BatchName="     + sharedBatch);
            si.writeln("Comment="       + initComment);
            si.writeln("Department="    + jobDept);
            si.writeln("Group=none");
            si.writeln("Pool="          + POOL);
            si.writeln("Priority="      + pri);
            si.writeln("ConcurrentTasks=1");
            si.writeln("OnJobComplete=" + initOnJobComplete);
            si.writeln(initIsBlacklist ? "Denylist=" + initMachineList : "Allowlist=" + initMachineList);
            if (initSubmitSuspended) si.writeln("InitialStatus=Suspended");
            if (d.isMovie) {
                si.writeln("Frames="    + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize=1000000");
                si.writeln("MachineLimit=1");
            } else {
                si.writeln("Frames=1-"  + d.taskCount);
                si.writeln("ChunkSize=1");
                si.writeln("MachineLimit=0");
                si.writeln("ExtraInfoKeyValue0=FrameRangeOverride=" + d.startFrame + "-" + d.endFrame);
            }

            for (var j = 1; j <= rq.numOutputModules; j++)
                si.writeln("OutputFilename" + (j - 1) + "=" + cleanOutputPath(resolveDirTokens(rq.outputModule(j).file.fsName, d.compName, SUBMIT_NOW)));
            if (usedFontStr)
                si.writeln("ExtraInfo0=" + usedFontStr);
            if (usedEffectStr)                                    // <-- add
                si.writeln("ExtraInfo1=" + usedEffectStr);        // <-- add
            si.close();

            // ── PluginInfo (unique filename per item) ──────────────────────
            var pi = File(tf + "ae_render_pi_" + i + ".job"); pi.open("w");
            pi.writeln("SceneFile=" + ppath);
            pi.writeln("Comp="      + d.compName);
            pi.writeln("RQIndex="   + d.rqIndex);
            pi.writeln("Output="    + d.outputPath);   // dir tokens resolved in Phase-1 pass; filename left for aerender
            if (d.isMmr) {
                pi.writeln("MultiMachineMode=True");
                pi.writeln("MultiMachineStartFrame=" + d.startFrame);
                pi.writeln("MultiMachineEndFrame="   + d.endFrame);
            } else {
                pi.writeln("MultiMachineMode=false");
            }
            pi.writeln("Version="             + aeVer);
            pi.writeln("SubmittedFromVersion=" + app.version);
            pi.writeln("MultiFrameRendering="       + (initMfrEnabled ? "ON" : "OFF"));
            pi.writeln("MultiFrameRenderingMaxCPU=" + initMfrCpu);
            pi.writeln("FailOnMissingFootage="           + toBooleanString(initFailFootage));
            pi.writeln("FailOnMissingEffects="           + toBooleanString(initFailEffects));
            pi.writeln("FailOnMissingFonts="             + toBooleanString(initFailFonts));
            pi.writeln("FailOnMissingLayerDependencies=true");
            pi.writeln("FailOnWarnings=false");
            if (!d.isMmr) {
                pi.writeln("MinFileSize=0");
                pi.writeln("DeleteFilesUnderMinSize=false");
                pi.writeln("LocalRendering=false");
            }
            pi.close();

            renderPairs.push({ jobInfo: si, pluginInfo: pi });
            renderItems.push(d);
            renderComps.push(rq.comp);
        }

        // ── Phase 2: Batch-submit all render jobs in one call ─────────────
        var renderArgsFile = writeBatchArgsFile(tf, renderPairs, "render");
        var renderResult   = callDeadlineCommand('"' + renderArgsFile.fsName + '"');
        numOK = countSuccesses(renderResult);

        // ── Phase 3: Write all encode job files ───────────────────────────
        var encodePairs = [];

        if (enabledSlots.length > 0 && numOK > 0) {
            var allRenderIds = parseAllJobIds(renderResult);

            // Build encode map: group render job IDs by output path
            var encodeMap = {};
            for (var k = 0; k < allRenderIds.length && k < renderItems.length; k++) {
                var rd = renderItems[k];
                if (!encodeMap[rd.outputPath]) {
                    encodeMap[rd.outputPath] = { d: rd, comp: renderComps[k], jobIds: [] };
                }
                encodeMap[rd.outputPath].jobIds.push(allRenderIds[k]);
            }

            // Create encode job files (submitEncodeJob/submitNotchLCJob now return file pairs)
            for (var es = 0; es < enabledSlots.length; es++) {
                var slot = encodeSlots[enabledSlots[es]];
                var slotPreset = getPresetByLabel(slot.preset);
                for (var outPath in encodeMap) {
                    var entry = encodeMap[outPath];
                    if (slotPreset.engine == "notchlc" && entry.d.isMovie) continue;
                    var allJobIds = entry.jobIds.join(",");
                    try {
                        var pair;
                        if (slotPreset.engine == "notchlc") {
                            pair = submitNotchLCJob(allJobIds, entry.d, slot, sharedBatch, pri);
                        } else {
                            var audioPath = findCompAudioSource(entry.comp, slot.audio);
                            pair = submitEncodeJob(allJobIds, entry.d, slot, audioPath, sharedBatch, pri);
                        }
                        encodePairs.push(pair);
                    } catch (encErr) {
                        setStatus("Warning: encode files failed for " + entry.d.compName, "error");
                    }
                }
            }
        }

        // ── Phase 4: Batch-submit all encode jobs in one call ─────────────
        if (encodePairs.length > 0) {
            var encodeArgsFile = writeBatchArgsFile(tf, encodePairs, "encode");
            var encodeResult   = callDeadlineCommand('"' + encodeArgsFile.fsName + '"');
            numEnc = countSuccesses(encodeResult);
        }

        // Status summary
        var failed = renderPairs.length - numOK;
        var msg;
        if (numOK == renderPairs.length) {
            msg = numOK + (numOK == 1 ? " job" : " jobs") + " submitted";
            if (enabledSlots.length > 0 && numEnc > 0)
                msg += " + " + numEnc + " encode " + (numEnc == 1 ? "job" : "jobs");
            msg += ".";
            setStatus(msg, "success");
        } else if (numOK == 0) {
            setStatus("All " + renderPairs.length + " jobs failed to submit.", "error");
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
