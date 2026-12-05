# CLAUDE.md - bgstr-deadline

Context and rules for anyone, human or AI, changing code in this repo. Read this first, then
the README and CLAUDE.md (if any) in the folder you are working in.

## What this repo is

The production After Effects render pipeline for BGSTR's Deadline 10.1.23.6 farm. Artists
deliver end-of-day client work through it, so a broken commit costs real deliveries.
`main` is the current code; the farm runs what was last deployed from it (`custom\DEPLOYED.txt`
in the Deadline repository names the commit). See README.md for the system map and docs/job-keys.md for the
contract between the submitter and everything that reads its jobs. docs/OPEN_ISSUES.md is the
running list of planned work and known issues: read it at the start of a session.

## Working rules

1. **Diagnose before coding.** State the root cause and the scope before writing a fix.
   Prefer evidence (worker logs, a test job, a file listing) over theory.
2. **Surgical edits only.** Change the fewest lines that fix the problem. Match the existing
   style. Do not reformat, rename, reorder or "clean up" code you were not asked to touch.
   Unchanged lines stay byte-identical.
3. **No scope creep.** No unrequested features, options or refactors. If a fix reveals a
   bigger problem, say so and ask; don't build it.
4. **Questions get answers, not code.** If Casey asks a question for discussion, discuss.
   Write code only when a change is asked for.
5. **Keep the contract.** Any change to a job/plugin info key, its values or its meaning must
   update every reader and writer in the same commit, plus docs/job-keys.md.
6. **For stock-derived plugins** (AfterEffects, FFmpeg, CommandLine), check the diff against
   tag `stock-10.1.23.6` before and after editing so only intended changes land. Mark BGSTR
   changes with a `# BGSTR:` comment.
7. **Farm-side code never pops up windows** or opens files/editors on workers. Report results
   in the Deadline job/task log or job history, the way FrameCheck does.
8. **Docs in this repo are plain ASCII**, concise prose. Update the folder README when
   behavior changes, and add a line to CHANGELOG.md for anything that reaches the farm. The submitter, AfterEffects
   and FFmpeg folders also keep their own CHANGELOG.md (what changed and why, per version):
   read it before changing that component and add an entry with every change.
9. **Commits go straight to `main`:** one logical change per commit, message says why
   (`FrameCheck: skip movie outputs`). No branch or pull request by default. A big change,
   especially to the submitter or the AfterEffects plugin, may warrant a branch: ask Casey
   first. Doc-only edits never need a branch or a CHANGELOG entry.
10. **Deploying always needs Casey's explicit OK**, every time. Committing to `main` does not
    deploy anything.

## Reference docs

Vendor docs live in docs/reference/ (index in its README). Check them before relying on
memory for an API detail:
- `.jsx` work: AE_Scripting_Agent_Context.md and AE Javascript.md (ES3 limits).
- AfterEffects plugin / aerender flags / MMR: AERender Documentation.md, Deadline Documentation.txt.
- Job or plugin info keys, batch submission: Deadline Command Line Submission.txt, docs/job-keys.md.
- FFmpeg presets and chunked encodes: the FFmpeg codec, ProRes and concatenate docs.
- Notch: NotchLC_CLI_Documentation.txt.
The Deadline docs are 10.4; the farm is 10.1.23.6, so the stock code at tag `stock-10.1.23.6` wins.

## Non-negotiables about the architecture

- **Multi-Machine Rendering (MMR) is intentional.** Image sequences render as N tasks that all
  run the full frame range and share work through AE's "Skip existing files". Do not propose
  replacing it with chunked frame ranges. Fixes must work with MMR.
- **Batch submission speed is a hard requirement.** The submitter writes all job files first,
  then submits with ONE `deadlinecommand -SubmitMultipleJobs` call for renders and one for
  encodes. Artists queue hundreds of comps; ~1000 jobs submit in 2-3 seconds. Never add a
  per-job process spawn or per-job Deadline query to the submit path.
- **Pools are strict.** aerender jobs go to `ae` only, FFmpeg encodes to `ffmpeg` only,
  NotchLC to `notch` only.
- **Projects are 16 or 32 bpc.** Don't add 8-bit special cases.

