# Job scripts (right-click a job > Scripts)

| Script | What it does |
|---|---|
| `OpenAEProject.py` | Opens the After Effects project the selected job rendered. Works on encode jobs too by walking up their dependencies (max 3) to the AE job. Reads `SceneFile`, `Version`. |
| `Import2AE.py` | Imports the job's render into AE. "Import into open project", or "Place in source comp": opens the source project, imports the render, places it on top of the source comp at the render's start frame and solos it. On an encode job it imports the encode and takes comp/timing from the parent AE job. Reads `SceneFile`, `Version`, `Comp`, `RQIndex`, `FrameRangeOverride`, `MultiMachineStartFrame`. Drives AE by writing a temp .jsx. |
| `FramesByWorker.py` | Lists every frame of an AE job (MMR or chunked) with the worker that rendered it, parsed from the task logs. Search by frame, solo workers, and delete the soloed workers' frames, optionally blocking them from the job and requeueing a task. |
| `CompareRenders.py` | Shim: opens Compare renders (`Submission/CompareRenders.py`) pre-filled with the selected jobs' outputs. |
| `FFmpegPostRender.py` | Shim: opens FFmpeg Post-Render (`Submission/FFmpegPostRender.py`) with the selected jobs' image sequences pre-loaded. |

## Notes

- `Import2AE.py`'s header calls itself `ImportIntoAE.py` (an older name). The Monitor uses the
  filename, so either is fine; just don't be surprised.
- FramesByWorker parses aerender stdout as Deadline logs it:
  `PROGRESS:  00031 (32): 1 Seconds` is a rendered frame; `(Skipping 00030)` lines are not
  counted. A change to aerender's log format breaks it.
- These read submitter keys; see docs/job-keys.md before renaming any.
