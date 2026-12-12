@echo off
rem Session Scribe: transcribe any new recordings in your recordings folder, then stop.
rem The first time you double-click this, it asks two questions and remembers the answers
rem (in scribe-settings.cmd in the dnd-tracker folder). To change them later, run: watch-drive.bat setup
rem Task Scheduler can then run it every night. What happened goes in "Session Scribe log.txt"
rem in the recordings folder.
setlocal
cd /d "%~dp0..\.."
set "SETTINGS=%CD%\scribe-settings.cmd"
set "ASKED="
if /i "%~1"=="setup" goto setup
if exist "%SETTINGS%" goto run

:setup
set "ASKED=1"
echo.
echo  Session Scribe setup (only this once)
echo  -------------------------------------
echo  1. Open your recordings folder in File Explorer, click the address bar, copy the path,
echo     and paste it here. Example: G:\My Drive\DnD Recordings
echo.
set "FOLDER="
set /p "FOLDER=  Recordings folder: "
if not defined FOLDER goto setup
set "FOLDER=%FOLDER:"=%"
if not exist "%FOLDER%\" (
  echo.
  echo  That folder was not found. Check the path and try again.
  goto setup
)
:askspeakers
echo.
echo  2. How many people usually talk at the table, you included? Example: 5
echo.
set "SPEAKERS="
set /p "SPEAKERS=  Number of people: "
set /a "N=SPEAKERS" 2>nul
if "%N%"=="" goto askspeakers
if %N% LSS 1 goto askspeakers
if %N% GTR 20 goto askspeakers
set "SPEAKERS=%N%"
> "%SETTINGS%" echo set "FOLDER=%FOLDER%"
>> "%SETTINGS%" echo set "SPEAKERS=%SPEAKERS%"
echo.
echo  Saved. Folder: %FOLDER%   People: %SPEAKERS%
echo  Checking the folder now. A 4-hour recording takes 30 minutes or more; leave this window open.
echo.

:run
call "%SETTINGS%"
if not exist ".venv\Scripts\activate.bat" (
  echo Could not find the .venv folder in %CD%. Do the one-time setup first.
  if defined ASKED pause
  exit /b 1
)
call ".venv\Scripts\activate.bat"
if defined ASKED (
  python scribe\pipeline\watch.py "%FOLDER%" --speakers %SPEAKERS% --once --settle 600
  echo.
  pause
) else (
  python scribe\pipeline\watch.py "%FOLDER%" --speakers %SPEAKERS% --once --settle 600 >> "%FOLDER%\Session Scribe log.txt" 2>&1
)
