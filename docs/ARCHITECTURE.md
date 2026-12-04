# Architecture: how the Research Library works

**In one sentence:** the library lives on the PC (documents folder + SQLite index), a sync script copies it to a private Supabase database, a static website on GitHub Pages lets approved people search and browse it, and Claude (through a private skill) reads it to write analyses that are saved back for everyone to read.

## 1. The big picture

```mermaid
flowchart LR
  subgraph PC["Your PC (OneDrive)"]
    D[documents/ folder<br/>PDF, Word, e-mails, links]
    APP[Library app<br/>app.py + library_core.py]
    DB[(data/library.db<br/>SQLite index)]
    SYNC[online_sync/<br/>push_to_supabase.py]
    BK[backups/<br/>monthly zip]
    D --> APP --> DB
    DB --> SYNC
    D --> SYNC
  end
  subgraph SB["Supabase (private cloud)"]
    PG[(Postgres<br/>docs · chunks · insights<br/>taxonomy · allowed_users)]
    ST[(Storage bucket 'library'<br/>original files)]
    AUTH[Auth<br/>e-mail sign-in links]
    CRON[pg_cron<br/>auto-tag every 15 min]
    FN[Edge Function 'analyst'<br/>optional, needs API key]
  end
  subgraph GH["GitHub Pages (public code only)"]
    WEB[index.html + assets/<br/>the website]
  end
  CL[Claude chat<br/>research-library-analyst skill]
  SYNC -- details + text --> PG
  SYNC -- original files --> ST
  PG -- monthly export --> BK
  WEB -- sign in --> AUTH
  WEB -- read, search --> PG
  WEB -- signed 10-min links --> ST
  CL -- search + save analyses --> PG
  CRON --> PG
```

| Layer | Technology | Lives in | Cost |
|---|---|---|---|
| Source of truth | Folder of files + SQLite index | Your PC (OneDrive) | free |
| Online database | Supabase Postgres | `supabase/migrations/*.sql` | Free plan |
| Original files | Supabase Storage (private bucket) | uploaded by `online_sync` | Free plan up to 1 GB |
| Sign-in | Supabase Auth, e-mail magic links | access list in `allowed_users` | free |
| Website | Static HTML/CSS/JS on GitHub Pages | `index.html`, `assets/` | free |
| Analyst | Claude chat + private skill | your Claude account | included in your plan |
| Optional web analyst | Supabase Edge Function + Claude API | `supabase/functions/analyst` | pay per use (switched off) |

## 2. Security model (why public code is safe)

- **The GitHub repository holds code only.** No document, passage, analysis or secret is in it.
- `assets/config.js` contains the Supabase address and the **publishable** key. Both are meant to be public: they identify the project, they do not grant access.
- Access is enforced **inside the database** by Row Level Security (RLS: rules attached to each table that filter rows per user). Every table has a policy like `using (public.is_member())`: a request returns rows only if the signed-in e-mail is in `allowed_users`. Strangers, and signed-in people not on the list, get empty results.
- Original files are in a **private** bucket. The website asks for a *signed link* valid 10 minutes, and only members can get one.
- The **secret key** (full access, bypasses RLS) exists only in `online_sync/.env` on your PC, used by the sync and backup scripts.
- `app_secrets` (RLS on, no policy) is readable only by server code.
- Admin actions (editing the access list, organisation context, taxonomy) are allowed by policies only for `role = 'admin'`.

## 3. Data model

```mermaid
erDiagram
  docs ||--o{ chunks : "has passages"
  docs {
    bigint id PK
    text rel_path UK "path in documents/"
    text title
    text doc_type "e.g. Market report / study"
    text subject "main subject (from classification.json)"
    text_arr aspects "Political, Economic... (taxonomy)"
    text_arr regions "Egypt & North Africa..."
    int year "content year"
    text tagline "one line shown on tiles"
    text storage_path "file key in the bucket"
    text sig "change-detection signature"
    timestamptz first_seen_at "drives monthly 'what is new'"
  }
  chunks {
    bigint id PK
    bigint doc_id FK
    int seq "order in the document"
    int page
    text text "about 1,400 characters"
    tsvector fts "full-text index (generated)"
  }
  insights {
    bigint id PK
    text kind "ask, insights, connections, timeline, monthly"
    text question
    text answer_md "Markdown answer with [S1] citations"
    jsonb sources "cited passages (ids, titles, pages)"
    text created_by
  }
  taxonomy {
    text kind "aspect or region"
    text label
    text_arr keywords "words that trigger the tag"
    text color
  }
  allowed_users {
    text email PK
    text role "admin or viewer"
  }
```

Other tables: `app_settings` (organisation context for the AI, last sync time) and `app_secrets` (server-only).

### Why "chunks"?
A 120-page report is split into passages of about 1,400 characters, each with its page number. Search and the analyst work on passages, so an answer can cite the exact page ([S3], p. 42) instead of a whole document.

### How search works
`chunks.fts` is a Postgres *tsvector*: a pre-computed list of the words in each passage, accents removed (`f_unaccent`), title words weighted higher. `build_tsquery()` turns what you type into a prefix query (`hotel pipeline` becomes `hotel:* & pipeline:*`), so "hotel" also matches "hôtelier" and "hotels". `search_chunks()` ranks passages (`ts_rank_cd`), keeps at most N per document and returns a highlighted snippet (`ts_headline`).

