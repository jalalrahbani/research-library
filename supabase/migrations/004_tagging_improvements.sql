-- ==================================================================
-- 004 - Better tile descriptions and years (applied 4 Dec 2026)
--   * clean_tagline(): one-line description without e-mail headers
--     ("Subject: … From: …") or saved-link headers.
--   * auto_classify_tagline(): first readable passage, cleaned.
--   * auto_classify(): 13-digit file names (LinkedIn downloads) are read as
--     millisecond timestamps for the year; years in the future are ignored.
-- The 126 initial sources were then reviewed by hand/Claude and marked
-- tags_source = 'curated' (never overwritten by the automatic tagger).
-- =====================================================================

create or replace function public.clean_tagline(t text)
returns text language sql immutable
as $$
  select nullif(left(regexp_replace(
    case when t ~ '^Subject:' or t ~ '(LinkedIn post|LinkedIn link|Web page / article|Note / pasted text)'
         then coalesce(nullif(btrim(substr(t, strpos(t, E'\n\n') + 2)), ''), t)
         else t end,
    '\s+', ' ', 'g'), 220), '')
$$;

create or replace function public.auto_classify_tagline(p_doc_id bigint)
returns text language sql stable
as $$
  select public.clean_tagline(text) from public.chunks
  where doc_id = p_doc_id and length(text) > 160 order by seq limit 1
$$;

create or replace function public.auto_classify(p_doc_id bigint)
returns void language plpgsql security definer
set search_path = public, extensions
as $$
declare
  d        public.docs%rowtype;
  t_title  text;
  t_body   text;
  r        record;
  score    int;
  asp      text[] := '{}';
  reg      text[] := '{}';
  scored   jsonb := '[]'::jsonb;
  yr       int;
  this_year int := extract(year from now())::int;
  ms       bigint;
begin
  select * into d from public.docs where id = p_doc_id;
  if not found or d.tags_source = 'curated' then return; end if;
  t_title := lower(public.f_unaccent(coalesce(d.title, '') || ' ' || coalesce(d.tags, '') || ' ' || coalesce(d.subject, '')));
  select lower(public.f_unaccent(coalesce(string_agg(text, ' ' order by seq), '')))
    into t_body
    from (select text, seq from public.chunks where doc_id = p_doc_id order by seq limit 8) x;
  for r in select label, keywords, kind from public.taxonomy order by kind, sort loop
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
  if array_length(reg, 1) > 1 and 'Africa (pan-African)' = any(reg) and reg[1] <> 'Africa (pan-African)' then
    reg := array_remove(reg, 'Africa (pan-African)');
  end if;
  if d.title ~ '^1[6-9][0-9]{11}$' then
    ms := d.title::bigint; yr := extract(year from to_timestamp(ms / 1000.0))::int;
  end if;
  if yr is null then select (regexp_match(t_title, '\m(20[12][0-9])\M'))[1]::int into yr; end if;
  if yr is not null and yr > this_year + 1 then yr := null; end if;
  if yr is null then
    select y into yr from (
      select m[1]::int y, count(*) c from regexp_matches(left(t_body, 6000), '\m(20[12][0-9])\M', 'g') m
      group by 1 having m[1]::int <= this_year order by c desc, y desc limit 1) z;
  end if;
  if yr is null and d.published ~ '^\d{4}' then yr := left(d.published, 4)::int; end if;
  if yr is null and d.modified is not null then yr := extract(year from d.modified)::int; end if;
  update public.docs set aspects = asp, regions = reg, year = yr,
         tagline = coalesce(tagline, public.auto_classify_tagline(p_doc_id)),
         tags_source = 'auto', classified_at = now()
   where id = p_doc_id;
end $$;
revoke execute on function public.auto_classify(bigint) from public, anon, authenticated;
