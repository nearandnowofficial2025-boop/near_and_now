-- Admin sessions: each admin sees only their own; suspended admins lose their
-- database rights at once (2026-12-09, bug register B29 and B37).
--
-- B29. The only policy on admin_sessions (admin_full_access, every command)
-- let anyone is_admin_authenticated() read, add, change and delete every row,
-- and anon/authenticated held all four grants. Tokens are stored as plain
-- text, so any signed-in admin (or anyone holding one of their tokens) could
-- read a super admin's token, or insert a session row for a super admin with a
-- token of their choosing, and act as that super admin.
--
-- The admin panel only ever reads and deletes its OWN sessions (sign-in check,
-- profile and settings pages, sign-out), and sign-in creates sessions through
-- the backend (service role). So through the database API an admin now reads
-- and deletes their own rows only, and cannot insert or update any row. The
-- backend and the SECURITY DEFINER session functions are not affected.
--
-- B37. admin_has_permission() checked the session but not the account, so a
-- suspended or deactivated admin kept every database right that 19 policies
-- grant through it (approving stores, editing products and more) until their
-- session expired, up to 12 hours. It now requires an active account, like
-- is_admin_authenticated() already does.
--
-- Safe to run more than once.

DROP POLICY IF EXISTS admin_full_access ON public.admin_sessions;
DROP POLICY IF EXISTS admin_sessions_select_own ON public.admin_sessions;
DROP POLICY IF EXISTS admin_sessions_delete_own ON public.admin_sessions;

CREATE POLICY admin_sessions_select_own ON public.admin_sessions
  FOR SELECT TO anon, authenticated
  USING (admin_id = (SELECT public.current_admin_id()));

CREATE POLICY admin_sessions_delete_own ON public.admin_sessions
  FOR DELETE TO anon, authenticated
  USING (admin_id = (SELECT public.current_admin_id()));

REVOKE INSERT, UPDATE ON public.admin_sessions FROM anon, authenticated;

-- As before, plus: the account must be active.
CREATE OR REPLACE FUNCTION public.admin_has_permission(p_permission text)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_token TEXT;
  v_role TEXT;
BEGIN
  BEGIN
    v_token := (current_setting('request.headers', true)::jsonb) ->> 'x-admin-token';
  EXCEPTION WHEN OTHERS THEN
    RETURN FALSE;
  END;

  IF v_token IS NULL OR v_token = '' THEN
    RETURN FALSE;
  END IF;

  SELECT a.role INTO v_role
  FROM public.admin_sessions s
  JOIN public.admins a ON a.id = s.admin_id
  WHERE s.session_token = v_token
    AND s.expires_at > NOW()
    AND s.logged_out_at IS NULL
    AND a.status::text = 'active'
  LIMIT 1;

  IF v_role IS NULL THEN
    RETURN FALSE;
  END IF;

  RETURN public.admin_role_has_permission(v_role, p_permission);
END;
$function$;

NOTIFY pgrst, 'reload schema';
