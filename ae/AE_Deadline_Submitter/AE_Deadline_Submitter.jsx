// ============================================================
//  SubmitAEToDeadline.jsx  v1.0
//  Submits each queued AE render queue item as a separate
//  Deadline job, batched under a single BatchName.
//  Uses the stock Deadline AfterEffects plugin on workers.
// ============================================================

// ── Global bridge for app.scheduleTask ──────────────────────
// Populated by the IIFE before any task fires.
// scheduleTask evaluates its string at global scope —
// bare function name only; dot-notation throws "Expected: )".
var AED_global    = {};
var AED_modalOpen = false;

(function (thisObj) {

    // ── Constants ────────────────────────────────────────────
    var SCRIPT_NAME    = "Submit AE to Deadline";
    var INI_FILENAME   = "ae_deadline_submit.ini";
    var MAX_PRIORITY   = 100;

    // ── State ────────────────────────────────────────────────
    var isConnected  = false;
    var itemData     = [];   // populated by collectQueueItems()
    var tempFolder   = "";

    // ── INI persistence ──────────────────────────────────────

    function getIniPath() {
        var base = $.getenv("APPDATA") || $.getenv("HOME") || "";
        var sep  = (system.osName === "MacOS") ? "/" : "\\";
        return base + sep + INI_FILENAME;
    }

    function getIniSetting(key, def) {
        var val = def;
        var f = new File(getIniPath());
        if (f.exists) {
            f.open("r");
            while (!f.eof) {
                var line = f.readln();
                var idx  = line.indexOf("=");
                if (idx > 0 && line.substring(0, idx) === key) {
                    val = line.substring(idx + 1);
                    break;
                }
            }
            f.close();
        }
        return val;
    }

    function setIniSetting(key, value) {
        var path     = getIniPath();
        var existing = "";
        var f = new File(path);
        if (f.exists) { f.open("r"); existing = f.read() + "\n"; f.close(); }
        var lines = splitLines(existing);
        var nf = new File(path);
        nf.open("w");
        for (var i = 0; i < lines.length; i++) {
            if (!lines[i]) continue;
            var idx = lines[i].indexOf("=");
            if (idx > 0 && lines[i].substring(0, idx) !== key) nf.writeln(lines[i]);
        }
        nf.writeln(key + "=" + value);
        nf.close();
    }

    // ── Utilities ────────────────────────────────────────────

    function trim(s) { return (s + "").replace(/^\s+|\s+$/g, ""); }

    function splitLines(str) {
        str = str.replace(/\r/g, "");
        var raw = str.split("\n");
        var out = [];
        for (var i = 0; i < raw.length - 1; i++) out.push(raw[i]);
        return out;
    }

    function parseBool(v)        { v = (v + "").toLowerCase(); return v === "1" || v === "t" || v === "true"; }
    function toBoolStr(v)        { return v ? "true" : "false"; }
    function isLocal(path)       { var d = (path + "").substring(0, 1).toLowerCase(); return d === "c" || d === "d" || d === "e"; }
    function truncatePath(p, n)  { return p.length <= n ? p : "\u2026" + p.substring(p.length - (n - 1)); }
    function trimIllegal(s)      { return s.replace(/([\*\?\|:\"<>\/\\%])/g, ""); }

    function clampInt(val, lo, hi) {
        var n = parseInt(val, 10);
        if (isNaN(n) || n < lo) return lo;
        if (n > hi) return hi;
        return n;
    }

    function IsMovieFormat(ext) {
        if (!ext) return false;
        ext = ext.toLowerCase();
        return (ext === "mov" || ext === "avi" || ext === "mp4" || ext === "mxf" ||
                ext === "mpg" || ext === "mpeg" || ext === "wmv" || ext === "gif" ||
                ext === "wav" || ext === "mp3"  || ext === "m4a" || ext === "rm"  ||
                ext === "flc" || ext === "flm"  || ext === "vdr" || ext === "dvs" ||
                ext === "fb"  || ext === "omf"  || ext === "omfi"|| ext === "stm" ||
                ext === "tar" || ext === "vpr"  || ext === "img");
    }

    // ── Deadline integration ─────────────────────────────────

    function callDeadlineCommand(args, stripNewlines) {
        var bin = trim($.getenv("DEADLINE_PATH") || "");
        if (bin === "" && system.osName === "MacOS") {
            bin = trim(system.callSystem("cat /Users/Shared/Thinkbox/DEADLINE_PATH"));
        }

        var exe;
        if (bin === "") {
            exe = "deadlinecommand";
        } else if (system.osName === "MacOS") {
            exe = bin + "/deadlinecommand";
        } else {
            exe = bin + "\\deadlinecommand.exe";
        }

        var result = system.callSystem("\"" + exe + "\" " + args);

        // Strip macOS Python noise
        if (system.osName === "MacOS") {
            result = cleanOutput(result, "Could not set X local modifiers");
            result = cleanOutput(result, "Could not find platform independent libraries");
            result = cleanOutput(result, "Could not find platform dependent libraries");
            result = cleanOutput(result, "Consider setting $PYTHONHOME to");
            result = cleanOutput(result, "using built-in colorscheme");
        } else {
            result = cleanOutput(result, "Qt: Untested Windows version");
        }

        if (stripNewlines) result = result.replace(/\n/g, "").replace(/\r/g, "");
        return result;
    }

    function cleanOutput(result, txt) {
        var idx = result.indexOf(txt);
        if (idx >= 0) {
            var eol = result.indexOf("\n", idx);
            if (eol >= 0) return result.substring(eol + 1);
        }
        return result;
    }

    function getTempFolder() {
        if (tempFolder !== "") return tempFolder;
        try {
            var tf = callDeadlineCommand("GetCurrentUserHomeDirectory", true);
            if (tf) {
                tf = (system.osName === "MacOS") ? tf + "/temp/" : tf + "\\temp\\";
                new Folder(tf).create();
                tempFolder = tf;
                return tf;
            }
        } catch (e) {}
        var fallback = ($.getenv("TEMP") || $.getenv("TMP") || "C:\\Temp") + "\\";
        new Folder(fallback).create();
        tempFolder = fallback;
        return tempFolder;
    }

    function parseJobId(result) {
        var lines = result.replace(/\r/g, "").split("\n");
        for (var i = 0; i < lines.length; i++) {
            var idx = lines[i].indexOf("JobID=");
            if (idx >= 0) return lines[i].substring(idx + 6);
        }
        return "";
    }

    // ── Queue introspection ──────────────────────────────────

    function collectQueueItems() {
        var items = [];
        if (!app.project) return items;
        var rq = app.project.renderQueue;
        for (var i = 1; i <= rq.numItems; i++) {
            var rqItem = rq.item(i);
            if (rqItem.status !== RQItemStatus.QUEUED) continue;

            // Frame range — use timeSpanStart/Duration when available (matches stock script)
            var fd  = rqItem.comp.frameDuration;
            var fo  = app.project.displayStartFrame;
            var dst = rqItem.comp.displayStartTime;
            var sf, ef;
            if (dst === undefined || dst === null) {
                sf = fo + Math.round(rqItem.comp.workAreaStart / fd);
                ef = sf + Math.round(rqItem.comp.workAreaDuration / fd) - 1;
            } else {
                sf = fo + Math.round(dst / fd) + Math.round(rqItem.timeSpanStart / fd);
                ef = sf + Math.round(rqItem.timeSpanDuration / fd) - 1;
            }

            // Determine output type from first output module extension
            var isMovie = false;
            var outputPath = "";
            try {
                outputPath = rqItem.outputModule(1).file.fsName;
                var dot = outputPath.lastIndexOf(".");
                if (dot >= 0 && IsMovieFormat(outputPath.substring(dot + 1))) isMovie = true;
            } catch (e) {}

            items.push({
                rqIndex:    i,
                compName:   rqItem.comp.name,
                startFrame: sf,
                endFrame:   ef,
                outputPath: outputPath,
                numOutputModules: rqItem.numOutputModules,
                isMovie:    isMovie
            });
        }
        return items;
    }

    // ── Validation ───────────────────────────────────────────

    function checkDuplicateComps() {
        for (var i = 1; i < app.project.renderQueue.numItems; i++) {
            if (app.project.renderQueue.item(i).status !== RQItemStatus.QUEUED) continue;
            var n1 = app.project.renderQueue.item(i).comp.name;
            for (var j = i + 1; j <= app.project.renderQueue.numItems; j++) {
                if (app.project.renderQueue.item(j).status !== RQItemStatus.QUEUED) continue;
                if (n1 === app.project.renderQueue.item(j).comp.name) return true;
            }
        }
        return false;
    }

    function checkWhitespace() {
        var bad = [];
        for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
            if (app.project.renderQueue.item(i).status !== RQItemStatus.QUEUED) continue;
            var n = app.project.renderQueue.item(i).comp.name;
            if (n !== trim(n)) bad.push(n);
        }
        return bad;
    }

    function checkIllegalChars() {
        var bad = [];
        for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
            if (app.project.renderQueue.item(i).status !== RQItemStatus.QUEUED) continue;
            var n = app.project.renderQueue.item(i).comp.name;
            if (trimIllegal(n) !== n) bad.push(n);
        }
        return bad;
    }

    // ── Submit logic ─────────────────────────────────────────

    function submitJobs() {
        // ── Pre-flight checks ────────────────────────────────
        if (!app.project) {
            setStatus("No project is open.", "error"); return;
        }
        if (!app.project.file) {
            setStatus("Save the project before submitting.", "error"); return;
        }
        if (itemData.length === 0) {
            setStatus("No queued items in the render queue.", "error"); return;
        }

        var ws = checkWhitespace();
        if (ws.length > 0) {
            setStatus("Comp names have leading/trailing whitespace: " + ws.join(", "), "error"); return;
        }
        var il = checkIllegalChars();
        if (il.length > 0) {
            setStatus("Comp names have illegal characters: " + il.join(", "), "error"); return;
        }
        if (checkDuplicateComps()) {
            setStatus("Duplicate comp names in queue — each must be unique.", "error"); return;
        }
        for (var v = 0; v < itemData.length; v++) {
            if (itemData[v].startFrame > itemData[v].endFrame) {
                setStatus("Invalid frame range for: " + itemData[v].compName, "error"); return;
            }
        }

        // Warn (don't block) on local output paths
        for (var lc = 0; lc < itemData.length; lc++) {
            if (isLocal(itemData[lc].outputPath)) {
                AED_modalOpen = true;
                var ok = confirm("Output for '" + itemData[lc].compName + "' is on a local drive.\nWorkers may not be able to reach it.\n\nContinue anyway?");
                AED_modalOpen = false;
                if (!ok) { setStatus("Submission cancelled.", "idle"); return; }
                break;
            }
        }

        // Warn on local project path
        if (isLocal(app.project.file.fsName)) {
            AED_modalOpen = true;
            var okProj = confirm("Project file is on a local drive.\nWorkers may not be able to reach it.\n\nContinue anyway?");
            AED_modalOpen = false;
            if (!okProj) { setStatus("Submission cancelled.", "idle"); return; }
        }

        // ── Save project before submitting ───────────────────
        setStatus("Saving project\u2026", "running");
        app.project.save(app.project.file);

        // ── Build shared submission values ───────────────────
        var pool     = ddPool.selection    ? ddPool.selection.text    : "ae";
        var secPool  = ddSecPool.selection ? ddSecPool.selection.text : "";
        var group    = ddGroup.selection   ? ddGroup.selection.text   : "none";
        var pri      = clampInt(etPriority.text, 0, MAX_PRIORITY);
        var jobName  = trim(etJobName.text) || app.project.file.name;
        var batch    = jobName.replace(/%20/g, " ");
        var projPath = app.project.file.fsName;
        var tf       = getTempFolder();

        // Derive AE version string (e.g. "23.0")
        var aeVer = app.version.substring(0, app.version.indexOf("x"));
        while (aeVer.indexOf(".") !== aeVer.lastIndexOf(".")) {
            aeVer = aeVer.substring(0, aeVer.lastIndexOf("."));
        }

        // ── Per-item submission loop ─────────────────────────
        var numOK = 0;
        for (var i = 0; i < itemData.length; i++) {
            var d   = itemData[i];
            var rq  = app.project.renderQueue.item(d.rqIndex);

            // Guard: item may have been un-queued since panel was last refreshed
            if (rq.status !== RQItemStatus.QUEUED) continue;

            setStatus("Submitting " + (i + 1) + " of " + itemData.length + "\u2026", "running");

            // Job name = batch name + comp name + RQ index for uniqueness
            var jn = batch + " \u2014 " + d.compName + " [RQ" + d.rqIndex + "]";

            // ── JobInfo file ────────────────────────────────
            var si = new File(tf + "ae_job_info.job");
            si.open("w");
            si.writeln("Plugin=AfterEffects");
            si.writeln("Name=" + jn);
            si.writeln("BatchName=" + batch);
            si.writeln("Pool=" + pool);
            if (secPool && secPool !== "") si.writeln("SecondaryPool=" + secPool);
            si.writeln("Group=" + group);
            si.writeln("Priority=" + pri);
            si.writeln("ConcurrentTasks=1");

            // Movies: one machine, full frame range as one task
            // Image sequences: one machine, full frame range as one task (Phase 1)
            si.writeln("Frames=" + d.startFrame + "-" + d.endFrame);
            si.writeln("ChunkSize=" + (d.endFrame - d.startFrame + 1));
            si.writeln("MachineLimit=1");

            // Register all output paths so Deadline Monitor can track them
            for (var j = 1; j <= rq.numOutputModules; j++) {
                try {
                    var omPath = rq.outputModule(j).file.fsName;
                    // Strip AE's sequence padding brackets [#...#] → # for Deadline
                    omPath = omPath.replace(/\[#/g, "#").replace(/#\]/g, "#");
                    si.writeln("OutputFilename" + (j - 1) + "=" + omPath);
                } catch (e) {}
            }
            si.close();

            // ── PluginInfo file ─────────────────────────────
            var pi = new File(tf + "ae_plugin_info.job");
            pi.open("w");
            pi.writeln("Comp=" + d.compName);
            pi.writeln("RQIndex=" + d.rqIndex);
            try {
                var op = rq.outputModule(1).file.fsName.replace(/\[#/g, "#").replace(/#\]/g, "#");
                pi.writeln("Output=" + op);
            } catch (e) { pi.writeln("Output="); }
            pi.writeln("MultiMachineMode=false");
            pi.writeln("Version=" + aeVer);
            pi.writeln("SubmittedFromVersion=" + app.version);
            pi.writeln("MultiProcess=false");
            pi.writeln("ContinueOnMissingFootage=false");
            pi.writeln("MemoryManagement=false");
            pi.writeln("ImageCachePercentage=100");
            pi.writeln("MaxMemoryPercentage=100");
            pi.writeln("IgnoreMissingLayerDependenciesErrors=false");
            pi.writeln("IgnoreMissingEffectReferencesErrors=false");
            pi.writeln("FailOnWarnings=false");
            pi.writeln("OverrideFailOnExistingAEProcess=false");
            pi.writeln("FailOnExistingAEProcess=false");
            pi.writeln("MinFileSize=0");
            pi.writeln("DeleteFilesUnderMinSize=false");
            pi.writeln("LocalRendering=false");
            pi.close();

            // ── Call deadlinecommand ────────────────────────
            // Third argument submits the project file alongside the info files
            var dlArgs = '"' + si.fsName + '" "' + pi.fsName + '" "' + projPath + '"';
            var result = callDeadlineCommand(dlArgs);

            if (result.indexOf("Result=Success") >= 0) {
                numOK++;
            } else {
                // Surface the first failure immediately
                setStatus("Submit failed for '" + d.compName + "': " + trim(result), "error");
                return;
            }
        }

        saveSettings();
        setStatus("Submitted " + numOK + " of " + itemData.length + " job" + (itemData.length !== 1 ? "s" : "") + ".", "success");
    }

    // ── Settings persistence ─────────────────────────────────

    function loadSettings() {
        return {
            pool:           getIniSetting("Pool",           "ae"),
            secPool:        getIniSetting("SecPool",        ""),
            group:          getIniSetting("Group",          "none"),
            priority:       getIniSetting("Priority",       "50"),
            department:     getIniSetting("Department",     ""),
            comment:        getIniSetting("Comment",        ""),
            machineLimit:   getIniSetting("MachineLimit",   "0"),
            taskTimeout:    getIniSetting("TaskTimeout",    "0"),
            limitGroups:    getIniSetting("LimitGroups",    ""),
            machineList:    getIniSetting("MachineList",    ""),
            isDenyList:     getIniSetting("IsDenyList",     "false"),
            submitSuspended:getIniSetting("SubmitSuspended","false"),
            missingFootage: getIniSetting("MissingFootage", "false")
        };
    }

    function saveSettings() {
        setIniSetting("Pool",            ddPool.selection    ? ddPool.selection.text    : "ae");
        setIniSetting("SecPool",         ddSecPool.selection ? ddSecPool.selection.text : "");
        setIniSetting("Group",           ddGroup.selection   ? ddGroup.selection.text   : "none");
        setIniSetting("Priority",        trim(etPriority.text));
    }

    // ── Settings dialog ──────────────────────────────────────

    function openSettings(s) {
        var dlg = new Window("dialog", "Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing = 10;
        dlg.margins = 14;

        // ── Job details ──────────────────────────────────────
        var pnlJob = dlg.add("panel", undefined, "Job details");
        pnlJob.orientation   = "column";
        pnlJob.alignChildren = ["fill", "top"];
        pnlJob.margins = 10;
        pnlJob.spacing = 6;

        function labelRow(parent, labelText, control) {
            var g = parent.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.alignment     = ["fill", "top"];
            var lbl = g.add("statictext", undefined, labelText);
            lbl.preferredSize = [110, 18];
            control(g);
            return g;
        }

        var etComment, etDept;
        labelRow(pnlJob, "Comment:", function(g) {
            etComment = g.add("edittext", undefined, s.comment);
            etComment.alignment = ["fill", "center"];
        });
        labelRow(pnlJob, "Department:", function(g) {
            etDept = g.add("edittext", undefined, s.department);
            etDept.alignment = ["fill", "center"];
        });

        // ── Scheduling ───────────────────────────────────────
        var pnlSched = dlg.add("panel", undefined, "Scheduling");
        pnlSched.orientation   = "column";
        pnlSched.alignChildren = ["fill", "top"];
        pnlSched.margins = 10;
        pnlSched.spacing = 6;

        var etML, etTT, etLimits, etMachineList;
        labelRow(pnlSched, "Machine limit:", function(g) {
            etML = g.add("edittext", undefined, s.machineLimit);
            etML.characters = 6;
            etML.helpTip    = "0 = no limit.";
        });
        labelRow(pnlSched, "Task timeout (min):", function(g) {
            etTT = g.add("edittext", undefined, s.taskTimeout);
            etTT.characters = 6;
            etTT.helpTip    = "0 = no timeout.";
        });
        labelRow(pnlSched, "Limit groups:", function(g) {
            etLimits = g.add("edittext", undefined, s.limitGroups);
            etLimits.alignment = ["fill", "center"];
        });
        labelRow(pnlSched, "Machine list:", function(g) {
            etMachineList = g.add("edittext", undefined, s.machineList);
            etMachineList.alignment = ["fill", "center"];
        });

        var grpChecks = pnlSched.add("group");
        grpChecks.orientation = "column";
        grpChecks.alignChildren = ["left", "center"];
        var cbDenyList = grpChecks.add("checkbox", undefined, "Machine list is a deny list");
        cbDenyList.value   = parseBool(s.isDenyList);
        var cbSuspended = grpChecks.add("checkbox", undefined, "Submit as suspended");
        cbSuspended.value  = parseBool(s.submitSuspended);
        var cbMissing = grpChecks.add("checkbox", undefined, "Continue on missing footage");
        cbMissing.value    = parseBool(s.missingFootage);

        // ── Buttons ──────────────────────────────────────────
        var btnRow = dlg.add("group");
        btnRow.orientation   = "row";
        btnRow.alignment     = ["fill", "bottom"];
        btnRow.alignChildren = ["right", "center"];
        var btnCancel = btnRow.add("button", undefined, "Cancel", { name: "cancel" });
        var btnSave   = btnRow.add("button", undefined, "Save",   { name: "ok" });

        btnSave.onClick = function () {
            s.comment         = etComment.text;
            s.department      = etDept.text;
            s.machineLimit    = etML.text;
            s.taskTimeout     = etTT.text;
            s.limitGroups     = etLimits.text;
            s.machineList     = etMachineList.text;
            s.isDenyList      = toBoolStr(cbDenyList.value);
            s.submitSuspended = toBoolStr(cbSuspended.value);
            s.missingFootage  = toBoolStr(cbMissing.value);
            // Persist all secondary settings to INI
            setIniSetting("Comment",         s.comment);
            setIniSetting("Department",      s.department);
            setIniSetting("MachineLimit",    s.machineLimit);
            setIniSetting("TaskTimeout",     s.taskTimeout);
            setIniSetting("LimitGroups",     s.limitGroups);
            setIniSetting("MachineList",     s.machineList);
            setIniSetting("IsDenyList",      s.isDenyList);
            setIniSetting("SubmitSuspended", s.submitSuspended);
            setIniSetting("MissingFootage",  s.missingFootage);
            dlg.close(1);
        };
        btnCancel.onClick = function () { dlg.close(0); };

        dlg.center();
        AED_modalOpen = true;
        dlg.show();
        AED_modalOpen = false;
    }

    // ── Color helpers ────────────────────────────────────────

    function applyColor(el, rgb) {
        try { el.graphics.foregroundColor = el.graphics.newPen(el.graphics.PenType.SOLID_COLOR, rgb, 1); }
        catch (e) {}
    }

    var C_IDLE    = [0.55, 0.55, 0.55];
    var C_RUNNING = [0.4,  0.6,  1.0 ];
    var C_SUCCESS = [0.2,  0.8,  0.4 ];
    var C_ERROR   = [1.0,  0.3,  0.3 ];
    var C_HDR     = [0.5,  0.5,  0.5 ];
    var C_ROW     = [0.75, 0.75, 0.75];
    var C_MOVIE   = [0.4,  0.6,  1.0 ];
    var C_SEQ     = [0.75, 0.75, 0.75];

    // ── UI references (set during buildUI, used by logic) ────
    var stStatus, etJobName, ddPool, ddSecPool, ddGroup, etPriority;
    var queueBody, stConnectNote;
    var settings;

    // ── Status bar ───────────────────────────────────────────

    function setStatus(msg, state) {
        stStatus.text = msg;
        if      (state === "running") applyColor(stStatus, C_RUNNING);
        else if (state === "success") applyColor(stStatus, C_SUCCESS);
        else if (state === "error")   applyColor(stStatus, C_ERROR);
        else                          applyColor(stStatus, C_IDLE);
        try { stStatus.parent.layout.layout(true); } catch (e) {}
    }

    // ── Queue list builder ───────────────────────────────────

    var MONO_FONT = null;

    function buildQueueRows() {
        // Clear existing rows
        while (queueBody.children.length > 0) {
            queueBody.remove(queueBody.children[0]);
        }

        if (itemData.length === 0) {
            var stEmpty = queueBody.add("statictext", undefined, "  No queued items.");
            stEmpty.alignment = ["fill", "top"];
            applyColor(stEmpty, C_IDLE);
            if (MONO_FONT) stEmpty.graphics.font = MONO_FONT;
            try { queueBody.layout.layout(true); } catch(e) {}
            return;
        }

        for (var i = 0; i < itemData.length; i++) {
            (function (d) {
                var typeColor = d.isMovie ? C_MOVIE : C_SEQ;
                var typeLabel = d.isMovie ? "Movie" : "Seq";

                var row = queueBody.add("group");
                row.orientation   = "row";
                row.alignChildren = ["left", "center"];
                row.alignment     = ["fill", "top"];
                row.spacing = 0;

                // Index
                var stIdx = row.add("statictext", undefined, d.rqIndex + ".");
                stIdx.characters = 3;
                if (MONO_FONT) stIdx.graphics.font = MONO_FONT;
                applyColor(stIdx, C_HDR);

                // Type badge (Movie / Seq) — color-coded
                var stType = row.add("statictext", undefined, typeLabel);
                stType.characters = 6;
                if (MONO_FONT) stType.graphics.font = MONO_FONT;
                applyColor(stType, typeColor);

                // Comp name — fills remaining space
                var nameFull = d.compName;
                var stName = row.add("statictext", undefined, nameFull);
                stName.alignment = ["fill", "center"];
                if (nameFull.length > 28) stName.helpTip = nameFull;
                if (MONO_FONT) stName.graphics.font = MONO_FONT;
                applyColor(stName, C_ROW);

                // Frame range — fixed width
                var frameStr = d.startFrame + "\u2013" + d.endFrame;
                var stFrames = row.add("statictext", undefined, frameStr);
                stFrames.characters = 12;
                stFrames.justify    = "right";
                if (MONO_FONT) stFrames.graphics.font = MONO_FONT;
                applyColor(stFrames, C_HDR);

            }(itemData[i]));
        }

        try { queueBody.layout.layout(true); } catch(e) {}
    }

    // ── Auto-connect ─────────────────────────────────────────

    function autoConnect() {
        try {
            var pools  = splitLines(callDeadlineCommand("-pools"));
            var groups = splitLines(callDeadlineCommand("-groups"));
            var maxP   = parseInt(callDeadlineCommand("-getmaximumpriority", true), 10);

            if (!isNaN(maxP) && maxP > 0) MAX_PRIORITY = maxP;

            function repopulate(dd, items, sticky) {
                dd.removeAll();
                for (var i = 0; i < items.length; i++) {
                    if (trim(items[i]) !== "") dd.add("item", trim(items[i]));
                }
                if (dd.items.length === 0) dd.add("item", "none");
                dd.selection = 0;
                for (var j = 0; j < dd.items.length; j++) {
                    if (dd.items[j].text === sticky) { dd.selection = j; break; }
                }
            }

            repopulate(ddPool,    pools,              settings.pool    || "ae");
            repopulate(ddSecPool, [""].concat(pools), settings.secPool || "");
            repopulate(ddGroup,   groups,             settings.group   || "none");

            isConnected = true;
            stConnectNote.text = "Connected";
            applyColor(stConnectNote, C_SUCCESS);

        } catch (e) {
            // Silent failure — dropdowns stay on INI values
            stConnectNote.text = "Not connected";
            applyColor(stConnectNote, C_IDLE);
        }
    }

    // ── Build UI ─────────────────────────────────────────────

    function buildUI(thisObj) {
        var panel = (thisObj instanceof Panel)
            ? thisObj
            : new Window("palette", SCRIPT_NAME, undefined, { resizeable: true });

        panel.orientation   = "column";
        panel.alignChildren = ["fill", "top"];
        panel.spacing = 6;
        panel.margins = 10;

        // Init monospace font after panel context exists
        try {
            MONO_FONT = ScriptUI.newFont("Courier New", ScriptUI.FontStyle.REGULAR, 10);
        } catch (e) { MONO_FONT = null; }

        // ── Toolbar: ⚙ gear + connect status ─────────────────
        var grpToolbar = panel.add("group");
        grpToolbar.orientation   = "row";
        grpToolbar.alignChildren = ["left", "center"];
        grpToolbar.alignment     = ["fill", "top"];
        grpToolbar.spacing = 4;

        var btnSettings = grpToolbar.add("button", undefined, "\u2699");
        btnSettings.preferredSize = [36, 30];
        btnSettings.helpTip       = "Configure additional job settings.";
        btnSettings.onClick = function () {
            AED_modalOpen = true;
            openSettings(settings);
            AED_modalOpen = false;
        };

        stConnectNote = grpToolbar.add("statictext", undefined, "Connecting\u2026");
        stConnectNote.alignment = ["fill", "center"];
        applyColor(stConnectNote, C_IDLE);

        var btnReload = grpToolbar.add("button", undefined, "Reload");
        btnReload.preferredSize = [60, 26];
        btnReload.helpTip       = "Re-read the render queue and reconnect to Deadline.";
        btnReload.onClick = function () {
            itemData = collectQueueItems();
            buildQueueRows();
            relayout();
            autoConnect();
            relayout();
        };

        // ── Job name ──────────────────────────────────────────
        var grpName = panel.add("group");
        grpName.orientation   = "row";
        grpName.alignChildren = ["left", "center"];
        grpName.alignment     = ["fill", "top"];

        var stNameLbl = grpName.add("statictext", undefined, "Job name:");
        stNameLbl.preferredSize = [68, 18];

        var defaultName = (app.project && app.project.file) ? app.project.file.name : "Untitled";
        etJobName = grpName.add("edittext", undefined, defaultName.replace(/%20/g, " "));
        etJobName.alignment = ["fill", "center"];
        etJobName.helpTip   = "Used as the Deadline batch name. Each comp is submitted as a separate job under this batch.";

        // ── Deadline section ──────────────────────────────────
        var pnlDL = panel.add("panel", undefined, "Deadline");
        pnlDL.orientation   = "column";
        pnlDL.alignChildren = ["fill", "top"];
        pnlDL.margins = 10;
        pnlDL.spacing = 6;

        // Pool + Group on one row
        var grpPG = pnlDL.add("group");
        grpPG.orientation   = "row";
        grpPG.alignChildren = ["left", "center"];
        grpPG.alignment     = ["fill", "top"];
        grpPG.spacing = 8;

        grpPG.add("statictext", undefined, "Pool:");
        ddPool = grpPG.add("dropdownlist", undefined);
        ddPool.add("item", settings.pool || "ae");
        ddPool.selection = 0;
        ddPool.preferredSize = [110, 22];

        grpPG.add("statictext", undefined, "Group:");
        ddGroup = grpPG.add("dropdownlist", undefined);
        ddGroup.add("item", settings.group || "none");
        ddGroup.selection = 0;
        ddGroup.preferredSize = [110, 22];

        // Secondary pool — smaller, same row continuation
        var grpSP = pnlDL.add("group");
        grpSP.orientation   = "row";
        grpSP.alignChildren = ["left", "center"];
        grpSP.alignment     = ["fill", "top"];

        grpSP.add("statictext", undefined, "Sec. pool:");
        ddSecPool = grpSP.add("dropdownlist", undefined);
        ddSecPool.add("item", settings.secPool || "");
        ddSecPool.selection  = 0;
        ddSecPool.preferredSize = [110, 22];
        ddSecPool.helpTip    = "Optional secondary pool. Leave blank for none.";

        // Priority
        var grpPri = pnlDL.add("group");
        grpPri.orientation   = "row";
        grpPri.alignChildren = ["left", "center"];
        grpPri.alignment     = ["fill", "top"];

        grpPri.add("statictext", undefined, "Priority:");
        etPriority = grpPri.add("edittext", undefined, settings.priority || "50");
        etPriority.characters = 5;
        etPriority.helpTip    = "0 (lowest) to " + MAX_PRIORITY + " (highest).";

        var slPriority = grpPri.add("slider", undefined, parseInt(settings.priority || "50", 10), 0, MAX_PRIORITY);
        slPriority.alignment = ["fill", "center"];

        // Keep edittext and slider in sync
        etPriority.onChange = function () {
            slPriority.value = clampInt(this.text, 0, MAX_PRIORITY);
            this.text = Math.round(slPriority.value) + "";
        };
        slPriority.onChange = function () {
            etPriority.text = Math.round(this.value) + "";
        };

        // ── Render Queue section ──────────────────────────────
        var pnlQueue = panel.add("panel", undefined, "Render Queue");
        pnlQueue.orientation   = "column";
        pnlQueue.alignChildren = ["fill", "top"];
        pnlQueue.margins = 10;
        pnlQueue.spacing = 4;

        // Column header
        var grpHdr = pnlQueue.add("group");
        grpHdr.orientation   = "row";
        grpHdr.alignChildren = ["left", "center"];
        grpHdr.alignment     = ["fill", "top"];
        grpHdr.spacing = 0;
        grpHdr.margins = [0, 0, 0, 0];

        function makeHdr(parent, label, chars, justify) {
            var el = parent.add("statictext", undefined, label);
            el.characters = chars;
            if (justify) el.justify = justify;
            if (MONO_FONT) el.graphics.font = MONO_FONT;
            applyColor(el, C_HDR);
            return el;
        }

        makeHdr(grpHdr, "#",      3,  "left");
        makeHdr(grpHdr, "Type",   6,  "left");
        var hdrName = grpHdr.add("statictext", undefined, "Comp");
        hdrName.alignment = ["fill", "center"];
        if (MONO_FONT) hdrName.graphics.font = MONO_FONT;
        applyColor(hdrName, C_HDR);
        makeHdr(grpHdr, "Frames", 12, "right");

        // Data rows live in this group — rebuilt by buildQueueRows()
        queueBody = pnlQueue.add("group");
        queueBody.orientation   = "column";
        queueBody.alignChildren = ["fill", "top"];
        queueBody.alignment     = ["fill", "top"];
        queueBody.spacing = 2;

        buildQueueRows();

        // ── Submit button ─────────────────────────────────────
        var btnSubmit = panel.add("button", undefined, "Submit to Deadline");
        btnSubmit.alignment = ["fill", "bottom"];
        btnSubmit.helpTip   = "Save project and submit each queued render queue item as a separate Deadline job.";
        btnSubmit.onClick = function () {
            try { submitJobs(); }
            catch (e) { setStatus("Unexpected error: " + e.toString() + " (line " + e.line + ")", "error"); }
        };

        // ── Status bar ────────────────────────────────────────
        stStatus = panel.add("statictext", undefined, "Ready.");
        stStatus.alignment = ["fill", "bottom"];
        stStatus.justify   = "left";
        applyColor(stStatus, C_IDLE);

        // ── Resize behavior ───────────────────────────────────
        panel.onResizing = panel.onResize = function () { this.layout.resize(); };

        if (panel instanceof Window) {
            panel.minimumSize = [300, panel.preferredSize.height];
            panel.center();
        } else {
            panel.layout.layout(true);
            panel.layout.resize();
        }

        AED_global.panel = panel;
        return panel;
    }

    function relayout() {
        try {
            var p = AED_global.panel;
            if (p) { p.layout.layout(true); p.layout.resize(); }
        } catch (e) {}
    }

    // ── Init ─────────────────────────────────────────────────
    settings = loadSettings();
    var panel = buildUI(thisObj);

    // Auto-connect after UI is built so dropdowns exist to populate
    autoConnect();
    relayout();

    if (panel instanceof Window) panel.show();

}(this));
