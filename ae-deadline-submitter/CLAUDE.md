# CLAUDE.md - AE Deadline Submitter

Deep context for changing `AE_Deadline_Submitter.jsx` (~2,600 lines of ExtendScript). Read the
repo-root CLAUDE.md first; everything there applies. CHANGELOG.md in this folder explains why
each part of the design exists (and lists dead ends already tried); read it before a change. This file adds what is specific to the
submitter.

## Ground rules for this file

- It is the most important script in the repo. Every delivery goes through it.
- ES3 ExtendScript only (see root CLAUDE.md). It runs inside AE 2026 on Windows and macOS.
- Surgical edits. Keep the section divider comments and the existing layout. (The dividers
  use box-drawing characters, e.g. `// <box chars> Module state`; search by the section name.)
- Bump `SCRIPT_VERSION` and add an entry to CHANGELOG.md in this folder for every release
  (the file header only points there). Tag the release commit `submitter-vX.YY.ZZ`.
- Never slow the submit path. No per-job `callDeadlineCommand`, `system.callSystem`, file
  dialogs or Deadline queries inside the per-item loops. Today a submit is: one
  `-getmaximumpriority` on first use, one batch call for renders, one for encodes.
- Errors on the submit path: hard stops use `alert()`; progress and results go to the status
  line via `setStatus(msg, state)` with states idle / running / success / error.

## How it loads

Artists install only `AE Deadline Submitter Loader.jsx`. The loader stores its panel in
`$.global.__deadlineSubmitterPanel` and `$.evalFile`s the NAS copy. The submitter's IIFE picks
that panel up at the top (`if (!(thisObj instanceof Panel)) ...`). Keep that block: without
it the submitter opens as a floating window instead of docking.

## File map (search for these names; line numbers drift)

| Section / function | Purpose |
|---|---|
| Header comment | Pointer to CHANGELOG.md; `SCRIPT_VERSION` is the current build. |
| Module state section | `SCRIPT_VERSION`, `DEFAULT_TASK_COUNT = 10`, connection flags, `reloadBusy` double-click guard. |
| Utilities section | `parseBool`, `clampValue`, `trimIllegalChars`, `IsMovieFormat`, `cleanOutputPath`, `resolveDirTokens`, `parseAllJobIds`, `countSuccesses`, `writeBatchArgsFile`, `getProjectDept`, `bracketsToFfmpegPattern`, `getDeadlineExePath`, `validateDeadlineExe`. |
| deadlinecommand section | `callDeadlineCommand(args, removeNewLines)`: wraps `system.callSystem`, strips known Mac/Qt noise, throws if the exe was not found. |
| Temp folder section | `getTempFolder()`: Deadline user home `temp`, falls back to `%TEMP%`. Job files are written here. |
| INI persistence section | `getIniSetting` / `setIniSetting` / `saveEncodeSettings`. Plain `key=value` lines. |
| Load settings from INI section | All `init*` variables, `SHOW_MFR_PANEL`, `initSeqMode = "Multi Machine"`, `initOnJobComplete = "Nothing"`. |
| Encode slots section | `MAX_ENCODE_SLOTS = 5`, slot objects, `loadEncodeSlots()` (includes migration from the old single-encode INI keys), pool constants `POOL`, `FFMPEG_POOL`, `NOTCH_POOL`, `NOTCHLC_EXE`. |
| Encode preset definitions section | `ENCODE_PRESETS`. Unknown labels fall back to ProRes422HQ. |
| Resolution helpers section | Full/Half/Third/Quarter -> `scale` filter. |
| `buildFfmpegPluginInfo` | FFmpeg InputFile0/InputArgs0/OutputFile/OutputArgs for one render output + slot. |
| NotchLC helpers section | First-frame path, output path, NotchLCProcessor arguments. |
| Auto-detect MMR task count section | `detectTaskCount()`: machine limit, else allow-list size, else 10. No Deadline query (removed in v1.8 for speed). |
| Validation section | Queued count, duplicate names, whitespace, illegal characters. |
| Audio detection section | `findCompAudioSource`: first top-level, audio-enabled, non-guide, file-backed layer. |
| Queue introspection section | `collectQueueItems(taskCount)`: frame range, movie vs sequence, task count per item. |
| `3RD-PARTY EFFECTS CHECK` block | Reads AEPluginInventory manifests, `analyze`, `buildReport`, `pluginDialog`, `checkPlugins(isSubmit)`, `applySafeMachineList`. |
| `BUILD PANEL` block | Tabs (Submit, Settings), job panel, Post-Render panel and its settings dialog, submit button, status bar, Settings tab panels, help button. |
| `SUBMIT ENCODE JOB` block | `submitEncodeJob` (FFmpeg) and `submitNotchLCJob` (CommandLine). They write files and return `{jobInfo, pluginInfo}`; they do not submit. |
| `submitMain()` | The submit pipeline (below). |
| Finalize section | Layout, resize handlers, `show()` when floating. |

## The submit pipeline (`submitMain`)

1. Guards: project open and saved, something QUEUED, comp name checks, local-path warnings,
   missing encode folders. Then `app.project.save()`.
2. Lazy connect on first submit: `-getmaximumpriority`.
3. If "Scan on submission": `checkPlugins(true)`. It runs **before** `detectTaskCount()` so an
   updated machine list also sizes the MMR task count. It **fails open**: an exception never
   blocks a submit; only the artist choosing Cancel does.
