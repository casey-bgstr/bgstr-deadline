@echo off
rem Deploys only the AfterEffects plugin to the Deadline repo.
rem Shows a dry run first; press a key to deploy, or close the window to cancel.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" -Only custom\plugins\AfterEffects -WhatIf %*
if errorlevel 1 goto end
echo.
echo Press any key to DEPLOY, or close this window to cancel.
pause >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" -Only custom\plugins\AfterEffects %*
:end
pause
