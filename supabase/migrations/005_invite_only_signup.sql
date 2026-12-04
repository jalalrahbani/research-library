-- =====================================================================
-- 005 - Invite-only accounts + small security hardening (4 Dec 2026)
--
-- WHY
--   Supabase Auth normally lets anyone request a sign-in link for any e-mail, which
--   creates an (empty, useless) account. This hook makes the site invite-only:
--   an account can only be created for an e-mail an admin has put on the access
--   list (Admin tab -> allowed_users). Everyone else is refused before any account
--   or e-mail is created.
--
-- HOW
--   Supabase calls public.hook_before_user_created(event) just before creating a user.
--   Returning {} lets the sign-up go ahead; returning {"error": {...}} refuses it and
--   the message is shown on the sign-in screen.
--   The hook must also be switched on once in the dashboard:
--   Authentication -> Auth Hooks -> "Before User Created" -> Postgres -> public.hook_before_user_created
-- =====================================================================

create or replace function public.hook_before_user_created(event jsonb)
returns jsonb
language plpgsql
security definer                      -- reads the access list despite its RLS
set search_path = ''
as $$
declare
  em text := lower(coalesce(event -> 'user' ->> 'email', ''));
begin
  if em <> '' and exists (select 1 from public.allowed_users where email = em) then
    return '{}'::jsonb;               -- on the access list: allow
  end if;
  return jsonb_build_object('error', jsonb_build_object(
    'http_code', 403,
    'message', 'This library is invite-only. Ask an administrator to add your e-mail to the access list.'));
end $$;

grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;
revoke execute on function public.hook_before_user_created(jsonb) from public, anon, authenticated;

-- Hardening flagged by the Supabase security advisor -----------------------------------
-- 1) fixed search_path on helper functions (prevents search-path hijacking)
alter function public.kw_count(text, text) set search_path = public, extensions;
alter function public.clean_tagline(text) set search_path = public;
alter function public.auto_classify_tagline(bigint) set search_path = public;
-- 2) internal helpers are not part of the website's API: only the tagger (server side) uses them
revoke execute on function public.kw_count(text, text) from public, anon, authenticated;
revoke execute on function public.clean_tagline(text) from public, anon, authenticated;
revoke execute on function public.auto_classify_tagline(bigint) from public, anon, authenticated;
