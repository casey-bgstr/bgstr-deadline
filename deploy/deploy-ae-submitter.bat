@echo off
rem Deploys only the AE Deadline Submitter to the NAS. Add -WhatIf for a dry run.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" -Only ae-deadline-submitter %*
pause
