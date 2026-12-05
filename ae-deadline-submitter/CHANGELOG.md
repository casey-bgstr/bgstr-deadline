# AE Deadline Submitter - changelog

What changed in each version and why, newest first. Written from the code: each version
was diffed against the version it was actually built from, and checked against the notes in
the script header. Where the header disagrees with the code, the code wins (see "Header note
corrections" at the bottom).

Read this before changing the submitter: most of the "why" behind today's design is here.
Each entry has a matching commit; `git log --follow -- AE_Deadline_Submitter.jsx` lists them.

How to read the history:
- The archive held parallel copies (underscore names like v0_6_0, dot names like v0.6.0,
  Notch branches). Git orders commits by date, so some commits show a large diff that is
  really a jump between lines. The commit message says "From vX" when that happens; the
  side lines are listed under "Side branches and dead ends".
- A few saves flipped the line endings, so plain `git diff` shows every line changed. Those
  commits say so; use `git diff --ignore-cr-at-eol` (or `-w`).

## Unreleased: v1.99.07

- **ExtraInfo1 lists the queued items' effects, by real name.** It used to walk every comp
  in the project (unqueued comps included) and dedupe by the layer's effect name, so renamed
  or numbered instances ("Glow 2") showed as separate plugins. It now reuses
  `collectEffects()` from the effects check: queued items and their precomps, deduped by
  match name, listed by the name in `app.effects`. Same native-prefix filter and 900-char cap.
- **`app.effects` read once per AE session.** `collectEffects()` caches the
  matchName -> name list, so the scan and ExtraInfo1 don't both pay for the slow
  enumeration. An effect installed mid-session shows its layer name until AE restarts.
- **First submit no longer queries pools.** The lazy connect ran `deadlinecommand -pools`
  and stored the result in `poolList`, which nothing reads (pools are fixed: `ae`,
  `ffmpeg`, `notch`). One fewer process spawn per AE session. `-getmaximumpriority` still
  runs and still serves as the connection check.
- **Header version notes removed.** The partial, partly wrong version list at the top of the
  .jsx is replaced by a pointer to this file; the stray v1.4 note under `SCRIPT_NAME` is
  gone. The header no longer claims "no custom plugin required" (see "Header note
  corrections"). Comments only.

## Current: v1.99.06 (2026-12-04)

- **Version shown in the panel.** `SCRIPT_VERSION` is displayed bottom-right of the Settings
  tab, left of the "?" button, so artists and support can see which build is loaded. UI
  only; no change to the submit path or job keys.

## v1.99.05 (2026-11-17)

- **3rd-party effects check.** Settings > 3rd Party Effects: "Scan on submission" (default
  on) and "Scan project". Reads the AEPluginInventory manifests on the share (no Deadline
  calls), works out which ae-pool workers have every queued effect for this AE version, and
  offers to set those machines as the allow list. Fails open: an error never blocks a submit.
- **Machine list applies to render jobs only.** FFmpeg/NotchLC jobs no longer get
  Allowlist/Denylist, so a render allow list can't strand encodes on the ffmpeg pool.
- **MFR fixed at ON / 90% CPU.** The MFR panel is hidden (`SHOW_MFR_PANEL`); the keys are
  still written, so MFR can be changed per job in the Monitor.

## v1.99 series (2026-11)

- **v1.99.04** - Department. `getProjectDept` takes the first folder under the share root of
  the .aep path (`J:\_proj\...`, `/Volumes/<share>/_proj/...`, UNC) and writes it as
  `Department` on render and encode jobs. Keeps a leading underscore; the ProjectDepartment
  event strips it, so the two spellings differ (docs/job-keys.md).
- **v1.99.03** - Multi-Frame Rendering and the FailOn* keys. Writes `MultiFrameRendering`
  ON/OFF and `MultiFrameRenderingMaxCPU`. Plugin info switches to `FailOnMissingFootage`,
  `FailOnMissingEffects`, `FailOnMissingLayerDependencies` and stops writing the stock
  MultiProcess, memory management, FailOnWarnings and FailOnExistingAEProcess keys.
  Requires the AfterEffects plugin from 2026-11-07, which also reads the old keys.
- **v1.99.02** - "Create Folder": optional per-slot subfolder made inside Output Location at
  submit time (`createEncodeDir`) so workers can write into it. Settings dialog relaid out.
- **v1.99.01** - Encode resolution Full / Half / Third / Quarter (`ScaleDiv`). ffmpeg uses
  `scale=trunc(iw/N/2)*2` so sizes stay even (yuv420p/422p need it); NotchLC uses `-resize`.

## v1.94 - v1.98 (2026-07 to 2026-10)

- **v1.98** - HAP-Q and HAP Alpha presets.
- **v1.97** - Date tokens in output folders. aerender fills template tokens in the
  *filename* part of `-output` but treats the folder literally, so `[dateMonth]` in a folder
  created a literal folder. `resolveDirTokens` resolves folder tokens once per submit (one
  timestamp shared by render output, encode input and Monitor paths).
- **v1.96** - `ExtraInfo1` = "Plugins: ..." lists the project's 3rd-party effects (native =
  match name starts with ADBE, APC, CS, CC or Pseudo/). `ExtraInfo0` label becomes "Fonts:".
- **v1.95** - FFmpeg encodes go to the `ffmpeg` pool instead of `ae`.
- **v1.94** - "Add Suffix" free text (`CustomSuffix`) replaces "append codec name";
  resolution control removed for now; default MMR task count 5 -> 10.

## v1.91 - v1.93 (2026-05-14 / 15): fail-on-missing and batch submission

- **v1.93** - **Batch submission.** All render job files are written first and submitted with
  one `deadlinecommand -SubmitMultipleJobs` call, then all encodes in a second call. Before,
  each job was its own deadlinecommand process (~1.5 s each); the header records ~18 s ->
  ~4 s for 4 items x 2 encode slots. This is why the submit path must never gain a per-job
  process or query. The pool worker query went too: task count = Machine limit, else
  allowlist size, else `DEFAULT_TASK_COUNT`. Built on v1.91 (v1.92 was the first pass on v1.9).
- **v1.91** - "Fail on Missing" panel: Footage, Effects, Fonts, all on by default, written as
  the inverse of the stock keys (`ContinueOnMissingFootage`,
  `IgnoreMissingEffectReferencesErrors`). Also picks up `$.global.__deadlineSubmitterPanel`
  so the bootstrap loader can dock the panel.

## v1.6 - v1.9 (2026-05-13)

- **v1.9** - "Submit as suspended" returns. Font list includes styles ("Fonts Used: ...").
- **v1.8 (fonts)** - `ExtraInfo0` lists the project's fonts (AE 24+), visible in the Monitor.
- **v1.7** - "Fail on missing fonts" writes `FailOnMissingFonts`; the AfterEffects plugin
  fails the task on aerender's missing-fonts warning. Finds workers without the fonts.
- **v1.6** - Machine list fix. The browse button didn't update the saved list (ScriptUI does
  not fire `onChange` when code sets `.text`), so picked machines were ignored. Submit now
  re-reads the list and deny flag from the UI. Keys renamed `Whitelist`/`Blacklist` ->
  `Allowlist`/`Denylist` (INI key stays `IsBlacklist`).

