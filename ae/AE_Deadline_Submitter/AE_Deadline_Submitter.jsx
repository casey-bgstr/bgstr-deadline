// ── AE Deadline Submitter ─────────────────────────────────────────────────────
// Submits AE render queue items to Thinkbox Deadline as a parallel batch.
// One Deadline job per queued item. Image sequences use Multi-Machine Rendering
// by default; movie outputs render single-machine. Stock Deadline AfterEffects
// plugin on workers — no custom plugin required.
// v0.3.1
// ─────────────────────────────────────────────────────────────────────────────

(function(thisObj) {

    // ── Module state ──────────────────────────────────────────────────────────
    var SCRIPT_NAME     = "AE Deadline Submitter";
    var INI_FILE        = "";
    var tempFolder      = "";
    var maximumPriority = 100;
    var isConnected     = false;
    var itemData        = [];
    var statusLocked    = false; // prevents reloadQueue from overwriting submit results

    // Pool lists — seeded from INI, refreshed live via Connect
    var poolList    = [];
    var secPoolList = [];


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

    function setSliderValue(text, lo, hi, slider) { slider.value = clampValue(parseInt(text), lo, hi); }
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

    // Strip AE's trailing frame number suffix and convert [####] -> ####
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
        var lines = result.replace("\r", "").split("\n");
        for (var k = 0; k < lines.length; k++) {
            var idx = lines[k].indexOf("JobID=");
            if (idx >= 0) return lines[k].substring(idx + 6);
        }
        return "";
    }

    // Extract just the filename from a full output path, preserving bracket notation.
    // e.g. "//server/renders/CompName_v001.[####].exr0001"  ->  "CompName_v001.[####].exr"
    function getOutputFilename(fsName) {
        var p = fsName.replace(/\\/g, "/");
        var fname = p.substring(p.lastIndexOf("/") + 1);
        // Strip trailing frame digits AE appends after the extension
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
        var deadlineBin = $.getenv("DEADLINE_PATH") || "";
        if (deadlineBin == "" && system.osName == "MacOS")
            deadlineBin = system.callSystem("cat /Users/Shared/Thinkbox/DEADLINE_PATH");
        deadlineBin = trim(deadlineBin);

        var exe;
        if (deadlineBin == "")
            exe = "deadlinecommand";
        else if (system.osName == "MacOS")
            exe = deadlineBin + "/deadlinecommand";
        else
            exe = deadlineBin + "\\deadlinecommand.exe";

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

    var initUseCompName     = parseBool(getIniSetting("UseCompName",     "false"));
    var initComment         = getIniSetting("Comment",        "");
    var initPool            = getIniSetting("Pool",           "none");
    var initSecondaryPool   = getIniSetting("SecondaryPool",  "");
    var initPriority        = clampValue(parseInt(getIniSetting("Priority",      "50")),  0,    100);
    var initMachineLimit    = clampValue(parseInt(getIniSetting("MachineLimit",  "0")),   0,   9999);
    var initMachineList     = getIniSetting("MachineList",    "");
    var initIsBlacklist     = parseBool(getIniSetting("IsBlacklist",     "false"));
    var initSubmitSuspended = parseBool(getIniSetting("SubmitSuspended", "false"));
    var initMissingFootage  = parseBool(getIniSetting("MissingFootage",  "false"));
    var initMMREnabled      = parseBool(getIniSetting("MMREnabled",      "true"));
    var initMMRTaskCount    = clampValue(parseInt(getIniSetting("MMRTaskCount",  "5")),   2,   9999);

    // Seed dropdown lists from saved values (populated live on Connect)
    poolList    = [initPool];
    secPoolList = initSecondaryPool ? ["", initSecondaryPool] : [""];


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

            // Image sequences: auto-assign MMR when enabled. Movies: always single-machine.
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
    panel.spacing       = 6;
    panel.margins       = 10;


    // ── Toolbar: gear + connection status ─────────────────────────────────────

    var toolbar = panel.add("group");
    toolbar.orientation   = "row";
    toolbar.alignChildren = ["left", "center"];
    toolbar.alignment     = ["fill", "top"];
    toolbar.spacing       = 6;

    var btnGear  = toolbar.add("button", undefined, "\u2699");
    btnGear.size = [28, 22];
    btnGear.helpTip = "Open settings: Deadline connection, pool, scheduling, image sequence handling, job details.";

    var stConn = toolbar.add("statictext", undefined, "\u25CF Not Connected");
    stConn.alignment = ["left", "center"];
    stConn.graphics.foregroundColor = stConn.graphics.newPen(
        stConn.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

    function updateConnStatus() {
        if (isConnected) {
            stConn.text = "\u25CF Deadline Connected";
            stConn.graphics.foregroundColor = stConn.graphics.newPen(
                stConn.graphics.PenType.SOLID_COLOR, [0.2, 0.8, 0.4], 1);
        } else {
            stConn.text = "\u25CF Not Connected";
            stConn.graphics.foregroundColor = stConn.graphics.newPen(
                stConn.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);
        }
    }

    btnGear.onClick = function() { openSettings(); };


    // ── Job panel: Name + Priority on one row ─────────────────────────────────

    var jobP = panel.add("panel", undefined, "Job");
    jobP.orientation   = "column";
    jobP.alignChildren = ["fill", "top"];
    jobP.margins       = [10, 16, 10, 8];
    jobP.spacing       = 0;

    var jobRow = jobP.add("group");
    jobRow.orientation   = "row";
    jobRow.alignChildren = ["left", "center"];
    jobRow.alignment     = ["fill", "top"];
    jobRow.spacing       = 6;

    var stJobName = jobRow.add("statictext", undefined, "Name");
    stJobName.size = [36, 20];

    var projDisplay = (app.project && app.project.file)
        ? replaceAll(app.project.file.name, "%20", " ") : "Untitled";
    var jobNameEdit = jobRow.add("edittext", undefined, projDisplay);
    jobNameEdit.alignment = ["fill", "center"];
    jobNameEdit.helpTip   = "Job name prefix. Each item submits as \"<prefix> \u2014 <comp> [RQ#]\".";
    jobNameEdit.enabled   = !initUseCompName;

    var stPriLabel = jobRow.add("statictext", undefined, "Priority");
    stPriLabel.size = [46, 20];

    var etPri = jobRow.add("edittext", undefined, initPriority + "");
    etPri.size    = [38, 20];
    etPri.helpTip = "Job priority 0\u2013100 (0\u2009=\u2009lowest).";

    etPri.onChange = function() {
        var v = clampValue(parseInt(this.text), 0, maximumPriority);
        this.text = v + "";
    };


    // ── Queue panel ───────────────────────────────────────────────────────────

    var queueP = panel.add("panel", undefined, "Queue");
    queueP.orientation   = "column";
    queueP.alignChildren = ["fill", "top"];
    queueP.margins       = [10, 16, 10, 8];
    queueP.spacing       = 4;

    // Columns: # | Name | Type | Frames | Filename
    var queueList = queueP.add("listbox", undefined, undefined, {
        numberOfColumns: 5,
        showHeaders:     true,
        columnTitles:    ["#",  "Name",  "Type",   "Frames",  "Filename"],
        columnWidths:    [22,   110,     65,        70,        170]
    });
    queueList.alignment     = ["fill", "fill"];
    queueList.preferredSize = [-1, 180];

    function refreshQueueList() {
        var selIdx = queueList.selection ? queueList.selection.index : undefined;
        queueList.removeAll();
        for (var i = 0; i < itemData.length; i++) {
            var d    = itemData[i];
            var type = d.isMovie ? "Movie" : (d.mode == "Multi" ? "Img (MMR)" : "Image");
            var li   = queueList.add("item", (i + 1) + "");
            li.subItems[0].text = d.compName;
            li.subItems[1].text = type;
            li.subItems[2].text = d.startFrame + "-" + d.endFrame;
            li.subItems[3].text = d.outputFilename;
        }
        if (selIdx != undefined && selIdx >= 0 && selIdx < itemData.length)
            queueList.selection = selIdx;
    }

    // Timestamp sits flush-right below the listbox
    var updateRow = queueP.add("group");
    updateRow.orientation   = "row";
    updateRow.alignChildren = ["right", "center"];
    updateRow.alignment     = ["fill", "top"];
    var stLastUpdate       = updateRow.add("statictext", undefined, "");
    stLastUpdate.alignment = ["right", "center"];
    stLastUpdate.graphics.foregroundColor = stLastUpdate.graphics.newPen(
        stLastUpdate.graphics.PenType.SOLID_COLOR, [0.4, 0.4, 0.4], 1);


    // ── Status bar ────────────────────────────────────────────────────────────

    var stStatus    = panel.add("statictext", undefined, "");
    stStatus.alignment = ["fill", "center"];
    stStatus.justify   = "center";
    // Initial color — idle grey
    stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
        stStatus.graphics.PenType.SOLID_COLOR, [0.55, 0.55, 0.55], 1);

    function setStatus(msg, state) {
        stStatus.text = msg;
        var col;
        if      (state == "running") col = [0.4,  0.6,  1.0 ];
        else if (state == "success") col = [0.2,  0.8,  0.4 ];
        else if (state == "error")   col = [1.0,  0.3,  0.3 ];
        else                         col = [0.55, 0.55, 0.55]; // idle
        stStatus.graphics.foregroundColor = stStatus.graphics.newPen(
            stStatus.graphics.PenType.SOLID_COLOR, col, 1);
    }

    function updateQueueStatus() {
        var n = itemData.length;
        setStatus(n + (n == 1 ? " item queued." : " items queued."), "idle");
    }


    // ── Progress bar ──────────────────────────────────────────────────────────

    var progressBar = panel.add("progressbar", undefined, 0, 100);
    progressBar.alignment = ["fill", "top"];


    // ── Submit button ─────────────────────────────────────────────────────────

    var btnSubmit   = panel.add("button", undefined, "Submit to Deadline");
    btnSubmit.alignment = ["fill", "bottom"];
    btnSubmit.helpTip   = "Save project and submit all queued render queue items to Deadline.";
    btnSubmit.onClick   = function() {
        try { submitMain(); } catch (e) {
            setStatus("Submit error: " + e.message, "error");
            alert(SCRIPT_NAME + " \u2014 submit error:\n" + e.message + "\n(line " + e.line + ")");
        }
    };


    // ── Queue reload ──────────────────────────────────────────────────────────

    function reloadQueue() {
        var prevCount = itemData.length;
        itemData = collectQueueItems(initMMREnabled, initMMRTaskCount);

        if (app.project && app.project.file)
            jobNameEdit.text = replaceAll(app.project.file.name, "%20", " ");

        refreshQueueList();

        // Unlock submit-result status if the queue contents changed
        if (itemData.length != prevCount) statusLocked = false;
        if (!statusLocked) updateQueueStatus();

        var now = new Date();
        var h = now.getHours(), m = now.getMinutes(), s = now.getSeconds();
        stLastUpdate.text = "Updated "
            + (h < 10 ? "0" : "") + h + ":"
            + (m < 10 ? "0" : "") + m + ":"
            + (s < 10 ? "0" : "") + s;
    }


    // ── Settings dialog ───────────────────────────────────────────────────────

    function openSettings() {
        var dlg = new Window("dialog", "Settings", undefined, { resizeable: false });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing       = 8;
        dlg.margins       = 14;

        var DLS = [120, 20]; // label column width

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
            var g = makeRow(parent); addLabel(g, label);
            var et = g.add("edittext", undefined, val + ""); et.alignment = ["fill", "center"];
            return et;
        }
        function makeSliderRow(parent, label, val, lo, hi) {
            var g  = makeRow(parent); addLabel(g, label);
            var et = g.add("edittext", undefined, val + ""); et.size = [42, 20];
            var sl = g.add("slider", undefined, val, lo, hi); sl.alignment = ["fill", "center"];
            et.onChange = function() { setSliderValue(this.text, lo, hi, sl); this.text = Math.round(sl.value) + ""; };
            sl.onChange = function() { et.text = Math.round(this.value) + ""; };
            return { edit: et, slider: sl };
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

        // ── 1. Deadline Connection ─────────────────────────────────────────
        var connP = dlg.add("panel", undefined, "Deadline Connection");
        connP.orientation = "column"; connP.alignChildren = ["fill", "top"];
        connP.margins = [10, 16, 10, 8]; connP.spacing = 6;

        // Connect button sits at the top of this panel
        var connBtnRow = makeRow(connP);
        var btnConnect = connBtnRow.add("button", undefined, "Connect");
        btnConnect.size    = [80, 22];
        btnConnect.helpTip = "Fetch available pools from the Deadline repository.";
        var stDlgConn  = connBtnRow.add("statictext", undefined,
            isConnected ? "Connected" : "Not connected");
        stDlgConn.alignment = ["fill", "center"];
        stDlgConn.graphics.foregroundColor = stDlgConn.graphics.newPen(
            stDlgConn.graphics.PenType.SOLID_COLOR,
            isConnected ? [0.2, 0.8, 0.4] : [0.55, 0.55, 0.55], 1);

        var ddPool    = makeDropdownRow(connP, "Pool",           poolList,    initPool);
        var ddSecPool = makeDropdownRow(connP, "Secondary Pool", secPoolList, initSecondaryPool);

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
                    // Clamp main-panel priority field if it now exceeds the max
                    var curPri = clampValue(parseInt(etPri.text), 0, maximumPriority);
                    etPri.text = curPri + "";
                }

                function repopulate(dd, items, sticky) {
                    dd.removeAll();
                    for (var i = 0; i < items.length; i++) dd.add("item", items[i]);
                    if (dd.items.length == 0) dd.add("item", "none");
                    dd.selection = 0;
                    for (var i = 0; i < dd.items.length; i++)
                        if (dd.items[i].text == sticky) { dd.selection = i; break; }
                }

                poolList    = pools;
                secPoolList = [""].concat(pools);
                repopulate(ddPool,    poolList,    initPool);
                repopulate(ddSecPool, secPoolList, initSecondaryPool);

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

        // ── 2. Job Details ─────────────────────────────────────────────────
        var detP = dlg.add("panel", undefined, "Job Details");
        detP.orientation = "column"; detP.alignChildren = ["fill", "top"];
        detP.margins = [10, 16, 10, 8]; detP.spacing = 6;

        var etComment = makeEditRow(detP, "Comment", initComment);

        var cbUseComp    = detP.add("checkbox", undefined, "Use comp name as job name");
        cbUseComp.value   = initUseCompName;
        cbUseComp.helpTip = "When on, each job is named by its comp name alone, ignoring the project file prefix.";

        var cbMissing    = detP.add("checkbox", undefined, "Continue on missing footage");
        cbMissing.value   = initMissingFootage;
        cbMissing.helpTip = "Allow aerender to continue if footage files are missing on the worker.";

        // ── 3. Workers ─────────────────────────────────────────────────────
        var workP = dlg.add("panel", undefined, "Workers");
        workP.orientation = "column"; workP.alignChildren = ["fill", "top"];
        workP.margins = [10, 16, 10, 8]; workP.spacing = 6;

        var mlRow = makeSliderRow(workP, "Machine Limit", initMachineLimit, 0, 9999);
        mlRow.edit.helpTip   = "Maximum number of machines that can work on a single job (0 = unlimited).";
        mlRow.slider.helpTip = "Maximum number of machines that can work on a single job (0 = unlimited).";

        // Machine List — expanded: label on its own row, full-width edittext below
        var mlLabelRow = makeRow(workP);
        mlLabelRow.add("statictext", undefined, "Machine List");
        var mlInputRow = makeRow(workP);
        var etMachList = mlInputRow.add("edittext", undefined, initMachineList);
        etMachList.alignment = ["fill", "center"];
        etMachList.helpTip   = "Comma-separated list of machine names for allow/deny filtering.";
        var btMachBrowse = mlInputRow.add("button", undefined, "\u2026");
        btMachBrowse.size    = [28, 20];
        btMachBrowse.helpTip = "Browse Deadline machine list.";
        btMachBrowse.onClick = function() {
            var r = callDeadlineCommand('-selectmachinelist "' + etMachList.text + '"').replace(/[\r\n]/g, "");
            if (r.indexOf("Action was cancelled by user") == -1) etMachList.text = r;
        };

        var flagRow = makeRow(workP); flagRow.spacing = 16;
        var cbDenyList  = flagRow.add("checkbox", undefined, "Machine list is deny list");
        cbDenyList.value  = initIsBlacklist;
        var cbSuspended = flagRow.add("checkbox", undefined, "Submit as suspended");
        cbSuspended.value = initSubmitSuspended;

        // ── 4. Image Sequence Handling ─────────────────────────────────────
        var mmrP = dlg.add("panel", undefined, "Image Sequence Handling");
        mmrP.orientation = "column"; mmrP.alignChildren = ["fill", "top"];
        mmrP.margins = [10, 16, 10, 8]; mmrP.spacing = 6;

        var cbMMR    = mmrP.add("checkbox", undefined, "Multi-Machine Rendering (MMR) by default");
        cbMMR.value   = initMMREnabled;
        cbMMR.helpTip = "Image sequences are submitted with MMR active \u2014 frames distributed across workers in parallel.\nRequires \"Skip Existing Files\" in each comp's Render Settings.";

        var mmrTaskRow  = makeSliderRow(mmrP, "Worker count", initMMRTaskCount, 2, 9999);
        mmrTaskRow.edit.helpTip   = "Number of Deadline tasks to split the frame range across.";
        mmrTaskRow.slider.helpTip = "Number of Deadline tasks to split the frame range across.";
        mmrTaskRow.edit.enabled   = initMMREnabled;
        mmrTaskRow.slider.enabled = initMMREnabled;

        cbMMR.onClick = function() {
            mmrTaskRow.edit.enabled   = this.value;
            mmrTaskRow.slider.enabled = this.value;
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
            initPool            = ddPool.selection    ? ddPool.selection.text    : initPool;
            initSecondaryPool   = ddSecPool.selection ? ddSecPool.selection.text : "";
            initComment         = etComment.text;
            initUseCompName     = cbUseComp.value;
            initMissingFootage  = cbMissing.value;
            initMachineLimit    = clampValue(parseInt(mlRow.edit.text),         0, 9999);
            initMachineList     = etMachList.text;
            initIsBlacklist     = cbDenyList.value;
            initSubmitSuspended = cbSuspended.value;
            initMMREnabled      = cbMMR.value;
            initMMRTaskCount    = clampValue(parseInt(mmrTaskRow.edit.text),    2, 9999);

            setIniSetting("Pool",            initPool);
            setIniSetting("SecondaryPool",   initSecondaryPool);
            setIniSetting("Priority",        clampValue(parseInt(etPri.text), 0, maximumPriority) + "");
            setIniSetting("Comment",         initComment);
            setIniSetting("UseCompName",     toBooleanString(initUseCompName));
            setIniSetting("MissingFootage",  toBooleanString(initMissingFootage));
            setIniSetting("MachineLimit",    initMachineLimit    + "");
            setIniSetting("MachineList",     initMachineList);
            setIniSetting("IsBlacklist",     toBooleanString(initIsBlacklist));
            setIniSetting("SubmitSuspended", toBooleanString(initSubmitSuspended));
            setIniSetting("MMREnabled",      toBooleanString(initMMREnabled));
            setIniSetting("MMRTaskCount",    initMMRTaskCount    + "");

            // Reflect use-comp-name state back on the main panel
            jobNameEdit.enabled = !initUseCompName;
            dlg.close(1);
        };

        dlg.center();
        var result = dlg.show();

        // Refresh toolbar dot and queue after dialog closes
        updateConnStatus();
        reloadQueue();
        return result;
    }


    // ── Submit logic ──────────────────────────────────────────────────────────

    function submitMain() {
        statusLocked = false; // Reset any previous submit result so reloadQueue can update
        reloadQueue();

        if (!app.project)       { alert("A project must be open."); return; }
        if (!app.project.file)  { alert("Save the project before submitting."); return; }
        if (GetQueuedCompCount() == 0) { alert("No items are queued in the render queue."); return; }

        var ws = checkForWhiteSpaceCompName();
        if (ws.length > 0)  { alert("Comp names with leading/trailing whitespace:\n"  + ws.join("\n")); return; }
        var il = checkForIllegalCharCompName();
        if (il.length > 0)  { alert("Comp names with illegal characters:\n"           + il.join("\n")); return; }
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

        var anyMulti = false;
        for (var i = 0; i < itemData.length; i++) if (itemData[i].mode == "Multi") { anyMulti = true; break; }
        if (anyMulti && !confirm("Multi-Machine Rendering is active for image sequence items.\n" +
                                 "\"Skip Existing Files\" must be enabled in each comp's Render Settings. Confirmed?"))
            return;

        app.project.save(app.project.file);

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

        var pri   = clampValue(parseInt(etPri.text), 0, maximumPriority);
        var numOK = 0, lastResult = "";

        setStatus("Submitting " + itemData.length + " job" + (itemData.length == 1 ? "" : "s") + "\u2026", "running");

        for (var i = 0; i < itemData.length; i++) {
            var d  = itemData[i];
            var rq = app.project.renderQueue.item(d.rqIndex);
            if (rq.status != RQItemStatus.QUEUED) continue;

            progressBar.value = Math.round(i * 100 / (itemData.length + 1));

            var jn = initUseCompName
                ? d.compName + " [RQ" + d.rqIndex + "]"
                : jobNameEdit.text + " \u2014 " + d.compName + " [RQ" + d.rqIndex + "]";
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
            si.writeln("SecondaryPool=" + initSecondaryPool);
            si.writeln("Priority="      + pri);
            si.writeln("ConcurrentTasks=1");
            si.writeln(initIsBlacklist ? "Blacklist=" + initMachineList : "Whitelist=" + initMachineList);
            if (initSubmitSuspended) si.writeln("InitialStatus=Suspended");

            if (d.isMovie) {
                // Movie: one task, forced single-machine
                si.writeln("Frames="      + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize=1000000");
                si.writeln("MachineLimit=1");
            } else if (d.mode == "Multi") {
                // MMR: N tasks, each machine picks up frames via skip-existing
                si.writeln("Frames=1-"    + d.taskCount);
                si.writeln("ChunkSize=1");
                si.writeln("MachineLimit=0");
                si.writeln("ExtraInfoKeyValue0=FrameRangeOverride=" + d.startFrame + "-" + d.endFrame);
            } else {
                // Single: full frame range as one task on one machine
                si.writeln("Frames="      + d.startFrame + "-" + d.endFrame);
                si.writeln("ChunkSize="   + (d.endFrame - d.startFrame + 1));
                si.writeln("MachineLimit=" + initMachineLimit);
            }

            for (var j = 1; j <= rq.numOutputModules; j++)
                si.writeln("OutputFilename" + (j - 1) + "=" + cleanOutputPath(rq.outputModule(j).file.fsName));
            si.close();

            // ── PluginInfo ─────────────────────────────────────────────────
            var pi = File(tf + "ae_plugin_info.job"); pi.open("w");
            pi.writeln("SceneFile="  + ppath);
            pi.writeln("Comp="       + d.compName);
            pi.writeln("RQIndex="    + d.rqIndex);
            pi.writeln("Output="     + rq.outputModule(1).file.fsName);
            if (d.mode == "Multi") {
                pi.writeln("MultiMachineMode=True");
                pi.writeln("MultiMachineStartFrame=" + d.startFrame);
                pi.writeln("MultiMachineEndFrame="   + d.endFrame);
            } else {
                pi.writeln("MultiMachineMode=false");
            }
            pi.writeln("Version="              + aeVer);
            pi.writeln("SubmittedFromVersion="  + app.version);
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

            lastResult = callDeadlineCommand('"' + si.fsName + '" "' + pi.fsName + '"');
            if (lastResult.indexOf("Result=Success") >= 0) numOK++;
        }

        progressBar.value = 100;

        // Show result in status bar, lock it until queue changes
        var failed = itemData.length - numOK;
        if (numOK == itemData.length) {
            setStatus(numOK + (numOK == 1 ? " job" : " jobs") + " submitted successfully.", "success");
        } else if (numOK == 0) {
            setStatus("All " + itemData.length + " jobs failed to submit.", "error");
        } else {
            setStatus(numOK + " submitted, " + failed + " failed.", "error");
        }
        statusLocked = true;

        if (itemData.length == 1) alert(lastResult);
        else alert("Submitted " + numOK + " of " + itemData.length + " jobs successfully.");
    }


    // ── Auto-reload render queue every second ─────────────────────────────────

    app.__aeSubmitReload = reloadQueue;
    var reloadTaskId = app.scheduleTask(
        "try { if (app.__aeSubmitReload) app.__aeSubmitReload(); } catch(e) {}",
        1000, true);


    // ── Auto-connect on load ──────────────────────────────────────────────────
    // Fires once ~400 ms after panel build, giving the UI time to render first.
    // system.callSystem blocks during the call; status shows "Connecting..." meanwhile.

    app.__aeSubmitAutoConnect = function() {
        setStatus("Connecting to Deadline\u2026", "running");
        try {
            var pools = deadlineStringToArray(callDeadlineCommand("-pools"));
            var maxP  = parseInt(callDeadlineCommand("-getmaximumpriority"));

            if (!isNaN(maxP) && maxP > 0) {
                maximumPriority = maxP;
                etPri.text = clampValue(parseInt(etPri.text), 0, maximumPriority) + "";
            }

            poolList    = pools;
            secPoolList = [""].concat(pools);
            isConnected = true;
            updateConnStatus();
            // Don't set status here — next reloadQueue tick will show queue count
            statusLocked = false;
        } catch (e) {
            isConnected = false;
            updateConnStatus();
            setStatus("Deadline failed to connect.", "error");
            // Not locked — next queue change will clear the error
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
    updateQueueStatus();   // show initial queue count before connect fires
    updateConnStatus();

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
