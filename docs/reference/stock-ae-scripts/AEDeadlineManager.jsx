// ============================================================
//  AEDeadlineManager.jsx  v1.0
//  Submits each queued AE render queue item as a separate
//  Deadline job, grouped under a single BatchName so all
//  comps render in parallel across the farm.
//
//  Uses the stock AfterEffects Deadline plugin on workers.
//  Place in: {DeadlineRepository}/submission/AfterEffectsAerender/Main/
//  or in After Effects / Scripts /
// ============================================================

(function (thisObj) {

    var SCRIPT_NAME    = "AE Deadline Manager";
    var SETTINGS_FILE  = "ae_aerender_submission.ini";

    // ── Default sticky settings ──────────────────────────────
    var settings = {
        Department:             "",
        Pool:                   "none",
        SecondaryPool:          "",
        Group:                  "none",
        Priority:               50,
        MachineLimit:           0,
        TaskTimeout:            0,
        LimitGroups:            "",
        MachineList:            "",
        IsBlacklist:            false,
        SubmitSuspended:        false,
        SubmitScene:            true,
        MultiProcess:           false,
        MissingFootage:         false,
        MemoryManagement:       false,
        ImageCachePercentage:   100,
        MaxMemoryPercentage:    100
    };

    var maxPriority  = 100;
    var settingsPath = "";

    // ── Deadline integration ─────────────────────────────────

    // Locates and calls deadlinecommand, returns trimmed stdout.
    // Ported from the stock SubmitAEToDeadline.jsx.
    function callDeadlineCommand(args, hideWindow) {
        var deadlineBin = "";
        try {
            if (system.osName === "MacOS") {
                var deadlinePathFile = new File("/Users/Shared/Thinkbox/DEADLINE_PATH");
                if (deadlinePathFile.exists) {
                    deadlinePathFile.open("r");
                    deadlineBin = deadlinePathFile.read().replace(/\n|\r/g, "");
                    deadlinePathFile.close();
                }
            } else {
                // Windows: read DEADLINE_PATH env var via temp bat file
                var sysTemp = "C:/Windows/Temp/deadlinepath.txt";
                system.callSystem("cmd.exe /c echo %DEADLINE_PATH% > \"" + sysTemp + "\"");
                var pathFile = new File(sysTemp);
                if (pathFile.exists) {
                    pathFile.open("r");
                    deadlineBin = pathFile.read().replace(/\n|\r/g, "").replace(/\s+$/, "");
                    pathFile.close();
                }
            }
        } catch (e) { /* will fall back to PATH */ }

        var deadlineExe;
        if (system.osName === "MacOS") {
            deadlineExe = (deadlineBin !== "")
                ? deadlineBin + "/deadlinecommand"
                : "deadlinecommand";
        } else {
            deadlineExe = (deadlineBin !== "")
                ? "\"" + deadlineBin + "\\deadlinecommand.exe\""
                : "deadlinecommand.exe";
        }

        var cmd;
        if (system.osName === "MacOS") {
            cmd = deadlineExe + " " + args;
        } else {
            if (hideWindow) {
                cmd = "cmd.exe /c \"" + deadlineExe + " " + args + " > NUL 2>&1\"";
            } else {
                cmd = "cmd.exe /c " + deadlineExe + " " + args;
            }
        }

        var output = system.callSystem(cmd);
        if (!output) return "";

        // Strip Qt/Python noise lines that can pollute stdout
        var lines   = output.split("\n");
        var cleaned = [];
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i];
            if (l.indexOf("QWidget:") >= 0) continue;
            if (l.indexOf("QAction:") >= 0) continue;
            if (l.indexOf("PYTHONPATH") >= 0) continue;
            if (l.replace(/\s/g, "") === "") continue;
            cleaned.push(l);
        }
        return cleaned.join("\n").replace(/^\s+|\s+$/g, "");
    }

    // ── Startup validation ───────────────────────────────────

    function runStartupChecks() {
        if (!app.project) {
            alert("No project is open. Please open an After Effects project first.");
            return false;
        }
        if (!app.project.file) {
            alert("Please save your project before submitting to Deadline.");
            return false;
        }

        var rq = app.project.renderQueue;
        var queued = [];
        for (var i = 1; i <= rq.numItems; i++) {
            if (rq.item(i).status === RQItemStatus.QUEUED) queued.push(rq.item(i));
        }
        if (queued.length === 0) {
            alert("No queued items found in the Render Queue.\nMark at least one item as Queued and try again.");
            return false;
        }

        // Check for duplicate comp names among queued items
        var seen = {};
        for (var q = 0; q < queued.length; q++) {
            var name = queued[q].comp.name;
            if (seen[name]) {
                alert("Duplicate comp name detected in the Render Queue: \"" + name + "\"\n" +
                      "All queued comps must have unique names.");
                return false;
            }
            seen[name] = true;
        }

        // Check for whitespace or illegal path characters in comp names
        for (var c = 0; c < queued.length; c++) {
            var cname = queued[c].comp.name;
            if (cname !== cname.replace(/^\s+|\s+$/, "")) {
                alert("Comp name has leading or trailing whitespace: \"" + cname + "\"\nPlease rename it before submitting.");
                return false;
            }
        }

        return true;
    }

    // ── Temp directory ───────────────────────────────────────

    function getTempFolder() {
        var raw = callDeadlineCommand("GetCurrentUserHomeDirectory");
        raw = raw.replace(/\r|\n/g, "");
        var sep = (system.osName === "MacOS") ? "/" : "\\";
        var path = raw + sep + "temp" + sep;
        new Folder(path).create();
        return path;
    }

    // ── AE version string (e.g. "24.6") ─────────────────────

    function getAEVersion() {
        var v = app.version.substring(0, app.version.indexOf("x"));
        while (v.indexOf(".") !== v.lastIndexOf(".")) {
            v = v.substring(0, v.lastIndexOf("."));
        }
        return v.replace(/\.$/, "");
    }

    // ── Frame range for a render queue item ──────────────────

    function getFrameRange(item) {
        var fd          = item.comp.frameDuration;
        var frameOffset = app.project.displayStartFrame || 0;
        var startFrame, endFrame;

        if (item.comp.displayStartTime !== undefined) {
            startFrame = frameOffset
                + Math.round(item.comp.displayStartTime / fd)
                + Math.round(item.timeSpanStart / fd);
            endFrame   = startFrame + Math.round(item.timeSpanDuration / fd) - 1;
        } else {
            startFrame = frameOffset + Math.round(item.comp.workAreaStart / fd);
            endFrame   = startFrame + Math.round(item.comp.workAreaDuration / fd) - 1;
        }
        return { start: startFrame, end: endFrame };
    }

    // ── Detect movie container output (needs ChunkSize override) ──

    var MOVIE_EXTS = { mov:1, mp4:1, m4v:1, avi:1, mxf:1, wmv:1, flv:1, f4v:1 };
    function isMovieOutput(filePath) {
        var ext = filePath.replace(/.*\./, "").toLowerCase();
        return MOVIE_EXTS[ext] === 1;
    }

    // Strip frame-number tokens from an output path for Deadline OutputFilename
    // e.g. /out/frame_[####].exr  →  /out/frame_#.exr
    function cleanOutputPath(p) {
        return p.replace(/\[#+\]/g, "#").replace(/\[#/g, "#").replace(/#\]/g, "#");
    }

    // ── File I/O helpers ─────────────────────────────────────

    function writeFile(path, text) {
        var f = new File(path);
        f.open("w");
        f.write(text);
        f.close();
    }

    function readFile(path) {
        var f = new File(path);
        if (!f.exists) return "";
        f.open("r");
        var t = f.read();
        f.close();
        return t;
    }

    // ── Sticky settings INI ──────────────────────────────────

    function getSettingsFilePath() {
        if (settingsPath) return settingsPath;
        var dir = callDeadlineCommand("GetSettingsDirectory").replace(/\r|\n/g, "");
        if (!dir) return "";
        var sep = (system.osName === "MacOS") ? "/" : "\\";
        settingsPath = dir + sep + SETTINGS_FILE;
        return settingsPath;
    }

    function loadSettings() {
        var path = getSettingsFilePath();
        if (!path) return;
        var raw  = readFile(path);
        if (!raw) return;

        var lines = raw.split("\n");
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].replace(/\r/g, "").replace(/^\s+|\s+$/, "");
            var eq   = line.indexOf("=");
            if (eq < 0) continue;
            var key = line.substring(0, eq);
            var val = line.substring(eq + 1);

            if (settings[key] !== undefined) {
                // Coerce to correct type based on default
                if (typeof settings[key] === "boolean") {
                    settings[key] = (val.toLowerCase() === "true");
                } else if (typeof settings[key] === "number") {
                    var n = parseFloat(val);
                    if (!isNaN(n)) settings[key] = n;
                } else {
                    settings[key] = val;
                }
            }
        }
    }

    function saveSettings() {
        var path = getSettingsFilePath();
        if (!path) return;
        var lines = [];
        for (var key in settings) {
            if (settings.hasOwnProperty(key)) lines.push(key + "=" + String(settings[key]));
        }
        writeFile(path, lines.join("\n"));
    }

    // ── Populate dropdowns from Deadline ────────────────────

    function populateDropdown(dd, items, selectedValue) {
        dd.removeAll();
        for (var i = 0; i < items.length; i++) {
            dd.add("item", items[i]);
        }
        // Try to restore saved selection
        for (var j = 0; j < dd.items.length; j++) {
            if (dd.items[j].text === selectedValue) {
                dd.selection = j;
                return;
            }
        }
        if (dd.items.length > 0) dd.selection = 0;
    }

    function getDeadlineList(flag) {
        var raw = callDeadlineCommand(flag);
        if (!raw) return [];
        var items = [];
        var lines = raw.split("\n");
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i].replace(/\r/g, "").replace(/^\s+|\s+$/, "");
            if (l) items.push(l);
        }
        return items;
    }

    // ── Build queued item list for preview ──────────────────

    function getQueuedItems() {
        var rq    = app.project.renderQueue;
        var items = [];
        for (var i = 1; i <= rq.numItems; i++) {
            var item = rq.item(i);
            if (item.status !== RQItemStatus.QUEUED) continue;

            var fr      = getFrameRange(item);
            var outputs = [];
            for (var j = 1; j <= item.numOutputModules; j++) {
                var omFile = item.outputModules[j].file;
                if (omFile) outputs.push(omFile.fsName);
            }
            items.push({
                rqIndex:   i,
                compName:  item.comp.name,
                startFrame: fr.start,
                endFrame:   fr.end,
                outputs:   outputs
            });
        }
        return items;
    }

    // ── Core submission logic ────────────────────────────────

    function submitJobs(ui) {
        // Collect current UI values into settings
        settings.Department           = ui.etDepartment.text;
        settings.Pool                 = ui.ddPool.selection ? ui.ddPool.selection.text : "none";
        settings.SecondaryPool        = ui.ddSecPool.selection ? ui.ddSecPool.selection.text : "";
        settings.Group                = ui.ddGroup.selection ? ui.ddGroup.selection.text : "none";
        settings.Priority             = parseInt(ui.etPriority.text, 10) || 50;
        settings.MachineLimit         = parseInt(ui.etMachineLimit.text, 10) || 0;
        settings.TaskTimeout          = parseInt(ui.etTaskTimeout.text, 10) || 0;
        settings.LimitGroups          = ui.etLimits.text;
        settings.MachineList          = ui.etMachineList.text;
        settings.IsBlacklist          = ui.cbDenyList.value;
        settings.SubmitSuspended      = ui.cbSuspended.value;
        settings.SubmitScene          = ui.cbSubmitScene.value;
        settings.MultiProcess         = ui.cbMultiProcess.value;
        settings.MissingFootage       = ui.cbMissingFootage.value;
        settings.MemoryManagement     = ui.cbMemory.value;
        settings.ImageCachePercentage = parseInt(ui.etImageCache.text, 10) || 100;
        settings.MaxMemoryPercentage  = parseInt(ui.etMaxMem.text, 10) || 100;

        var jobName     = ui.etJobName.text.replace(/^\s+|\s+$/, "");
        var comment     = ui.etComment.text;
        var batchName   = app.project.file.displayName.replace(/\.aep$/i, "");
        var projectPath = app.project.file.fsName;
        var aeVersion   = getAEVersion();
        var tempFolder  = getTempFolder();

        // Save the project before submitting
        setStatus(ui.stStatus, "Saving project\u2026", "running");
        try {
            app.project.save(app.project.file);
        } catch (e) {
            setStatus(ui.stStatus, "Save failed: " + e.toString(), "error");
            return;
        }

        var items      = getQueuedItems();
        var numTotal   = items.length;
        var numSuccess = 0;
        var lastResult = "";

        for (var k = 0; k < items.length; k++) {
            var it       = items[k];
            var frames   = it.startFrame + "-" + it.endFrame;
            var totalFrames = it.endFrame - it.startFrame + 1;

            // Movie detection — force single-task on movie outputs
            var isMovie   = false;
            for (var oi = 0; oi < it.outputs.length; oi++) {
                if (isMovieOutput(it.outputs[oi])) { isMovie = true; break; }
            }
            var chunkSize  = isMovie ? 1000000 : totalFrames;
            var machLimit  = isMovie ? 1 : settings.MachineLimit;

            // ── Submit info ──────────────────────────────────
            var submitLines = [
                "Plugin=AfterEffects",
                "Name=" + jobName + " - " + it.compName,
                "BatchName=" + batchName,
                "Comment=" + comment,
                "Department=" + settings.Department,
                "Group=" + settings.Group,
                "Pool=" + settings.Pool,
                "SecondaryPool=" + settings.SecondaryPool,
                "Priority=" + settings.Priority,
                "TaskTimeoutMinutes=" + settings.TaskTimeout,
                "MachineLimit=" + machLimit,
                "ConcurrentTasks=1",
                "Frames=" + frames,
                "ChunkSize=" + chunkSize
            ];

            if (settings.LimitGroups)
                submitLines.push("LimitGroups=" + settings.LimitGroups);
            if (settings.MachineList) {
                if (settings.IsBlacklist)
                    submitLines.push("Blacklist=" + settings.MachineList);
                else
                    submitLines.push("Whitelist=" + settings.MachineList);
            }
            if (settings.SubmitSuspended)
                submitLines.push("InitialStatus=Suspended");

            for (var opi = 0; opi < it.outputs.length; opi++) {
                submitLines.push("OutputFilename" + opi + "=" + cleanOutputPath(it.outputs[opi]));
            }

            // ── Plugin info ──────────────────────────────────
            var pluginLines = [];
            if (!settings.SubmitScene)
                pluginLines.push("SceneFile=" + projectPath);

            pluginLines = pluginLines.concat([
                "Comp=" + it.compName,
                "Version=" + aeVersion,
                "SubmittedFromVersion=" + app.version,
                "MultiProcess=" + (settings.MultiProcess ? "true" : "false"),
                "ContinueOnMissingFootage=" + (settings.MissingFootage ? "true" : "false"),
                "MemoryManagement=" + (settings.MemoryManagement ? "true" : "false"),
                "ImageCachePercentage=" + settings.ImageCachePercentage,
                "MaxMemoryPercentage=" + settings.MaxMemoryPercentage,
                "IgnoreMissingLayerDependenciesErrors=false",
                "IgnoreMissingEffectReferencesErrors=false",
                "FailOnWarnings=false",
                "OverrideFailOnExistingAEProcess=false",
                "FailOnExistingAEProcess=false",
                "MinFileSize=0",
                "DeleteFilesUnderMinSize=false",
                "LocalRendering=false"
            ]);

            var submitPath = tempFolder + "ae_submit_info_" + k + ".job";
            var pluginPath = tempFolder + "ae_plugin_info_" + k + ".job";

            writeFile(submitPath, submitLines.join("\n"));
            writeFile(pluginPath, pluginLines.join("\n"));

            setStatus(ui.stStatus, "Submitting " + (k + 1) + " of " + numTotal + "\u2026", "running");

            var cmdArgs = "\"" + submitPath + "\" \"" + pluginPath + "\"";
            if (settings.SubmitScene)
                cmdArgs += " \"" + projectPath + "\"";

            lastResult = callDeadlineCommand(cmdArgs);

            if (lastResult.indexOf("Result=Success") >= 0) numSuccess++;
        }

        if (numTotal === 1) {
            // Show full Deadline response for a single job
            if (numSuccess === 1)
                setStatus(ui.stStatus, "Submitted 1 job successfully.", "success");
            else
                setStatus(ui.stStatus, "Submission failed. See alert.", "error");
            alert(lastResult);
        } else {
            if (numSuccess === numTotal) {
                setStatus(ui.stStatus, "Submitted " + numSuccess + " of " + numTotal + " jobs.", "success");
            } else {
                setStatus(ui.stStatus, "Submitted " + numSuccess + " of " + numTotal + " jobs. Check alerts.", "error");
                alert("Submitted " + numSuccess + " of " + numTotal + " jobs successfully.\n\nLast response:\n" + lastResult);
            }
        }
    }

    // ── Status helper ────────────────────────────────────────

    function setStatus(st, msg, state) {
        st.text = msg;
        var col;
        if (state === "running") col = [0.4, 0.6, 1.0];
        else if (state === "success") col = [0.2, 0.8, 0.4];
        else if (state === "error") col = [1.0, 0.3, 0.3];
        else col = [0.6, 0.6, 0.6];
        try {
            st.graphics.foregroundColor = st.graphics.newPen(st.graphics.PenType.SOLID_COLOR, col, 1);
            st.parent.layout.layout(true);
        } catch (e) {}
    }

    // ── Synchronized slider ↔ edittext ──────────────────────
    // Keep a slider and edittext in sync; clamp to [min, max].
    function linkSliderEdit(sl, et, minVal, maxVal) {
        sl.onChanging = function () {
            var v = Math.round(this.value);
            if (v < minVal) v = minVal;
            if (v > maxVal) v = maxVal;
            et.text = String(v);
        };
        et.onChanging = function () {
            var v = parseInt(this.text, 10);
            if (isNaN(v)) return;
            if (v < minVal) v = minVal;
            if (v > maxVal) v = maxVal;
            sl.value = v;
        };
    }

    // ── Build UI ─────────────────────────────────────────────

    function buildUI() {
        var dlg = new Window("palette", "AE Deadline Manager", undefined, { resizeable: true });
        dlg.orientation   = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing = 8;
        dlg.margins = 12;

        // ── Job Description ──────────────────────────────────
        var pnlJob = dlg.add("panel", undefined, "Job");
        pnlJob.orientation   = "column";
        pnlJob.alignChildren = ["fill", "top"];
        pnlJob.margins = 10;
        pnlJob.spacing = 5;

        function makeRow(parent, label) {
            var g = parent.add("group");
            g.orientation   = "row";
            g.alignChildren = ["left", "center"];
            g.spacing = 6;
            var st = g.add("statictext", undefined, label);
            st.preferredSize.width = 80;
            return g;
        }

        var rowJobName = makeRow(pnlJob, "Job name:");
        var etJobName  = rowJobName.add("edittext", undefined,
            app.project.file ? app.project.file.displayName.replace(/\.aep$/i, "") : "");
        etJobName.alignment = ["fill", "center"];
        etJobName.helpTip   = "Base name for submitted jobs. Each job will be named: {Job name} - {Comp name}.";

        var rowComment = makeRow(pnlJob, "Comment:");
        var etComment  = rowComment.add("edittext", undefined, "");
        etComment.alignment = ["fill", "center"];

        var rowDept = makeRow(pnlJob, "Department:");
        var etDepartment = rowDept.add("edittext", undefined, settings.Department);
        etDepartment.alignment = ["fill", "center"];

        // ── Scheduling ───────────────────────────────────────
        var pnlSched = dlg.add("panel", undefined, "Scheduling");
        pnlSched.orientation   = "column";
        pnlSched.alignChildren = ["fill", "top"];
        pnlSched.margins = 10;
        pnlSched.spacing = 5;

        var rowPool = makeRow(pnlSched, "Pool:");
        var ddPool  = rowPool.add("dropdownlist", undefined, ["none"]);
        ddPool.alignment = ["fill", "center"];

        var rowSecPool = makeRow(pnlSched, "Sec. pool:");
        var ddSecPool  = rowSecPool.add("dropdownlist", undefined, [""]);
        ddSecPool.alignment = ["fill", "center"];

        var rowGroup = makeRow(pnlSched, "Group:");
        var ddGroup  = rowGroup.add("dropdownlist", undefined, ["none"]);
        ddGroup.alignment = ["fill", "center"];

        // Priority row
        var rowPri = pnlSched.add("group");
        rowPri.orientation = "row";
        rowPri.alignChildren = ["left", "center"];
        rowPri.spacing = 6;
        var stPriLabel = rowPri.add("statictext", undefined, "Priority:");
        stPriLabel.preferredSize.width = 80;
        var etPriority = rowPri.add("edittext", undefined, String(settings.Priority));
        etPriority.characters = 4;
        var slPriority = rowPri.add("slider", undefined, settings.Priority, 0, maxPriority);
        slPriority.alignment = ["fill", "center"];
        linkSliderEdit(slPriority, etPriority, 0, maxPriority);

        // Machine limit row
        var rowML = pnlSched.add("group");
        rowML.orientation = "row";
        rowML.alignChildren = ["left", "center"];
        rowML.spacing = 6;
        var stMLLabel = rowML.add("statictext", undefined, "Machine limit:");
        stMLLabel.preferredSize.width = 80;
        var etMachineLimit = rowML.add("edittext", undefined, String(settings.MachineLimit));
        etMachineLimit.characters = 4;
        var slMachineLimit = rowML.add("slider", undefined, settings.MachineLimit, 0, 50);
        slMachineLimit.alignment = ["fill", "center"];
        linkSliderEdit(slMachineLimit, etMachineLimit, 0, 50);

        // Task timeout row
        var rowTO = pnlSched.add("group");
        rowTO.orientation = "row";
        rowTO.alignChildren = ["left", "center"];
        rowTO.spacing = 6;
        var stTOLabel = rowTO.add("statictext", undefined, "Timeout (min):");
        stTOLabel.preferredSize.width = 80;
        var etTaskTimeout = rowTO.add("edittext", undefined, String(settings.TaskTimeout));
        etTaskTimeout.characters = 4;
        var slTaskTimeout = rowTO.add("slider", undefined, settings.TaskTimeout, 0, 300);
        slTaskTimeout.alignment = ["fill", "center"];
        linkSliderEdit(slTaskTimeout, etTaskTimeout, 0, 300);

        // Limits row
        var rowLimits = pnlSched.add("group");
        rowLimits.orientation = "row";
        rowLimits.alignChildren = ["left", "center"];
        rowLimits.spacing = 6;
        var stLimitsLabel = rowLimits.add("statictext", undefined, "Limits:");
        stLimitsLabel.preferredSize.width = 80;
        var etLimits = rowLimits.add("edittext", undefined, settings.LimitGroups);
        etLimits.alignment = ["fill", "center"];
        etLimits.helpTip = "Comma-separated Deadline limit group names.";
        var btnBrowseLimits = rowLimits.add("button", undefined, "\u2026");
        btnBrowseLimits.preferredSize = [24, 20];
        btnBrowseLimits.helpTip = "Browse limit groups via Deadline.";
        btnBrowseLimits.onClick = function () {
            var current = etLimits.text.replace(/"/g, "\\\"");
            var result  = callDeadlineCommand("-selectlimitgroups \"" + current + "\"");
            if (result && result !== "") etLimits.text = result.replace(/\r|\n/g, "");
        };

        // Machine list row
        var rowMList = pnlSched.add("group");
        rowMList.orientation = "row";
        rowMList.alignChildren = ["left", "center"];
        rowMList.spacing = 6;
        var stMListLabel = rowMList.add("statictext", undefined, "Machine list:");
        stMListLabel.preferredSize.width = 80;
        var etMachineList = rowMList.add("edittext", undefined, settings.MachineList);
        etMachineList.alignment = ["fill", "center"];
        etMachineList.helpTip = "Comma-separated allow/deny list of machine names.";
        var btnBrowseMachines = rowMList.add("button", undefined, "\u2026");
        btnBrowseMachines.preferredSize = [24, 20];
        btnBrowseMachines.helpTip = "Browse machines via Deadline.";
        btnBrowseMachines.onClick = function () {
            var current = etMachineList.text.replace(/"/g, "\\\"");
            var result  = callDeadlineCommand("-selectmachinelist \"" + current + "\"");
            if (result && result !== "") etMachineList.text = result.replace(/\r|\n/g, "");
        };

        var cbDenyList = pnlSched.add("checkbox", undefined, "Machine list is deny list");
        cbDenyList.value = settings.IsBlacklist;

        var cbSuspended = pnlSched.add("checkbox", undefined, "Submit suspended");
        cbSuspended.value = settings.SubmitSuspended;

        // ── Render queue summary (read-only) ─────────────────
        var pnlQueue = dlg.add("panel", undefined, "Render queue");
        pnlQueue.orientation   = "column";
        pnlQueue.alignChildren = ["fill", "top"];
        pnlQueue.margins = 10;
        pnlQueue.spacing = 5;

        var lbQueue = pnlQueue.add("listbox", undefined, [],
            { numberOfColumns: 4,
              columnWidths: [22, 120, 70, 180],
              columnTitles: ["#", "Comp", "Frames", "Output"] });
        lbQueue.alignment        = ["fill", "fill"];
        lbQueue.preferredSize.height = 90;

        var queuedItems = getQueuedItems();
        for (var qi = 0; qi < queuedItems.length; qi++) {
            var it = queuedItems[qi];
            var outStr = it.outputs.length > 0
                ? new File(it.outputs[0]).displayName
                : "(no output)";
            var row = lbQueue.add("item", String(qi + 1));
            row.subItems[0].text = it.compName;
            row.subItems[1].text = it.startFrame + "-" + it.endFrame;
            row.subItems[2].text = outStr;
        }

        // ── Options ──────────────────────────────────────────
        var pnlOpts = dlg.add("panel", undefined, "Options");
        pnlOpts.orientation   = "column";
        pnlOpts.alignChildren = ["fill", "top"];
        pnlOpts.margins = 10;
        pnlOpts.spacing = 5;

        var cbSubmitScene = pnlOpts.add("checkbox", undefined, "Submit project file with job");
        cbSubmitScene.value   = settings.SubmitScene;
        cbSubmitScene.helpTip = "Upload the .aep with each job. Disable if the project is on a shared drive accessible to all workers.";

        var cbMultiProcess = pnlOpts.add("checkbox", undefined, "Multi-process rendering");
        cbMultiProcess.value   = settings.MultiProcess;
        cbMultiProcess.helpTip = "Enables multi-process rendering in the stock AfterEffects plugin.";

        var cbMissingFootage = pnlOpts.add("checkbox", undefined, "Continue on missing footage");
        cbMissingFootage.value   = settings.MissingFootage;
        cbMissingFootage.helpTip = "Render with placeholder bars instead of failing on missing footage.";

        var cbMemory = pnlOpts.add("checkbox", undefined, "Memory management");
        cbMemory.value   = settings.MemoryManagement;
        cbMemory.helpTip = "Enable memory percentage controls.";

        // Memory sub-options
        var grpMemSub = pnlOpts.add("group");
        grpMemSub.orientation   = "column";
        grpMemSub.alignChildren = ["fill", "top"];
        grpMemSub.spacing = 4;
        grpMemSub.margins = [10, 0, 0, 0];

        // Image cache
        var rowIC = grpMemSub.add("group");
        rowIC.orientation = "row";
        rowIC.alignChildren = ["left", "center"];
        rowIC.spacing = 6;
        var stICLabel = rowIC.add("statictext", undefined, "Image cache %:");
        stICLabel.preferredSize.width = 100;
        var etImageCache = rowIC.add("edittext", undefined, String(settings.ImageCachePercentage));
        etImageCache.characters = 4;
        var slImageCache = rowIC.add("slider", undefined, settings.ImageCachePercentage, 0, 100);
        slImageCache.alignment = ["fill", "center"];
        linkSliderEdit(slImageCache, etImageCache, 0, 100);

        // Max memory
        var rowMM = grpMemSub.add("group");
        rowMM.orientation = "row";
        rowMM.alignChildren = ["left", "center"];
        rowMM.spacing = 6;
        var stMMLabel = rowMM.add("statictext", undefined, "Max memory %:");
        stMMLabel.preferredSize.width = 100;
        var etMaxMem = rowMM.add("edittext", undefined, String(settings.MaxMemoryPercentage));
        etMaxMem.characters = 4;
        var slMaxMem = rowMM.add("slider", undefined, settings.MaxMemoryPercentage, 0, 100);
        slMaxMem.alignment = ["fill", "center"];
        linkSliderEdit(slMaxMem, etMaxMem, 0, 100);

        // Toggle memory sub-options
        function updateMemSubState() {
            grpMemSub.enabled = cbMemory.value;
        }
        cbMemory.onClick = updateMemSubState;
        updateMemSubState();

        // ── Action buttons ───────────────────────────────────
        var grpButtons = dlg.add("group");
        grpButtons.orientation   = "row";
        grpButtons.alignChildren = ["fill", "center"];
        grpButtons.spacing = 8;

        var btnClose = grpButtons.add("button", undefined, "Close");
        btnClose.alignment = ["fill", "center"];
        btnClose.onClick   = function () {
            saveSettings();
            dlg.close();
        };

        var btnSubmit = grpButtons.add("button", undefined, "Submit to Deadline");
        btnSubmit.alignment = ["fill", "center"];
        btnSubmit.helpTip   = "Save the project and submit one Deadline job per queued render queue item.";
        btnSubmit.onClick   = function () {
            submitJobs(uiRefs);
        };

        // ── Status bar ───────────────────────────────────────
        var stStatus = dlg.add("statictext", undefined, "Ready \u2014 " + queuedItems.length +
            " item" + (queuedItems.length !== 1 ? "s" : "") + " queued.");
        stStatus.alignment = ["fill", "bottom"];
        stStatus.justify   = "center";
        setStatus(stStatus, stStatus.text, "idle");

        // Expose UI refs for the submit callback
        var uiRefs = {
            etJobName:    etJobName,
            etComment:    etComment,
            etDepartment: etDepartment,
            ddPool:       ddPool,
            ddSecPool:    ddSecPool,
            ddGroup:      ddGroup,
            etPriority:   etPriority,
            slPriority:   slPriority,
            etMachineLimit: etMachineLimit,
            etTaskTimeout:  etTaskTimeout,
            etLimits:     etLimits,
            etMachineList: etMachineList,
            cbDenyList:   cbDenyList,
            cbSuspended:  cbSuspended,
            cbSubmitScene: cbSubmitScene,
            cbMultiProcess: cbMultiProcess,
            cbMissingFootage: cbMissingFootage,
            cbMemory:     cbMemory,
            etImageCache: etImageCache,
            etMaxMem:     etMaxMem,
            stStatus:     stStatus
        };

        // ── Resize ───────────────────────────────────────────
        dlg.onResizing = dlg.onResize = function () { this.layout.resize(); };
        dlg.minimumSize = [380, 400];

        dlg.layout.layout(true);
        dlg.layout.resize();
        dlg.center();

        // ── Populate dropdowns from Deadline (after show) ────
        var pools  = getDeadlineList("-pools");
        populateDropdown(ddPool, pools, settings.Pool);

        var secPools = [""].concat(pools);
        populateDropdown(ddSecPool, secPools, settings.SecondaryPool);

        var groups = getDeadlineList("-groups");
        populateDropdown(ddGroup, groups, settings.Group);

        // Query max priority
        var maxPriRaw = callDeadlineCommand("-getmaximumpriority");
        var mp = parseInt(maxPriRaw, 10);
        if (!isNaN(mp) && mp > 0) {
            maxPriority    = mp;
            slPriority.maxvalue = mp;
            if (settings.Priority > mp) {
                etPriority.text = String(mp);
                slPriority.value = mp;
            }
        }

        return dlg;
    }

    // ── Entry point ──────────────────────────────────────────

    if (!runStartupChecks()) return;

    loadSettings();

    var dlg = buildUI();
    dlg.show();

}(this));
