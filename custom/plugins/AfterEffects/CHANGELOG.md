# AfterEffects plugin - changelog

BGSTR changes to Deadline's stock AfterEffects plugin, newest first, written from the diffs
between the saved backups. Full diff against stock: `git diff stock-10.1.23.6 main --
custom/plugins/AfterEffects`. Read this with the submitter's CHANGELOG: most changes here
exist to serve a submitter key.

## 2026-12-04 - GPU / hard failures fail the task

aerender prints `After Effects has encountered a failure (code: 19969) related to GPU-enabled
effects ... GPU is out of memory` on a PROGRESS: line, stops rendering, still prints
"Finished composition" and exits 0. No handler matched that line (no "Error:"), so the task
went to 100% with a truncated, unplayable .mov (seen on BGSTR-PC24, job LA_Grove_Americana,
stopped at frame 282 of 450). A new handler routes "After Effects has encountered a failure"
and "GPU is out of memory" to `HandleStdoutError`. It is registered with the other error
handlers, above the PROGRESS handlers, because only the first matching handler fires.

## 2026-12-02 - High process priority

`ProcessPriority` BelowNormal -> High so aerender isn't starved by other processes on the
worker. Deadline's default is BelowNormal; this is deliberate.

## 2026-11-07 - Multi-Frame Rendering and FailOn* keys (pairs with submitter v1.99.03)

- **MFR per job.** If plugin info `MultiFrameRendering` is ON or OFF and AE is 22+, the
  aerender command gets `-mfr ON|OFF <cpu>` (`MultiFrameRenderingMaxCPU`, clamped 1-100).
  Any other value (blank, "Default") leaves the worker's AE preference alone.
- **FailOn* keys.** `FailOnMissingFootage`, `FailOnMissingEffects` and
  `FailOnMissingLayerDependencies` (default true) replace the stock Ignore/Continue keys.
  `GetFailFlag` reads the new key, else inverts the stock key, else uses the default, so
  jobs queued by older submitters behave as they did.
- Logs "BGSTR Custom After Effects Script" first thing, so a task log shows this plugin ran.
- **.options regrouped**: Multi-Frame Rendering (Mode, Max CPU %) and Failsafes (Fail On
  Missing Footage / Effects / Fonts / Layer Dependencies, Fail On Warning Messages). Removed:
  MultiProcess, memory management, Fail On Existing AE Process and the Ignore/Continue keys.
- **.param trimmed** to AE 2022-2026 render executables (CS3 through 2021 removed). Changes
  to .param only change the Configure Plugins page; stored values in the database remain.

## 2026-08-07 - "Unable to Render" fails the task

`.*Unable to Render:.*` registered as a stdout error, so a render item that AE refuses to
render fails the task.

## 2026-07-22 / 07-23 - progress for every job; Red Giant license catch

- **07-22**: the `(N)` progress handler drives progress for MMR *and* non-MMR jobs and is
  registered **before** the stock handlers. Deadline runs only the first matching stdout
  handler per line; registered after, the stock frame handlers overwrote progress whenever
  the range didn't start at frame 0. Stock `Start:`/`End:` handlers are kept.
- **07-23**: "License needs activation" (Red Giant) routed to `HandleStdoutInfo`, which fails
  the render unless missing effects are set to be ignored.

(The 07-22 backup's file date is later than the 07-23 one; history orders them by name.)

## 2026-05-13 to 05-28 - MMR progress bar and missing fonts

Stock progress never moves in MMR: aerender skips the `Start:`/`End:` lines that stock
progress depends on. The fix took four tries, all saved:

1. **05-19** - Read the `(N)` on each PROGRESS line as an absolute frame and compute over
   `MultiMachineStartFrame..EndFrame`. MMR jobs only.
2. **05-20** - Treat `(N)` as 1-based within the range and use it for all jobs.
3. **05-22** - Back to attempt 1 (MMR only, absolute frame), plus the fonts check below.
4. **05-28** - **Correct model:** `(N)` is a 1-based count of frames processed (rendered or
   skipped), not an absolute frame. Progress = N / range length. Still MMR only until 07-22.

**05-13 - Fail on missing fonts** (pairs with submitter v1.7): `HandleStdoutWarning` fails the
task on aerender's "missing fonts" warning when the job has `FailOnMissingFonts=true`.
aerender prints that warning several seconds into the render, so a few frames may already
be written. Same day, `AfterEffects.options` first appears (stock has none) with the
FailOnMissingFonts option. Attempts 1 and 2 above were built from the original copy and
lack the fonts check; attempt 3 restored it.

The 05-13 copy sets process priority BelowNormal; the "Original" backup used as the stock
baseline had Normal.
