# Job keys: the contract between the submitter and the farm

The AE Deadline Submitter writes key=value lines into each job's **job info** and **plugin info**.
Plugins, event plugins and Monitor scripts read them back. If you rename, remove or change the
meaning of a key on one side, change every reader in the **same branch and commit**.

Source of truth for writers: `ae/AE_Deadline_Submitter/AE_Deadline_Submitter.jsx` (search for `writeln("Key=`).

## AE render jobs (Plugin=AfterEffects)

### Plugin info: read by `custom/plugins/AfterEffects/AfterEffects.py` and others

| Key | Written as | Read by | Notes |
|---|---|---|---|
| `SceneFile` | project path | AfterEffects.py, ProjectDepartment event, Import2AE, OpenAEProject | ProjectDepartment derives the Department from this path |
| `Comp` | comp name | AfterEffects.py, Import2AE | |
| `RQIndex` | render queue index | AfterEffects.py, Import2AE | |
| `Output` | output path, folder tokens resolved | AfterEffects.py | filename tokens left for aerender |
| `MultiMachineMode` | `True` / `false` | AfterEffects.py, **FrameCheck** | FrameCheck only checks jobs where this is true |
| `MultiMachineStartFrame` / `MultiMachineEndFrame` | frame range | AfterEffects.py, **FrameCheck**, FramesByWorker, Import2AE | |
| `Version` | AE version, e.g. `2026` | AfterEffects.py, Import2AE, OpenAEProject | picks the aerender install |
| `SubmittedFromVersion` | `app.version` | stock | |
| `MultiFrameRendering` | `ON` / `OFF` | AfterEffects.py (**custom**) | added v1.99.04 |
| `MultiFrameRenderingMaxCPU` | integer % | AfterEffects.py (**custom**) | |
| `FailOnMissingFootage` | `true` / `false` | AfterEffects.py (**custom**, falls back to stock `ContinueOnMissingFootage`) | |
| `FailOnMissingEffects` | `true` / `false` | AfterEffects.py (**custom**, falls back to stock `IgnoreMissingEffectReferencesErrors`) | |
| `FailOnMissingLayerDependencies` | `true` / `false` | AfterEffects.py (**custom**, falls back to stock `IgnoreMissingLayerDependenciesErrors`) | |
| `FailOnMissingFonts` | `true` / `false` | AfterEffects.py (**custom**) | checked in HandleStdoutWarning; added v1.7 |
| `FailOnWarnings`, `MinFileSize`, `DeleteFilesUnderMinSize`, `LocalRendering` | | AfterEffects.py (stock) | |

### Job info

| Key | Read by | Notes |
|---|---|---|
| `BatchName` | FFmpegPostRender Monitor script | groups render + encode jobs |
| `Department` | ProjectDepartment event (only fills it when blank) | farm usage tracking. The submitter keeps a leading `_`; ProjectDepartment strips it. See custom/events/ProjectDepartment/README.md |
| `Pool`, `Group`, `Priority`, `MachineLimit`, `ConcurrentTasks`, `OnJobComplete`, `Comment` | Deadline | |
| `ExtraInfo0` | Monitor column "Fonts Used" | font families/styles in the project (v1.7) |
| `ExtraInfo1` | Monitor column | third-party effects in the queued items, by effect name (v1.96; queued items and match-name dedupe since v1.99.07) |
| `ExtraInfoKeyValue0=FrameRangeOverride=<start>-<end>` | Import2AE | |

### Keys FrameCheck writes onto jobs itself

`FrameCheckPasses`, `FrameCheckStatus` (job extra info). Monitor's Resubmit copies extra info,
so FrameCheck clears these on new jobs.

## Encode jobs

### FFmpeg (Plugin=FFmpeg): read by `custom/plugins/FFmpeg/FFmpeg.py`

`InputFile0`, `InputArgs0`, `OutputFile`, `OutputArgs`, `ReplacePadding0/1`, `InputFile1`.
Job info `ExtraInfo0=<start>-<end>` drives the progress bar (v1.4).

Chunked encode keys read by FFmpeg.py (**custom**): `ChunkStartFrame_<task>`, `ChunkFrameCount_<task>`,
`ChunkOutputFile_<task>`, `ConcatTask`, `ConcatChunkCount`. No current submitter writes these; the
chunked test submitters are archived. Keep FFmpeg.py's non-chunk path working.

### NotchLC (Plugin=CommandLine): read by `custom/plugins/CommandLine/CommandLine.py`

`Executable`, `Arguments`, `Shell`, `ShellExecute`, `StartupDirectory`.
