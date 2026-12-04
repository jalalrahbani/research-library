# Research Library (online)

The team's research library online: browse every source as tiles grouped by aspect (political, economic, social, market, investment…), follow them on a timeline, build custom filters, search inside every page, open the originals, and read analyses written by Claude (insights, cross-source connections, hypothetical investment timelines). Access requires sign-in with an approved e-mail.

**Website:** https://jalalrahbani.github.io/research-library/

## Start here

| If you want to… | Read |
|---|---|
| understand how everything fits together | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (diagrams, data model, security) |
| do something (add sources, give access, fix an error) | [docs/OPERATIONS.md](docs/OPERATIONS.md) |
| learn the technologies step by step | [docs/LEARN.md](docs/LEARN.md) |
| read the code | `index.html` → `assets/app.js` → `supabase/migrations/*.sql` → `online_sync/*.py` (every file starts with an explanation) |

## Pieces

| Piece | Where | What it does |
|---|---|---|
| Website | GitHub Pages: `index.html`, `assets/` | Sign-in, Library (tiles, aspect/region chips, timeline, custom filter, search), Table, Insights, Admin |
| Database + files | Supabase: Postgres + private Storage bucket `library` | Sources, passages (full-text search), tags, analyses, access list |
| Sync | `online_sync/` on the PC holding the library | Sends new/changed/deleted sources online (text first, then files); monthly backup to OneDrive |
| Analyst | Claude skill `research-library-analyst` (private) | Searches the library, writes cited analyses, saves them to Insights |
| Optional web analyst | Supabase Edge Function `analyst` | Same, from the website button; needs a paid Claude API key (not set) |
| Schedules | Supabase `pg_cron`, Claude scheduled task, Windows Task Scheduler, `.github/workflows/keepalive.yml` | Auto-tagging, monthly note, monthly backup, keep-alive |

The repository holds **code only**. No document, passage or analysis is stored on GitHub. The publishable key in `assets/config.js` is public by design; every table and file is protected by Row Level Security (RLS) and readable only by e-mails on the access list.

## Costs
- Supabase Free: 500 MB database, 1 GB file storage, 50 MB per file. The current library (~560 MB of originals) fits. Upgrade to Pro (about $25/month) when files pass ~900 MB or you need files over 50 MB.
- Analyst: included in the Claude plan (skill). The optional website analyst would be billed per use by the Claude API.
- GitHub Pages: free.
