-- =====================================================================
-- Research Library: Supabase schema
-- Tables: docs, chunks (full-text), insights (AI output), allowed_users,
-- app_settings. Everything is login-gated: only e-mails listed in
-- allowed_users can read anything (Row Level Security, RLS).
-- Writes to docs/chunks come only from the PC sync script (service role).
-- =====================================================================

create extension if not exists unaccent with schema extensions;

-- Immutable wrapper so unaccent can be used in a generated column
create or replace function public.f_unaccent(t text)
returns text language sql immutable parallel safe strict
set search_path = ''
as $$ select extensions.unaccent('extensions.unaccent'::regdictionary, t) $$;

-- ---------------------------------------------------------------- access list
create table if not exists public.allowed_users (
  email     text primary key check (email = lower(email)),
  role      text not null default 'viewer' check (role in ('admin', 'viewer')),
  added_at  timestamptz not null default now()
);

create or replace function public.is_member()
returns boolean language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.allowed_users
                 where email = lower(coalesce(auth.jwt() ->> 'email', '')));
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.allowed_users
                 where email = lower(coalesce(auth.jwt() ->> 'email', ''))
                   and role = 'admin');
$$;

-- ---------------------------------------------------------------- documents
create table if not exists public.docs (
  id             bigint generated always as identity primary key,
  rel_path       text unique not null,          -- path inside the local documents folder
  title          text,
  folder         text,
  ext            text,
  size           bigint,
  modified       date,
  pages          int,
  chars          int,
  status         text,
  ocr            boolean default false,
  doc_type       text,
  subject        text,
  subjects       text[] default '{}',
  source_kind    text,
  url            text,
  author         text,
  published      text,
  tags           text,
  notes          text,
  added_at       text,
  storage_path   text,                          -- key of the original file in the 'library' bucket
  src_size       bigint,                        -- change detection for the sync script
  src_mtime      double precision,
  meta_hash      text,
  sig            text,                          -- signature of the indexed version (sync script)
  first_seen_at  timestamptz not null default now(),  -- drives the monthly "what's new" report
  synced_at      timestamptz not null default now()
);

create table if not exists public.chunks (
  id      bigint generated always as identity primary key,
  doc_id  bigint not null references public.docs(id) on delete cascade,
  seq     int,
  page    int,
  title   text,
  text    text not null,
  fts     tsvector generated always as (
            setweight(to_tsvector('simple', public.f_unaccent(coalesce(title, ''))), 'A') ||
            setweight(to_tsvector('simple', public.f_unaccent(coalesce(text,  ''))), 'B')
          ) stored
);
create index if not exists chunks_fts_idx on public.chunks using gin (fts);
create index if not exists chunks_doc_idx on public.chunks (doc_id, seq);

-- ---------------------------------------------------------------- AI output
create table if not exists public.insights (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  kind           text not null,          -- ask | insights | connections | timeline | monthly
  question       text,
  answer_md      text,
  sources        jsonb default '[]'::jsonb,
  model          text,
  created_by     text,
  input_tokens   int,
  output_tokens  int
);
create index if not exists insights_created_idx on public.insights (created_at desc);

-- ---------------------------------------------------------------- settings
create table if not exists public.app_settings (
  key    text primary key,
  value  text
);
insert into public.app_settings (key, value) values
  ('org_context', 'Describe the organisation, its business lines and investment focus here (editable in the Admin tab).'),
  ('last_sync', null)
on conflict (key) do nothing;

-- ---------------------------------------------------------------- RLS
alter table public.allowed_users enable row level security;
alter table public.docs          enable row level security;
alter table public.chunks        enable row level security;
alter table public.insights      enable row level security;
alter table public.app_settings  enable row level security;

drop policy if exists "members read docs" on public.docs;
create policy "members read docs" on public.docs
  for select to authenticated using (public.is_member());

drop policy if exists "members read chunks" on public.chunks;
create policy "members read chunks" on public.chunks
  for select to authenticated using (public.is_member());

drop policy if exists "members read insights" on public.insights;
create policy "members read insights" on public.insights
  for select to authenticated using (public.is_member());

drop policy if exists "admins delete insights" on public.insights;
create policy "admins delete insights" on public.insights
  for delete to authenticated using (public.is_admin());

drop policy if exists "members read settings" on public.app_settings;
create policy "members read settings" on public.app_settings
  for select to authenticated using (public.is_member());

drop policy if exists "admins update settings" on public.app_settings;
create policy "admins update settings" on public.app_settings
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "members see access list" on public.allowed_users;
create policy "members see access list" on public.allowed_users
  for select to authenticated using (public.is_member());

