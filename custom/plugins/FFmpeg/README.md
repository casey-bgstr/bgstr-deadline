# FFmpeg plugin (hero)

Deadline's stock FFmpeg plugin with BGSTR changes. Runs the post-render encodes (ProRes,
H.264, HAP) on workers in the `ffmpeg` pool. Jobs come from the AE Deadline Submitter, the
FFmpeg Post-Render and Compare Renders Monitor tools, and Notch Encoder.

Files: `FFmpeg.py`, `FFmpeg.param` (exe path list `FFmpeg_RenderExecutable`), `FFmpeg.options`,
`FFmpeg.ico`. The .param, .options and .ico are stock.

## Command it runs

```
ffmpeg [InputArgs0] -i [InputFile0] ... [OutputArgs] -y [OutputFile]
```

`-y` is added by the plugin; submitters must not write it. Sequence patterns use `%04d`
(the submitter converts AE's `[####]`). Paths are path-mapped and slash-flipped per OS.

## BGSTR changes vs stock

`git diff stock-10.1.23.6 main -- custom/plugins/FFmpeg`

| Change | Why |
|---|---|
| Progress from `frame=N` | Stock had no progress. Total comes from job `ExtraInfo0` = `start-end` (written by the submitters), or `ChunkFrameCount_<task>` in chunk mode. |
| Chunk mode | Task `t` encodes `ChunkStartFrame_t` / `ChunkFrameCount_t` into `ChunkOutputFile_t` (in a `_temp` folder created in PreRenderTasks). |
| Concat task | The task numbered `ConcatTask` fails-and-retries until all `ConcatChunkCount` chunk tasks are Completed, writes a `.concat.txt`, joins the chunks into `OutputFile`, then deletes the `_temp` folder and list. |

No current submitter writes the chunk keys (the chunked test submitters are archived), so in
production every job takes the normal single-task path. Keep that path working first.

## Known behavior

- Any stdout line containing `Error` fails the task (`.*Error.*` handler, stock). FFmpeg
  prints some harmless lines with that word; if an encode fails on a benign message, this
  handler is the cause.
- Process priority stays Normal (unlike AfterEffects).
- OCIO/ACES work needs an OCIO-enabled FFmpeg build (BtbN); the Gyan.dev build is used otherwise.
  The exe is chosen by the plugin configuration's path list.

## Editing

- Diff against `stock-10.1.23.6` before and after.
- Test a sequence encode and a movie re-encode, with and without audio, and check the progress bar.
