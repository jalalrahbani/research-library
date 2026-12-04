-- =====================================================================
-- 003 - Aspects, regions and year for every source (powers the Library
-- tiles, the aspect filter chips, the timeline and the custom filter).
--
-- How it works
--   * public.taxonomy holds the labels and their keywords (editable: change a
--     keyword list and re-run public.auto_classify_all() to re-tag).
--   * public.auto_classify(doc_id) scores a source's title + first pages
--     against every label and stores the best aspects/regions, an estimated
--     year and a one-line tagline.
--   * A pg_cron job runs public.auto_classify_pending() every 15 minutes, so
--     sources uploaded by the PC sync script are tagged automatically.
--   * Rows with tags_source = 'curated' (reviewed by a person or by Claude)
--     are never overwritten by the automatic classifier.
-- =====================================================================

alter table public.docs add column if not exists aspects       text[] not null default '{}';
alter table public.docs add column if not exists regions       text[] not null default '{}';
alter table public.docs add column if not exists year          int;        -- year the content refers to / was published
alter table public.docs add column if not exists tagline       text;       -- one-line description shown on tiles
alter table public.docs add column if not exists tags_source   text;       -- null = not yet tagged | 'auto' | 'curated'
alter table public.docs add column if not exists classified_at timestamptz;

create index if not exists docs_aspects_idx on public.docs using gin (aspects);
create index if not exists docs_regions_idx on public.docs using gin (regions);

-- ---------------------------------------------------------------- taxonomy
create table if not exists public.taxonomy (
  kind      text not null check (kind in ('aspect', 'region')),
  label     text not null,
  keywords  text[] not null default '{}',   -- lower-case, accents removed; matched as whole words / prefixes
  color     text,                           -- tile/chip colour on the website
  sort      int  not null default 0,
  primary key (kind, label)
);
alter table public.taxonomy enable row level security;
drop policy if exists "members read taxonomy" on public.taxonomy;
create policy "members read taxonomy" on public.taxonomy for select to authenticated using (public.is_member());
drop policy if exists "admins edit taxonomy" on public.taxonomy;
create policy "admins edit taxonomy" on public.taxonomy for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