## v1.1 - v1.5 (2026-04): encode slots, NotchLC, progress

- **v1.5** - EXR colour overrides dropped: no `-gamma 2.4` for ffmpeg, NotchLC keeps only
  `-metacolorprofile rec709`. The comments in the code still describe `-gamma 2.4` and
  `-colourspace rec709`; the code doesn't pass them. File saved with a UTF-8 BOM from here on.
- **v1.4** (saved as v1.3_Notch / v1.4_Notch) - Encode jobs write `ExtraInfo0` = `start-end`
  so the FFmpeg and CommandLine plugins can show progress. ProRes presets add
  `-metadata:s:v encoder="Apple ProRes ..."` so AE shows the right codec name.
- **v1.2 (Notch)** - Encode slots and NotchLC merged. Movie renders can be encoded (FFmpeg
  reads the .mov, audio carries over); sequences take audio from the comp.
- **v1.1 (saved as v1.2.jsx)** - **Encode slots**: several encode passes per render, each
  its own dependent job (`Encode_<n>_*` INI keys; old keys migrate to slot 0).
- **v1.0-notch** - NotchLC: CommandLine job running `NotchLCProcessor.exe` on the `notch`
  pool, `MachineLimit=1`, always `-alpha`, `-is` with the literal first frame file.

## v1.0 (2026-03-24)