4. `detectTaskCount()` then `collectQueueItems()`.
5. Batch name = job name + ` (HH:MM)`. AE version for the `Version` key is `app.version` cut
   to major.minor. Fonts (AE 24+ `app.project.usedFonts`) and 3rd-party effects (match names
   not starting `ADBE `, `APC `, `CS `, `CC `, `Pseudo/`) are collected once for job metadata,
   each capped at 900 characters.
6. Folder tokens in every output path are resolved once against one timestamp
   (`resolveDirTokens`), so render output, encode input and Monitor output paths agree.
7. **Phase 1**: write `ae_render_ji_<i>.job` / `ae_render_pi_<i>.job` per item.
8. **Phase 2**: write `ae_batch_render.txt` (`-SubmitMultipleJobs -job ji pi ...`) and run it
   in one `deadlinecommand` call. `countSuccesses` / `parseAllJobIds` read the result.
9. **Phase 3**: group render jobs by output path, then for every enabled slot write one encode
   job per output, depending on all render job IDs for that output.
10. **Phase 4**: one batch call for all encodes.
11. Status line: "N jobs submitted + M encode jobs." or a partial/total failure message.

`reloadBusy` blocks double-clicks for the whole function; it is reset in `finally`.

## Design decisions to preserve

- **MMR by task count, not frame chunks.** Sequence jobs are `Frames=1-N`, `ChunkSize=1`,
  `MachineLimit=0`, with the real range in `MultiMachineStartFrame/EndFrame` and in
  `ExtraInfoKeyValue0=FrameRangeOverride=`. Each task renders the whole range with skip-existing.
  N is capped at the frame count. `initSeqMode` is fixed to "Multi Machine"; there is no UI for it.
- **Movies** are one task (`ChunkSize=1000000`, `MachineLimit=1`) and set `MinFileSize=0`,
  `DeleteFilesUnderMinSize=false`, `LocalRendering=false`.
- **Comps are identified by name** on the farm (`Comp=`), which is why duplicate names are refused.
  `RQIndex` is also written; Monitor tools use it.
- **Machine list applies to AE render jobs only** (since v1.99.05). Encode jobs carry no
  allow/deny list. Keys are `Allowlist`/`Denylist` (renamed from Whitelist/Blacklist in v1.6).
- **ExtraInfo0 means different things per job type**: fonts on AE render jobs, frame range
  `start-end` on FFmpeg and NotchLC jobs (their plugins compute progress from it). Do not
  repurpose it.
- **Fail flags** are written as the new `FailOnMissing*` keys. The AfterEffects plugin also
  understands the stock `Ignore*/Continue*` keys for jobs queued before the change.
- **MFR** keys are always written (ON at 90% while the panel is hidden) so the Monitor can
  change them per job.
- **Department** comes from `getProjectDept` (first folder under the share root). The
  ProjectDepartment event plugin does the same for non-AE jobs and leaves AE jobs alone; it
  also strips a leading `_`, the submitter does not. Keep them in mind together.
- **Folder tokens**: aerender expands tokens in the filename but treats the directory
  literally, so `[dateYear] [dateMonth] [dateDay] [projectName] [compName]` in folder names
  are resolved at submit time. Filename tokens and `[####]` are left for aerender.
- **EXR -> FFmpeg** passes no gamma or colour override on input (`InputArgs0` is
  `-framerate <fps> -start_number <first>`). `-gamma 2.4` was used from v0.8.1 and removed
  in v1.5; the comment above `buildFfmpegPluginInfo`'s return still describes it, so trust
  the code, not that comment. If EXR encodes look dark, that history is the place to start.
  Avoid `lutrgb`: its colons break Deadline's PluginInfo parser. FFmpeg's plugin command order is
  `[InputArgs0] -i [InputFile0] [OutputArgs] -y [OutputFile]`; never write `-y`.
- **ProRes presets** use `prores_ks` with fixed quantizers (`-q:v`) and add encoder metadata so
  AE shows the right codec name on import. The preset table is duplicated in
  `custom/scripts/Submission/FFmpegPostRender.py`; keep both identical.
- **Audio**: movie outputs already contain audio from AE; image-sequence encodes take audio
  from the comp's first eligible audio layer as a second input.
- **3rd-party effects check** reads manifests directly from the repository share, never calls
  Deadline, and matches by match name scoped to the running AE version plus MediaCore.

## Known fragile spots

- `callDeadlineCommand` treats any output containing "not found" / "no such file" as a missing
  exe. A job name or path containing those words in deadlinecommand output would trip it.
- `system.callSystem` blocks AE until deadlinecommand returns; that is why batching matters.
- ScriptUI `onChange` does not fire for programmatic `.text` changes. `submitMain` re-reads the
  machine list, deny flag and suspended flag from the controls for that reason; keep that.
- The INI writer rewrites the whole file per key. Fine for a handful of keys, slow if called
  in a loop of hundreds.

## Testing a change

1. Open a small test project with: one image-sequence item, one movie item, one item with a
   3rd-party effect, an output path using `[dateMonth]` in a folder name.
2. Run the .jsx from your clone (File > Scripts > Run Script File) so the NAS copy is untouched.
3. Tick "Submit as suspended", submit, and inspect the jobs in the Monitor: job/plugin info
   keys (compare with docs/job-keys.md), batch name, dependencies, pools.
4. Resume one sequence job and one encode on a quiet worker and read the task logs.
5. If you touched the submit path, time a submit of a project with 100+ queued items.
