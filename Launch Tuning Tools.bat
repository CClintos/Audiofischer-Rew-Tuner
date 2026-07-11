@echo off
title Helix SQ Tuning Tools
color 0A
cls

echo.
echo  ====================================================
echo   Helix SQ Tuning Tools
echo  ====================================================
echo.

:: Check Python
python --version >nul 2>&1
if errorlevel 1 (
    echo  ERROR: Python not found.
    echo  Download from https://www.python.org/downloads/
    echo  Tick "Add Python to PATH" during install.
    pause
    exit /b 1
)

:: Install dependencies silently if not present. The REW-less build also needs
:: numpy/scipy/sounddevice/soundfile for the in-app log-sweep measurement.
echo  Checking dependencies...
python -c "import flask, flask_cors, requests, numpy, scipy, sounddevice, soundfile" >nul 2>&1
if errorlevel 1 (
    echo  Installing required packages...
    python -m pip install flask flask-cors requests numpy scipy sounddevice soundfile --quiet
    if errorlevel 1 (
        echo  ERROR: pip install failed. Try running as Administrator.
        pause
        exit /b 1
    )
)
echo  Dependencies OK.
echo  Running measurement engine self-test...
python "%~dp0sd_measure.py" >nul 2>&1
if errorlevel 1 (
    echo  WARNING: sd_measure self-test failed — measurements may not work.
) else (
    echo  Measurement engine OK.
)
echo.

:: Paths - use %~dp0 which always ends with backslash
set BRIDGE="%~dp0bridge.py"
set SESSION="%~dp0tuning-session.html"
set EDITOR="%~dp0afpx-editor.html"
set BRIDGE_PORT=8765

:: Check bridge script exists
if not exist %BRIDGE% (
    echo  ERROR: bridge.py not found next to this bat file.
    echo  Make sure all files are in the same folder.
    pause
    exit /b 1
)

:: Auto-detect PC-Tool
set PCTOOL_ARG=
if exist "C:\Program Files\Audiotec Fischer\DSP PC-Tool 4.80b\DSP PC-Tool.exe" (
    set PCTOOL_ARG=--pctool "C:\Program Files\Audiotec Fischer\DSP PC-Tool 4.80b\DSP PC-Tool.exe"
)
if exist "C:\Program Files (x86)\Audiotec Fischer\DSP PC-Tool 4.80b\DSP PC-Tool.exe" (
    set PCTOOL_ARG=--pctool "C:\Program Files (x86)\Audiotec Fischer\DSP PC-Tool 4.80b\DSP PC-Tool.exe"
)

:: Open the tuning app in browser (instant). afpx-editor.html is a separate,
:: optional standalone tool -- open it manually from this folder if you need it.
echo  Opening app in browser...
if exist %SESSION% start "" %SESSION%

echo.
echo  ====================================================
echo   Bridge starting - keep this window open
echo  ====================================================
echo.
echo  STEPS:
echo  1. Click Connect in the tuning app
echo  2. Load your .afpx file and target curve on the Setup step
echo  3. On Setup, load BOTH UMIK-1 cal files (0 deg + 90 deg) and pick devices
echo     (48 kHz default is fine; leave Exclusive WASAPI OFF unless your
echo      output device is confirmed to allow it)
echo.
if defined PCTOOL_ARG (
    echo  PC-Tool: found
) else (
    echo  PC-Tool: not found at default path
)
echo.
echo  Closing this window stops the bridge.
echo  ====================================================
echo.

:: Run bridge in foreground - this keeps the window open
python -u %BRIDGE% --port %BRIDGE_PORT% %PCTOOL_ARG%

echo.
echo  Bridge stopped. Press any key to close.
pause >nul