insert into public.taxonomy (kind, label, sort, color, keywords) values
 ('aspect','Political & regulatory',  1,'#7a3b2e', array['policy','government','regulation','regulatory','law','legal','ministry','ministere','public-private','ppp','tax','licen','visa','election','political','politique','gouvernement','decree','reform','sanction','compliance']),
 ('aspect','Economic & macro',        2,'#8a6a1f', array['gdp','pib','inflation','economy','economic','economie','macro','currency','exchange rate','devaluation','interest rate','growth','croissance','country risk','sovereign','imf','world bank','fiscal','debt','outlook']),
 ('aspect','Social & demographic',    3,'#2f6b4f', array['population','demographic','urbanisation','urbanization','middle class','consumer','consommateur','lifestyle','generation','millennial','gen z','household','education','health','culture','social','longevity','wellness']),
 ('aspect','Technology & digital',    4,'#2c5a85', array['digital','technology','technologie','artificial intelligence','ai ','automation','platform','software','data','online','booking engine','app ','fintech','proptech','e-commerce']),
 ('aspect','Environmental & ESG',     5,'#3f7d3a', array['esg','sustainab','durable','green','edge certif','carbon','climate','energy','renewable','solar','environment','water','biodiversity','net zero']),
 ('aspect','Market & industry study', 6,'#5b4b8a', array['market','marche','report','study','etude','survey','benchmark','feasibility','faisabilite','pipeline','trends','tendance','forecast','supply','demand','occupancy','taux d''occupation','revpar','adr']),
 ('aspect','Investment & finance',    7,'#9a2f4f', array['investment','investissement','investor','fund','private equity','capital','financing','financement','debt fund','yield','valuation','cap rate','irr','return','acquisition','transaction','deal','lender','bank']),
 ('aspect','Business strategy & models',8,'#6e2c1e', array['strategy','strategie','business model','modele economique','canvas','value proposition','competitive','brand','franchise','loyalty','masterbrand','positioning','growth strategy','value discipline']),
 ('aspect','Operations & management', 9,'#4a4542', array['operations','operator','management agreement','hotel management','asset management','revenue management','budget','cash flow','supply chain','logistics','procurement','manual','procedure','housekeeping','f&b','food and beverage']),
 ('aspect','Real estate & development',10,'#a0522d', array['real estate','immobilier','development','developpement','construction','residential','residence','mixed-use','property','masterplan','land','zone','branded residences','serviced apartment','staff housing','waterpark']),
 ('aspect','People & talent',        11,'#7b736e', array['talent','recruit','job description','job post','hiring','chief of staff','workforce','employees','skills','leadership','intergenerational','human resources','hr ','career','jobs report']),
 ('region','Côte d''Ivoire & West Africa',1,'#a0522d', array['cote d''ivoire','ivory coast','abidjan','marcory','assinie','bonoua','yamoussoukro','senegal','dakar','ghana','accra','nigeria','lagos','west africa','afrique de l''ouest','uemoa','cedeao','ecowas']),
 ('region','Egypt & North Africa',    2,'#8a6a1f', array['egypt','egypte','cairo','le caire','kairo','hurghada','sharm','marsa alam','alexandria','morocco','maroc','casablanca','marrakech','tunisia','tunisie','algeria','north africa']),
 ('region','East Africa',             3,'#2f6b4f', array['kenya','nairobi','ethiopia','addis','tanzania','rwanda','kigali','uganda','east africa']),
 ('region','Southern Africa',         4,'#2c5a85', array['south africa','johannesburg','cape town','southern africa','namibia','botswana','mozambique','zambia','angola']),
 ('region','Africa (pan-African)',    5,'#6e2c1e', array['africa','afrique','african','africain','sub-saharan','subsaharienne','pan-african']),
 ('region','Gulf & Middle East',      6,'#9a2f4f', array['saudi','ksa','riyadh','jeddah','qiddiya','uae','dubai','abu dhabi','qatar','doha','gulf','gcc','middle east','lebanon','beirut','oman','bahrain','kuwait']),
 ('region','Europe',                  7,'#5b4b8a', array['europe','european','london','edinburgh','paris','france','luxembourg','germany','spain','italy','uk ','united kingdom']),
 ('region','Americas',                8,'#3f7d3a', array['united states','usa','u.s.','america','canada','brazil','mexico','latin america']),
 ('region','Global',                  9,'#4a4542', array['global','worldwide','world','international','mondial','across regions'])
on conflict (kind, label) do nothing;

-- ---------------------------------------------------------------- classifier
-- Counts how often a keyword appears in a text (both already lower-case, accents removed).
create or replace function public.kw_count(hay text, kw text)
returns int language sql immutable parallel safe
as $$
  select coalesce(array_length(regexp_split_to_array(hay, '\m' || regexp_replace(kw, '([.^$*+?()\[\]{}|\\-])', '\\\1', 'g')), 1) - 1, 0)
$$;

create or replace function public.auto_classify(p_doc_id bigint)
returns void language plpgsql security definer
set search_path = public, extensions
as $$
declare
  d        public.docs%rowtype;
  t_title  text;
  t_body   text;
  hay      text;
  r        record;
  score    int;
  asp      text[] := '{}';
  reg      text[] := '{}';
  scored   jsonb := '[]'::jsonb;
  yr       int;
  this_year int := extract(year from now())::int;
  tag      text;
