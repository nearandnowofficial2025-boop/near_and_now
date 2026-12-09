-- Personal details and ID card of each admin account (2026-12-09).
--
-- Company records for everyone with an admin account (super admins, admins,
-- managers, viewers, field partners): date of birth, blood group, residential
-- address and WhatsApp number, plus the staff ID card as a PDF. Full name and
-- email stay on `admins`, where they already are.
--
-- A separate table on purpose: `admins` can be read through the database API
-- (the admin panel's sign-in reads it), and these are personal details. This
-- table is open to the backend only (service_role). A super admin enters the
-- details on the admin website; the account's owner sees them, and the card,
-- on the website and in the KeepCheck app, where they cannot be changed.
--
-- The card is a PDF in the private bucket `admin-id-cards`. The backend checks
-- it before storing it: each page the size of a standard ID card (CR80,
-- 85.6 x 54 mm, upright or sideways), one page or two (front and back).
--
-- Run before or after deploying the backend: until it is in, the profile pages
-- say the details are not set up. Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.admin_profiles (
  admin_id             UUID PRIMARY KEY REFERENCES public.admins(id) ON DELETE CASCADE,
  date_of_birth        DATE NULL CHECK (date_of_birth IS NULL OR date_of_birth BETWEEN DATE '1900-01-01' AND DATE '2100-01-01'),
  blood_group          TEXT NULL CHECK (blood_group IS NULL OR blood_group IN ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-')),
  residential_address  TEXT NULL CHECK (residential_address IS NULL OR char_length(residential_address) <= 500),
  -- WhatsApp number: +91 and ten digits.
  phone                TEXT NULL CHECK (phone IS NULL OR phone ~ '^\+91[6-9][0-9]{9}$'),
  -- The ID card PDF in the admin-id-cards bucket; NULL when none is uploaded.
  id_card_path         TEXT NULL,
  id_card_pages        INT  NULL CHECK (id_card_pages IS NULL OR id_card_pages BETWEEN 1 AND 2),
  id_card_landscape    BOOLEAN NULL,
  id_card_uploaded_at  TIMESTAMPTZ NULL,
  updated_by           UUID NULL REFERENCES public.admins(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.admin_profiles IS
  'Personal details and ID card of an admin account. service_role only: entered by super admins on the admin website, shown to the owner there and in KeepCheck.';

ALTER TABLE public.admin_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_profiles TO service_role;

-- The bucket. Private: the backend hands out short-lived signed links.
-- (Skipped where there is no storage schema, e.g. a bare test database.)
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES ('admin-id-cards', 'admin-id-cards', false, 4194304, ARRAY['application/pdf'])
    ON CONFLICT (id) DO UPDATE SET
      public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

    DROP POLICY IF EXISTS "service_role full access admin-id-cards" ON storage.objects;
    CREATE POLICY "service_role full access admin-id-cards"
      ON storage.objects FOR ALL
      TO service_role
      USING (bucket_id = 'admin-id-cards')
      WITH CHECK (bucket_id = 'admin-id-cards');
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
