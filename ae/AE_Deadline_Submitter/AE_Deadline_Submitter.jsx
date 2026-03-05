(function buildUI(thisObj) {

	var AfterEffectsIniFilename = "";
	var tempFolder = "";
	var maximumPriority = 100;
	var isConnected = false;
	var currentUser = ($.getenv("USERNAME") || $.getenv("USER") || "").toLowerCase();

	/*** UTILITIES ***/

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

		var result = system.callSystem("\"" + exe + "\" " + args);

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

	function cleanUpResults(result, txt) {
		var idx = result.indexOf(txt);
		if (idx >= 0) {
			var eol = result.indexOf("\n", idx);
			if (eol >= 0) return result.substring(eol + 1);
		}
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

	function deadlineStringToArray(str) {
		str = str.replace(/\r/g, "");
		var tmp = str.split('\n');
		var arr = [];
		for (var i = 0; i < tmp.length - 1; i++) arr.push(tmp[i]);
		return arr;
	}

	function trim(s) { return (s + "").replace(/^\s+|\s+$/g, ""); }

	function replaceAll(str, find, rep) {
		var r = str; var i = r.indexOf(find);
		while (i != -1) { r = r.replace(find, rep); i = r.indexOf(find); }
		return r;
	}

	function parseBool(v) { v = (v + "").toLowerCase(); return v == "1" || v == "t" || v == "true"; }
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
	function trimIllegalChars(s) { return s.replace(/([\*\?\|:\"<>\/\\%£])/g, ""); }
	function truncatePath(p, n) { return p.length <= n ? p : '...' + p.substring(p.length - (n - 3)); }

	// Normalises an AE output module path for Deadline submission.
	// AE sometimes appends the start frame number after the extension (e.g. "img_[####].jpg0001").
	// This strips that trailing digit block and converts [####] bracket notation to ####.
	function cleanOutputPath(path) {
		// Strip trailing frame number AE appends after the extension (e.g. ".jpg0001" -> ".jpg")
		var dotIdx = path.lastIndexOf(".");
		if (dotIdx >= 0) {
			var afterDot = path.substring(dotIdx + 1);
			var extEnd = 0;
			while (extEnd < afterDot.length && (afterDot.charAt(extEnd) < "0" || afterDot.charAt(extEnd) > "9")) extEnd++;
			if (extEnd > 0 && extEnd < afterDot.length)
				path = path.substring(0, dotIdx + 1 + extEnd);
		}
		// Convert [####] -> ####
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

	/*** INI — stored in %APPDATA% so no deadlinecommand needed at startup ***/

	function getIniFile() {
		if (AfterEffectsIniFilename != "") return AfterEffectsIniFilename;
		var base = $.getenv("APPDATA") || $.getenv("HOME") || "";
		var sep = (system.osName == "MacOS") ? "/" : "\\";
		AfterEffectsIniFilename = base + sep + "ae_aerender_submission.ini";
		return AfterEffectsIniFilename;
	}

	function getIniSetting(key, def) {
		var value = def;
		var f = File(getIniFile());
		if (f.exists) {
			f.open('r');
			while (!f.eof) {
				var line = f.readln();
				var idx = line.indexOf("=");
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
		if (f.exists) { f.open('r'); existing = f.read() + "\n"; f.close(); }
		var lines = deadlineStringToArray(existing);
		var nf = File(fn);
		nf.open('w');
		for (var i = 0; i < lines.length; i++) {
			if (lines[i].length == 0) continue;
			var idx = lines[i].indexOf("=");
			if (idx > 0 && lines[i].substring(0, idx) != key) nf.writeln(lines[i]);
		}
		nf.writeln(key + "=" + value);
		nf.close();
	}

	/*** VALIDATION ***/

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

	/*** QUEUE INTROSPECTION ***/

	function collectQueueItems(taskCount) {
		var items = [];
		if (!app.project) return items;
		for (var i = 1; i <= app.project.renderQueue.numItems; i++) {
			var rq = app.project.renderQueue.item(i);
			if (rq.status != RQItemStatus.QUEUED) continue;
			var fd = rq.comp.frameDuration;
			var fo = app.project.displayStartFrame;
			var dst = rq.comp.displayStartTime;
			var sf, ef;
			if (dst == undefined) {
				sf = fo + Math.round(rq.comp.workAreaStart / fd);
				ef = sf + Math.round(rq.comp.workAreaDuration / fd) - 1;
			} else {
				sf = fo + Math.round(dst / fd) + Math.round(rq.timeSpanStart / fd);
				ef = sf + Math.round(rq.timeSpanDuration / fd) - 1;
			}
			var isMovie = false;
			for (var j = 1; j <= rq.numOutputModules; j++) {
				var p = rq.outputModule(j).file.fsName;
				var dot = p.lastIndexOf(".");
				if (IsMovieFormat(dot >= 0 ? p.substring(dot + 1) : "")) { isMovie = true; break; }
			}
			items.push({
				rqIndex: i,
				compName: rq.comp.name,
				fps: rq.comp.frameRate,
				startFrame: sf, endFrame: ef,
				outputPath: rq.outputModule(1).file.fsName,
				numOutputModules: rq.numOutputModules,
				isMovie: isMovie,
				mode: isMovie ? 'Movie' : 'Multi',
				postRender: 'None',
				taskCount: taskCount
			});
		}
		return items;
	}

	/*** ENCODING JOB ***/

	function submitEncodingJob(parentJobId, d, pool, priority, batchName) {
		var tf = getTempFolder();
		var outDir = File(d.outputPath).parent.fsName;
		var inputPattern = d.outputPath;
		var bs = inputPattern.indexOf("[#");
		if (bs >= 0) {
			var be = inputPattern.indexOf("#]", bs);
			if (be >= 0) {
				inputPattern = inputPattern.substring(0, bs) + "%0" + (be - bs) + "d" + inputPattern.substring(be + 2);
			}
		}
		var ffArgs;
		var fps = d.fps + '', sf = d.startFrame + '';
		if      (d.postRender == "ProRes 4444")  ffArgs = '-y -framerate ' + fps + ' -start_number ' + sf + ' -i "' + inputPattern + '" -c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -vendor apl0 "' + outDir + '/' + d.compName + '_prores4444.mov"';
		else if (d.postRender == "ProRes 422 HQ") ffArgs = '-y -framerate ' + fps + ' -start_number ' + sf + ' -i "' + inputPattern + '" -c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le -vendor apl0 "' + outDir + '/' + d.compName + '_prores422hq.mov"';
		else if (d.postRender == "H.264")         ffArgs = '-y -framerate ' + fps + ' -start_number ' + sf + ' -i "' + inputPattern + '" -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -movflags +faststart "' + outDir + '/' + d.compName + '_h264.mp4"';
		else return;

		var es = File(tf + "ae_enc_submit.job"); es.open("w");
		es.writeln("Plugin=CommandLine"); es.writeln("Name=" + d.compName + " - " + d.postRender);
		es.writeln("BatchName=" + batchName); es.writeln("Pool=" + pool); es.writeln("Priority=" + priority);
		es.writeln("Frames=0"); es.writeln("ChunkSize=1"); es.writeln("MachineLimit=1");
		es.writeln("JobDependencies=" + parentJobId); es.close();

		var ep = File(tf + "ae_enc_plugin.job"); ep.open("w");
		ep.writeln("Executable=ffmpeg"); ep.writeln("Arguments=" + ffArgs);
		ep.writeln("StartupDirectory=" + outDir); ep.writeln("Shell=default"); ep.writeln("ShellExecute=false");
		ep.close();
		callDeadlineCommand('"' + es.fsName + '" "' + ep.fsName + '"');
	}

	/*** JOB MONITOR ***/

	function fetchMyJobs(user) {
		var tf = getTempFolder();
		var py = File(tf + "ae_get_jobs.py"); py.open("w");
		py.writeln("import sys");
		py.writeln("try:");
		py.writeln("    from Deadline.Scripting import RepositoryUtils");
		py.writeln("    user = sys.argv[1].lower() if len(sys.argv) > 1 else ''");
		py.writeln("    try:");
		py.writeln("        jobs = RepositoryUtils.GetJobsByUser(sys.argv[1], False) if user else []");
		py.writeln("    except:");
		py.writeln("        jobs = [j for j in RepositoryUtils.GetJobs(False) if not user or j.JobUserName.lower() == user]");
		py.writeln("    for job in jobs:");
		py.writeln("        try:");
		py.writeln("            if job.JobPlugin != 'AfterEffects': continue");
		py.writeln("            c, t = job.JobCompletedTasks, max(job.JobTaskCount, 1)");
		py.writeln("            print('|'.join([job.JobId, job.JobName, str(job.JobStatus), str(int(c*100.0/t)), job.JobBatchName or '']))");
		py.writeln("        except: pass");
		py.writeln("except Exception as e: print('ERROR:' + str(e))");
		py.close();
		return callDeadlineCommand("-ExecuteScript \"" + py.fsName + "\" \"" + user + "\"");
	}

	/*** BUILD UI ***/

	var panel = (thisObj instanceof Panel) ? thisObj : new Window('palette', 'Submit AE to Deadline');
	panel.orientation = 'column';
	panel.alignChildren = ['fill', 'fill'];
	panel.spacing = 4;
	panel.minimumSize = [400, 500];
	if (panel instanceof Window) panel.preferredSize = [500, 700];

	var tabPanel = panel.add('tabbedpanel');
	tabPanel.alignChildren = ['fill', 'fill'];
	tabPanel.alignment = ['fill', 'fill'];

	var submitTab = tabPanel.add('tab', undefined, 'Submit');
	submitTab.orientation = 'column';
	submitTab.alignChildren = ['fill', 'top'];
	submitTab.spacing = 4;

	var settingsTab = tabPanel.add('tab', undefined, 'Settings');
	settingsTab.orientation = 'column';
	settingsTab.alignChildren = ['fill', 'top'];
	settingsTab.spacing = 4;

	var jobsTab = tabPanel.add('tab', undefined, 'My Jobs');
	jobsTab.orientation = 'column';
	jobsTab.alignChildren = ['fill', 'top'];
	jobsTab.spacing = 4;

	tabPanel.selection = submitTab;

	/*** READ STICKY SETTINGS (no deadlinecommand — uses APPDATA) ***/
	var initUseCompName      = parseBool(getIniSetting("UseCompName", "false"));
	var initDepartment       = getIniSetting("Department", "");
	var initPool             = getIniSetting("Pool", "ae");
	var initSecondaryPool    = getIniSetting("SecondaryPool", "");
	var initGroup            = getIniSetting("Group", "none");
	var initPriority         = parseInt(getIniSetting("Priority", "50"));
	var initMachineLimit     = parseInt(getIniSetting("MachineLimit", "0"));
	var initTaskTimeout      = parseInt(getIniSetting("TaskTimeout", "0"));
	var initLimitGroups      = getIniSetting("LimitGroups", "");
	var initMachineList      = getIniSetting("MachineList", "");
	var initIsBlacklist      = parseBool(getIniSetting("IsBlacklist", "false"));
	var initSubmitSuspended  = parseBool(getIniSetting("SubmitSuspended", "false"));
	var initMissingFootage   = parseBool(getIniSetting("MissingFootage", "false"));
	var initMMTasks          = parseInt(getIniSetting("MultiMachineTasks", "10"));
	var initPostRender       = getIniSetting("PostRenderPreset", "None");
	if (isNaN(initPriority))     initPriority     = 50;
	if (isNaN(initMachineLimit)) initMachineLimit = 0;
	if (isNaN(initTaskTimeout))  initTaskTimeout  = 0;
	if (isNaN(initMMTasks))      initMMTasks      = 10;

	var itemData = collectQueueItems(initMMTasks);

	/*** UI SIZE CONSTANTS ***/
	var LS = [100, 20]; // label (fixed)
	var SS = [55,  18]; // short edittext (fixed)
	var CS = [150, 20]; // combo (fixed)
	var XS = [36,  20]; // small button (fixed)

	function makeSlider(parent, label, val, lo, hi) {
		var g = parent.add('group'); g.alignment = ['fill', 'top']; g.alignChildren = ['left', 'center'];
		g.add('statictext', undefined, label).size = LS;
		var ed = g.add('edittext', undefined, val + ''); ed.size = SS;
		var sl = g.add('slider', undefined, val, lo, hi); sl.alignment = ['fill', 'center'];
		ed.onChange = function() { setSliderValue(this.text, lo, hi, sl); this.text = Math.round(sl.value) + ''; };
		sl.onChange = function() { ed.text = Math.round(this.value) + ''; };
		return { edit: ed, slider: sl, group: g };
	}

	function makeBrowse(parent, label, val, flag) {
		var g = parent.add('group'); g.alignment = ['fill', 'top']; g.alignChildren = ['left', 'center'];
		g.add('statictext', undefined, label).size = LS;
		var ed = g.add('edittext', undefined, val); ed.alignment = ['fill', 'center'];
		var btn = g.add('button', undefined, '...'); btn.size = XS;
		btn.onClick = function() {
			var r = callDeadlineCommand(flag + ' "' + ed.text + '"').replace("\n","").replace("\r","");
			if (r.indexOf("Action was cancelled by user") == -1) ed.text = r;
		};
		return ed;
	}

	/*** JOB NAME + PRIORITY (Submit tab — just the essentials) ***/
	var g; // reused group var
	g = submitTab.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Job Name').size = LS;
	var projDisplay = (app.project && app.project.file) ? replaceAll(app.project.file.name, "%20", " ") : "Untitled";
	var jobNameEdit = g.add('edittext', undefined, projDisplay); jobNameEdit.alignment = ['fill','center'];

	var priorityRow = makeSlider(submitTab, 'Priority', initPriority, 0, maximumPriority);

	/*** SETTINGS TAB — pool, group, scheduling, misc ***/
	var schedP = settingsTab.add('panel', undefined, 'Job Scheduling');
	schedP.alignChildren = ['fill', 'top']; schedP.spacing = 2;

	// Pool row (starts with INI value; Connect button refreshes from Deadline)
	g = schedP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Pool').size = LS;
	var poolDropdown = g.add('dropdownlist', undefined); poolDropdown.size = CS;
	poolDropdown.add('item', initPool); poolDropdown.selection = 0;

	g = schedP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Secondary Pool').size = LS;
	var secPoolDropdown = g.add('dropdownlist', undefined); secPoolDropdown.size = CS;
	secPoolDropdown.add('item', initSecondaryPool || ''); secPoolDropdown.selection = 0;

	g = schedP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Group').size = LS;
	var groupDropdown = g.add('dropdownlist', undefined); groupDropdown.size = CS;
	groupDropdown.add('item', initGroup); groupDropdown.selection = 0;

	var mlRow = makeSlider(schedP, 'Machine Limit',      initMachineLimit, 0, 9999);
	var ttRow = makeSlider(schedP, 'Task Timeout (min)', initTaskTimeout,  0, 9999);
	var limitsEdit      = makeBrowse(schedP, 'Limits',       initLimitGroups, '-selectlimitgroups');
	var machineListEdit = makeBrowse(schedP, 'Machine List', initMachineList, '-selectmachinelist');

	g = schedP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, '').size = LS;
	var denyListCheck        = g.add('checkbox', undefined, 'Machine List Is A Deny List');
	denyListCheck.value = initIsBlacklist;
	var submitSuspendedCheck = g.add('checkbox', undefined, 'Submit As Suspended');
	submitSuspendedCheck.value = initSubmitSuspended;

	// Connect button — fetches pools/groups from Deadline and repopulates dropdowns
	g = schedP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	var connectBtn = g.add('button', undefined, 'Connect to Deadline'); connectBtn.size = [150, 22];
	var connectStatus = g.add('statictext', undefined, 'Not connected'); connectStatus.alignment = ['fill','center'];

	connectBtn.onClick = function() {
		connectBtn.enabled = false;
		connectStatus.text = 'Connecting...';
		try {
			var pools  = deadlineStringToArray(callDeadlineCommand("-pools"));
			var groups = deadlineStringToArray(callDeadlineCommand("-groups"));
			var maxP   = parseInt(callDeadlineCommand("-getmaximumpriority"));
			if (!isNaN(maxP) && maxP > 0) {
				maximumPriority = maxP;
				priorityRow.slider.maxvalue = maximumPriority;
				if (priorityRow.slider.value > maximumPriority) {
					priorityRow.slider.value = Math.round(maximumPriority / 2);
					priorityRow.edit.text = priorityRow.slider.value + '';
				}
			}

			function repopulate(dd, items, sticky) {
				dd.removeAll();
				for (var i = 0; i < items.length; i++) dd.add('item', items[i]);
				if (dd.items.length == 0) dd.add('item', 'none');
				dd.selection = 0;
				for (var i = 0; i < dd.items.length; i++)
					if (dd.items[i].text == sticky) { dd.selection = i; break; }
			}

			repopulate(poolDropdown,    pools,              poolDropdown.selection    ? poolDropdown.selection.text    : initPool);
			repopulate(secPoolDropdown, [''].concat(pools), secPoolDropdown.selection ? secPoolDropdown.selection.text : initSecondaryPool);
			repopulate(groupDropdown,   groups,             groupDropdown.selection   ? groupDropdown.selection.text   : initGroup);

			isConnected = true;
			connectStatus.text = 'Connected  (' + pools.length + ' pools, ' + groups.length + ' groups)';
		} catch (e) {
			connectStatus.text = 'Error: ' + e.message;
		}
		connectBtn.enabled = true;
	};

	// Misc settings (comment, department, use comp name)
	var miscP = settingsTab.add('panel', undefined, 'Job Details');
	miscP.alignChildren = ['fill', 'top']; miscP.spacing = 2;

	g = miscP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Comment').size = LS;
	var commentEdit = g.add('edittext', undefined, ''); commentEdit.alignment = ['fill','center'];

	g = miscP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Department').size = LS;
	var deptEdit = g.add('edittext', undefined, initDepartment); deptEdit.alignment = ['fill','center'];

	g = miscP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, '').size = LS;
	var useCompNameCheck = g.add('checkbox', undefined, 'Use Comp Name As Job Name');
	useCompNameCheck.value = initUseCompName;
	useCompNameCheck.onClick = function() { jobNameEdit.enabled = !this.value; };
	jobNameEdit.enabled = !initUseCompName;

	/*** RENDER QUEUE ***/
	var queueP = submitTab.add('panel', undefined, 'Render Queue');
	queueP.alignChildren = ['fill', 'top']; queueP.spacing = 2;

	// Reload queue items, preserving per-item mode/postRender overrides (matched by compName+rqIndex)
	function reloadQueue() {
		var oldSettings = {};
		for (var i = 0; i < itemData.length; i++) {
			var d = itemData[i];
			var key = d.rqIndex + '|' + d.compName;
			oldSettings[key] = { mode: d.mode, postRender: d.postRender };
		}
		itemData = collectQueueItems(Math.round(mmRow.slider.value));
		for (var i = 0; i < itemData.length; i++) {
			var d = itemData[i];
			var key = d.rqIndex + '|' + d.compName;
			if (oldSettings[key] != undefined) {
				if (!d.isMovie) d.mode = oldSettings[key].mode;
				d.postRender = oldSettings[key].postRender;
			}
		}
		if (app.project && app.project.file) jobNameEdit.text = replaceAll(app.project.file.name, "%20", " ");
		refreshQueueList(queueList.selection ? queueList.selection.index : undefined);
		var now = new Date();
		var h = now.getHours(), m = now.getMinutes(), s = now.getSeconds();
		lastUpdateLabel.text = 'Updated ' + (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
	}

	var queueList = queueP.add('listbox', undefined, undefined, {
		numberOfColumns: 6,
		showHeaders:     true,
		columnTitles:    ['#', 'Comp Name', 'Frames', 'Output', 'MMR', 'Post-Render'],
		columnWidths:    [28,  140,          78,       220,      52,    98]
	});
	queueList.alignment = ['fill', 'top'];
	queueList.preferredSize = [-1, 220];

	function refreshQueueList(selIdx) {
		queueList.removeAll();
		for (var i = 0; i < itemData.length; i++) {
			var d = itemData[i];
			var mode = d.isMovie ? '  \u2014' : (d.mode == 'Multi' ? '[x]' : '[ ]');
			var li = queueList.add('item', (i+1) + '');
			li.subItems[0].text = d.compName;
			li.subItems[1].text = d.startFrame + '-' + d.endFrame;
			li.subItems[2].text = truncatePath(d.outputPath, 24);
			li.subItems[3].text = mode;
			li.subItems[4].text = d.isMovie ? '(disabled)' : d.postRender;
		}
		if (selIdx != undefined && selIdx >= 0 && selIdx < itemData.length) queueList.selection = selIdx;
		updatePRDropdown();
		updateMMNote();
	}

	queueList.onDoubleClick = function() {
		var sel = queueList.selection; if (!sel) return;
		var d = itemData[sel.index]; if (d.isMovie) return;
		d.mode = (d.mode == 'Single') ? 'Multi' : 'Single';
		refreshQueueList(sel.index);
	};
	queueList.onChange = function() {};

	// Post-render row
	g = queueP.add('group'); g.alignment = ['fill','top']; g.alignChildren = ['left','center'];
	g.add('statictext', undefined, 'Post-Render:').size = [80, 20];
	var prDropdown = g.add('dropdownlist', undefined); prDropdown.size = [148, 20];
	var lastUpdateLabel = g.add('statictext', undefined, ''); lastUpdateLabel.alignment = ['right','center'];
	lastUpdateLabel.preferredSize = [120, 20];
	var prOptions = ['None','ProRes 4444','ProRes 422 HQ','H.264'];
	for (var i = 0; i < prOptions.length; i++) prDropdown.add('item', prOptions[i]);
	prDropdown.selection = 0;
	function syncPostRender(val) {
		for (var i = 0; i < itemData.length; i++)
			if (!itemData[i].isMovie) itemData[i].postRender = val;
	}

	function updatePRDropdown() {
		var val = 'None';
		for (var i = 0; i < itemData.length; i++)
			if (!itemData[i].isMovie) { val = itemData[i].postRender; break; }
		for (var i = 0; i < prDropdown.items.length; i++)
			if (prDropdown.items[i].text == val) { prDropdown.selection = i; break; }
	}

	prDropdown.onChange = function() {
		var val = prDropdown.selection ? prDropdown.selection.text : 'None';
		syncPostRender(val);
		refreshQueueList(queueList.selection ? queueList.selection.index : undefined);
	};

	var mmNoteG = queueP.add('group'); mmNoteG.alignChildren = ['left','center'];
	var mmNote = mmNoteG.add('statictext', undefined,
		'Note: Multi-machine requires "Skip Existing Files" in each comp\'s Render Settings.');
	mmNote.visible = false;

	function updateMMNote() {
		var any = false;
		for (var i = 0; i < itemData.length; i++) if (itemData[i].mode == 'Multi') { any = true; break; }
		mmNote.visible = any;
	}

	syncPostRender(initPostRender);
	if (itemData.length > 0) refreshQueueList();

	/*** OPTIONS ***/
	var optP = submitTab.add('panel', undefined, 'Options');
	optP.alignChildren = ['fill', 'top']; optP.spacing = 2;

	g = optP.add('group'); g.alignChildren = ['left','center'];
	var missingFootageCheck = g.add('checkbox', undefined, 'Continue On Missing Footage'); missingFootageCheck.value = initMissingFootage;

	var mmRow = makeSlider(optP, 'Multi-Machine Tasks', initMMTasks, 2, 9999);
	mmRow.slider.onChange = function() {
		mmRow.edit.text = Math.round(this.value) + '';
		var tc = Math.round(this.value);
		for (var i = 0; i < itemData.length; i++) itemData[i].taskCount = tc;
		refreshQueueList(queueList.selection ? queueList.selection.index : undefined);
	};
	mmRow.edit.onChange = function() {
		setSliderValue(this.text, 2, 9999, mmRow.slider);
		this.text = Math.round(mmRow.slider.value) + '';
		var tc = Math.round(mmRow.slider.value);
		for (var i = 0; i < itemData.length; i++) itemData[i].taskCount = tc;
		refreshQueueList(queueList.selection ? queueList.selection.index : undefined);
	};

	/*** PROGRESS + BUTTONS ***/
	var progressBar = submitTab.add('progressbar', undefined, 0, 100);
	progressBar.alignment = ['fill', 'top'];

	function saveSettings() {
		setIniSetting("UseCompName",         toBooleanString(useCompNameCheck.value));
		setIniSetting("Department",           deptEdit.text);
		setIniSetting("Pool",                 poolDropdown.selection      ? poolDropdown.selection.text      : "none");
		setIniSetting("SecondaryPool",        secPoolDropdown.selection   ? secPoolDropdown.selection.text   : "");
		setIniSetting("Group",                groupDropdown.selection     ? groupDropdown.selection.text     : "none");
		setIniSetting("Priority",             Math.round(priorityRow.slider.value) + '');
		setIniSetting("MachineLimit",         Math.round(mlRow.slider.value)       + '');
		setIniSetting("TaskTimeout",          Math.round(ttRow.slider.value)       + '');
		setIniSetting("LimitGroups",          limitsEdit.text);
		setIniSetting("MachineList",          machineListEdit.text);
		setIniSetting("IsBlacklist",       toBooleanString(denyListCheck.value));
		setIniSetting("SubmitSuspended",   toBooleanString(submitSuspendedCheck.value));
		setIniSetting("MissingFootage",    toBooleanString(missingFootageCheck.value));
		setIniSetting("MultiMachineTasks", Math.round(mmRow.slider.value) + '');
		setIniSetting("PostRenderPreset",  prDropdown.selection ? prDropdown.selection.text : 'None');
	}

	var btnG = submitTab.add('group'); btnG.alignment = ['right','center'];
	var submitBtn    = btnG.add('button', undefined, 'Submit');
	var saveCloseBtn = btnG.add('button', undefined, (panel instanceof Window) ? 'Close' : 'Save Settings');

	saveCloseBtn.onClick = function() { saveSettings(); if (panel instanceof Window) panel.close(); };

	submitBtn.onClick = function() { try { submitMain(); } catch(e) { alert("Submit error:\n" + e.message + "\n(line " + e.line + ")"); } };
	function submitMain() {
		reloadQueue();  // refresh from render queue, preserving user overrides
		if (!app.project)       { alert("A project must be open."); return; }
		if (!app.project.file)  { alert("Save the project before submitting."); return; }
		if (GetQueuedCompCount() == 0) { alert("No items are queued in the render queue."); return; }
		var ws = checkForWhiteSpaceCompName();   if (ws.length  > 0) { alert("Comp names with whitespace: "      + ws.join());  return; }
		var il = checkForIllegalCharCompName();  if (il.length  > 0) { alert("Comp names with illegal chars: "   + il.join());  return; }
		for (var i = 0; i < itemData.length; i++) {
			if (itemData[i].startFrame > itemData[i].endFrame) { alert("Invalid frame range for: " + itemData[i].compName); return; }
		}
		for (var i = 0; i < itemData.length; i++) {
			if (isLocal(itemData[i].outputPath)) {
				if (!confirm("Output path for '" + itemData[i].compName + "' is local:\n" + itemData[i].outputPath + "\n\nWorkers may not reach it. Continue?")) return;
				break;
			}
		}
		var projectPath = app.project.file.fsName;
		if (isLocal(projectPath))
			if (!confirm("Project is local and Submit Project File is off. Workers may not reach it. Continue?")) return;

		var anyMulti = false;
		for (var i = 0; i < itemData.length; i++) if (itemData[i].mode == 'Multi') { anyMulti = true; break; }
		if (anyMulti && !confirm("Multi-machine requires \"Skip Existing Files\" in each comp's Render Settings. Confirmed?")) return;

		app.project.save(app.project.file);

		var pool    = poolDropdown.selection    ? poolDropdown.selection.text    : "";
		var secPool = secPoolDropdown.selection ? secPoolDropdown.selection.text : "";
		var group   = groupDropdown.selection   ? groupDropdown.selection.text   : "";
		var pri     = Math.round(priorityRow.slider.value);
		var ml      = Math.round(mlRow.slider.value);
		var tt      = Math.round(ttRow.slider.value);
		var tf      = getTempFolder();
		var pname   = app.project.file.name;
		var ppath   = projectPath;
		var now = new Date();
		var stamp = now.getFullYear() + "-"
			+ ("0"+(now.getMonth()+1)).slice(-2) + "-"
			+ ("0"+now.getDate()).slice(-2) + " "
			+ ("0"+now.getHours()).slice(-2) + ":"
			+ ("0"+now.getMinutes()).slice(-2);
		var batch   = replaceAll(pname, "%20", " ") + " (" + stamp + ")";
		var submitScene = false;

		var aeVer = app.version.substring(0, app.version.indexOf('x'));
		while (aeVer.indexOf('.') != aeVer.lastIndexOf('.')) aeVer = aeVer.substring(0, aeVer.lastIndexOf('.'));

		var numOK = 0, last = "";
		for (var i = 0; i < itemData.length; i++) {
			var d = itemData[i];
			if (app.project.renderQueue.item(d.rqIndex).status != RQItemStatus.QUEUED) continue;
			progressBar.value = Math.round(i * 100 / (itemData.length + 1));

			var jn = useCompNameCheck.value ? d.compName : (jobNameEdit.text + " - " + d.compName);
			jn += " [RQ" + d.rqIndex + "]";
			if (d.mode == 'Multi') jn += " (multi-machine frames " + d.startFrame + "-" + d.endFrame + ")";

			var si = File(tf + "ae_submit_info.job"); si.open("w");
			si.writeln("Plugin=AfterEffects");       si.writeln("Name=" + jn);
			si.writeln("BatchName=" + batch);         si.writeln("Comment=" + commentEdit.text);
			si.writeln("Department=" + deptEdit.text); si.writeln("Group=" + group);
			si.writeln("Pool=" + pool);               si.writeln("SecondaryPool=" + secPool);
			si.writeln("Priority=" + pri);            si.writeln("TaskTimeoutMinutes=" + tt);
			si.writeln("LimitGroups=" + limitsEdit.text); si.writeln("ConcurrentTasks=1");
			si.writeln(denyListCheck.value ? "Blacklist=" + machineListEdit.text : "Whitelist=" + machineListEdit.text);
			if (submitSuspendedCheck.value) si.writeln("InitialStatus=Suspended");

			if (d.isMovie) {
				si.writeln("Frames=" + d.startFrame + "-" + d.endFrame);
				si.writeln("ChunkSize=1000000"); si.writeln("MachineLimit=1");
			} else if (d.mode == 'Multi') {
				si.writeln("Frames=1-" + d.taskCount); si.writeln("ChunkSize=1"); si.writeln("MachineLimit=0");
				si.writeln("ExtraInfoKeyValue0=FrameRangeOverride=" + d.startFrame + "-" + d.endFrame);
			} else {
				si.writeln("Frames=" + d.startFrame + "-" + d.endFrame);
				si.writeln("ChunkSize=" + (d.endFrame - d.startFrame + 1));
				si.writeln("MachineLimit=" + ml);
			}
			var rq = app.project.renderQueue.item(d.rqIndex);
			for (var j = 1; j <= rq.numOutputModules; j++)
				si.writeln("OutputFilename" + (j-1) + "=" + cleanOutputPath(rq.outputModule(j).file.fsName));
			si.close();

			var pi = File(tf + "ae_plugin_info.job"); pi.open("w");
			if (!submitScene) pi.writeln("SceneFile=" + ppath);
			pi.writeln("Comp=" + d.compName);
			pi.writeln("RQIndex=" + d.rqIndex);
			pi.writeln("Output=" + rq.outputModule(1).file.fsName);
			if (d.mode == 'Multi') {
				pi.writeln("MultiMachineMode=True");
				pi.writeln("MultiMachineStartFrame=" + d.startFrame);
				pi.writeln("MultiMachineEndFrame=" + d.endFrame);
			} else { pi.writeln("MultiMachineMode=false"); }
			pi.writeln("Version=" + aeVer);         pi.writeln("SubmittedFromVersion=" + app.version);
			pi.writeln("MultiProcess=false");
			if (parseInt(aeVer) > 8) pi.writeln("ContinueOnMissingFootage=" + toBooleanString(missingFootageCheck.value));
			pi.writeln("MemoryManagement=false");
			pi.writeln("ImageCachePercentage=100");
			pi.writeln("MaxMemoryPercentage=100");
			pi.writeln("IgnoreMissingLayerDependenciesErrors=false");
			pi.writeln("IgnoreMissingEffectReferencesErrors=false");
			pi.writeln("FailOnWarnings=false");
			pi.writeln("OverrideFailOnExistingAEProcess=false");
			pi.writeln("FailOnExistingAEProcess=false");
			if (d.mode != 'Multi') { pi.writeln("MinFileSize=0"); pi.writeln("DeleteFilesUnderMinSize=false"); pi.writeln("LocalRendering=false"); }
			pi.close();

			var dlArgs = '"' + si.fsName + '" "' + pi.fsName + '"';
			if (submitScene) dlArgs += ' "' + ppath + '"';
			last = callDeadlineCommand(dlArgs);
			if (last.indexOf("Result=Success") >= 0) {
				numOK++;
				if (!d.isMovie && d.postRender != "None") {
					var jid = parseJobId(last);
					if (jid != "") submitEncodingJob(jid, d, pool, pri, batch);
				}
			}
		}
		progressBar.value = 100;
		if (itemData.length == 1) alert(last);
		else alert("Submitted " + numOK + " of " + itemData.length + " jobs successfully.");
	}

	/*** MY JOBS TAB ***/
	var jobsData = [];

	jobsTab.add('statictext', undefined, 'Showing AE jobs for: ' + (currentUser || '(unknown)')).alignment = ['left','center'];

	var jobsList = jobsTab.add('listbox', undefined, undefined, {
		numberOfColumns: 4,
		showHeaders:     true,
		columnTitles:    ['Job Name', 'Status', 'Progress', 'Batch'],
		columnWidths:    [255,        100,       68,         225]
	});
	jobsList.alignment = ['fill', 'fill'];
	jobsList.minimumSize = [200, 100];

	var jDetailG = jobsTab.add('group'); jDetailG.alignment = ['fill','top']; jDetailG.alignChildren = ['left','center'];
	var jDetailLabel = jDetailG.add('statictext', undefined, 'Select a job to see its ID'); jDetailLabel.alignment = ['fill','center'];

	var jBtnG = jobsTab.add('group'); jBtnG.alignChildren = ['left','center'];
	var refreshJobsBtn = jBtnG.add('button', undefined, 'Refresh');       refreshJobsBtn.size = [100, 24];
	var openMonitorBtn = jBtnG.add('button', undefined, 'Open Monitor');  openMonitorBtn.size = [120, 24];

	jobsList.onChange = function() {
		var sel = jobsList.selection;
		jDetailLabel.text = (sel && jobsData[sel.index]) ? 'Job ID: ' + jobsData[sel.index].id : 'Select a job to see its ID';
	};

	refreshJobsBtn.onClick = function() {
		refreshJobsBtn.enabled = false; refreshJobsBtn.text = 'Loading...';
		jobsData = []; jDetailLabel.text = 'Fetching...';
		var raw = fetchMyJobs(currentUser);
		var lines = deadlineStringToArray(raw);
		jobsList.removeAll();
		for (var i = 0; i < lines.length; i++) {
			if (!lines[i]) continue;
			if (lines[i].indexOf("ERROR:") == 0) { jDetailLabel.text = lines[i]; break; }
			var p = lines[i].split('|');
			if (p.length >= 4) {
				jobsData.push({ id: p[0], name: p[1], status: p[2], pct: p[3], batch: p[4] || '' });
				var li = jobsList.add('item', p[1]);
				li.subItems[0].text = p[2];
				li.subItems[1].text = p[3] + '%';
				li.subItems[2].text = p[4] || '';
			}
		}
		jDetailLabel.text = jobsData.length == 0 ? 'No AE jobs found for this user.' : 'Select a job to see its ID';
		refreshJobsBtn.text = 'Refresh'; refreshJobsBtn.enabled = true;
	};

	openMonitorBtn.onClick = function() {
		var bin = $.getenv("DEADLINE_PATH") || "";
		if (bin) {
			if (system.osName == "MacOS") system.callSystem("\"" + trim(bin) + "/deadlinemonitor\" &");
			else system.callSystem("\"" + trim(bin) + "\\deadlinemonitor.exe\"");
		} else {
			alert("DEADLINE_PATH not set — cannot locate Deadline Monitor.");
		}
	};

	/*** AUTO-RELOAD QUEUE EVERY SECOND ***/
	app.__aeSubmitReload = reloadQueue;
	var reloadTaskId = app.scheduleTask(
		"try { if (app.__aeSubmitReload) app.__aeSubmitReload(); } catch(e) {}",
		1000, true);

	// Clean up timer when panel closes
	if (panel instanceof Window) {
		var origClose = panel.onClose;
		panel.onClose = function() {
			app.cancelTask(reloadTaskId);
			delete app.__aeSubmitReload;
			if (origClose) origClose.call(this);
		};
	}

	/*** FINALIZE ***/
	panel.layout.layout(true);
	panel.layout.resize();

	if (panel instanceof Panel) {
		panel.onResizing = panel.onResize = function () {
			this.layout.resize();
		};
	} else {
		panel.center();
		panel.show();
	}
	return panel;

})(this);
