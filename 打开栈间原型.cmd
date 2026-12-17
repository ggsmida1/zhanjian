@echo off
setlocal
set "ENTRY=%~dp0docs\prototype\index.html"
if not exist "%ENTRY%" (
  echo Could not find "%ENTRY%"
  pause
  exit /b 1
)
start "" "%ENTRY%"