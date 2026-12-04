# AEPluginInventory (event plugin, worker side)

Each AE worker publishes a JSON inventory of its third-party After Effects, MediaCore and OFX
plugins, plus the status of the `J:` `Z:` `R:` drives as the Worker process sees them.

Output: `<DeadlineRepository>\custom\AEPluginInventory\manifests\<Worker>.json`
(this folder is data, not code: it is not in the repo and the deploy never touches it).

## When it scans

- Worker started: always.
- Worker idle / starting a job: only if the manifest is older than `RescanMinutes` (30).
  `OnSlaveIdle` fires every ~3 s, which is why the age check exists.
- Only workers in the pools listed in the `Pools` config entry (default `ae`; blank = all).
  The .param has no `Pools` field, so in practice it is always `ae` until one is added.

## Who reads the manifests

- AE Deadline Submitter: "Scan on submission" / "Scan project" (3rd Party Effects).
- `custom/scripts/General/PluginInventory.py`: farm-wide grid in the Monitor.

## Keep in sync

The scanner code is duplicated in `custom/scripts/General/PluginInventory.py` (for the
"This machine" live column). The two copies must stay identical. (The header here still
calls the Monitor script by an older name, ScanForPluginDifferences.py.)

## Settings

State and RescanMinutes (Configure Events > AEPluginInventory). See the note on `Pools` above.

## Editing

Worker-side event code: Py2/Py3 compatible, plain ASCII, never blocks or pops up anything.
Effects are identified by match name, never display name.
