@echo off
REM Registers a Windows scheduled task that checks once a day (12:30) and, once per month,
REM saves a backup of the online library into the "backups" folder of the library.
REM Run once. To remove it later:  schtasks /Delete /TN "Research Library monthly backup" /F
cd /d "%~dp0"
set "PYW="
for /f "delims=" %%P in ('where pythonw 2^>nul') do if not defined PYW set "PYW=%%P"
if not defined PYW (
  echo Could not find pythonw.exe. Make sure Python is installed and on the PATH.
  pause
  exit /b 1
)
schtasks /Create /F /SC DAILY /ST 12:30 /TN "Research Library monthly backup" /TR "\"%PYW%\" \"%~dp0monthly_backup.py\""
if errorlevel 1 (
  echo Could not create the scheduled task.
  pause
  exit /b 1
)
echo.
echo Scheduled. Making the first backup now...
python monthly_backup.py --force
echo.
echo Backups go to: %~dp0..\backups
pause
