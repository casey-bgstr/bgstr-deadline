@echo off
rem Runs deploy.ps1 without needing to change PowerShell's execution policy.
rem   deploy.bat -WhatIf      dry run
rem   deploy.bat              deploy
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" %*
pause
