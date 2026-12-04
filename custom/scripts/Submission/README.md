# Submission scripts (Monitor Submit menu, and loaded by the Jobs shims)

| Script | What it does |
|---|---|
| `FFmpegPostRender.py` | Standalone encoder: drag in folders/files (scanned recursively for image sequences) or open it from selected jobs. Same presets and slots as the AE submitter: FFmpeg presets -> Plugin `FFmpeg`, pool `ffmpeg`; NotchLC -> Plugin `CommandLine`, pool `notch`. Unfinished source jobs become dependencies. Groups with the source job's `BatchName`. |
| `CompareRenders.py` + `CompareRenders.ico` | Builds a side-by-side, top/bottom, grid or wipe comparison of up to 9 renders (movies, sequences or stills) as one FFmpeg job writing H.264 .mp4. Conforms frame rate, scales to a common size, labels each input, pads to the longest. Needs `ffprobe` on the submitting machine (next to an FFmpeg exe from the FFmpeg plugin config, or on PATH). |

## Keep in sync

- `FFmpegPostRender.py`'s preset table is a copy of `ENCODE_PRESETS` in the AE submitter.
  They are identical today; change both together.
- Both rely on the FFmpeg plugin reading `InputFile0..8`, `InputArgs0`, `OutputArgs`,
  `OutputFile`, and on `ExtraInfo0=start-end` for progress.
