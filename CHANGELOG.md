# Changelog

One line per change that reaches the farm, newest first: `date - component - what and why`.
History before the repo existed is in the git log (rebuilt from the dated archive copies) and
in the version notes at the top of the submitter.

## 2026-12-04

- AfterEffects plugin: fail the task on aerender's "encountered a failure" / "GPU is out of
  memory" message; aerender exits 0 after it, so tasks completed with truncated movies.
- AE Deadline Submitter v1.99.06: show version in Settings tab, so the loaded build is
  visible.

## 2026-12-04 - repo baseline

- AE Deadline Submitter v1.99.05: 3rd-party effects scan; machine list applies to render jobs
  only; MFR always on at 90% CPU.
- AfterEffects plugin: MFR, fail on missing fonts, MMR-safe progress, High priority.
- FFmpeg plugin: frame progress, chunked encode support.
- CommandLine plugin: NotchLC progress.
- FrameCheck 1.1, ProjectDepartment, AEPluginInventory, AEPluginCheck, AEBenchmark,
  FontInstall 1.1, Monitor scripts.
- Docs: READMEs for every component, CLAUDE.md (repo and submitter), job-keys contract,
  vendor reference docs in docs/reference.
- Per-component changelogs for the submitter, AfterEffects and FFmpeg plugins, written from
  the archived versions.

## Before the repo - summary

Short version of the component changelogs, newest first. For detail and the why, see
ae/AE_Deadline_Submitter/CHANGELOG.md, custom/plugins/AfterEffects/CHANGELOG.md and
custom/plugins/FFmpeg/CHANGELOG.md.

- 2026-11 - Submitter v1.99.01-v1.99.04 - encode resolution (v1.99.01), Create Folder
  (v1.99.02), MFR and FailOn* keys (v1.99.03), Department (v1.99.04).
- 2026-11-07 - AfterEffects plugin - MFR per job and FailOn* keys (pairs with v1.99.03);
  .options regrouped, .param trimmed to AE 2022-2026.
- 2026-07 to 10 - Submitter v1.94-v1.98 - Add Suffix, MMR default 10 tasks (v1.94); FFmpeg
  encodes to ffmpeg pool (v1.95); 3rd-party effects in ExtraInfo1 (v1.96); date tokens in
  output folders (v1.97); HAP-Q and HAP Alpha presets (v1.98).
- 2026-08-07 - AfterEffects plugin - "Unable to Render" fails the task.
- 2026-07-27 - FFmpeg plugin - concat task for chunked encodes; priority back to Normal.
- 2026-07-22/23 - AfterEffects plugin - (N) progress for all jobs, handler order fixed;
  Red Giant license error caught.
- 2026-05-13 to 05-28 - AfterEffects plugin - fail on missing fonts (05-13); MMR progress
  fixed (05-28, after four attempts).
- 2026-05-14/15 - Submitter v1.91-v1.93 - Fail on Missing panel (v1.91); batch submission
  with one SubmitMultipleJobs call, ~18 s -> ~4 s (v1.93).
- 2026-05-13 - Submitter v1.6-v1.9 - machine list fix, Allowlist/Denylist (v1.6); fail on
  missing fonts (v1.7); fonts in ExtraInfo0 (v1.8); submit as suspended (v1.9).
- 2026-04-29 - FFmpeg plugin - chunked encode mode.
- 2026-04-20 to 04-26 - FFmpeg plugin - progress bar (04-20); priority experiments.
- 2026-04 - Submitter v1.1-v1.5 - encode slots (v1.1); NotchLC merged (v1.2); encode
  progress via ExtraInfo0 (v1.4); EXR colour overrides dropped (v1.5).
- 2026-03-24 - Submitter v1.0 - audio muxed into encodes, fps snapping, Explore Output.
- 2026-03-11 to 03-18 - Submitter v0.6-v0.9 - tabbed panel; MMR only for sequences (v0.8.1);
  encodes on Deadline's FFmpeg plugin (v0.8.2); auto MMR task count; job names from output.
- 2026-03-04 to 03-10 - Submitter v01-v0.5 - started from the stock Deadline panel; first
  post-render encode as a dependent job (v0.4.0).
