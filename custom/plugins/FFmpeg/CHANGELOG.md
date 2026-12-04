# FFmpeg plugin - changelog

BGSTR changes to Deadline's stock FFmpeg plugin, newest first, written from the diffs between
the saved backups. Full diff against stock: `git diff stock-10.1.23.6 main --
custom/plugins/FFmpeg`.

## 2026-07-27 - concat task; Normal priority

- **Concat task.** For chunked jobs, the task numbered `ConcatTask` fails and retries until
  `ConcatChunkCount` chunk tasks are Completed (Deadline requeues it), then writes
  `<output>.concat.txt`, joins the chunks with `-f concat -safe 0 -c copy`, and deletes the
  `_temp` chunk folder and the list. PreRenderTasks creates the chunk output folder.
- Process priority RealTime -> Normal (RealTime can starve the worker itself).

Chunk and concat keys are written only by the archived chunked-encode test submitters
(FFmpeg_Chunk.py, submit_chunked_test.py). Production jobs take the normal single-task path.

## 2026-04-29 - chunked encode mode

If plugin info has `ChunkStartFrame_<task>`, `ChunkFrameCount_<task>` and
`ChunkOutputFile_<task>`, that task encodes only its slice: `-start_number` is replaced,
`-frames:v` is added, and output goes to the chunk file. Progress uses the chunk's frame
count. Process priority set to RealTime (reverted 07-27).

## 2026-04-22 to 04-26 - priority experiments

AboveNormal on 04-22, back to Normal on 04-26.

## 2026-04-20 - progress bar

Stock showed no progress. A `frame=N` stdout handler computes progress against the job's
`ExtraInfo0` = `start-end` (written by submitter v1.4 and the Monitor tools). N counts from 0
at the start of the encode, not from the source frame number.
