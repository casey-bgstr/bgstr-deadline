# bgstr-deadline

The After Effects render pipeline for BGSTR's Thinkbox Deadline farm: the submitter artists
use inside AE, the customized Deadline plugins that render and encode, the event plugins that
watch over jobs, and the Monitor tools that support it all.

`main` is always exactly what the farm is running. How to change, deploy and roll back:
[docs/WORKFLOW.md](docs/WORKFLOW.md).

## How a render flows through the system

```
 After Effects (artist)
   AE Deadline Submitter panel
     - validates the render queue, saves the project
     - optional 3rd-party effects scan against worker manifests (AEPluginInventory)
     - writes one job per queued RQ item, submits them all in ONE deadlinecommand call
     - writes dependent encode jobs (FFmpeg / NotchLC), submits them in a second call
            |
            v
 Deadline repository  \\10.20.1.5\DeadlineRepository
   events/ProjectDepartment   OnJobSubmitted: fills Department from the project path
            |
            v
 Workers, pool "ae"
   plugins/AfterEffects       runs aerender. Image sequences use Multi-Machine Rendering (MMR):
                              N tasks all render the same full range, sharing frames through
                              AE's "Skip existing files". Movies render on one machine.
            |
            v
   events/FrameCheck          OnJobFinished: finds missing / tiny / corrupt MMR frames,
                              deletes them, requeues the job, holds the encodes until healed
            |
            v
 Workers, pool "ffmpeg"      plugins/FFmpeg       ProRes / H.264 / HAP encodes
 Workers, pool "notch"       plugins/CommandLine  NotchLC encodes (Windows + GPU)
```

Everything between the boxes is a key=value contract. See [docs/job-keys.md](docs/job-keys.md)
before renaming or changing the meaning of any job or plugin info key.

## Components

Hero components are marked **(hero)**: they carry every delivery, so changes go through a
branch and a farm test before they reach `main`.

| Component | Where | What it does |
|---|---|---|
| **AE Deadline Submitter (hero)** | [ae/AE_Deadline_Submitter](ae/AE_Deadline_Submitter) | Artist panel in AE. Submits the render queue as a batch of jobs plus encodes. |
| **AfterEffects plugin (hero)** | [custom/plugins/AfterEffects](custom/plugins/AfterEffects) | Stock Deadline plugin plus BGSTR changes: MFR, fail-on-missing-fonts, MMR-safe progress, High priority. |
| **FFmpeg plugin (hero)** | [custom/plugins/FFmpeg](custom/plugins/FFmpeg) | Stock plugin plus frame progress and chunked/concat encode support. |
| CommandLine plugin | [custom/plugins/CommandLine](custom/plugins/CommandLine) | Stock plugin plus direct-exec stdout capture for NotchLC progress. |
| FrameCheck | [custom/events/FrameCheck](custom/events/FrameCheck) | Heals bad MMR frames after a job finishes. |
| ProjectDepartment | [custom/events/ProjectDepartment](custom/events/ProjectDepartment) | Sets job Department to the project folder for farm usage tracking. |
| AEPluginInventory | [custom/events/AEPluginInventory](custom/events/AEPluginInventory) | Each AE worker publishes a JSON manifest of its 3rd-party AE plugins. |
| AEPluginCheck | [custom/plugins/AEPluginCheck](custom/plugins/AEPluginCheck) | Renders a plugin test project per worker and builds comparison grids. |
| AEBenchmark | [custom/plugins/AEBenchmark](custom/plugins/AEBenchmark) | Times a benchmark project across workers. |
| FontInstall | [custom/plugins/FontInstall](custom/plugins/FontInstall) | Installs fonts per-user on chosen workers. |
| Monitor scripts | [custom/scripts](custom/scripts) | Right-click tools: open project, import render, frames by worker, compare renders, post-render encode, plugin inventory, font install, plugin check, benchmark. |
| Notch Encoder | [ae/Notch_Encoder](ae/Notch_Encoder) | Standalone AE palette that encodes existing sequences to NotchLC/ProRes. |

Every folder has its own README with what it does, what it reads and writes, how it fails,
and what to watch for when editing. The submitter also has a CLAUDE.md with deep context.

## Farm facts

- Deadline 10.1.23.6. Repository: `\\10.20.1.5\DeadlineRepository` (custom code in `custom\`).
- After Effects 2026 on artists and workers. Projects are 16 or 32 bpc only.
- Mixed Windows / macOS workers. Path mapping is configured in the repository.
- Pools: `ae` (aerender only), `ffmpeg` (FFmpeg encodes only), `notch` (NotchLC: Windows + GPU + Notch license).
- NAS shares: projects on `J:` `Z:` `P:` (Mac `/Volumes/01_Jobs`, `/Volumes/BGSTR-ENCRYPT`, `/Volumes/03_Pitches`); assets and tools on `R:` (`/Volumes/02_Assets`).
- The submitter artists load lives at `R:\01_PRODUCTION_ASSETS\04_TOOLS\DEADLINE SUBMITTER\dont_delete\AE Deadline Submitter Sourcecode.jsx`; each artist installs only the small Loader.
- AE work is mostly end-of-day delivery renders: reliability beats features.

## Layout

```
ae/                     runs inside After Effects (deployed to the NAS, not the Deadline repo)
custom/                 mirrors <DeadlineRepository>\custom exactly (deployed there)
  plugins/  events/  scripts/
docs/
  WORKFLOW.md           branch, test, commit, deploy, roll back
  job-keys.md           the submitter <-> plugin key contract
  reference/            vendor docs (AE scripting, aerender, Deadline, FFmpeg, NotchLC)
                        and Thinkbox's original AE submission scripts
deploy/                 deploy.ps1 / deploy.bat (README and CLAUDE files are never deployed)
CLAUDE.md               rules and hard-won lessons for anyone (or any AI) editing this repo
CHANGELOG.md            one line per change that reaches the farm
```

## History

Everything before December 2026 was rebuilt from the dated archive and backup copies, one
commit per saved version at its original date. The first commit is stock Deadline, tagged
`stock-10.1.23.6`, so `git diff stock-10.1.23.6 main -- custom/plugins/AfterEffects` shows
every BGSTR change to a stock plugin.
