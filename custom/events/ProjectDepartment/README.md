# ProjectDepartment (event plugin)

Fills in a job's Department with its project folder so farm usage can be tracked per project.
Runs `OnJobSubmitted` for every job (AE, C4D/Redshift, Nuke, encodes, utilities).

## Rules

- A job that already has a Department is left alone (the AE Deadline Submitter sets its own).
- IT jobs: plugin `FontInstall` or `AEPluginCheck`, or a name starting `Font Install` /
  `AE Plugin Check` -> `IT`.
- Otherwise the first folder under a project share root, with one leading `_` stripped:
  `J:\_rookie_north_dooh_2128_26\...` -> `rookie_north_dooh_2128_26`. Looked up in order from
  the job's `SceneFile`, then the jobs it depends on (encodes inherit), then its output folders.
- Project roots only (`PROJECT_ROOTS`): `J:/ Z:/ P:/`, `/Volumes/01_Jobs/`,
  `/Volumes/BGSTR-ENCRYPT/`, `/Volumes/03_Pitches/`, `//10.20.1.50/bgstr-encrypt/`.
  `R:` / `02_Assets`, local drives and anything else leave Department blank.

## Known mismatch with the submitter

The submitter's own `getProjectDept` takes the first folder under **any** share and does
**not** strip the leading `_`. AE jobs therefore arrive with `_rookie_north_dooh_2128_26`
(and assets-share paths get a Department too), and this plugin skips them because Department
is already set. If Department values must match across AE and other jobs, fix one side and
note it in docs/job-keys.md.

## Settings

State only (Disabled in the .param; enable in Configure Events). Edit `PROJECT_ROOTS`,
`IT_PLUGINS`, `IT_NAME_PREFIXES` in the .py when shares or utility tools change.

## Editing

The constructor uses `super(ProjectDepartmentListener, self).__init__()` explicitly because
the worker runs it under Python 2. Keep it Py2-compatible.
