<#
.SYNOPSIS
    Deploys bgstr-deadline to the farm.
      custom\*                    -> <DeadlineRepo>\custom\*
      ae-deadline-submitter\AE_Deadline_Submitter.jsx -> the NAS file the Loader.jsx points at

.DESCRIPTION
    Copies only, and skips README/CLAUDE .md files. It never deletes anything on the farm, so files other people put in the
    Deadline repository are left alone. Writes DEPLOYED.txt into <DeadlineRepo>\custom so
    anyone can see which commit the farm is running.

    Safety checks (skip with -Force):
      - you are on the main branch
      - nothing is uncommitted
      - everything is pushed to GitHub

.EXAMPLE
    .\deploy\deploy.ps1 -WhatIf
        Show what would change. Copies nothing. Run this first, every time.
.EXAMPLE
    .\deploy\deploy.ps1
        Deploy everything.
.EXAMPLE
    .\deploy\deploy.ps1 -Only custom\plugins\AfterEffects, ae-deadline-submitter
        Deploy just the AfterEffects plugin and the submitter.
.EXAMPLE
    .\deploy\deploy.ps1 -DeadlineRepo D:\deploy_test\repo -SubmitterPath D:\deploy_test\submitter.jsx
        Deploy to a test folder instead of the live farm.

.NOTES
    Windows PowerShell 5.1+. Uses robocopy (built into Windows).
    Finds git on PATH, or the copy bundled with GitHub Desktop.
