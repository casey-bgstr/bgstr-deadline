# CommandLine plugin

Deadline's stock CommandLine plugin with BGSTR changes. Used for NotchLC encodes, which run
`C:\Program Files\BitFoundry\Notch\NotchLCProcessor.exe` on workers in the `notch` pool
(Windows, GPU, Notch license). Jobs come from the AE Deadline Submitter, FFmpeg Post-Render
and Notch Encoder.

Files: `CommandLine.py`; `.param`, `.options`, `.ico` are stock.

## BGSTR changes vs stock

`git diff stock-10.1.23.6 main -- custom/plugins/CommandLine`

- Non-shell jobs run through a `DirectManagedProcess` that executes the program directly
  (no shell wrapper). Per its code comment, this is what lets stdout be captured for
  progress on non-shell jobs.
- NotchLCProcessor's `Reading frame N` lines set progress (handler added to both the plugin and the managed
  process) against the job's `ExtraInfo0`
  (`start-end`, written by the submitters).

## Keys it reads

`Executable`, `Arguments`, `Shell`, `ShellExecute`, `StartupDirectory` (plugin info) and
job `ExtraInfo0` for NotchLC progress.

## Editing

Diff against `stock-10.1.23.6`. Test one NotchLC job on a notch worker and confirm the
progress bar moves and the exit code is honored.
