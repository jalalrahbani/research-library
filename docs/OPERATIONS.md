# Operations: day-to-day runbook

## Add new sources
1. Add them as usual: in the local library app ("Add sources") or by dropping files into `documents/`.
2. Nothing else: the daily task ("Research Library daily sync", 11:00, or as soon as the PC is back on) sends them online. Want it online right now? Double-click `online_sync\run_push.bat`. It rescans, sends the text first (searchable within minutes), then the original files.
3. Within 15 minutes the new sources are tagged automatically (aspects, regions, year) and show the green **new** badge for 30 days.

Useful options (run from a terminal in `online_sync`): `python push_to_supabase.py --dry-run` (show what would change), `--text-only` (files later), `--no-ocr` (faster rescan).

## Give someone access
Website → **Admin** → Access list → add their e-mail as Viewer or Admin. They sign in with that e-mail (one-time link). To remove access, click Remove. Nobody can remove themselves.

## Ask the analyst
In Claude, ask a question about the library, for example *"From the research library: business insights on serviced apartments in West Africa"*. The `research-library-analyst` skill searches the database, writes a cited analysis and saves it to the website's **Insights** tab. Modes: question, business insights, connections, investment timeline, monthly note.

## Monthly
- **1st of the month:** the Claude scheduled task writes the *Monthly library intelligence note* (sources added in the last month, connections, watch list) and saves it to Insights.
- **Backup:** once a month the PC saves `backups\library-backup-YYYY-MM-DD.zip` (all online tables as JSON) and the monthly notes as Markdown in `backups\insight_reports\`. The last 12 backups are kept. Done by the daily task (11:00); logs: `online_sync\daily_log.txt` and `online_sync\backup_log.txt`.
- **If the PC was off:** the daily task runs as soon as the PC is back on and catches up on everything. While the PC is off, the website, search, tagging and the Claude monthly note all keep working; only new sources wait.

## Change the tags (aspects / regions)
Supabase dashboard → Table Editor → `taxonomy`: edit keywords, labels or colours. Then SQL Editor: `select public.auto_classify_all();`. To fix one source by hand:
```sql
update docs set aspects = array['Investment & finance','Market & industry study'],
                regions = array['Egypt & North Africa'], year = 2025, tags_source = 'curated'
where title = 'Egypt-Country-Risk-Report';
```
`curated` rows are never overwritten by the automatic tagger.

## Edit the organisation context for the AI
Website → Admin → *Organisation context for the AI*. Claude reads it before every analysis.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `run_push.bat`: "Missing .env file" | `.env` not created | copy `.env.example` to `%USERPROFILE%\.research-library\.env` (outside OneDrive) and fill in the URL and secret key |
| A new person can't sign in: "This library is invite-only" | their e-mail is not on the access list | Website → Admin → add their e-mail first, then they request the sign-in link |
| `getaddrinfo failed` / `your-project.supabase.co` | URL line not edited | `SUPABASE_URL=https://elcejxlryrzdpsmitcle.supabase.co` |
| `connection forcibly closed` | internet drop | the script retries 8 times; if it still stops, run it again (it resumes) |
| "file over 50 MB" | Free plan limit | the text is still searchable; upgrade Supabase to Pro to upload it |
| Sign-in e-mail does not arrive | spam filter, or the free e-mail limit (a few per hour) | check spam/quarantine, wait a few minutes |
| "No access yet" after sign-in | e-mail not on the access list | an admin adds it in Admin |
| Website empty after a long pause | free Supabase project paused after 7 days idle | Supabase dashboard → Restore project (the keep-alive normally prevents this) |
| AI Analyst button shows an error | no Claude API key on the server (by design) | use the Claude skill; or add `ANTHROPIC_API_KEY` in Supabase → Edge Functions → Secrets |

## Where things are
- Website: https://jalalrahbani.github.io/research-library/
- Code: https://github.com/jalalrahbani/research-library
- Database dashboard: https://supabase.com/dashboard/project/elcejxlryrzdpsmitcle
- Local library: `Desktop\Tools\Library_ Karim research and studies` (sync scripts in `online_sync`)
