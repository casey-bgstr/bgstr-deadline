# AE Deadline Submitter (hero)

Dockable After Effects panel that sends the render queue to Deadline. One Deadline job per
queued render queue item, all grouped under one batch, plus optional dependent encode jobs.
This is the tool every artist uses for every farm render.

Current version: see `SCRIPT_VERSION` near the top of `AE_Deadline_Submitter.jsx`
(v1.99.05 at repo creation). Version notes live in the file header.

## Files

| File | What |
|---|---|
| `AE_Deadline_Submitter.jsx` | The submitter. Deployed to the NAS as `AE Deadline Submitter Sourcecode.jsx`. |
| `AE Deadline Submitter Loader.jsx` | Tiny bootstrap each artist installs once in `Scripts/ScriptUI Panels`. It `$.evalFile`s the NAS copy, so a deploy updates every artist without reinstalling. |
| `CLAUDE.md` | Deep context for changing the code. Read it before editing. |

Artist documentation: the Help Doc (Google Doc, linked from the panel's `?` button; a PDF
export is in `docs/`).

## What artists see

**Submit tab**
- Job name (defaults to the project name; becomes the batch name with a `(HH:MM)` stamp) and priority.
- Post-Render panel: up to 5 encode slots. Each slot has a preset (H264, ProRes 422 Proxy,
  ProRes 422 HQ, ProRes 4444, ProRes 4444 XQ, NotchLC, HAP-Q, HAP Alpha), resolution
  (Full / Half / Third / Quarter), output location, optional subfolder, suffix and audio.
- Submit to Deadline, with an inline status line.

**Settings tab**
- Machine list (allow list, or deny list when "Machine list is deny list" is ticked) and
  machine limit. Applies to AE render jobs only; encodes ignore it.
- Submit as suspended.
- 3rd Party Effects: "Scan on submission" and "Scan project" compare the queued items'
  effects against each AE worker's plugin manifest and can set the machine list to the
  workers that have everything.
- Fail on missing: footage, effects, fonts.
- Multi-Frame Rendering panel is hidden (`SHOW_MFR_PANEL = false`); jobs always go out with
  MFR ON at 90% CPU. Artists can still change it per job in the Monitor.

Settings persist per user in `ae_aerender_submission.ini` (`%APPDATA%` on Windows, `$HOME` on Mac).

## What it submits

For each QUEUED render queue item:

- **Image sequence** -> AfterEffects job in Multi-Machine mode: `Frames=1-N` (N = machine limit,
  allow list size, or 10, capped at the frame count), `ChunkSize=1`, every task renders the
  full range and machines share frames through AE's "Skip existing files".
- **Movie** -> AfterEffects job, one task, `MachineLimit=1`.
- Pool `ae`, Group `none`, Department = project folder at the share root.
- Job extra info: fonts used (`ExtraInfo0`), 3rd-party effects used (`ExtraInfo1`).

For each enabled encode slot, per render output: one dependent job.
- FFmpeg presets -> Plugin `FFmpeg`, pool `ffmpeg`.
- NotchLC -> Plugin `CommandLine`, pool `notch`, Windows `NotchLCProcessor.exe`. Skipped for movie outputs.

All render jobs go to Deadline in one `-SubmitMultipleJobs` call, then all encodes in a second.
Exact keys: [docs/job-keys.md](../../docs/job-keys.md).

## Refuses to submit when

No project open or saved; nothing queued; comp names with leading/trailing spaces or illegal
characters; duplicate comp names in the queue (the AfterEffects plugin finds comps by name);
an invalid frame range. It warns (and lets you continue) when the project or an output is on
a local drive or an encode folder does not exist.

## Depends on

- `deadlinecommand` on the artist machine (`DEADLINE_PATH`, or `/Users/Shared/Thinkbox/DEADLINE_PATH` on Mac).
- [custom/plugins/AfterEffects](../../custom/plugins/AfterEffects): reads MFR and FailOn* keys that stock Deadline does not.
- [custom/plugins/FFmpeg](../../custom/plugins/FFmpeg) and [CommandLine](../../custom/plugins/CommandLine): progress from `ExtraInfo0`.
- AEPluginInventory manifests in `\\10.20.1.5\DeadlineRepository\custom\AEPluginInventory\manifests` for the effects scan.
- Monitor tools that read its jobs: FrameCheck, ProjectDepartment, Import2AE, OpenAEProject, FramesByWorker, FFmpegPostRender.

## Known quirks (left as-is on purpose until someone asks)

- The file header still says "Stock Deadline AfterEffects plugin on workers - no custom
  plugin required". That stopped being true at v1.7 (fonts) and v1.99.04 (MFR).
- A stray `// v1.4` note sits inside the Module state block, and v1.96 is listed twice.
- The Mac manifest path (`/Volumes/DeadlineRepository/...`) is marked "check mount name".
