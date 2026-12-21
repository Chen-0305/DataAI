@echo off
setlocal
where python.exe >nul 2>&1
if errorlevel 1 (
    py -3 "%~dp0launch.py" %*
) else (
    python.exe "%~dp0launch.py" %*
)
set "DATAAI_LAUNCH_EXIT=%ERRORLEVEL%"
if not "%DATAAI_LAUNCH_EXIT%"=="0" pause
exit /b %DATAAI_LAUNCH_EXIT%
