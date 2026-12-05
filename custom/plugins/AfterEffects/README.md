# AfterEffects plugin (hero)

Deadline's stock After Effects plugin (10.1.23.6) with BGSTR changes. Runs `aerender` on
workers in the `ae` pool for every job the AE Deadline Submitter sends.

Files: `AfterEffects.py` (logic), `AfterEffects.param` (Configure Plugins: aerender paths per
AE version, render engine mode), `AfterEffects.options` (per-job settings shown in the Monitor),
`AfterEffects.ico`.

## BGSTR changes vs stock

See them all with `git diff stock-10.1.23.6 main -- custom/plugins/AfterEffects`. Each is
marked `# BGSTR:` in the code where practical.

| Change | Why |
|---|---|
| Logs "BGSTR Custom After Effects Script" at start | Confirms in any task log that the custom plugin ran. |
| `ProcessPriority = High` (stock: Normal) | aerender is the job; Deadline's default priority costs render time. |
| `(N)` progress handler registered first | Stock progress breaks in MMR (no Start/End preamble, skipped frames). The `(N)` count is 1-based over the range in every mode, so progress = N / range. Must stay registered before the stock PROGRESS handlers: only the first matching handler fires per line. |
| `-mfr ON/OFF <cpu>` from `MultiFrameRendering` / `MultiFrameRenderingMaxCPU` | Per-job Multi-Frame Rendering (AE 22+). Any value other than ON/OFF uses the worker's AE preference. |
| `GetFailFlag(newKey, legacyKey, default)` | Reads the submitter's `FailOnMissingFootage/Effects/LayerDependencies`; falls back to the inverted stock `ContinueOnMissingFootage` / `Ignore*` keys so old jobs still work. Defaults to fail. |
| Fail on missing fonts | In `HandleStdoutWarning`, a "missing fonts" warning fails the task when `FailOnMissingFonts=true`. Otherwise the warning is ignored. |
| `.*Unable to Render:.*` -> error | aerender's "Unable to Render" now fails the task. |
| "After Effects has encountered a failure" / "GPU is out of memory" -> error | aerender stops on a GPU failure but still exits 0 with "Finished composition", leaving a truncated output. Registered above the PROGRESS handlers because the message is on a PROGRESS: line. |
| `.*License needs activation.*` -> info | Logged as info. Registered before the generic `.*Error:.*` handler, so it wins on that line. |
| `.options` reworked | Shows the BGSTR keys (MFR, FailOn*) in Modify Job Properties. |
| `.param` trimmed to AE 2022-2026 | Add the next AE year here (`RenderExecutable27_0`) when it ships. |

## How a task runs

- `RenderArgument` builds `-project <scene> -comp "<Comp>"`. Non-MMR adds `-s/-e` and checks
  the output folder. MMR (`MultiMachineMode=True`) adds no range: aerender renders the queue
  item's full range and skips frames that already exist.
- `.aepx` projects are path-mapped into a temp copy; `.aep` files cannot be (binary).
- Progress, errors and warnings come entirely from stdout handlers (`InitializeProcess`).
  Read the order carefully before adding one.

## Keys it reads

From the submitter: see [docs/job-keys.md](../../../docs/job-keys.md) (SceneFile, Comp, Output,
MultiMachine*, Version, MultiFrameRendering*, FailOn*, FailOnWarnings, MinFileSize,
DeleteFilesUnderMinSize, LocalRendering).

## Known behavior

- In MMR mode the plugin does no output validation. FrameCheck covers that after the job.
- A missing-font warning arrives 4-8 s after aerender prints it, so a few frames may be
  written before the task fails. A pre-flight probe is being designed for this.
- `-comp` on a queue item marked "partly complete" renders with AE factory defaults.

## Editing

- Diff against `stock-10.1.23.6` before and after. Keep stock code paths intact; add, don't rewrite.
- Mark changes `# BGSTR:`.
- Test on one worker with a real MMR job and a movie job; read both task logs.
