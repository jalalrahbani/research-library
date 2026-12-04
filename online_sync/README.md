# online_sync: publish this library online

1. Copy `.env.example` to `.env` and paste the Supabase URL and secret key (Supabase > Project Settings > API Keys).
   Then double-click `move_secret_key.bat`: it moves `.env` to `%USERPROFILE%\.research-library\.env`, outside OneDrive,
   so the secret key never leaves this PC. The scripts find it there automatically.
2. Double-click `run_push.bat`. The first run uploads everything (several minutes). Later runs send only what changed.
3. Double-click `setup_schedule.bat` once. It registers the Windows task "Research Library daily sync":
   every day at 11:00 (or as soon as the PC is back on if it was off) it pushes new sources online and,
   once a month, saves a backup into `..\backups`. Log: `daily_log.txt`.
   After that you never need to run `run_push.bat` yourself, unless you want a new source online right away.

Only one push runs at a time: if the daily task starts while you are running `run_push.bat`, it simply skips.
Keep `.env` private and out of OneDrive: the secret key gives full access to the online database.
