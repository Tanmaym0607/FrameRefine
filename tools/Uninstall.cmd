@echo off
cd /d "%LOCALAPPDATA%"
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Remove-FrameRefine.ps1"
if errorlevel 1 pause
