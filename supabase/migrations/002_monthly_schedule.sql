-- Server-only secrets (RLS on, no policies: only the Edge Function's service role can read).
create table if not exists public.app_secrets (key text primary key, value text not null);
alter table public.app_secrets enable row level security;
-- insert into public.app_secrets values ('cron_secret', '<random string>');   -- done once, never committed

-- OPTIONAL monthly AI note through the paid API: pg_cron would call the analyst function on the 1st.
-- Currently UNSCHEDULED (no API key): the monthly note is written by a Claude scheduled task with the
-- research-library-analyst skill instead. To switch it on later: set ANTHROPIC_API_KEY, then run the
-- cron.schedule line below.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create or replace function public.run_monthly_note()
returns bigint language plpgsql security definer
set search_path = ''
as $$
declare rid bigint;
begin
  select net.http_post(
    url := 'https://elcejxlryrzdpsmitcle.supabase.co/functions/v1/analyst',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-secret', (select value from public.app_secrets where key = 'cron_secret')),
    body := '{"kind":"monthly"}'::jsonb,
    timeout_milliseconds := 300000
  ) into rid;
  return rid;
end $$;
revoke execute on function public.run_monthly_note() from public, anon, authenticated;

-- select cron.schedule('monthly-intelligence-note', '17 4 1 * *', 'select public.run_monthly_note()');
