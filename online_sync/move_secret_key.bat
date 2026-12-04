@echo off
REM ============================================================================================
REM  Run ONCE (double-click). Moves the secret key file (.env) OUT of the OneDrive library folder
REM  to a private folder on this PC only:  %USERPROFILE%\.research-library\.env
REM  Why: everything in the library folder is copied to OneDrive (and to anyone the folder is
REM  shared with). The secret key gives full access to the online database, so it must stay local.
REM  The scripts look there first automatically (see sb_client.py). Nothing else changes.
REM ============================================================================================
cd /d "%~dp0"
set "DEST=%USERPROFILE%\.research-library"

if not exist ".env" (
  if exist "%DEST%\.env" (
    echo Already done: the secret key is in %DEST%\.env
  ) else (
    echo No .env file found here. Copy .env.example to "%DEST%\.env" and fill it in.
  )
  pause
  exit /b 0
)

if not exist "%DEST%" mkdir "%DEST%"
move /Y ".env" "%DEST%\.env" >nul
if errorlevel 1 (
  echo Could not move the file. Close any program that has .env open and try again.
  pause
  exit /b 1
)
REM Only your Windows account can read the file.
icacls "%DEST%\.env" /inheritance:r /grant:r "%USERNAME%:F" >nul

echo Moved. The secret key is now only on this PC: %DEST%\.env
echo Testing the connection...
python -c "from sb_client import Supabase; Supabase().select_all('app_settings','key',order='key'); print('Connection OK')"
pause
