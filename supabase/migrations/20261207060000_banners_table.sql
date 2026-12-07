-- B11 (docs/bug-register-2026-12.md): the customer app's Home screen reads
-- optional remote banners from public.banners on every load. The table never
-- existed, so each load made a failing request (404 PGRST205) that the app's
-- Supabase reporter sent to Sentry (REACT-NATIVE-5). The app already shows no
-- remote banners when the table is empty; creating it stops the failures for
-- every installed build and lets admins add banners later.
--
-- Columns are the ones customer lib/bannerService.ts reads. A row shows only
-- when is_active, image_url is https, and href is an allowed in-app route
-- ('/(tabs)/categories', '/product/coupons', '/wallet', '/category/<slug>',
-- '/product/<id>'). Up to 10 rows are read.

CREATE TABLE IF NOT EXISTS public.banners (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  image_url   text NOT NULL CHECK (image_url ~* '^https://'),
  href        text NOT NULL,
  title       text,
  alt         text,
  sort        integer,
  is_active   boolean NOT NULL DEFAULT true,
  active_from timestamptz,
  active_to   timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.banners IS
  'Remote Home banners for the customer app (lib/bannerService.ts). Public read of active rows; written with the service role.';

ALTER TABLE public.banners ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS banners_public_read ON public.banners;
CREATE POLICY banners_public_read ON public.banners
  FOR SELECT TO anon, authenticated
  USING (is_active);

REVOKE ALL ON public.banners FROM anon, authenticated;
GRANT SELECT ON public.banners TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.banners TO service_role;
