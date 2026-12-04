# Research Library (online)

The team's research library online: search every page of every source, open the originals, and ask an AI analyst (Claude) for insights, cross-source connections and hypothetical investment timelines. Access requires sign-in with an approved e-mail.

## How it fits together

| Piece | Where it lives | What it does |
|---|---|---|
| Website | GitHub Pages (this repo: `index.html`, `assets/`) | Sign-in, search, browse, document viewer, AI analyst, insights archive, admin |
| Database + files | Supabase (Postgres + private Storage bucket `library`) | Sources, extracted text (full-text search), AI analyses, access list |
| AI analyst | Supabase Edge Function `analyst` | Finds the relevant passages, sends them to Claude, saves the cited answer |
| Sync | `online_sync/` (runs on the PC that holds the library) | Pushes new, changed or deleted sources online; monthly backup to OneDrive |
| Schedules | Supabase `pg_cron` + `.github/workflows/keepalive.yml` | Monthly AI intelligence note (1st of the month, inside Supabase); keep-alive ping every 3 days |

The repository holds **code only**. No document, text or analysis is stored on GitHub. The publishable key in `assets/config.js` is public by design; every table and file is protected by Row Level Security (RLS) and readable only by e-mails on the access list.

## Day-to-day

- **Add sources** as before, in the local library app or the `documents` folder. Then double-click `online_sync\run_push.bat` to publish the changes.
- **Monthly AI note**: generated automatically on the 1st and shown under *Insights*. Admins can also run it from *Admin*.
- **Monthly backup**: a Windows scheduled task saves `backups\library-backup-YYYY-MM-DD.zip` (all tables as JSON) plus the monthly notes as Markdown. It keeps the last 12 backups.
- **Access**: add or remove people under *Admin*.

## One-time setup (already done by the build; listed for reference)

1. Supabase project: run `supabase/migrations/001_schema.sql`, deploy `supabase/functions/analyst` (with JWT verification off; the function checks sign-in itself), add yourself to `allowed_users` as `admin`.
2. Edge Function secret: `ANTHROPIC_API_KEY` (optional: `LIBRARY_MODEL`, `LIBRARY_DEEP_MODEL`, `LIBRARY_FAST_MODEL`). The monthly job's password is generated into the server-only `app_secrets` table and the job is scheduled with `pg_cron` (`public.run_monthly_note()`).
3. Auth: Site URL and Redirect URL = the GitHub Pages address.
4. `assets/config.js`: Supabase URL and publishable (anon) key.
5. GitHub needs no secrets: the repository holds only public values.
6. On the PC: copy `online_sync\.env.example` to `.env`, fill in the URL and secret key, run `run_push.bat`, then `setup_monthly_backup.bat`.

## Costs

- Supabase Free: 500 MB database, 1 GB file storage, 50 MB per file. The current library (~560 MB of originals, ~16 MB index) fits. Upgrade to Pro (about $25/month) when files pass ~900 MB.
- Claude API: pay per use. A standard analysis uses ~15-25k input tokens; *Deep* uses more and a larger model. See console.anthropic.com for usage and spending limits.
