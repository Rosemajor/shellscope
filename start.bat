@echo off
setlocal
cd /d "%~dp0"
if exist "release\win-unpacked\ShellScope.exe" (
  start "" "release\win-unpacked\ShellScope.exe"
  exit /b 0
)
if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" .
  exit /b 0
)
echo Electron runtime is missing. Run npm install first.
pause
