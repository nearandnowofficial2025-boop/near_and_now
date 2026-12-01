-- Two-step sign-in for admins (optional, per admin).
--
-- An admin who turns it on signs in with their password plus a 6-digit code
-- from an authenticator app (Google Authenticator, Authy, Microsoft
-- Authenticator: standard TOTP). Admins who have not turned it on sign in
-- exactly as before.
--
-- The secret lives in its own table, not on `admins`: the admin panel reads
-- `admins` rows through RLS, and a secret there would be readable by other
-- admins. This table has no policies and no grants to anon/authenticated, so
-- only the backend (service_role) can read it.
--
-- last_step is the 30-second step of the last code that was accepted, so the
-- same code cannot be used twice.
--
-- Apply before or after deploying the backend: until it is applied, the
-- backend treats every admin as "not turned on" and sign-in is unchanged.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.admin_two_factor (
  admin_id    UUID PRIMARY KEY REFERENCES public.admins(id) ON DELETE CASCADE,
  secret      TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  enabled_at  TIMESTAMPTZ NULL,
  last_step   BIGINT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.admin_two_factor IS
  'TOTP secret per admin for two-step sign-in. service_role only: never expose to the admin panel client.';

ALTER TABLE public.admin_two_factor ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_two_factor FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_two_factor TO service_role;
