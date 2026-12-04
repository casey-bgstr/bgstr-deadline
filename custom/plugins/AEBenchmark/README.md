# AEBenchmark plugin

Times After Effects renders across workers with a benchmark .aepx (AEPulseBenchmark: HD/UHD
MOV and HD/UHD EXR comps). A simplified sibling of AEPluginCheck without the grid.

Submitted by the Monitor worker script `custom/scripts/Slaves/AE_Benchmark.py`
(select workers > right-click > Scripts > AE Benchmark).

## Modes (plugin info `Mode`)

- **Render**: one task per worker. Renders the selected queue items one after another, each
  with its own output module (only the path changes, into `<RunFolder>/<worker>/`). Movies
  render once; image sequences render as `Concurrency` simultaneous aerenders sharing frames
  via Skip Existing Files (MMR on one machine). Every aerender runs `-mfr ON <MFR>`.
  `RenderTo=nas` times NAS writes directly; `RenderTo=local` renders to temp, stops the clock,
  then moves the files (move time logged separately).
- **Report**: depends on all worker jobs. Writes `_results/benchmark_results.csv` and
  `_results/_summary.txt`.

Results land in `<project folder>/Benchmark_Results/<YYYY-MM-DD_HHMMSS>/`.

## Configuration (.param)

aerender paths for AE 2024-2026, `AEVersion`, `ItemTimeout`, `AEPool`.

## Keep in sync

The output-module format table (`FORMATS`) and its .aepx reader exist in both this plugin and
`custom/scripts/Slaves/AE_Benchmark.py`. Change both together.

## Scope

True shared multi-machine (MMR) benchmarking is out of scope by decision; artists use the
standard submitter for that.
