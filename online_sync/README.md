# online_sync: publish this library online

1. Copy `.env.example` to `.env` and paste the Supabase URL and secret key (Supabase > Project Settings > API Keys).
2. Double-click `run_push.bat`. The first run uploads everything (several minutes). Later runs send only what changed. Run it after adding sources.
3. Double-click `setup_monthly_backup.bat` once. It schedules the monthly backup into `..\backups`.

Keep `.env` private: the secret key gives full access to the online database.