#>
[CmdletBinding()]
param(
    [string]   $DeadlineRepo  = '\\10.20.1.5\DeadlineRepository',
    [string]   $SubmitterPath = 'R:\01_PRODUCTION_ASSETS\04_TOOLS\DEADLINE SUBMITTER\dont_delete\AE Deadline Submitter Sourcecode.jsx',
    [string[]] $Only = @(),
    [switch]   $WhatIf,
    [switch]   $Force
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Stop-Deploy($msg) { Say "`nDEPLOY STOPPED: $msg" 'Red'; exit 1 }

# ── git ──────────────────────────────────────────────────────────────────────
function Find-Git {
    $cmd = Get-Command git -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    # GitHub Desktop ships its own git but doesn't put it on PATH
    $gd = Join-Path $env:LOCALAPPDATA 'GitHubDesktop'
    if (Test-Path $gd) {
        $hit = Get-ChildItem $gd -Directory -Filter 'app-*' | Sort-Object Name -Descending |
               ForEach-Object { Join-Path $_.FullName 'resources\app\git\cmd\git.exe' } |
               Where-Object { Test-Path $_ } | Select-Object -First 1
        if ($hit) { return $hit }
    }
    return $null
}

$Git = Find-Git
if (-not $Git) { Stop-Deploy 'git not found. Install GitHub Desktop or Git for Windows.' }

function Invoke-Git {
    # PS 5.1 treats native stderr as an error under 'Stop'; relax it for git calls only
    $ErrorActionPreference = 'Continue'
    $out = & $Git -C $RepoRoot @args 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { Stop-Deploy ("git " + ($args -join ' ') + " failed:`n" + ($out -join "`n")) }
    return ($out -join "`n").Trim()
}

$branch = Invoke-Git rev-parse --abbrev-ref HEAD
$commit = Invoke-Git rev-parse --short HEAD
$subject = Invoke-Git log -1 --format=%s
$dirty  = Invoke-Git status --porcelain

Say "bgstr-deadline  $commit  ($branch)  $subject" 'Cyan'

if (-not $Force) {
    if ($branch -ne 'main') { Stop-Deploy "you are on branch '$branch'. Merge into main first, or use -Force for a deliberate test deploy." }
    if ($dirty)             { Stop-Deploy "uncommitted changes:`n$dirty`nCommit them first (deployed code must be in git)." }
    Invoke-Git fetch --quiet origin | Out-Null
    $counts = (Invoke-Git rev-list --left-right --count 'HEAD...origin/main') -split '\s+'
    if ([int]$counts[0] -gt 0) { Stop-Deploy "$($counts[0]) commit(s) not pushed to GitHub. Push first so GitHub matches the farm." }
    if ([int]$counts[1] -gt 0) { Stop-Deploy "GitHub has $($counts[1]) newer commit(s). Pull first." }
}

# ── What to deploy ───────────────────────────────────────────────────────────
function Want($rel) {
    if ($Only.Count -eq 0) { return $true }
    foreach ($o in $Only) {
        $o = $o.TrimEnd('\', '/').Replace('/', '\')
        if ($rel -eq $o -or $rel.StartsWith($o + '\') -or $o.StartsWith($rel + '\')) { return $true }
    }
    return $false
}

$custom = Join-Path $RepoRoot 'custom'
$targets = @()
foreach ($kind in 'plugins', 'events', 'scripts') {
    $dir = Join-Path $custom $kind
    if (-not (Test-Path $dir)) { continue }
    foreach ($item in Get-ChildItem $dir -Directory) {
        $rel = "custom\$kind\$($item.Name)"
        if (Want $rel) { $targets += [pscustomobject]@{ Rel = $rel; Src = $item.FullName; Dst = Join-Path $DeadlineRepo $rel } }
    }
}
$doSubmitter = Want 'ae-deadline-submitter'

if ($targets.Count -eq 0 -and -not $doSubmitter) { Stop-Deploy "nothing matches -Only $($Only -join ', ')" }
if (-not (Test-Path $DeadlineRepo)) { Stop-Deploy "can't reach $DeadlineRepo" }

$mode = if ($WhatIf) { 'DRY RUN - nothing will be copied' } else { 'DEPLOYING' }
Say "`n$mode -> $DeadlineRepo" $(if ($WhatIf) { 'Yellow' } else { 'Green' })

# ── Copy custom\ folders ─────────────────────────────────────────────────────
$failed = @()
foreach ($t in $targets) {
    # /E subfolders, no purge: never deletes files on the farm
    $rc = @($t.Src, $t.Dst, '/E', '/XD', '__pycache__', '/XF', '*.pyc', '._*', '.DS_Store', 'Thumbs.db', '*.md',
            '/R:2', '/W:2', '/NJH', '/NJS', '/NP', '/NDL')
    if ($WhatIf) { $rc += '/L' }
    $lines = & robocopy @rc | Where-Object { $_.Trim() }
    $code = $LASTEXITCODE
    if ($code -ge 8) { $failed += $t.Rel; Say "  FAILED  $($t.Rel)  (robocopy exit $code)" 'Red'; $lines | ForEach-Object { Say "          $_" 'Red' } }
    elseif ($lines)  { Say "  $(if ($WhatIf) {'would update'} else {'updated'})  $($t.Rel)" 'White'; $lines | ForEach-Object { Say "          $(($_ -split '\t')[-1].Trim())" 'DarkGray' } }
    else             { Say "  unchanged  $($t.Rel)" 'DarkGray' }
}

# ── Submitter ────────────────────────────────────────────────────────────────
if ($doSubmitter) {
    $src = Join-Path $RepoRoot 'ae-deadline-submitter\AE_Deadline_Submitter.jsx'
    $same = (Test-Path $SubmitterPath) -and ((Get-FileHash $src).Hash -eq (Get-FileHash $SubmitterPath).Hash)
    if ($same) { Say "  unchanged  submitter -> $SubmitterPath" 'DarkGray' }
    elseif ($WhatIf) { Say "  would update  submitter -> $SubmitterPath" 'White' }
    else {
        try {
            # keep the version being replaced, one deploy back
            if (Test-Path $SubmitterPath) { Copy-Item $SubmitterPath ($SubmitterPath + '.previous') -Force }
            Copy-Item $src $SubmitterPath -Force
            Say "  updated  submitter -> $SubmitterPath" 'White'
        } catch { $failed += 'submitter'; Say "  FAILED  submitter: $($_.Exception.Message)" 'Red' }
    }
}

# ── Record what the farm is running ──────────────────────────────────────────
if (-not $WhatIf) {
    $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $scope = if ($Only.Count) { $Only -join ', ' } else { 'everything' }
    $info = "commit:   $commit ($branch)`r`nmessage:  $subject`r`ndeployed: $stamp by $env:USERNAME on $env:COMPUTERNAME`r`nscope:    $scope`r`nresult:   $(if ($failed) { 'FAILED: ' + ($failed -join ', ') } else { 'ok' })`r`n"
    $customDst = Join-Path $DeadlineRepo 'custom'
    Set-Content  (Join-Path $customDst 'DEPLOYED.txt')   $info -Encoding UTF8
    Add-Content  (Join-Path $customDst 'DEPLOY_LOG.txt') ($info + "`r`n") -Encoding UTF8
}

if ($failed) { Stop-Deploy ("some items failed: " + ($failed -join ', ')) }
Say "`n$(if ($WhatIf) {'Dry run done. Run again without -WhatIf to deploy.'} else {"Done. Farm is on $commit."})" 'Green'
