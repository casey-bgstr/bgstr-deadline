// ============================================================
//  SubmitAEToDeadline.jsx  v1.2
//  Submits each queued AE render queue item as a separate
//  Deadline job, batched under a single BatchName.
//  Uses the stock Deadline AfterEffects plugin on workers.
// ============================================================

// ── Global bridge for app.scheduleTask (Phase 2) ────────────
var AED_global    = {};
var AED_modalOpen = false;

(function (thisObj) {

    // ── Constants ────────────────────────────────────────────
    var SCRIPT_NAME  = "Submit AE to Deadline";
    var INI_FILENAME = "ae_deadline_submit.ini";
    var MAX_PRIORITY = 100;

    // ── State — plain objects, no hidden UI elements ─────────
    var isConnected  = false;
    var repoPath     = "";          // Deadline repository root
    var workerNames  = [];          // worker names on selected pool
    var workersCollapsed = false;
    var itemData     = [];
    var tempFolder   = "";

    // Pool/group selections stored here; synced from/to Settings dialog
    var currentPool    = "";
    var currentSecPool = "";
    var currentGroup   = "";

    // ── INI persistence ──────────────────────────────────────

    function getIniPath() {
        var base = $.getenv("APPDATA") || $.getenv("HOME") || "";
        var sep  = (system.osName === "MacOS") ? "/" : "\\";
        return base + sep + INI_FILENAME;
    }

    function getIniSetting(key, def) {
        var val = def;
        var f   = new File(getIniPath());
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
        var lines = toLineArray(existing);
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

    function trim(s)  { return (s + "").replace(/^\s+|\s+$/g, ""); }

    function toLineArray(str) {
        str = str.replace(/\r/g, "");
        var raw = str.split("\n");
        var out = [];
        for (var i = 0; i < raw.length - 1; i++) {
            if (trim(raw[i]) !== "") out.push(raw[i]);
        }
        return out;
    }

    function replaceAll(str, find, rep) {
        var r = str; var i = r.indexOf(find);
        while (i !== -1) { r = r.replace(find, rep); i = r.indexOf(find); }
        return r;
    }

    function parseBool(v)       { v = (v + "").toLowerCase(); return v === "1" || v === "t" || v === "true"; }
    function toBoolStr(v)       { return v ? "true" : "false"; }
    function isLocal(p)         { var d = (p+"").substring(0,1).toLowerCase(); return d==="c"||d==="d"||d==="e"; }
    function truncatePath(p, n) { return p.length <= n ? p : "\u2026" + p.substring(p.length - (n - 1)); }
    function trimIllegal(s)     { return s.replace(/([\*\?\|:\"<>\/\\%])/g, ""); }

    function clampInt(val, lo, hi) {
        var n = parseInt(val, 10);
        if (isNaN(n) || n < lo) return lo;
        if (n > hi) return hi;
        return n;
    }

    function setSliderValue(text, lo, hi, slider) { slider.value = clampInt(text, lo, hi); }

    function IsMovieFormat(ext) {
        if (!ext) return false;
        ext = ext.toLowerCase();
        return (ext==="mov"||ext==="avi"||ext==="mp4"||ext==="mxf"||
                ext==="mpg"||ext==="mpeg"||ext==="wmv"||ext==="gif"||
                ext==="wav"||ext==="mp3"||ext==="m4a"||ext==="rm" ||
                ext==="flc"||ext==="flm"||ext==="vdr"||ext==="dvs"||
                ext==="fb" ||ext==="omf"||ext==="omfi"||ext==="stm"||
                ext==="tar"||ext==="vpr"||ext==="img");
    }

    // ── Deadline integration ─────────────────────────────────

    function callDeadlineCommand(args, stripNewlines) {
        var bin = trim($.getenv("DEADLINE_PATH") || "");
        if (bin === "" && system.osName === "MacOS") {
            bin = trim(system.callSystem("cat /Users/Shared/Thinkbox/DEADLINE_PATH"));
        }
        var exe = (bin === "")
            ? "deadlinecommand"
            : (system.osName === "MacOS" ? bin + "/deadlinecommand" : bin + "\\deadlinecommand.exe");

        var result = system.callSystem("\"" + exe + "\" " + args);

        if (system.osName === "MacOS") {
            result = cleanOutput(result, "Could not set X local modifiers");
            result = cleanOutput(result, "Could not find platform independent libraries");
            result = cleanOutput(result, "Could not find platform dependent libraries");
            result = cleanOutput(result, "Consider setting $PYTHONHOME to");
            result = cleanOutput(result, "using built-in colorscheme");
        } else {
            result = cleanOutput(result, "Qt: Untested Windows version");
        }

        if (stripNewlines) result = result.replace(/\n/g,"").replace(/\r/g,"");
        return result;
    }

    function cleanOutput(result, txt) {
        var idx = result.indexOf(txt);
        if (idx >= 0) { var eol = result.indexOf("\n", idx); if (eol >= 0) return result.substring(eol + 1); }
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

    // ── Deadline connection ──────────────────────────────────

    function connectToDeadline() {
        try {
            var pools  = toLineArray(callDeadlineCommand("-pools"));
            var groups = toLineArray(callDeadlineCommand("-groups"));
            var maxP   = parseInt(callDeadlineCommand("-getmaximumpriority", true), 10);

            if (!isNaN(maxP) && maxP > 0) {
                MAX_PRIORITY = maxP;
                if (slPriority) {
                    slPriority.maxvalue = MAX_PRIORITY;
                    if (slPriority.value > MAX_PRIORITY) {
                        slPriority.value = Math.round(MAX_PRIORITY / 2);
                        etPriority.text  = slPriority.value + "";
                    }
                }
            }

            // Persist discovered pool/group lists for the Settings dialog
            AED_global.pools  = pools;
            AED_global.groups = groups;

            // Apply sticky selections, defaulting pool to "ae"
            currentPool    = currentPool    || "ae";
            currentSecPool = currentSecPool || "";
            currentGroup   = currentGroup   || "none";

            // Validate stickies against live lists — fall back gracefully
            if (!listContains(pools, currentPool)) currentPool = pools.length > 0 ? pools[0] : "ae";
            if (!listContains(groups, currentGroup)) currentGroup = groups.length > 0 ? groups[0] : "none";

            // Fetch workers for the selected pool
            workerNames = fetchWorkers(currentPool);

            // Fetch repo path
            repoPath = trim(callDeadlineCommand("GetRepositoryRoot", true));

            isConnected = true;
            return { ok: true, pools: pools.length, groups: groups.length, workers: workerNames.length };
        } catch (e) {
            isConnected = false;
            return { ok: false, error: e.message || e.toString() };
        }
    }

    function fetchWorkers(pool) {
        try {
            var args = (pool && pool !== "" && pool !== "none")
                ? "-GetSlaveNames " + pool
                : "-GetSlaveNames";
            var raw = callDeadlineCommand(args);
            return toLineArray(raw);
        } catch (e) { return []; }
    }

    function listContains(arr, val) {
        for (var i = 0; i < arr.length; i++) { if (arr[i] === val) return true; }
        return false;
    }

    // ── Queue introspection ──────────────────────────────────

    function collectQueueItems() {
        var items = [];
        if (!app.project) return items;
        var rq = app.project.renderQueue;
        for (var i = 1; i <= rq.numItems; i++) {
            var rqItem = rq.item(i);
            if (rqItem.status !== RQItemStatus.QUEUED) continue;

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

            var isMovie = false, outputPath = "";
            try {
                outputPath = rqItem.outputModule(1).file.fsName;
                var dot = outputPath.lastIndexOf(".");
                if (dot >= 0 && IsMovieFormat(outputPath.substring(dot + 1))) isMovie = true;
            } catch (e) {}

            items.push({
                rqIndex: i, compName: rqItem.comp.name,
                startFrame: sf, endFrame: ef,
                outputPath: outputPath, numOutputModules: rqItem.numOutputModules,
                isMovie: isMovie
            });
        }
        return items;
    }

    // ── Validation ───────────────────────────────────────────

    function checkDuplicateComps() {
        var rq = app.project.renderQueue;
        for (var i = 1; i < rq.numItems; i++) {
            if (rq.item(i).status !== RQItemStatus.QUEUED) continue;
            var n1 = rq.item(i).comp.name;
            for (var j = i + 1; j <= rq.numItems; j++) {
                if (rq.item(j).status !== RQItemStatus.QUEUED) continue;
                if (n1 === rq.item(j).comp.name) return true;
            }
        }
        return false;
    }

    function checkWhitespace() {
        var bad = [], rq = app.project.renderQueue;
        for (var i = 1; i <= rq.numItems; i++) {
            if (rq.item(i).status !== RQItemStatus.QUEUED) continue;
            var n = rq.item(i).comp.name;
            if (n !== trim(n)) bad.push(n);
        }
        return bad;
    }

    function checkIllegalChars() {
        var bad = [], rq = app.project.renderQueue;
        for (var i = 1; i <= rq.numItems; i++) {
            if (rq.item(i).status !== RQItemStatus.QUEUED) continue;
            var n = rq.item(i).comp.name;
            if (trimIllegal(n) !== n) bad.push(n);
        }
        return bad;
    }

    // ── Submit logic ─────────────────────────────────────────

    function submitJobs() {
        if (!isConnected) {
            setStatus("Connecting to Deadline\u2026", "running");
            var cr = connectToDeadline();
            rebuildWorkersSection();
            relayout();
            if (!cr.ok) {
                setStatus("Cannot connect to Deadline: " + (cr.error || "unknown"), "error");
                return;
            }
            stConnectNote.text = "Deadline Connected";
            applyColor(stConnectNote, C_SUCCESS);
        }

        if (!app.project)      { setStatus("No project is open.", "error"); return; }
        if (!app.project.file) { setStatus("Save the project before submitting.", "error"); return; }
        if (itemData.length === 0) { setStatus("No queued items in the render queue.", "error"); return; }

        var ws = checkWhitespace();
        if (ws.length > 0) { setStatus("Comp name has whitespace: " + ws[0], "error"); return; }
        var il = checkIllegalChars();
        if (il.length > 0) { setStatus("Illegal characters in comp name: " + il[0], "error"); return; }
        if (checkDuplicateComps()) { setStatus("Duplicate comp names in queue.", "error"); return; }

        for (var v = 0; v < itemData.length; v++) {
            if (itemData[v].startFrame > itemData[v].endFrame) {
                setStatus("Invalid frame range for: " + itemData[v].compName, "error"); return;
            }
        }

        for (var lc = 0; lc < itemData.length; lc++) {
            if (isLocal(itemData[lc].outputPath)) {
                AED_modalOpen = true;
                var okOut = confirm("Output for '" + itemData[lc].compName + "' is on a local drive.\nWorkers may not reach it.\n\nContinue anyway?");
                AED_modalOpen = false;
                if (!okOut) { setStatus("Submission cancelled.", "idle"); return; }
                break;
            }
        }
        if (isLocal(app.project.file.fsName)) {
            AED_modalOpen = true;
            var okProj = confirm("Project is on a local drive.\nWorkers may not reach it.\n\nContinue anyway?");
            AED_modalOpen = false;
            if (!okProj) { setStatus("Submission cancelled.", "idle"); return; }
        }

        setStatus("Saving project\u2026", "running");
        app.project.save(app.project.file);

        var s        = settings;
        var pool     = currentPool    || "ae";
        var secPool  = currentSecPool || "";
        var group    = currentGroup   || "none";
        var pri      = clampInt(etPriority.text, 0, MAX_PRIORITY);
        var ml       = clampInt(s.machineLimit, 0, 9999);
        var tt       = clampInt(s.taskTimeout,  0, 9999);
        var batch    = replaceAll(trim(etJobName.text) || app.project.file.name, "%20", " ");
        var projPath = app.project.file.fsName;
        var tf       = getTempFolder();

        var aeVer = app.version.substring(0, app.version.indexOf("x"));
        while (aeVer.indexOf(".") !== aeVer.lastIndexOf(".")) {
            aeVer = aeVer.substring(0, aeVer.lastIndexOf("."));
        }

        var numOK = 0;
        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var rq = app.project.renderQueue.item(d.rqIndex);
            if (rq.status !== RQItemStatus.QUEUED) continue;

            setStatus("Submitting " + (i + 1) + " of " + itemData.length + "\u2026", "running");

            var jn = batch + " \u2014 " + d.compName + " [RQ" + d.rqIndex + "]";

            // ── JobInfo ──────────────────────────────────────
            var si = new File(tf + "ae_job_info.job");
            si.open("w");
            si.writeln("Plugin=AfterEffects");
            si.writeln("Name=" + jn);
            si.writeln("BatchName=" + batch);
            si.writeln("Comment="    + (s.comment    || ""));
            si.writeln("Department=" + (s.department || ""));
            si.writeln("Pool="       + pool);
            if (trim(secPool) !== "") si.writeln("SecondaryPool=" + secPool);
            si.writeln("Group="    + group);
            si.writeln("Priority=" + pri);
            si.writeln("ConcurrentTasks=1");
            si.writeln("MachineLimit=" + ml);
            if (tt > 0) si.writeln("TaskTimeoutMinutes=" + tt);
            if (trim(s.limitGroups)  !== "") si.writeln("LimitGroups="  + s.limitGroups);
            if (trim(s.machineList)  !== "") {
                si.writeln((parseBool(s.isDenyList) ? "Blacklist=" : "Whitelist=") + s.machineList);
            }
            if (parseBool(s.submitSuspended)) si.writeln("InitialStatus=Suspended");

            si.writeln("Frames="    + d.startFrame + "-" + d.endFrame);
            si.writeln("ChunkSize=" + (d.endFrame - d.startFrame + 1));

            for (var j = 1; j <= rq.numOutputModules; j++) {
                try {
                    var omPath = rq.outputModule(j).file.fsName.replace(/\[#/g,"#").replace(/#\]/g,"#");
                    si.writeln("OutputFilename" + (j - 1) + "=" + omPath);
                } catch (e) {}
            }
            si.close();

            // ── PluginInfo ───────────────────────────────────
            var pi = new File(tf + "ae_plugin_info.job");
            pi.open("w");
            pi.writeln("Comp="     + d.compName);
            pi.writeln("RQIndex="  + d.rqIndex);
            try {
                pi.writeln("Output=" + rq.outputModule(1).file.fsName.replace(/\[#/g,"#").replace(/#\]/g,"#"));
            } catch (e) { pi.writeln("Output="); }
            pi.writeln("MultiMachineMode=false");
            pi.writeln("Version="              + aeVer);
            pi.writeln("SubmittedFromVersion=" + app.version);
            pi.writeln("MultiProcess=false");
            pi.writeln("ContinueOnMissingFootage=" + toBoolStr(parseBool(s.missingFootage)));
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

            var result = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '" "' + projPath + '"');
            if (result.indexOf("Result=Success") >= 0) {
                numOK++;
            } else {
                setStatus("Failed on '" + d.compName + "': " + trim(result), "error");
                return;
            }
        }

        saveSettings();
        var total = itemData.length;
        setStatus("Submitted " + numOK + " of " + total + " job" + (total !== 1 ? "s" : "") + ".", "success");
    }

    // ── Settings persistence ─────────────────────────────────

    function loadSettings() {
        currentPool    = getIniSetting("Pool",    "ae");
        currentSecPool = getIniSetting("SecPool", "");
        currentGroup   = getIniSetting("Group",   "none");
        return {
            priority:        getIniSetting("Priority",        "50"),
            comment:         getIniSetting("Comment",         ""),
            department:      getIniSetting("Department",      ""),
            machineLimit:    getIniSetting("MachineLimit",    "0"),
            taskTimeout:     getIniSetting("TaskTimeout",     "0"),
            limitGroups:     getIniSetting("LimitGroups",     ""),
            machineList:     getIniSetting("MachineList",     ""),
            isDenyList:      getIniSetting("IsDenyList",      "false"),
            submitSuspended: getIniSetting("SubmitSuspended", "false"),
            missingFootage:  getIniSetting("MissingFootage",  "false")
        };
    }

    function saveSettings() {
        setIniSetting("Pool",            currentPool);
        setIniSetting("SecPool",         currentSecPool);
        setIniSetting("Group",           currentGroup);
        setIniSetting("Priority",        trim(etPriority.text));
        setIniSetting("Comment",         settings.comment);
        setIniSetting("Department",      settings.department);
        setIniSetting("MachineLimit",    settings.machineLimit);
        setIniSetting("TaskTimeout",     settings.taskTimeout);
        setIniSetting("LimitGroups",     settings.limitGroups);
        setIniSetting("MachineList",     settings.machineList);
        setIniSetting("IsDenyList",      settings.isDenyList);
        setIniSetting("SubmitSuspended", settings.submitSuspended);
        setIniSetting("MissingFootage",  settings.missingFootage);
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
    var C_HDR     = [0.45, 0.45, 0.45];
    var C_ROW     = [0.7,  0.7,  0.7 ];
    var C_DIM     = [0.4,  0.4,  0.4 ];

    // ── UI references ────────────────────────────────────────
    var stStatus, etJobName, etPriority, slPriority, stConnectNote;
    var queueList;
    var pnlWorkers, workersBody;  // Workers section container refs
    var settings;
    var MONO_FONT = null;

    // ── Status bar ───────────────────────────────────────────

    function setStatus(msg, state) {
        stStatus.text = msg;
        if      (state === "running") applyColor(stStatus, C_RUNNING);
        else if (state === "success") applyColor(stStatus, C_SUCCESS);
        else if (state === "error")   applyColor(stStatus, C_ERROR);
        else                          applyColor(stStatus, C_IDLE);
        try { stStatus.parent.layout.layout(true); } catch (e) {}
    }

    // ── Queue list ───────────────────────────────────────────

    function refreshQueueList() {
        queueList.removeAll();
        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            // item.text = col 0 (#); subItems[0..2] = cols 1-3
            var li = queueList.add("item", d.rqIndex + "");
            li.subItems[0].text = d.isMovie ? "Movie" : "Image";
            li.subItems[1].text = d.compName;
            li.subItems[2].text = d.startFrame + "\u2013" + d.endFrame;
        }
    }

    // ── Workers section rebuild ──────────────────────────────
    // Called after connect or collapse toggle.
    // Clears and repopulates workersBody; updates section header.

    function rebuildWorkersSection() {
        if (!workersBody) return;

        // Clear data rows
        while (workersBody.children.length > 0) {
            workersBody.remove(workersBody.children[0]);
        }

        if (workersCollapsed) {
            try { workersBody.layout.layout(true); } catch(e) {}
            return;
        }

        if (!isConnected) {
            var stNA = workersBody.add("statictext", undefined, "  Connect to Deadline to see workers.");
            stNA.alignment = ["fill", "top"];
            if (MONO_FONT) stNA.graphics.font = MONO_FONT;
            applyColor(stNA, C_DIM);
        } else if (workerNames.length === 0) {
            var stNone = workersBody.add("statictext", undefined, "  No workers found on pool '" + currentPool + "'.");
            stNone.alignment = ["fill", "top"];
            if (MONO_FONT) stNone.graphics.font = MONO_FONT;
            applyColor(stNone, C_DIM);
        } else {
            for (var i = 0; i < workerNames.length; i++) {
                var stW = workersBody.add("statictext", undefined, "  \u25CF  " + workerNames[i]);
                stW.alignment = ["fill", "top"];
                if (MONO_FONT) stW.graphics.font = MONO_FONT;
                applyColor(stW, C_ROW);
            }
        }

        try { workersBody.layout.layout(true); } catch(e) {}
    }

    // ── Settings dialog ──────────────────────────────────────

    function openSettings() {
        var s   = settings;
        var dlg = new Window("dialog", "Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing = 10;
        dlg.margins = 14;

        var LW = 138;
        function makeRow(parent) {
            var g = parent.add("group");
            g.orientation = "row"; g.alignChildren = ["left","center"]; g.alignment = ["fill","top"];
            return g;
        }
        function addLabel(parent, text) {
            var lbl = parent.add("statictext", undefined, text);
            lbl.preferredSize = [LW, 18];
            return lbl;
        }
        function makeBrowse(parent, flag, editRef) {
            var btn = parent.add("button", undefined, "\u2026");
            btn.preferredSize = [26, 20];
            btn.helpTip = "Browse using Deadline\u2019s built-in selector.";
            btn.onClick = function () {
                var r = trim(callDeadlineCommand(flag + " \"" + editRef.text + "\"", true));
                if (r.indexOf("Action was cancelled") === -1 && r !== "") editRef.text = r;
            };
            return btn;
        }
        function makeSliderRow(parent, labelText, initVal, lo, hi, tip) {
            var g = makeRow(parent);
            addLabel(g, labelText);
            var et = g.add("edittext", undefined, initVal + "");
            et.characters = 6;
            if (tip) et.helpTip = tip;
            var sl = g.add("slider", undefined, initVal, lo, hi);
            sl.alignment = ["fill", "center"];
            et.onChange = function () { setSliderValue(this.text, lo, hi, sl); this.text = Math.round(sl.value) + ""; };
            sl.onChange = function () { et.text = Math.round(this.value) + ""; };
            return { edit: et, slider: sl };
        }
        function makeDropdown(parent, labelText, items, selected) {
            var g = makeRow(parent);
            addLabel(g, labelText);
            var dd = g.add("dropdownlist", undefined);
            dd.alignment = ["fill", "center"];
            for (var i = 0; i < items.length; i++) {
                if (trim(items[i]) !== "") dd.add("item", trim(items[i]));
            }
            if (dd.items.length === 0) dd.add("item", selected || "none");
            dd.selection = 0;
            for (var j = 0; j < dd.items.length; j++) {
                if (dd.items[j].text === selected) { dd.selection = j; break; }
            }
            return dd;
        }

        // ── Job Scheduling ────────────────────────────────────
        var pnlSched = dlg.add("panel", undefined, "Job Scheduling");
        pnlSched.orientation = "column"; pnlSched.alignChildren = ["fill","top"];
        pnlSched.margins = 10; pnlSched.spacing = 5;

        var poolList  = (AED_global.pools  && AED_global.pools.length  > 0) ? AED_global.pools  : [currentPool    || "ae"];
        var groupList = (AED_global.groups && AED_global.groups.length > 0) ? AED_global.groups : [currentGroup   || "none"];
        var secList   = [""].concat(poolList);

        var dlgPool    = makeDropdown(pnlSched, "Pool:",            poolList,  currentPool);
        var dlgSecPool = makeDropdown(pnlSched, "Secondary Pool:",  secList,   currentSecPool);
        var dlgGroup   = makeDropdown(pnlSched, "Group:",           groupList, currentGroup);

        var mlRow = makeSliderRow(pnlSched, "Machine Limit:",      clampInt(s.machineLimit, 0, 9999), 0, 9999, "0 = no limit.");
        var ttRow = makeSliderRow(pnlSched, "Task Timeout (min):", clampInt(s.taskTimeout,  0, 9999), 0, 9999, "0 = no timeout.");

        var gLimits = makeRow(pnlSched);
        addLabel(gLimits, "Limits:");
        var etLimits = gLimits.add("edittext", undefined, s.limitGroups || "");
        etLimits.alignment = ["fill","center"];
        etLimits.helpTip   = "Comma-separated Deadline limit group names.";
        makeBrowse(gLimits, "-selectlimitgroups", etLimits);

        var gML = makeRow(pnlSched);
        addLabel(gML, "Machine List:");
        var etMachineList = gML.add("edittext", undefined, s.machineList || "");
        etMachineList.alignment = ["fill","center"];
        etMachineList.helpTip   = "Use \u2026 to select machines from Deadline.";
        makeBrowse(gML, "-selectmachinelist", etMachineList);

        var gCB = pnlSched.add("group");
        gCB.orientation = "column"; gCB.alignChildren = ["left","top"];
        var cbDeny = gCB.add("checkbox", undefined, "Machine list is a deny list");
        cbDeny.value   = parseBool(s.isDenyList);
        cbDeny.helpTip = "When checked, listed machines are blocked rather than exclusively allowed.";
        var cbSusp = gCB.add("checkbox", undefined, "Submit as suspended");
        cbSusp.value   = parseBool(s.submitSuspended);
        cbSusp.helpTip = "Job must be manually resumed in Deadline Monitor.";

        // ── Job Details ───────────────────────────────────────
        var pnlDetails = dlg.add("panel", undefined, "Job Details");
        pnlDetails.orientation = "column"; pnlDetails.alignChildren = ["fill","top"];
        pnlDetails.margins = 10; pnlDetails.spacing = 5;

        var gComment = makeRow(pnlDetails);
        addLabel(gComment, "Comment:");
        var etComment = gComment.add("edittext", undefined, s.comment || "");
        etComment.alignment = ["fill","center"];

        var gDept = makeRow(pnlDetails);
        addLabel(gDept, "Department:");
        var etDept = gDept.add("edittext", undefined, s.department || "");
        etDept.alignment = ["fill","center"];

        var gMisc = pnlDetails.add("group");
        gMisc.orientation = "column"; gMisc.alignChildren = ["left","top"];
        var cbMissing = gMisc.add("checkbox", undefined, "Continue on missing footage");
        cbMissing.value   = parseBool(s.missingFootage);
        cbMissing.helpTip = "aerender continues rendering even if source footage is missing.";

        // ── Deadline Connection ───────────────────────────────
        var pnlConn = dlg.add("panel", undefined, "Deadline Connection");
        pnlConn.orientation = "column"; pnlConn.alignChildren = ["fill","top"];
        pnlConn.margins = 10; pnlConn.spacing = 6;

        var gConnBtn = makeRow(pnlConn);
        var btnConnect = gConnBtn.add("button", undefined, "Connect to Deadline");
        btnConnect.preferredSize = [160, 24];
        var stConnDlg = gConnBtn.add("statictext", undefined,
            isConnected ? "Connected" : "Not connected");
        stConnDlg.alignment = ["fill","center"];
        applyColor(stConnDlg, isConnected ? C_SUCCESS : C_IDLE);

        // Deadline repo path — shown inline, read-only
        var stRepo = pnlConn.add("statictext", undefined,
            repoPath !== "" ? repoPath : "(not connected)");
        stRepo.alignment = ["fill","top"];
        stRepo.helpTip   = "Deadline repository path.";
        applyColor(stRepo, C_DIM);

        btnConnect.onClick = function () {
            btnConnect.enabled = false;
            stConnDlg.text = "Connecting\u2026";
            applyColor(stConnDlg, C_RUNNING);
            try { dlg.layout.layout(true); } catch(e) {}

            var res = connectToDeadline();
            if (res.ok) {
                stConnDlg.text = "Connected (" + res.pools + " pools, " + res.groups + " groups, " + res.workers + " workers)";
                applyColor(stConnDlg, C_SUCCESS);
                stRepo.text = repoPath !== "" ? repoPath : "(unavailable)";
                applyColor(stRepo, C_DIM);

                // Refresh pool/group dropdowns in this dialog from newly fetched lists
                function resyncDD(dd, newItems, sticky) {
                    dd.removeAll();
                    for (var xi = 0; xi < newItems.length; xi++) {
                        if (trim(newItems[xi]) !== "") dd.add("item", trim(newItems[xi]));
                    }
                    if (dd.items.length === 0) dd.add("item", "none");
                    dd.selection = 0;
                    for (var xj = 0; xj < dd.items.length; xj++) {
                        if (dd.items[xj].text === sticky) { dd.selection = xj; break; }
                    }
                }
                var pl = AED_global.pools  || [];
                var gl = AED_global.groups || [];
                resyncDD(dlgPool,    pl,            currentPool);
                resyncDD(dlgSecPool, [""].concat(pl), currentSecPool);
                resyncDD(dlgGroup,   gl,            currentGroup);

                stConnectNote.text = "Deadline Connected";
                applyColor(stConnectNote, C_SUCCESS);
                rebuildWorkersSection();
                relayout();
            } else {
                stConnDlg.text = "Failed: " + (res.error || "unknown");
                applyColor(stConnDlg, C_ERROR);
                stConnectNote.text = "Not connected";
                applyColor(stConnectNote, C_IDLE);
            }
            btnConnect.enabled = true;
            try { dlg.layout.layout(true); } catch(e) {}
        };

        // ── Buttons ───────────────────────────────────────────
        var btnRow = dlg.add("group");
        btnRow.orientation = "row"; btnRow.alignment = ["fill","bottom"]; btnRow.alignChildren = ["right","center"];
        var btnCancel = btnRow.add("button", undefined, "Cancel", { name: "cancel" });
        var btnSave   = btnRow.add("button", undefined, "Save",   { name: "ok"     });

        btnSave.onClick = function () {
            currentPool    = dlgPool.selection    ? dlgPool.selection.text    : currentPool;
            currentSecPool = dlgSecPool.selection ? dlgSecPool.selection.text : currentSecPool;
            currentGroup   = dlgGroup.selection   ? dlgGroup.selection.text   : currentGroup;

            s.comment         = etComment.text;
            s.department      = etDept.text;
            s.machineLimit    = Math.round(mlRow.slider.value) + "";
            s.taskTimeout     = Math.round(ttRow.slider.value) + "";
            s.limitGroups     = etLimits.text;
            s.machineList     = etMachineList.text;
            s.isDenyList      = toBoolStr(cbDeny.value);
            s.submitSuspended = toBoolStr(cbSusp.value);
            s.missingFootage  = toBoolStr(cbMissing.value);
            saveSettings();
            dlg.close(1);
        };
        btnCancel.onClick = function () { dlg.close(0); };

        dlg.center();
        AED_modalOpen = true;
        dlg.show();
        AED_modalOpen = false;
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

        try { MONO_FONT = ScriptUI.newFont("Courier New", ScriptUI.FontStyle.REGULAR, 10); }
        catch (e) { MONO_FONT = null; }

        // ── Toolbar ───────────────────────────────────────────
        var grpToolbar = panel.add("group");
        grpToolbar.orientation = "row"; grpToolbar.alignChildren = ["left","center"];
        grpToolbar.alignment   = ["fill","top"]; grpToolbar.spacing = 6;

        var btnGear = grpToolbar.add("button", undefined, "\u2699");
        btnGear.preferredSize = [36, 30];
        btnGear.helpTip = "Configure pools, groups, scheduling, and other job settings.";
        btnGear.onClick = function () {
            AED_modalOpen = true;
            openSettings();
            AED_modalOpen = false;
        };

        stConnectNote = grpToolbar.add("statictext", undefined, "Connecting\u2026");
        stConnectNote.alignment = ["fill", "center"];
        applyColor(stConnectNote, C_IDLE);

        // ── Deadline section (job name + priority) ────────────
        var pnlDL = panel.add("panel", undefined, "Deadline");
        pnlDL.orientation = "column"; pnlDL.alignChildren = ["fill","top"];
        pnlDL.margins = 10; pnlDL.spacing = 6;

        var LW = 68;

        var gName = pnlDL.add("group");
        gName.orientation = "row"; gName.alignChildren = ["left","center"]; gName.alignment = ["fill","top"];
        var stNL = gName.add("statictext", undefined, "Job name:");
        stNL.preferredSize = [LW, 18];
        var defaultName = (app.project && app.project.file) ? replaceAll(app.project.file.name, "%20", " ") : "Untitled";
        etJobName = gName.add("edittext", undefined, defaultName);
        etJobName.alignment = ["fill","center"];
        etJobName.helpTip   = "Deadline batch name. Each queued item is submitted as a separate job under this batch.";

        var gPri = pnlDL.add("group");
        gPri.orientation = "row"; gPri.alignChildren = ["left","center"]; gPri.alignment = ["fill","top"];
        var stPL = gPri.add("statictext", undefined, "Priority:");
        stPL.preferredSize = [LW, 18];
        etPriority = gPri.add("edittext", undefined, settings.priority || "50");
        etPriority.characters = 5;
        etPriority.helpTip    = "0 (lowest) to " + MAX_PRIORITY + " (highest).";
        slPriority = gPri.add("slider", undefined, parseInt(settings.priority || "50", 10), 0, MAX_PRIORITY);
        slPriority.alignment  = ["fill","center"];
        etPriority.onChange = function () { slPriority.value = clampInt(this.text, 0, MAX_PRIORITY); this.text = Math.round(slPriority.value) + ""; };
        slPriority.onChange = function () { etPriority.text  = Math.round(this.value) + ""; };

        // ── Workers section ───────────────────────────────────
        pnlWorkers = panel.add("panel", undefined, undefined);
        pnlWorkers.orientation = "column"; pnlWorkers.alignChildren = ["fill","top"];
        pnlWorkers.margins = 8; pnlWorkers.spacing = 2;
        pnlWorkers.alignment = ["fill","top"];

        // Collapsible header row
        var grpWHdr = pnlWorkers.add("group");
        grpWHdr.orientation = "row"; grpWHdr.alignChildren = ["left","center"];
        grpWHdr.alignment   = ["fill","top"]; grpWHdr.spacing = 4;

        var stWArrow = grpWHdr.add("statictext", undefined, workersCollapsed ? "\u25B8" : "\u25BE");
        stWArrow.preferredSize = [14, 14];
        if (MONO_FONT) stWArrow.graphics.font = MONO_FONT;
        applyColor(stWArrow, C_HDR);

        var stWHdr = grpWHdr.add("statictext", undefined, "Workers");
        stWHdr.alignment = ["fill","center"];
        applyColor(stWHdr, C_HDR);

        function onWorkerToggle() {
            workersCollapsed = !workersCollapsed;
            stWArrow.text = workersCollapsed ? "\u25B8" : "\u25BE";
            rebuildWorkersSection();
            relayout();
        }
        stWArrow.addEventListener("mousedown", function(e) { if (e.button === 0) onWorkerToggle(); });
        stWHdr.addEventListener( "mousedown", function(e) { if (e.button === 0) onWorkerToggle(); });

        // Data rows container
        workersBody = pnlWorkers.add("group");
        workersBody.orientation = "column"; workersBody.alignChildren = ["fill","top"];
        workersBody.alignment   = ["fill","top"]; workersBody.spacing = 1;

        // ── Render Queue section ──────────────────────────────
        var pnlQueue = panel.add("panel", undefined, "Render Queue");
        pnlQueue.orientation = "column"; pnlQueue.alignChildren = ["fill","top"];
        pnlQueue.margins = 10; pnlQueue.spacing = 6;

        queueList = pnlQueue.add("listbox", undefined, undefined, {
            numberOfColumns: 4,
            showHeaders:     true,
            columnTitles:    ["#",  "Type", "Comp Name", "Frames"],
            columnWidths:    [28,   56,      190,          80]
        });
        queueList.alignment    = ["fill","fill"];
        queueList.preferredSize = [-1, 280];

        var btnReloadQ = pnlQueue.add("button", undefined, "Reload queue");
        btnReloadQ.alignment = ["fill","top"];
        btnReloadQ.helpTip   = "Re-read the AE render queue without reconnecting to Deadline.";
        btnReloadQ.onClick = function () {
            itemData = collectQueueItems();
            if (app.project && app.project.file) etJobName.text = replaceAll(app.project.file.name, "%20", " ");
            refreshQueueList();
            setStatus(itemData.length + " item" + (itemData.length !== 1 ? "s" : "") + " loaded.", "idle");
            relayout();
        };

        // ── Submit button + status bar ────────────────────────
        var btnSubmit = panel.add("button", undefined, "Submit to Deadline");
        btnSubmit.alignment = ["fill","bottom"];
        btnSubmit.helpTip   = "Submit each queued render queue item as a separate Deadline job.";
        btnSubmit.onClick   = function () {
            try { submitJobs(); }
            catch (e) { setStatus("Error: " + e.toString() + " (line " + e.line + ")", "error"); }
        };

        stStatus = panel.add("statictext", undefined, "Ready.");
        stStatus.alignment = ["fill","bottom"];
        stStatus.justify   = "left";
        applyColor(stStatus, C_IDLE);

        // ── Resize ────────────────────────────────────────────
        panel.onResizing = panel.onResize = function () { this.layout.resize(); };
        if (panel instanceof Window) {
            panel.minimumSize = [320, panel.preferredSize.height];
            panel.center();
        } else {
            panel.layout.layout(true);
            panel.layout.resize();
        }

        AED_global.panel = panel;
        return panel;
    }

    function relayout() {
        try { var p = AED_global.panel; if (p) { p.layout.layout(true); p.layout.resize(); } }
        catch (e) {}
    }

    // ── Init ─────────────────────────────────────────────────

    settings = loadSettings();
    var panel = buildUI(thisObj);

    // Load queue immediately — independent of Deadline connection
    itemData = collectQueueItems();
    refreshQueueList();

    // Populate initial workers section placeholder before connecting
    rebuildWorkersSection();

    // Auto-connect silently
    var cr = connectToDeadline();
    if (cr.ok) {
        stConnectNote.text = "Deadline Connected";
        applyColor(stConnectNote, C_SUCCESS);
    } else {
        stConnectNote.text = "Not connected";
        applyColor(stConnectNote, C_IDLE);
    }

    // Rebuild workers section with results (or empty state)
    rebuildWorkersSection();
    relayout();

    if (panel instanceof Window) panel.show();

}(this));