drop policy if exists "admins add users" on public.allowed_users;
create policy "admins add users" on public.allowed_users
  for insert to authenticated with check (public.is_admin());

drop policy if exists "admins change users" on public.allowed_users;
create policy "admins change users" on public.allowed_users
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admins remove users" on public.allowed_users;
create policy "admins remove users" on public.allowed_users
  for delete to authenticated using (public.is_admin()
                                     and email <> lower(auth.jwt() ->> 'email'));

-- ---------------------------------------------------------------- search
-- Turns free text into a prefix tsquery: "hotel pipeline" -> 'hotel':* & 'pipeline':*
create or replace function public.build_tsquery(q text, mode text default 'and')
returns tsquery language plpgsql immutable
set search_path = public, extensions
as $$
declare
  stop text[] := array['a','an','the','and','or','of','to','in','on','for','with','by','from',
    'at','as','is','are','was','were','be','been','what','which','who','how','why','when',
    'where','does','do','did','about','into','over','under','this','that','these','those','it',
    'its','their','there','any','some','all','more','most','can','could','should','would',
    'will','please','give','me','list','tell','show','summarize','summary','between','across',
    'vs','versus','other','than','also','not','only','such','we','you','our','your',
    'le','la','les','des','du','et','une','un','pour','dans','sur','par','est','sont','qui',
    'que','quoi','comment','de','en','au','aux'];
  terms text[];
begin
  select array_agg(distinct w) into terms
  from regexp_split_to_table(lower(public.f_unaccent(coalesce(q, ''))), '[^a-z0-9]+') as w
  where length(w) > 1 and not (w = any(stop));
  if terms is null then
    return null;
  end if;
  return to_tsquery('simple',
    array_to_string(array(select quote_literal(t) || ':*' from unnest(terms) t),
                    case when mode = 'or' then ' | ' else ' & ' end));
end $$;

create or replace function public.search_chunks(
  q             text,
  mode          text    default 'and',
  max_results   int     default 50,
  per_doc       int     default null,
  f_doc_type    text[]  default null,
  f_subject     text[]  default null,
  f_source_kind text[]  default null,
  f_doc_ids     bigint[] default null,
  f_exclude_ids bigint[] default null
)
returns table (
  chunk_id bigint, doc_id bigint, page int, seq int, text text, snippet text,
  title text, rel_path text, doc_type text, subject text, ext text, url text,
  source_kind text, storage_path text, published text, modified date, rank real
)
language sql stable security invoker
set search_path = public, extensions
as $$
  with qq as (select public.build_tsquery(q, mode) as tsq),
  hits as (
    select c.id, c.doc_id, c.page, c.seq, c.text, ts_rank_cd(c.fts, qq.tsq) as rank
    from public.chunks c, qq
    where qq.tsq is not null and c.fts @@ qq.tsq
  ),
  ranked as (
    select h.*, d.title, d.rel_path, d.doc_type, d.subject, d.ext, d.url, d.source_kind,
           d.storage_path, d.published, d.modified,
           row_number() over (partition by h.doc_id order by h.rank desc) as rn
    from hits h join public.docs d on d.id = h.doc_id
    where (f_doc_type    is null or d.doc_type    = any(f_doc_type))
      and (f_subject     is null or d.subject     = any(f_subject) or d.subjects && f_subject)
      and (f_source_kind is null or d.source_kind = any(f_source_kind))
      and (f_doc_ids     is null or d.id          = any(f_doc_ids))
      and (f_exclude_ids is null or not (d.id     = any(f_exclude_ids)))
  ),
  top as (
    select * from ranked
    where per_doc is null or rn <= per_doc
    order by rank desc
    limit greatest(1, least(max_results, 200))
  )
  select t.id, t.doc_id, t.page, t.seq, t.text,
         ts_headline('simple', t.text, (select tsq from qq),
           'StartSel=[[, StopSel=]], MaxWords=38, MinWords=14, MaxFragments=2, FragmentDelimiter=" … "'),
         t.title, t.rel_path, t.doc_type, t.subject, t.ext, t.url, t.source_kind,
         t.storage_path, t.published, t.modified, t.rank
  from top t
  order by t.rank desc;
$$;

grant execute on function public.search_chunks to authenticated, service_role;
grant execute on function public.is_member, public.is_admin to authenticated;

-- ---------------------------------------------------------------- file storage (private)
insert into storage.buckets (id, name, public, file_size_limit)
values ('library', 'library', false, 52428800)
on conflict (id) do nothing;

drop policy if exists "members read library files" on storage.objects;
create policy "members read library files" on storage.objects
  for select to authenticated
  using (bucket_id = 'library' and public.is_member());