## Language and runtime constraints

- **ExtendScript (.jsx)** is ECMAScript 3: `var` only; no `let`/`const`, arrow functions,
  template literals, `forEach`/`map`/`filter`, `JSON` (no built-in), Promises, `setTimeout`,
  destructuring or default parameters. AE collections are 1-based. Keep each .jsx's encoding
  as it is (the submitter is UTF-8 with a BOM since v1.5); an encoding change can show up
  as a "Line 0" error.
- **Deadline plugins (`custom/plugins`)** run in Deadline's Python 3 on workers.
- **Event plugins (`custom/events`)** have been seen running under **Python 2** on BGSTR
  workers (`open(encoding=)` failed in a Worker log) even where headers say Python 3. Keep
  event code Py2/Py3 compatible and plain ASCII.
- **Monitor scripts (`custom/scripts`)** run Python 3 with PyQt5 in the Monitor. Module-level
  exceptions are swallowed silently: wrap `__main__` in try/except and log to a file in the
  temp folder (existing scripts do this; keep doing it).
- **.param files** define the Configure Plugins/Events UI; **.options files** define the
  per-job settings shown in the Monitor. Deadline stores the configured values in its
  database, so editing defaults in a .param does not change an already-configured farm.

## Hard-won lessons (do not relearn these)

- Deadline's stdout handler chain fires only the **first matching handler per line**.
  Handler registration order decides behavior: progress, error suppression and
  warning-vs-fail routing bugs usually come from order.
- aerender `-comp` falls back to AE factory defaults when a queue item is "partly complete".
- aerender's `(N)` counter is 1-based relative to the render range, not an absolute frame.
  MMR skips the `Start:`/`End:` progress preamble entirely.
- aerender prints warnings (missing fonts etc.) with a 4-8 second stdout latency, so a
  stdout-based fail can only stop a bad render after a few frames are written.
- In MMR mode the AfterEffects plugin skips output validation. A frame claimed but written
  corrupt is skipped forever by "Skip existing files" until something deletes it. That is
  why FrameCheck exists.
- AE bakes absolute footage paths and binary codec metadata into .aep files. Deadline path
  mapping is prefix replacement and cannot fix binary-level problems; .mov with embedded
  audio is especially fragile across Windows/Mac.
- **NAS I/O is often the real bottleneck**, not CPU or Deadline. Test local vs NAS in
  isolation before choosing where to fix a slowdown.
- Deadline runs renders at BelowNormal priority by default; the AfterEffects plugin sets
  `ProcessPriorityClass.High` on purpose.
- Classify AE effects as native vs third-party by **match name, not display name** (display
  names get renamed; Cycore `CC`/`CS` overlap; BorisFX `BCC`).
- ScriptUI: setting `.text` from code does not fire `onChange`; `alignChildren: ["fill", ...]`
  stretches without limit unless a `maximumSize` is set; touching listbox items while it is
  being populated can silently break later additions.
- ScriptUI text colour: set `el.graphics.foregroundColor = el.graphics.newPen(...)` and never
  touch `onDraw` (overriding it means drawing the text yourself). After building a panel call
  `layout.layout(true)` and `layout.resize()`, and set `onResizing`/`onResize` to
  `this.layout.resize()`. UI control names use type prefixes: `btn`, `cb`, `dd`, `et`, `st`.
- `OnSlaveIdle` fires on every idle poll (~3 s). Worker-event plugins need their own throttle.
- Floating-licensed plugins (e.g. RSMB via RLM) red-X on macOS workers because the Worker
  runs as a launchd daemon without the login session's `RLM_LICENSE`. Fix by making the
  license pointer reach the render process (system-wide client .lic, or env via the job).

## Testing before merge

- Submitter: run from your clone in AE (File > Scripts > Run Script File) against a small test
  project. Submit with "Submit suspended" ticked if you only need to inspect the jobs.
- Farm plugins and events (deploy only with Casey's OK): `deploy.ps1 -Force` at a quiet
  time, or test against a copy using `-DeadlineRepo`. Read the task log of a real job.
- Monitor scripts: restart the Monitor after deploying (scripts load at startup), then check
  the log file the script writes in the temp folder.
