@echo off
REM ============================================================================================
REM  Run ONCE (double-click). Registers ONE Windows scheduled task, "Research Library daily sync":
REM    - every day at 11:00 it runs daily_job.py (push new sources online, then the backup check);
REM    - if the PC was off or asleep at 11:00, it runs as soon as the PC is back on;
REM    - it wakes the PC from sleep if needed, and also runs on battery.
REM  It replaces the older "Research Library monthly backup" task (12:30) if it exists.
REM  To remove it later:  schtasks /Delete /TN "Research Library daily sync" /F
REM  To check it:         schtasks /Query /TN "Research Library daily sync" /V /FO LIST
REM ============================================================================================
cd /d "%~dp0"
set "PYW="
for /f "delims=" %%P in ('where pythonw 2^>nul') do if not defined PYW set "PYW=%%P"
if not defined PYW (
  echo Could not find pythonw.exe. Make sure Python is installed and on the PATH.
  pause
  exit /b 1
)
if not exist ".env" if not exist "%USERPROFILE%\.research-library\.env" (
  echo Missing .env file. Copy .env.example to .env and paste the Supabase URL and secret key.
  pause
  exit /b 1
)

schtasks /Delete /TN "Research Library monthly backup" /F >nul 2>&1

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$a = New-ScheduledTaskAction -Execute '%PYW%' -Argument '\"%~dp0daily_job.py\"' -WorkingDirectory '%~dp0';" ^
  "$t = New-ScheduledTaskTrigger -Daily -At 11:00;" ^
  "$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 8) -MultipleInstances IgnoreNew;" ^
  "Register-ScheduledTask -TaskName 'Research Library daily sync' -Action $a -Trigger $t -Settings $s -Description 'Pushes new library sources online and makes the monthly backup. See online_sync\daily_job.py' -Force | Out-Null"
if errorlevel 1 (
  echo Could not create the scheduled task.
  pause
  exit /b 1
)

echo.
echo Scheduled: "Research Library daily sync" every day at 11:00 (catches up if the PC was off).
echo Log file: %~dp0daily_log.txt
echo.
echo Making the first backup now...
python monthly_backup.py --force
echo.
echo Backups go to: %~dp0..\backups
pause
