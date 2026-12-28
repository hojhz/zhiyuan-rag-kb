@echo off
rem ============================================================
rem  Zhiyuan RAG Knowledge Base - launcher
rem  Usage: start.bat [--port 18760] [--host 127.0.0.1]
rem                   [--data-dir PATH] [--no-seed]
rem  Default URL: http://127.0.0.1:18760
rem ============================================================
setlocal
cd /d "%~dp0"

rem Prefer the shared runtime in <workspace>\_shared when present.
set "PY=%~dp0..\..\_shared\bin\py.bat"
if exist "%PY%" (
  call "%PY%" "%~dp0app\server.py" %*
) else (
  python "%~dp0app\server.py" %*
)
endlocal