- Audio: the first top-level layer with audio switched on (speaker, not eyeball; guide layers
  and precomps skipped) is muxed into the encode as `InputFile1`.
- `canonicalizeFps` snaps AE's float rates (23.9759979...) to `24000/1001` for ffmpeg.
- Encode jobs write `OutputDirectory0`/`OutputFilename0` so Explore Output works.
- Redesigned Post-Render Settings dialog; Help button opens the Google doc.

## v0.6 - v0.9 (2026-03-11 to 03-18): the shape of today's panel

- **v0.9.1** - Job names from the output file: `<comp> - <output stem>` for renders,
  `<output stem> - <codec>` for encodes. Connection is lazy (first submit only); the
  connection panel and auto-connect are gone.
- **v0.9.0** - MMR task count chosen automatically (allowlist size, else pool size, else 5);
  Machine limit added. Job name defaults to the project name.
- **v0.8.2** - **Encodes switch to Deadline's FFmpeg plugin** (`Plugin=FFmpeg`,
  `InputFile0`/`InputArgs0`/`OutputFile`/`OutputArgs`). The exe comes from the plugin config
  and Deadline path-maps the files, so no hardcoded ffmpeg paths. `ReplacePadding0=false`;
  the submitter builds `%0Nd` itself. Avoid `lutrgb`: its colons break PluginInfo parsing.
- **v0.8.1** - **MMR is the only mode for image sequences** (the Split Range / batch slicing
  option was removed). EXR encodes get `-gamma 2.4` (AE EXRs carry a Rec.709 transform).
- **v0.8.0** - Compile Movie dialog; `validateDeadlineExe` and `callDeadlineCommand` now
  detect a missing deadlinecommand (callSystem returns error text instead of throwing).
- **v0.7.1** - No live queue list: the render queue is read at submit time only. Two tabs,
  Submit and Settings.
- **v0.7.0** - Removed the once-a-second refresh (`scheduleTask` tick).
- **v0.6.6** - Re-entrancy guard for that tick (`reloadBusy`, still used as a double-click
  guard).
- **v0.6.4** - Only image sequences are encoded (reversed at v1.2).
- **v0.6.1** - Pool fixed to `ae`; "Ignore missing effect references"; warning that MMR
  needs "Skip Existing Files".
- **v0.6.0** - Tabbed layout; main line restarts from v0_5_3.

## v0.3 - v0.5 (2026-03-06 to 03-10): encoding arrives

- **v0.5.3** - With frame slicing, one encode job depends on every slice of a sequence.
- **v0.5.2** - "Batch" mode: frame range cut into N hard-assigned slices (removed at v0.8.1).
- **v0.5.0** - One batch for all renders, a separate batch for encodes.
- **v0.4.5** - EXR inputs `-apply_trc iec61966_2_1`; "Submit as separate batch".
- **v0.4.3** - All presets tagged Rec.709 (`-colorspace/-color_primaries/-color_trc bt709`).
- **v0.4.0** - **First post-render encode**: a CommandLine job running ffmpeg, dependent on
  the render (`JobDependencies`). Presets ProRes 422 Proxy/HQ, 4444, 4444 + Alpha, H.264.
- **v0.3.0 - v0.3.4** - Rebuilt as "AE Deadline Submitter" from v01: INI settings, Connect,
  output filenames in the queue, inline status, job names `<name> - <comp> [<rq#>]`.

## v01 - V0.2.3 (2026-03-04 / 05): starting point

- **V0.2.3** - Stop sending the .aep with the job (`submitScene = false`).
- **V0.2.1 / V0.2.2** - Render queue reloaded every second, keeping per-item overrides.
- **V0.2** - `cleanOutputPath` (AE appends the start frame after the extension, e.g.
  `.jpg0001`); batch name `<project> (YYYY-MM-DD HH:MM)`.
