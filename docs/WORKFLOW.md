# Workflow: changing, deploying and rolling back

`main` is the current code; `custom\DEPLOYED.txt` in the Deadline repository names the
commit the farm runs. Work happens in your local clone
(`C:\Users\casey\Documents\GitHub\bgstr-deadline`), never directly on the farm or the NAS.

## Words you'll see

- **Commit**: a saved snapshot of the files plus a message saying why.
- **Branch**: a separate line of commits for one change. `main` stays untouched until you merge.
- **Push / Pull**: upload your commits to GitHub / download commits from GitHub.
- **Merge / Pull request**: bring a branch's commits into `main`, after reviewing the diff.
- **Tag**: a permanent name on one commit, e.g. `submitter-v1.99.06`.

## Making a change

1. **Branch.** GitHub Desktop: Current branch > New branch, named for the change
   (`submitter-fix-mfr`).
2. **Edit and test.** Run the submitter in AE straight from your clone
   (File > Scripts > Run Script File). For farm plugins, test on a quiet worker or outside
   delivery hours. See "Testing before merge" in CLAUDE.md.
3. **Commit.** Short message that says why: `FrameCheck: skip movie outputs`. If the
   submitter and a plugin both change, commit them together and update `docs/job-keys.md`.
4. **Merge into main.** Push the branch, open a pull request on GitHub, review the diff, merge.
   Then in GitHub Desktop switch back to `main` and Pull.
5. **Deploy** (below), and add a line to `CHANGELOG.md`.
6. **Submitter releases:** bump `SCRIPT_VERSION` in the .jsx, add a version note to its
   header, and tag the commit `submitter-vX.YY.ZZ`.

## Deploying

Double-click `deploy\deploy-dry-run.bat` to see what would change (copies nothing), then
`deploy\deploy.bat` to deploy for real. For options, open a terminal in the repo folder
(GitHub Desktop: Repository > Open in Command Prompt) and add them after the .bat, e.g.
`deploy\deploy.bat -Only ae-deadline-submitter -WhatIf`. The same commands in PowerShell:

```powershell
.\deploy\deploy.ps1 -WhatIf                                 # dry run. Always first.
.\deploy\deploy.ps1                                         # deploy everything
.\deploy\deploy.ps1 -Only custom\plugins\AfterEffects, ae-deadline-submitter   # just these
```

The script refuses to run unless you are on `main` with everything committed and pushed, so
the farm always matches a commit on GitHub. It only copies; it never deletes files on the farm.
README and CLAUDE files are not copied. It writes `custom\DEPLOYED.txt` (current commit) and
`custom\DEPLOY_LOG.txt` (history) in the Deadline repository.

Targets (override with `-DeadlineRepo` / `-SubmitterPath`, e.g. to test against a copy):

- `\\10.20.1.5\DeadlineRepository\custom`
- `R:\01_PRODUCTION_ASSETS\04_TOOLS\DEADLINE SUBMITTER\dont_delete\AE Deadline Submitter Sourcecode.jsx`

Not deployed by the script: the Loader (installed once per artist).
Monitor scripts load when the Monitor starts, so restart the Monitor after deploying them.

## Rolling back

1. GitHub Desktop, History tab: right-click the bad commit > Revert changes in commit. Push.
2. Run `deploy.ps1` again.

The farm is back on the previous code and the history shows what was undone. For the
submitter, the replaced version is also kept next to it as `...Sourcecode.jsx.previous`.
