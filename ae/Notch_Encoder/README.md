# Notch Encoder

Standalone floating palette for After Effects (v1.4) that submits existing image sequences to
Deadline for encoding, without rendering anything:

- NotchLC -> Plugin `CommandLine`, pool `notch` (Windows + GPU), Optimal quality (700), alpha on.
- ProRes 4444 -> Plugin `FFmpeg` (alpha, 10-bit RGBA).
- ProRes 422 Proxy -> Plugin `FFmpeg`.

Hardcoded: Rec.709, 29.97 fps default. Jobs write `ExtraInfo0=start-end` for progress.

## Status

Most of what it does is now built into the AE Deadline Submitter's Post-Render slots and the
Monitor's FFmpeg Post-Render tool. It is not deployed by `deploy.ps1`; whoever uses it runs it
from File > Scripts.

## Known issue (not fixed)

Its FFmpeg jobs go to pool `ae` (`AE_POOL`). Farm policy is FFmpeg on `ffmpeg` only; the
submitter was changed for this in v1.97. Fix here if the tool stays in use.
