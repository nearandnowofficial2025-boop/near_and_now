-- A field partner's live location can be switched off, not only time out (2026-12-08).
--
-- Until now the only sign that a field partner was no longer sharing their
-- location was that no position had arrived for 15 minutes. So after they
-- signed out, or switched location off on the phone, the Field team map went
-- on showing them as live for up to 15 minutes.
--
-- `stopped_at` is set when KeepCheck says sharing has stopped (location
-- switched off, permission taken away) and when the field partner signs out.
-- The next position that arrives clears it. The last position stays, so a
-- super admin still sees where they last were.
--
-- A stopped location also no longer counts as fresh, so the store entries
-- close at once instead of after 15 minutes.
--
-- Run after 20261208030000_field_partners.sql. Safe to run more than once.
-- The backend works without it (the map then relies on its own 3 minute
-- limit), so it can go in before or after the deploy.

ALTER TABLE public.admin_live_locations ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ NULL;

COMMENT ON COLUMN public.admin_live_locations.stopped_at IS
  'Set when sharing stopped on purpose (location off, signed out). NULL while positions are arriving.';

-- True when this admin's location reached the server in the last 15 minutes
-- and has not been stopped since.
CREATE OR REPLACE FUNCTION public.admin_location_is_fresh(p_admin_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.admin_live_locations l
    WHERE l.admin_id = p_admin_id
      AND l.stopped_at IS NULL
      AND l.received_at > NOW() - INTERVAL '15 minutes'
  );
$$;

REVOKE ALL ON FUNCTION public.admin_location_is_fresh(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_location_is_fresh(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';
