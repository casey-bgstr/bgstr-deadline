# Monitor scripts

Python 3 scripts that run inside the Deadline Monitor (PyQt5). Deadline picks the menu by
folder:

| Folder | Where it shows up |
|---|---|
| `General/` | Monitor main menu: Scripts |
| `Jobs/` | Right-click a job > Scripts |
| `Slaves/` | Right-click a worker > Scripts (Deadline still calls workers "Slaves" here) |
| `Submission/` | Submit menu; also loaded by the `Jobs/` shims |

Each folder has a README describing its scripts.

## Conventions every script follows (keep them)

- `__main__` is wrapped in try/except and errors go to a log file in the temp folder
  (`Deadline_<Tool>.log`, `PluginInventory_error.log`). The Monitor swallows module-level
  exceptions silently, so the log is the only way to see what broke.
- Plain ASCII source.
- Right-click shims in `Jobs/` keep no logic: they load the real script from
  `Submission/` fresh on every run (`importlib`), so a deploy takes effect without a restart.
  New standalone scripts need a Monitor restart to appear.
- Nothing runs on workers directly. Anything that must happen on a worker is submitted as a
  small job to one of the custom plugins (FontInstall, AEPluginCheck, AEBenchmark).
