@echo off
rem ============================================================
rem  Zhiyuan RAG Knowledge Base - stop the server on a port
rem  Usage: stop.bat [PORT]   (default 18760)
rem ============================================================
setlocal enabledelayedexpansion
set "PORT=%~1"
if "%PORT%"=="" set "PORT=18760"
set "FOUND="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do (
  set "FOUND=1"
  echo Stopping process %%p listening on port %PORT% ...
  taskkill /PID %%p /T /F >nul 2>nul
)
if not defined FOUND echo No process is listening on port %PORT%.
endlocal
