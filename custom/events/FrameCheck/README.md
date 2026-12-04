# FrameCheck (event plugin)

Heals bad frames in After Effects Multi-Machine Render (MMR) jobs. Runs `OnJobFinished`.

## Why it exists

In MMR mode the AfterEffects plugin does no output validation, and every task skips frames
that already exist. A frame that was claimed but written missing, truncated or corrupt is
therefore skipped forever by later passes. FrameCheck finds those frames after the job
finishes, deletes them, and requeues the job so the next MMR pass re-renders exactly the holes.

## What it does

1. Ignores everything except `JobPlugin == "AfterEffects"` with `MultiMachineMode=true`.
2. Builds the expected frame list from `MultiMachineStartFrame/EndFrame` and the job's output
   paths, and scans the folder.
3. Classifies each frame: missing; smaller than `SizeThresholdKB`; structurally damaged
   (EXR with an unwritten scanline offset table or blocks past end of file, truncated file,
   PNG/JPEG missing its end marker) when `CheckFileIntegrity` is on; optionally a size
   outlier vs its neighbours (`SizeOutlierPercent`, off by default). Checks run on
   `CheckThreads` threads because the time is all NAS waits.
4. If anything is bad: deletes those frames, requeues the job, records the pass in job extra
   info `FrameCheckPasses` / `FrameCheckStatus`, writes job history. With
   `HoldDependentJobs`, encode jobs the pending scan already released are requeued and
   returned to pending so they cannot encode a sequence with holes.
5. After `MaxHealPasses` heals, it stops healing: the job is requeued, suspended and reported
   so a genuinely unrenderable frame cannot loop forever (status `Capped`).

Resubmitting a job from the Monitor copies extra info, so `OnJobSubmitted`, `OnJobRequeued`
and `OnJobResumed` clear or reset FrameCheck's state as needed.

## Settings (Configure Events > FrameCheck)

| Key | Default | Meaning |
|---|---|---|
| State | Disabled in the .param | Set to Global Enabled in the Monitor. The live value is stored in Deadline, not this file. |
| SizeThresholdKB | 1 | Frames smaller than this are bad. Raising it risks deleting legitimately sparse frames. |
| MaxHealPasses | 3 | Heal attempts before the job is suspended and reported. |
| HoldDependentJobs | True | Pull released encode jobs back to pending while healing. |
| CheckFileIntegrity | True | Structural checks on frames that pass the size check. |
| CheckThreads | 16 | Frames checked at once. |
| SizeOutlierPercent | 0 | Off. Above 0, flags frames smaller than this % of their neighbours. |

## Interactions

- Works with the submitter's MMR jobs and the AfterEffects plugin's skip-existing behavior.
- A planned WatermarkCheck (unlicensed-plugin watermark scan) would also run OnJobFinished.
  Deadline does not guarantee the order of event plugins on the same event.

## Editing

Event plugins may run under Python 2 on workers: keep code Py2/Py3 compatible, plain ASCII.
Report through job history and the event log only; never pop anything up. Test by deleting
and truncating a few frames of a finished test MMR job, then requeueing its last task.
