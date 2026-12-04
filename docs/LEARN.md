# Learning path: understand this project in about 2 hours

The project touches five technologies. This guide walks through them in the order data flows, with what to read, what to try, and the concept to take away. You know Python already, so start there and move outwards.

## Step 1 (20 min): Python on the PC, from files to an index
**Read:** `library_core.py` (in the library folder): `extract_pdf`, `chunk_pages`, `classify`, `sync`.
**Concepts:** text extraction (`pdftotext`, `pypdf`, OCR fallback); *chunking* (cutting text into ~1,400-character passages that keep their page number); SQLite FTS5 (a full-text index inside a single file).
**Try:** `python build_index.py --no-ocr`, then open `data/library.db` with DB Browser for SQLite and look at `docs` and `chunks`.

## Step 2 (20 min): the sync, an incremental upload
**Read:** `online_sync/push_to_supabase.py` (the docstring explains the 5 steps), then `sb_client.py`.
**Concepts:** REST APIs (every Supabase table is a URL: `GET /rest/v1/docs?select=id,title`); *upsert* (insert or update by a unique key, `rel_path`); change detection with a hash (`sig`); retries with exponential back-off for unreliable networks.
**Try:** `python push_to_supabase.py --dry-run` to see what would change without sending anything.

## Step 3 (30 min): Postgres, the database
**Read:** `supabase/migrations/001_schema.sql` top to bottom, then `003_aspects_regions_year.sql`.
**Concepts:**
- *Row Level Security (RLS)*: `create policy … using (public.is_member())` is the whole access-control system. The website never decides who sees what; the database does.
- *Full-text search*: `tsvector` (the indexed words), `tsquery` (the question), `ts_rank_cd` (relevance), GIN index (makes it fast).
- *Functions* (`search_chunks`, `auto_classify`) and *security definer* vs *security invoker* (whose permissions a function runs with).
- `pg_cron`: scheduled jobs inside the database.
**Try** in the Supabase SQL editor:
```sql
select title, aspects, regions, year from docs order by year desc nulls last limit 20;
select title, page, snippet from search_chunks('hotel pipeline abidjan', 'or', 10, 1);
select label, keywords from taxonomy where kind = 'aspect';
```

## Step 4 (30 min): the website
**Read:** `index.html` (the comment at the top lists every screen), then `assets/app.js` section by section (11 numbered banners).
**Concepts:** single-page app (one HTML page, screens shown/hidden by JavaScript); `async/await` and promises (every database call waits for the network); client-side filtering (all source details are loaded once, filters run instantly in the browser); escaping HTML (`esc()`) and sanitising (`DOMPurify`) to prevent script injection.
**Try:** open the site, press F12 → Network tab, and watch the requests to `supabase.co` when you search or open a source. Then add a field to the custom filter: one line in the `FIELDS` object in `app.js`.

## Step 5 (20 min): the analyst, RAG in practice
**Read:** the skill (`research-library-analyst`) and `supabase/functions/analyst/index.ts`.
**Concepts:** *retrieval-augmented generation (RAG)*: instead of asking an AI to remember, you first *retrieve* the most relevant passages (search), then give them to the model with strict instructions to answer only from them and cite [S1], [S2]. That is what makes the answers checkable. Keyword expansion (English + French synonyms) improves retrieval.
**Next level:** semantic search with embeddings (`pgvector`): passages found by meaning, not only by words. A good next project.

## Step 6 (10 min): hosting and operations
**Read:** `docs/ARCHITECTURE.md` sections 2 and 6, `docs/OPERATIONS.md`.
**Concepts:** static hosting (GitHub Pages just serves files); public vs secret keys; scheduled jobs in three places (database `pg_cron`, Windows Task Scheduler, Claude scheduled task) and why each lives where it does.

## Glossary
| Term | Meaning |
|---|---|
| API (Application Programming Interface) | a way for programs to talk to each other; here, URLs that return JSON |
| REST | a style of API where each resource has a URL and you use GET/POST/PATCH/DELETE |
| JSON (JavaScript Object Notation) | the text format used to send data between the site and the database |
| RLS (Row Level Security) | Postgres rules that filter which rows each user can see or change |
| RPC (Remote Procedure Call) | calling a database function from the website (`sb.rpc("search_chunks", …)`) |
| FTS (Full-Text Search) | searching inside text by words, with ranking |
| RAG (Retrieval-Augmented Generation) | retrieve relevant passages first, then let the AI answer from them |
| CDN (Content Delivery Network) | servers that host the libraries the website loads (`cdn.jsdelivr.net`) |
| Edge Function | small server-side program hosted by Supabase (Deno / TypeScript) |
| pg_cron | Postgres extension that runs SQL on a schedule |
| Magic link | sign-in by clicking a one-time link e-mailed to you (no password) |
