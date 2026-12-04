# Worker scripts (right-click a worker > Scripts)

| Script | What it does | Submits to |
|---|---|---|
| `InstallFonts.py` | Pick or drag in fonts; installs them per-user on the selected workers. Shows each worker's result live (polls every 5 s). | `FontInstall` plugin, one job per worker |
| `AE Plugin Check.py` | Renders a plugin template project on each selected worker and builds comparison grids. Options: layout (folder per effect / per worker), grid mode, concurrency, items (.aepx only). | `AEPluginCheck` plugin, one job per worker + a dependent grid job |
| `AE_Benchmark.py` | Times a benchmark .aepx on each selected worker. Options: render to NAS or local-then-move, concurrency, MFR %. | `AEBenchmark` plugin, one job per worker + a dependent report job |

Pools, AE version and timeouts for the last two are set in Configure Plugins, not here.

## Notes

- Each job is allow-listed to its one worker, using the older `Whitelist=` key name. That
  works on 10.1; the AE submitter moved to `Allowlist=` in v1.6. Switch these together if
  a Deadline upgrade drops the old name.
- InstallFonts keeps open dialogs referenced on the `sys` module so the Monitor doesn't
  garbage-collect them (and their poll timer) after `__main__` returns.
- The Plugin Inventory worker right-click shim mentioned in `General/PluginInventory.py`
  (`Slaves/PluginInventory.py`) is not in this repo yet.
- `AE_Benchmark.py` shares its `FORMATS` table with the AEBenchmark plugin; keep them in sync.
