# AEPluginCheck plugin

Tests workers against a plugin template project: each worker renders every render queue item
of a test .aep/.aepx, and a final job builds captioned comparison grids, so you can see which
machines render the third-party effects correctly, and at which plugin versions.

Submitted by the Monitor worker script `custom/scripts/Slaves/AE Plugin Check.py`
(select workers > right-click > Scripts > AE Plugin Check). Department is set to `IT` by
ProjectDepartment.

## Modes (plugin info `Mode`)

- **Render**: one task per worker (job allow-listed to that worker). Renders each queue item
  with `aerender -rqindex N`, up to `Concurrency` at once. Each frame is moved into the run
  folder with the worker name in the filename. Report-only: failures are recorded, not raised.
- **Grid**: depends on all worker jobs. Reads the result records and builds grids with FFmpeg.
  `GridMode`: `compare` (one grid, a block per worker), `machine` (one per worker), `effect`
  (one per queue item).

Effect versions are read from the plugin files on disk (PiPL resource, else Windows
FileVersion / Mac CFBundleShortVersionString). With an .aepx template, effects per item are
read from the project by match name; `Items=` limits which items render.

## Configuration (.param)

aerender paths for AE 2024-2026, FFmpeg exe, grid fonts (Windows/Mac), grid tile size,
`AEVersion`, `ItemTimeout`. Output goes to `<output>/<YYYY-MM-DD_HHMMSS>/`.

## Related

`custom/scripts/Slaves/AE Plugin Check.py` (submitter), AEPluginInventory (passive inventory;
this plugin is the active render test).
