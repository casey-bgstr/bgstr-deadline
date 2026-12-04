@echo off
rem Dry run: shows what deploy.bat would copy to the farm. Copies nothing.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" -WhatIf %*
pause
