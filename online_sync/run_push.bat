@echo off
REM Push the local library (new / changed / deleted sources) to the online library.
REM Double-click to run. First run uploads everything (several minutes); later runs only send changes.
cd /d "%~dp0"
if not exist ".env" if not exist "%USERPROFILE%\.research-library\.env" (
  echo Missing .env file. Copy .env.example to .env and paste the Supabase URL and secret key.
  pause
  exit /b 1
)
python -m pip install -q requests
python push_to_supabase.py %*
echo.
pause