- **v01** - Almost line-for-line the SubmitAEAerenderToDeadline.jsx panel in
  docs/reference/stock-ae-scripts: one job per queue item, multi-machine slider, encode job.

## Side branches and dead ends

Kept in history because they explain why things are the way they are.

- **v02 -> v0.5 ("Submit AE to Deadline" rewrite, 03-04).** INI settings, comp-name
  validation, worker list per pool. Set aside; v0.3.0 restarted from v01.
- **v0.3.5 cross-platform experiments (03-08 to 03-10).** Pre-render script, AEPX copy with
  path-pair rewriting, PreTaskScript resave, submitting an .aepx so Deadline path mapping
  can see footage paths. None carried forward: AE bakes absolute paths and binary codec
  metadata into the project, which path mapping can't fix (see CLAUDE.md lessons).
  Kept from this work: open dialogs via `app.scheduleTask` and resolve the deadlinecommand
  path at load, because both fail on Mac from a docked panel.
- **Underscore line v0_6_0 - v0_9_0 (03-10).** Queue list layouts; ended by removing the
  queue list, which the main line also did at v0.7.1.
- **v0.6.2** - label variant; v0.6.3 built on v0.6.1.
- **v1.1.jsx** - v1.0 with a preset renamed, saved after v1.2.jsx.
- **v1.6.jsx** - first copy of the allow/deny fix; v1_6.jsx carried forward.
- **v1.92** - first pass of batch submission on v1.9; redone on v1.91 as v1.93.

## Job keys over time

| Version | Key change |
|---|---|
| v0.4.0 | Encode jobs: `JobDependencies` on the render job |
| v0.6.1 | `Pool=ae` fixed; `IgnoreMissingEffectReferencesErrors` from the UI |
| v0.8.2 | Encodes `Plugin=CommandLine` -> `Plugin=FFmpeg` (`InputFile0`, `InputArgs0`, `OutputFile`, `OutputArgs`, `ReplacePadding0`) |
| v1.0 | Encodes: `InputFile1` (audio), `OutputDirectory0/OutputFilename0` |
| v1.0-notch | NotchLC: `Plugin=CommandLine`, `Pool=notch`, `MachineLimit=1` |
| v1.4 | Encodes: `ExtraInfo0` = `start-end` |
| v1.6 | `Whitelist`/`Blacklist` -> `Allowlist`/`Denylist` |
| v1.7 | `FailOnMissingFonts` |
| v1.8 / v1.9 | Renders: `ExtraInfo0` = fonts |
| v1.91 | Fail on Missing written as inverted `ContinueOnMissingFootage` / `IgnoreMissingEffectReferencesErrors` |
| v1.95 | FFmpeg encodes `Pool=ffmpeg` |
| v1.96 | Renders: `ExtraInfo1` = 3rd-party effects |
| v1.99.03 | `MultiFrameRendering`, `MultiFrameRenderingMaxCPU`, `FailOnMissingFootage/Effects/LayerDependencies`; stock keys dropped |
| v1.99.04 | `Department` |
| v1.99.05 | No `Allowlist`/`Denylist` on encode jobs |

## Header note corrections

The version notes at the top of the script are partial. Against the code:

- The "v1.8 batch submission" note is v1.92/v1.93 in the archive; the archive's v1.8 added
  the fonts list.
- "v1.97: FFmpeg post-renders sent to ffmpeg pool" happened in v1.95.
- "v1.99.04: Add MFR" happened in v1.99.03; v1.99.04 added Department.
- "v1.96" appears twice; the second line adds "Add Suffix", which arrived in v1.94.
- A stray "v1.4" note sits inside the code below `SCRIPT_NAME`.
- The header still says "no custom plugin required"; since v1.7 the submitter depends on
  BGSTR changes to the AfterEffects plugin (FailOnMissingFonts, FailOn* keys, MFR).
- v1.9's `SCRIPT_VERSION` reads "v1.7"; v1.2.jsx's reads "v1.1".
