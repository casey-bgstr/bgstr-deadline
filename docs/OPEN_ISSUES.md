# Open issues and planned work

The running to-do list for this repo. Any chat working on the repo reads this first, adds what
it finds, and removes an item (with a CHANGELOG entry) when it is done. Newest decisions at
the top of each section. Last reviewed 2026-12-04.

## Decisions

- The repo is the source of truth for code and docs. The Claude browser project keeps its
  instructions and pulls from (or points to) the repo; no second copy of code there.
- Code changes happen in chats connected to the repo: branch, test, merge, deploy
  (docs/WORKFLOW.md).
- Notch Encoder will be rewritten, not patched (see Planned work).

## Planned work (requested)

### AE Deadline Submitter

1. **Show the version in the panel.** Small grey text with `SCRIPT_VERSION`. It was shown in
   older versions (toolbar, then status row, then the Settings tab) and was dropped. The
   constant still exists; only the label is missing.
2. **Advanced settings.** A button (Settings tab) opening a dialog for values that are
   hardcoded today: render pool `POOL` (ae), `FFMPEG_POOL` (ffmpeg), `NOTCH_POOL` (notch),
   `NOTCHLC_EXE`, Deadline repository / manifest folder (`MANIFEST_DIR_WIN`,
   `MANIFEST_DIR_MAC`, whose Mac mount name is unverified), `DEFAULT_TASK_COUNT` (10). Saved in
   the INI with today's values as defaults. Must not add anything to the submit path.
   Open question: per-artist (INI) or studio-wide (a file on the NAS)?
3. **HAP in post-render: needs clarification.** HAP-Q and HAP Alpha presets already exist
   (v1.98) in the submitter and FFmpegPostRender.py. Confirm what is missing: plain HAP
   (non-Q)? HAP not appearing somewhere? Note the labels differ: submitter "HAP-Q",
   FFmpegPostRender "HAPQ"; the preset tables are meant to stay identical.
4. **Missing-effects / 3rd-party effects scan cleanup.** Review the v1.99.05 scan
   (`checkPlugins`, `analyze`, `pluginDialog`) and the Fail on Missing > Effects option
   together: overlapping concepts, dialog wording, behavior when manifests are stale or a
   worker has none. Scope to be agreed before coding.
5. **Refresh the header notes.** Correct the version history at the top of the script and the
   stale comments (EXR `-gamma 2.4` and NotchLC `-colourspace` described but not passed since
   v1.5; "no custom plugin required"; stray v1.4 note). See the submitter CHANGELOG,
   "Header note corrections".

### Notch Encoder

6. **Rewrite.** Old code (v1.4, 2026-04). Rebuild to current standards: batch submission,
   job-keys contract, strict pools (FFmpeg jobs to `ffmpeg`, NotchLC to `notch`), CHANGELOG from
   day one. Until then its FFmpeg jobs go to the `ae` pool (one-line stopgap if needed).

## Known issues (found while building the repo, not yet fixed)

7. **Department spelled two ways.** The submitter keeps a leading `_` (`_proj`); the
   ProjectDepartment event strips it for other jobs. Pick one (docs/job-keys.md).
8. **EXR encodes have no gamma handling since v1.5.** Check that EXR -> ProRes/H.264 encodes
   look right before deciding whether anything is needed.
9. **FFmpeg plugin fails on any stdout line containing "Error"** (stock `.*Error.*` handler),
   including harmless ffmpeg messages.
10. **Worker scripts write `Whitelist=`** instead of `Allowlist=` (the submitter switched in v1.6).
11. **AEPluginInventory: `Pools` setting missing from its .param.**
12. **`Slaves/PluginInventory.py` shim missing** from the repo (referenced but not present).
13. **Import2AE.py header names the file ImportIntoAE.py.**
14. **Duplicated code to keep in sync:** encode presets (submitter and FFmpegPostRender.py);
    the plugin scanner (AEPluginInventory event and the PluginInventory Monitor script).
