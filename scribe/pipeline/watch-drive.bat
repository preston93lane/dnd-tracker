@echo off
rem Session Scribe: transcribe new recordings as they land in your Google Drive folder.
rem Edit the two lines below once, then double-click this file. Close the window to stop.
set "FOLDER=G:\My Drive\DnD Recordings"
set "SPEAKERS=5"

cd /d "%~dp0..\.."
if not exist ".venv\Scripts\activate.bat" (
  echo Could not find the .venv folder in %CD%. Do the one-time setup first.
  pause
  exit /b 1
)
call ".venv\Scripts\activate.bat"
python scribe\pipeline\watch.py "%FOLDER%" --speakers %SPEAKERS%
pause
