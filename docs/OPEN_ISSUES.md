# Open issues and planned work

The running to-do list for this repo. Any chat working on the repo reads this first, adds what
it finds, and removes an item (with a CHANGELOG entry) when it is done. Newest decisions at
the top of each section. Last reviewed 2026-12-05.

## Decisions

- The FFmpeg encode arguments the submitter writes today are correct and verified in
  production. Don't change them; a comment that disagrees with them is the thing that's
  wrong.
- EXR encodes apply no gamma correction, on purpose: artists render EXRs with "Preserve
  RGB", so the pixel values are already what the encode should show. Don't add `-gamma` or
  NotchLC `-colourspace` back.
- The repo is the source of truth for code and docs. The Claude browser project keeps its
  instructions and pulls from (or points to) the repo; no second copy of code there.
- Code changes happen in chats connected to the repo: branch, test, merge, deploy
  (docs/WORKFLOW.md).

## Planned work (requested)

### AE Deadline Submitter

1. **Advanced settings.** A button (Settings tab) opening a dialog for values that are
   hardcoded today: render pool `POOL` (ae), `FFMPEG_POOL` (ffmpeg), `NOTCH_POOL` (notch),
   `NOTCHLC_EXE`, Deadline repository / manifest folder (`MANIFEST_DIR_WIN`,
   `MANIFEST_DIR_MAC`, whose Mac mount name is unverified), `DEFAULT_TASK_COUNT` (10). Saved in
   the INI with today's values as defaults. Must not add anything to the submit path.
   Open question: per-artist (INI) or studio-wide (a file on the NAS)?
2. **HAP in post-render: needs clarification.** HAP-Q and HAP Alpha presets already exist
   (v1.98) in the submitter and FFmpegPostRender.py. Confirm what is missing: plain HAP
   (non-Q)? HAP not appearing somewhere? Note the labels differ: submitter "HAP-Q",
   FFmpegPostRender "HAPQ"; the preset tables are meant to stay identical.

## Known issues (found while building the repo, not yet fixed)

3. **Department spelled two ways.** The submitter keeps a leading `_` (`_proj`); the
   ProjectDepartment event strips it for other jobs. Pick one (docs/job-keys.md).
4. **FFmpeg plugin fails on any stdout line containing "Error"** (stock `.*Error.*` handler),
   including harmless ffmpeg messages.
5. **Worker scripts write `Whitelist=`** instead of `Allowlist=` (the submitter switched in v1.6).
6. **AEPluginInventory: `Pools` setting missing from its .param.**
7. **`Slaves/PluginInventory.py` shim missing** from the repo (referenced but not present).
8. **Import2AE.py header names the file ImportIntoAE.py.**
9. **Duplicated code to keep in sync:** encode presets (submitter and FFmpegPostRender.py);
   the plugin scanner (AEPluginInventory event and the PluginInventory Monitor script).
10. **Stale EXR colour comments in the submitter.** `buildFfmpegPluginInfo` (EXR gamma
    note), `buildNotchLCArgs` (its header and EXR colour note) and the image-sequence
    PluginInfo comment still describe `-gamma 2.4` / `-colourspace rec709` as applied and
    say ffmpeg/NotchLC darken EXRs without them. Neither is passed (intentional, see
    Decisions). Comments only.
