# General scripts (Monitor main menu: Scripts)

## PluginInventory.py

Farm-wide view of third-party AE plugins: one row per plugin, one column per machine, built
from the manifests the AEPluginInventory event plugin publishes to
`<repo>\custom\AEPluginInventory\manifests\`. Nothing is submitted and workers are never touched.

- Search box; Machines filter: All / Installed / Missing / Older version (applied to the
  plugins matching the search).
- Opens on the AE pool (first pool named like "ae"); pool dropdown and machine checkboxes
  choose columns. Optional "This machine" column does a live scan of the Monitor machine.
- Colors: green installed at newest shown version, amber older version, red missing, grey
  no AE 2026+ on that machine. Drives view shows `J:` `Z:` `R:` as each Worker sees them.
- Only AE 2026 and newer plus OFX (`MIN_AE_VERSION`).
- Errors: `~/PluginInventory_error.log`.

Keep the embedded scanner identical to the one in `custom/events/AEPluginInventory`.
Used by IT without AE plugins installed locally.