begin
  select * into d from public.docs where id = p_doc_id;
  if not found or d.tags_source = 'curated' then return; end if;

  t_title := lower(public.f_unaccent(coalesce(d.title, '') || ' ' || coalesce(d.tags, '') || ' ' || coalesce(d.subject, '')));
  select lower(public.f_unaccent(coalesce(string_agg(text, ' ' order by seq), '')))
    into t_body
    from (select text, seq from public.chunks where doc_id = p_doc_id order by seq limit 8) x;
  hay := ' ' || t_title || ' ' || left(t_body, 12000) || ' ';

  -- aspects: title hits weigh 3x; keep up to 3 labels scoring at least 3
  for r in select label, keywords, kind from public.taxonomy order by kind, sort loop
    score := 0;
    select coalesce(sum(public.kw_count(' ' || t_title || ' ', k) * 3 + public.kw_count(left(t_body, 12000), k)), 0)
      into score from unnest(r.keywords) k;
    scored := scored || jsonb_build_object('kind', r.kind, 'label', r.label, 'score', score);
  end loop;
  select coalesce(array_agg(a.lbl order by a.pts desc), '{}') into asp
    from (select e->>'label' lbl, (e->>'score')::int pts from jsonb_array_elements(scored) e
          where e->>'kind' = 'aspect' and (e->>'score')::int >= 3 order by 2 desc limit 3) a;
  select coalesce(array_agg(a.lbl order by a.pts desc), '{}') into reg
    from (select e->>'label' lbl, (e->>'score')::int pts from jsonb_array_elements(scored) e
          where e->>'kind' = 'region' and (e->>'score')::int >= 2 order by 2 desc limit 3) a;
  -- a specific African region makes the generic "pan-African" tag redundant unless it is strong
  if array_length(reg, 1) > 1 and 'Africa (pan-African)' = any(reg) and reg[1] <> 'Africa (pan-African)' then
    reg := array_remove(reg, 'Africa (pan-African)');
  end if;

  -- year: a year in the title wins; else the most frequent plausible year in the first pages;
  -- else the published date; else the file date
  select (regexp_match(t_title, '\m(20[12][0-9])\M'))[1]::int into yr;
  if yr is null then
    select y into yr from (
      select m[1]::int y, count(*) c from regexp_matches(left(t_body, 6000), '\m(20[12][0-9])\M', 'g') m
      group by 1 having m[1]::int <= this_year + 2 order by c desc, y desc limit 1) z;
  end if;
  if yr is null and d.published ~ '^\d{4}' then yr := left(d.published, 4)::int; end if;
  if yr is null and d.modified is not null then yr := extract(year from d.modified)::int; end if;

  -- tagline: first readable passage (skips cover-page fragments)
  select left(regexp_replace(text, '\s+', ' ', 'g'), 220) into tag
    from public.chunks where doc_id = p_doc_id and length(text) > 160
    order by seq limit 1;

  update public.docs set aspects = asp, regions = reg, year = yr,
         tagline = coalesce(tagline, tag), tags_source = 'auto', classified_at = now()
   where id = p_doc_id;
end $$;

-- Tags every source that is new or changed since it was last classified.
create or replace function public.auto_classify_pending()
returns int language plpgsql security definer
set search_path = public
as $$
declare n int := 0; r record;
begin
  for r in select id from public.docs
           where coalesce(tags_source, '') <> 'curated'
             and (classified_at is null or classified_at < synced_at)
           order by id limit 200 loop
    perform public.auto_classify(r.id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- Re-tags everything that is not curated (use after editing the taxonomy).
create or replace function public.auto_classify_all()
returns int language sql security definer
set search_path = public
as $$
  update public.docs set classified_at = null where coalesce(tags_source, '') <> 'curated';
  select public.auto_classify_pending();
$$;

revoke execute on function public.auto_classify(bigint), public.auto_classify_pending(), public.auto_classify_all()
  from public, anon, authenticated;

-- Tag new/changed sources automatically every 15 minutes.
select cron.schedule('auto-classify-sources', '*/15 * * * *', 'select public.auto_classify_pending()');