### How aspects, regions and year are set
`taxonomy` holds 11 aspects and 9 regions with keyword lists. `auto_classify(doc_id)` counts keyword hits in the title (×3) and the first pages, keeps the top 3 aspects (score ≥ 3) and top 3 regions (score ≥ 2), estimates the year (a year in the title, else the most frequent year in the first pages, else the file date) and writes a tagline. A `pg_cron` job runs `auto_classify_pending()` every 15 minutes for new or changed sources. Rows marked `tags_source = 'curated'` (reviewed by a person or by Claude) are never overwritten.

To change the vocabulary, edit `taxonomy` (Supabase Table Editor), then run `select public.auto_classify_all();` in the SQL editor.

## 4. The sync, step by step (`online_sync/push_to_supabase.py`)

```mermaid
sequenceDiagram
  participant PC as push_to_supabase.py
  participant L as library.db
  participant DB as Supabase Postgres
  participant ST as Supabase Storage
  PC->>L: rescan documents/ (library_core.sync)
  PC->>DB: read every online signature (sig)
  Note over PC: compare: new / changed / deleted
  loop Pass A: text first
    PC->>DB: upsert docs row (sig = "pending-file" if a file must follow)
    PC->>DB: replace chunks
  end
  loop Pass B: files, smallest first
    PC->>ST: upload original (retries on dropped connection)
    PC->>DB: set storage_path + real sig
  end
  PC->>DB: delete rows for files removed locally
```

The signature (`sig`) is an MD5 hash of size, date, title and classification. If it differs, the source is re-sent. Interrupted runs resume because unfinished sources keep `sig = "pending-file"`.

## 5. The analyst

- **Claude skill (`research-library-analyst`, private to your account)**: you ask in Claude chat. Claude reads `app_settings.org_context`, searches with `search_chunks` (English and French keywords), writes the analysis following the house rules (cite every fact, separate facts / analysis / projections, expand acronyms, gaps & next steps) and saves it to `insights`. It appears on the website's Insights tab. Cost: included in your Claude plan.
- **Edge Function `analyst` (optional)**: the same logic on the server, so the website's AI Analyst button works for everyone. It needs a Claude API key (pay per use) stored as an Edge Function secret. Currently not set, so the button explains how to use the skill instead.

## 6. Scheduled jobs

| Job | Where | When | What |
|---|---|---|---|
| Auto-tagging | Supabase `pg_cron` (`auto-classify-sources`) | every 15 min | tags new/changed sources |
| Monthly intelligence note | Claude scheduled task | 1st of the month | Claude writes the note with the skill, saves to Insights |
| Daily sync + monthly backup | Windows Task Scheduler task "Research Library daily sync" (`setup_schedule.bat` → `daily_job.py`) | every day 11:00; if the PC was off, as soon as it is back on | pushes new/changed/deleted sources online, keeps Supabase awake, and once a month exports all tables to `backups/` |
| Keep-alive | GitHub Actions `keepalive.yml` (+ the daily sync) | every 3 days | stops the free Supabase project from pausing, even when the PC is off for weeks |

## 7. Folder map

```
research-library/                 (GitHub repository)
├── index.html                    every screen of the website
├── assets/
│   ├── app.js                    website behaviour (heavily commented, read this second)
│   ├── styles.css                look and feel
│   └── config.js                 Supabase address + publishable key (public)
├── supabase/
│   ├── migrations/001_schema.sql tables, access rules, search functions, file bucket
│   ├── migrations/002_monthly_schedule.sql  server-only secrets, optional monthly API job
│   ├── migrations/003_aspects_regions_year.sql  taxonomy + auto-classifier
│   ├── migrations/004_tagging_improvements.sql  cleaner tile descriptions, years from file names
│   ├── migrations/005_invite_only_signup.sql    invite-only accounts (auth hook) + hardening
│   └── functions/analyst/index.ts  optional web analyst (Claude API)
├── online_sync/                  copied into the library folder on the PC
│   ├── push_to_supabase.py       PC -> online sync (two passes)
│   ├── sb_client.py              tiny Supabase client with retries
│   ├── monthly_backup.py         online -> PC backup
│   ├── daily_job.py              daily scheduled run: push, then backup check
│   ├── run_push.bat / setup_schedule.bat   double-click launchers (manual push / register the daily task)
│   ├── move_secret_key.bat       moves .env out of OneDrive to %USERPROFILE%\.research-library
│   └── .env.example              template for the secret key (real .env never leaves the PC)
├── docs/                         this documentation
└── .github/workflows/keepalive.yml
```

## 8. Security model

- **Invite-only accounts.** The Supabase Auth hook `public.hook_before_user_created` (migration 005, enabled under Authentication → Auth Hooks) refuses to create an account for any e-mail that is not in `allowed_users`. Strangers cannot create even an empty account; they see "This library is invite-only".
- **Row Level Security on every table.** Even a signed-in user reads nothing unless `is_member()` is true; only admins (`is_admin()`) change the access list, settings or tags.
- **Private file bucket.** Originals are downloaded through short-lived signed links, only by members.
- **Public code, private data.** The website and the publishable key are public by design; they give no access by themselves.
- **Secret key stays on one PC.** The service-role key lives in `%USERPROFILE%\.research-library\.env`, outside OneDrive and GitHub, readable only by the Windows account.
