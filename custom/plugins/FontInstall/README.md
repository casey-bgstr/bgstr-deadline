# FontInstall plugin

Installs the font files submitted with a job for the account the Worker runs as. Per-user,
no admin rights needed.

- Windows: `%LOCALAPPDATA%\Microsoft\Windows\Fonts` plus an HKCU font registry entry.
- macOS: `~/Library/Fonts`.
- Formats: .ttf .otf .ttc .otc (plus .dfont on Mac). Files are compared by SHA-1 so
  reinstalling the same font is a no-op.

Submitted by `custom/scripts/Slaves/InstallFonts.py` (select workers > right-click > Scripts >
Install fonts; pick or drag in fonts). One small job per worker. The plugin prints one
`FONTINSTALL_JSON:<data>` line that the dialog polls and shows as that worker's result.
Department is set to `IT` by ProjectDepartment.

## Background

Replaces an earlier Monitor-driven PowerShell installer that was dropped (Nov 2026) as
unreliable. Use it when a render fails with "Fail on missing fonts" on a worker.

## Editing

The `FONTINSTALL_JSON:` marker is the contract with InstallFonts.py; change both together.
