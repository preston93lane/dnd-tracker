@echo off
rem Session Scribe: transcribe any new recordings in your Google Drive folder, then stop.
rem Edit the two lines below once. Run it by double-clicking, or every night with Task Scheduler.
rem What happened is added to "Session Scribe log.txt" in the recordings folder.
set "FOLDER=G:\My Drive\DnD Recordings"
set "SPEAKERS=5"

cd /d "%~dp0..\.."
if not exist ".venv\Scripts\activate.bat" (
  echo Could not find the .venv folder in %CD%. Do the one-time setup first.
  exit /b 1
)
call ".venv\Scripts\activate.bat"
python scribe\pipeline\watch.py "%FOLDER%" --speakers %SPEAKERS% --once --settle 600 >> "%FOLDER%\Session Scribe log.txt" 2>&1
