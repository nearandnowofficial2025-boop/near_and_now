-- Store details keyed in from the "N&N Store Entry" Android app
-- (bank-details-app/) by a signed-in admin. One row is one row of the
-- "Near & Now — Store details" onboarding sheet: store, owner, KYC numbers,
-- payout details and the "received" checks.
--
-- Standalone on purpose. Nothing here feeds the live app: stores, app_users,
-- store verification documents and RazorpayX payouts (which read
-- stores.bank_* / upi_id) are untouched. A row may exist before the store is
-- in the app at all (store_id NULL), and is linked once the owner registers.
--
-- A row can be saved half-filled. is_complete is computed by the database
-- from the sheet's own rule (every * column, plus a bank account with IFSC
-- and passbook, or a UPI ID).
--
-- Access model: the table is service_role only. The app reaches it through
-- two SECURITY DEFINER functions that check the admin session sent in the
-- x-admin-token header (the token POST /api/admin/login returns):
--   admin_store_detail_entries()        needs store_verification.view (every role)
--   admin_save_store_detail_entry()     needs store_verification.edit (admin, super_admin)
--
-- Safe to run more than once. No backend deploy is needed.

-- An earlier bank-only draft of this migration (store_bank_details) may have
-- been applied. Its functions are replaced by the ones below; any rows it
-- holds are copied across further down and the old table is left in place.
DROP FUNCTION IF EXISTS public.admin_bank_entry_stores();
DROP FUNCTION IF EXISTS public.admin_save_store_bank_details(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);

CREATE TABLE IF NOT EXISTS public.store_detail_entries (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- "Store ID in app". NULL until the store exists in the app.
  store_id                UUID NULL UNIQUE REFERENCES public.stores(id) ON DELETE SET NULL,

  -- Store
  store_name              TEXT NOT NULL CHECK (btrim(store_name) <> ''),
  store_phone             TEXT NULL CHECK (store_phone ~ '^\+91[6-9][0-9]{9}$'),
  store_address           TEXT NULL,
  locality                TEXT NULL,
  pincode                 TEXT NULL CHECK (pincode ~ '^[1-9][0-9]{5}$'),
  latitude                NUMERIC NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude               NUMERIC NULL CHECK (longitude BETWEEN -180 AND 180),
  store_photos_count      SMALLINT NOT NULL DEFAULT 0 CHECK (store_photos_count BETWEEN 0 AND 5),

  -- Owner
  owner_name              TEXT NULL,
  owner_phone             TEXT NULL CHECK (owner_phone ~ '^\+91[6-9][0-9]{9}$'),
  owner_email             TEXT NULL,
  owner_photo_received    BOOLEAN NOT NULL DEFAULT FALSE,

  -- KYC
  aadhaar_number          TEXT NULL CHECK (aadhaar_number ~ '^[2-9][0-9]{11}$'),
  aadhaar_photos_received BOOLEAN NOT NULL DEFAULT FALSE,
  pan_number              TEXT NULL CHECK (pan_number ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  pan_photos_received     BOOLEAN NOT NULL DEFAULT FALSE,
  trade_licence_number    TEXT NULL,
  gstin                   TEXT NULL CHECK (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  fssai_number            TEXT NULL CHECK (fssai_number ~ '^[0-9]{14}$'),
  -- Which licence copies were received: any of trade, gst, fssai.
  licence_copies          TEXT[] NOT NULL DEFAULT '{}'
                            CHECK (licence_copies <@ ARRAY['trade', 'gst', 'fssai']),

  -- Payout
  account_holder_name     TEXT NULL,
  account_number          TEXT NULL CHECK (account_number ~ '^[0-9]{9,18}$'),
  ifsc_code               TEXT NULL CHECK (ifsc_code ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  bank_name               TEXT NULL,
  bank_branch             TEXT NULL,
  passbook_received       BOOLEAN NOT NULL DEFAULT FALSE,
  upi_id                  TEXT NULL CHECK (upi_id ~ '^[A-Za-z0-9._-]{2,255}@[A-Za-z][A-Za-z0-9]{1,63}$'),

  remarks                 TEXT NULL,

  -- "Status (fills itself)".
  is_complete             BOOLEAN GENERATED ALWAYS AS (
    store_phone IS NOT NULL
    AND COALESCE(btrim(store_address), '') <> ''
    AND pincode IS NOT NULL
    AND latitude IS NOT NULL AND longitude IS NOT NULL
    AND store_photos_count = 5
    AND COALESCE(btrim(owner_name), '') <> ''
    AND owner_phone IS NOT NULL
    AND aadhaar_number IS NOT NULL AND aadhaar_photos_received
    AND pan_number IS NOT NULL AND pan_photos_received
    AND COALESCE(btrim(account_holder_name), '') <> ''
    AND (
      (account_number IS NOT NULL AND ifsc_code IS NOT NULL AND passbook_received)
      OR (account_number IS NULL AND upi_id IS NOT NULL)
    )
  ) STORED,

  entered_by              UUID NULL REFERENCES public.admins(id) ON DELETE SET NULL,
  updated_by              UUID NULL REFERENCES public.admins(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.store_detail_entries IS
  'Store onboarding details keyed in from the N&N Store Entry Android app. Standalone: the live store, its verification documents and payouts do not read this table.';

CREATE INDEX IF NOT EXISTS store_detail_entries_owner_phone_idx
  ON public.store_detail_entries (owner_phone) WHERE store_id IS NULL;

ALTER TABLE public.store_detail_entries ENABLE ROW LEVEL SECURITY;

-- No policies on purpose: anon/authenticated have no grant either, so the only
-- way in from a client is the two functions below.
REVOKE ALL ON public.store_detail_entries FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_detail_entries TO service_role;

-- Carry over anything saved with the earlier bank-only draft.
DO $$
BEGIN
  IF to_regclass('public.store_bank_details') IS NOT NULL THEN
    EXECUTE $copy$
      INSERT INTO public.store_detail_entries (
        store_id, store_name, account_holder_name, account_number, ifsc_code,
        bank_name, bank_branch, entered_by, updated_by, created_at, updated_at
      )
      SELECT b.store_id, s.name, b.account_holder_name, b.account_number, b.ifsc_code,
             b.bank_name, b.branch_name, b.entered_by, b.updated_by, b.created_at, b.updated_at
      FROM public.store_bank_details b
      JOIN public.stores s ON s.id = b.store_id
      ON CONFLICT (store_id) DO NOTHING
    $copy$;
  END IF;
END;
$$;

-- "+91XXXXXXXXXX" from anything that ends in a 10-digit Indian mobile, else NULL.
CREATE OR REPLACE FUNCTION public.store_entry_phone(p_value TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN right(regexp_replace(COALESCE(p_value, ''), '[^0-9]', '', 'g'), 10) ~ '^[6-9][0-9]{9}$'
      THEN '+91' || right(regexp_replace(p_value, '[^0-9]', '', 'g'), 10)
  END
$$;

-- One entry as the app reads it.
CREATE OR REPLACE FUNCTION public.store_entry_json(e public.store_detail_entries)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'entry_id', e.id,
    'store_id', e.store_id,
    'saved', TRUE,
    'is_complete', e.is_complete,
    'updated_at', e.updated_at,
    'updated_by_name', (SELECT a.full_name FROM public.admins a WHERE a.id = e.updated_by),
    'data', to_jsonb(e) - ARRAY['id', 'store_id', 'is_complete', 'entered_by', 'updated_by', 'created_at', 'updated_at']
  )
$$;

-- Every entry, plus every onboarded store that has no entry yet (pre-filled
-- from what the app already knows about it, and not saved until someone
-- saves it). Ordered by store name.
CREATE OR REPLACE FUNCTION public.admin_store_detail_entries()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result JSONB;
BEGIN
  IF NOT public.is_admin_authenticated() THEN
    RAISE EXCEPTION 'Your admin session has expired. Sign in again.'
      USING ERRCODE = '42501', HINT = 'session_expired';
  END IF;
  IF NOT public.admin_has_permission('store_verification.view') THEN
    RAISE EXCEPTION 'Your admin role cannot view store details.'
      USING ERRCODE = '42501', HINT = 'no_permission';
  END IF;

  -- An entry made before the store was in the app is linked once exactly one
  -- live store's owner has registered with the same mobile number.
  UPDATE public.store_detail_entries e
  SET store_id = m.store_id
  FROM (
    SELECT e2.id AS entry_id, min(s.id::text)::uuid AS store_id
    FROM public.store_detail_entries e2
    JOIN public.app_users u ON public.store_entry_phone(u.phone) = e2.owner_phone
    JOIN public.stores s ON s.owner_id = u.id AND s.deleted_at IS NULL
    WHERE e2.store_id IS NULL
      AND e2.owner_phone IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.store_detail_entries x WHERE x.store_id = s.id)
    GROUP BY e2.id
    HAVING count(*) = 1
  ) m
  WHERE e.id = m.entry_id
    -- Two entries with the same owner number must not both claim the store.
    AND (SELECT count(*) FROM public.store_detail_entries d
         WHERE d.store_id IS NULL AND d.owner_phone = e.owner_phone) = 1;

  SELECT COALESCE(jsonb_agg(r.item ORDER BY lower(r.item -> 'data' ->> 'store_name'), r.item ->> 'entry_id'), '[]'::jsonb)
  INTO v_result
  FROM (
    SELECT public.store_entry_json(e)
           || jsonb_build_object(
                'in_app', s.id IS NOT NULL,
                'is_approved', COALESCE(s.is_approved, FALSE)
              ) AS item
    FROM public.store_detail_entries e
    LEFT JOIN public.stores s ON s.id = e.store_id AND s.deleted_at IS NULL

    UNION ALL

    -- to_jsonb(s) ->> is used for the columns added by later migrations, so
    -- this still works on a database that does not have them yet.
    SELECT jsonb_build_object(
      'entry_id', NULL,
      'store_id', s.id,
      'saved', FALSE,
      'is_complete', FALSE,
      'updated_at', NULL,
      'updated_by_name', NULL,
      'in_app', TRUE,
      'is_approved', s.is_approved,
      'data', jsonb_strip_nulls(jsonb_build_object(
        'store_name', s.name,
        'store_phone', public.store_entry_phone(s.phone),
        'store_address', s.address,
        'pincode', to_jsonb(s) ->> 'pincode',
        'latitude', s.latitude,
        'longitude', s.longitude,
        'owner_name', u.name,
        'owner_phone', public.store_entry_phone(u.phone),
        'owner_email', u.email,
        'gstin', to_jsonb(s) ->> 'gstin',
        'account_holder_name', to_jsonb(s) ->> 'bank_account_holder_name',
        'account_number', to_jsonb(s) ->> 'bank_account_number',
        'ifsc_code', to_jsonb(s) ->> 'bank_ifsc_code',
        'bank_branch', to_jsonb(s) ->> 'bank_branch_name',
        'upi_id', to_jsonb(s) ->> 'upi_id'
      ))
    )
    FROM public.stores s
    LEFT JOIN public.app_users u ON u.id = s.owner_id
    WHERE s.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.store_detail_entries e WHERE e.store_id = s.id)
  ) r;

  RETURN v_result;
END;
$$;

-- Insert or update one entry from the app's form. p_entry_id NULL makes a new
-- row (for p_store_id when given: one row per store). Blank values clear a
-- field; a value in the wrong format is refused with a message naming it.
CREATE OR REPLACE FUNCTION public.admin_save_store_detail_entry(
  p_entry_id UUID,
  p_store_id UUID,
  p_data     JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id UUID;
  d          JSONB := COALESCE(p_data, '{}'::jsonb);
  r          public.store_detail_entries;
  v_copies   TEXT[];
  v_lat      NUMERIC;
  v_lng      NUMERIC;
  v_photos   INT;
BEGIN
  IF NOT public.is_admin_authenticated() THEN
    RAISE EXCEPTION 'Your admin session has expired. Sign in again.'
      USING ERRCODE = '42501', HINT = 'session_expired';
  END IF;
  IF NOT public.admin_has_permission('store_verification.edit') THEN
    RAISE EXCEPTION 'Your admin role can view store details but not save them.'
      USING ERRCODE = '42501', HINT = 'no_permission';
  END IF;

  -- Trimmed text, NULL when blank.
  r.store_name           := NULLIF(btrim(regexp_replace(COALESCE(d ->> 'store_name', ''), '\s+', ' ', 'g')), '');
  r.store_address        := NULLIF(btrim(regexp_replace(COALESCE(d ->> 'store_address', ''), '\s+', ' ', 'g')), '');
  r.locality             := NULLIF(btrim(COALESCE(d ->> 'locality', '')), '');
  r.pincode              := NULLIF(regexp_replace(COALESCE(d ->> 'pincode', ''), '\s', '', 'g'), '');
  r.owner_name           := NULLIF(btrim(regexp_replace(COALESCE(d ->> 'owner_name', ''), '\s+', ' ', 'g')), '');
  r.owner_email          := NULLIF(lower(btrim(COALESCE(d ->> 'owner_email', ''))), '');
  r.aadhaar_number       := NULLIF(regexp_replace(COALESCE(d ->> 'aadhaar_number', ''), '[\s-]', '', 'g'), '');
  r.pan_number           := NULLIF(upper(regexp_replace(COALESCE(d ->> 'pan_number', ''), '\s', '', 'g')), '');
  r.trade_licence_number := NULLIF(btrim(COALESCE(d ->> 'trade_licence_number', '')), '');
  r.gstin                := NULLIF(upper(regexp_replace(COALESCE(d ->> 'gstin', ''), '\s', '', 'g')), '');
  r.fssai_number         := NULLIF(regexp_replace(COALESCE(d ->> 'fssai_number', ''), '\s', '', 'g'), '');
  r.account_holder_name  := NULLIF(btrim(regexp_replace(COALESCE(d ->> 'account_holder_name', ''), '\s+', ' ', 'g')), '');
  r.account_number       := NULLIF(regexp_replace(COALESCE(d ->> 'account_number', ''), '\s', '', 'g'), '');
  r.ifsc_code            := NULLIF(upper(regexp_replace(COALESCE(d ->> 'ifsc_code', ''), '\s', '', 'g')), '');
  r.bank_name            := NULLIF(btrim(COALESCE(d ->> 'bank_name', '')), '');
  r.bank_branch          := NULLIF(btrim(COALESCE(d ->> 'bank_branch', '')), '');
  r.upi_id               := NULLIF(lower(regexp_replace(COALESCE(d ->> 'upi_id', ''), '\s', '', 'g')), '');
  r.remarks              := NULLIF(btrim(COALESCE(d ->> 'remarks', '')), '');

  IF r.store_name IS NULL THEN
    RAISE EXCEPTION 'Enter the store name.' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(btrim(d ->> 'store_phone'), '') <> '' THEN
    r.store_phone := public.store_entry_phone(d ->> 'store_phone');
    IF r.store_phone IS NULL THEN
      RAISE EXCEPTION 'The store phone must be a 10-digit mobile number.' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF COALESCE(btrim(d ->> 'owner_phone'), '') <> '' THEN
    r.owner_phone := public.store_entry_phone(d ->> 'owner_phone');
    IF r.owner_phone IS NULL THEN
      RAISE EXCEPTION 'The owner mobile must be a 10-digit mobile number.' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF r.pincode IS NOT NULL AND r.pincode !~ '^[1-9][0-9]{5}$' THEN
    RAISE EXCEPTION 'The PIN code must be 6 digits.' USING ERRCODE = '22023';
  END IF;
  IF r.owner_email IS NOT NULL AND r.owner_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'That owner email is not valid.' USING ERRCODE = '22023';
  END IF;
  IF r.aadhaar_number IS NOT NULL AND r.aadhaar_number !~ '^[2-9][0-9]{11}$' THEN
    RAISE EXCEPTION 'The Aadhaar number must be 12 digits and cannot start with 0 or 1.' USING ERRCODE = '22023';
  END IF;
  IF r.pan_number IS NOT NULL AND r.pan_number !~ '^[A-Z]{5}[0-9]{4}[A-Z]$' THEN
    RAISE EXCEPTION 'The PAN must be 5 letters, 4 digits, then 1 letter.' USING ERRCODE = '22023';
  END IF;
  IF r.gstin IS NOT NULL AND r.gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' THEN
    RAISE EXCEPTION 'That GSTIN is not valid.' USING ERRCODE = '22023';
  END IF;
  IF r.fssai_number IS NOT NULL AND r.fssai_number !~ '^[0-9]{14}$' THEN
    RAISE EXCEPTION 'The FSSAI licence number must be 14 digits.' USING ERRCODE = '22023';
  END IF;
  IF r.account_number IS NOT NULL AND r.account_number !~ '^[0-9]{9,18}$' THEN
    RAISE EXCEPTION 'The account number must be 9 to 18 digits.' USING ERRCODE = '22023';
  END IF;
  IF r.ifsc_code IS NOT NULL AND r.ifsc_code !~ '^[A-Z]{4}0[A-Z0-9]{6}$' THEN
    RAISE EXCEPTION 'That IFSC code is not valid.' USING ERRCODE = '22023';
  END IF;
  IF r.upi_id IS NOT NULL AND r.upi_id !~ '^[a-z0-9._-]{2,255}@[a-z][a-z0-9]{1,63}$' THEN
    RAISE EXCEPTION 'That UPI ID is not valid. It looks like name@bank.' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_lat := NULLIF(btrim(COALESCE(d ->> 'latitude', '')), '')::numeric;
    v_lng := NULLIF(btrim(COALESCE(d ->> 'longitude', '')), '')::numeric;
    v_photos := COALESCE(NULLIF(btrim(COALESCE(d ->> 'store_photos_count', '')), '')::int, 0);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'The map location or photo count is not a number.' USING ERRCODE = '22023';
  END;
  IF (v_lat IS NULL) <> (v_lng IS NULL)
     OR v_lat NOT BETWEEN -90 AND 90 OR v_lng NOT BETWEEN -180 AND 180 THEN
    RAISE EXCEPTION 'That map location is not valid.' USING ERRCODE = '22023';
  END IF;
  IF v_photos NOT BETWEEN 0 AND 5 THEN
    RAISE EXCEPTION 'Store photos received must be between 0 and 5.' USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(d -> 'licence_copies') = 'array' THEN
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), '{}')
    INTO v_copies
    FROM jsonb_array_elements_text(d -> 'licence_copies') AS t(x)
    WHERE x IN ('trade', 'gst', 'fssai');
  ELSE
    v_copies := '{}';
  END IF;

  IF p_store_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.stores s WHERE s.id = p_store_id AND s.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'That store no longer exists.' USING ERRCODE = '22023';
  END IF;

  v_admin_id := public.current_admin_id();

  IF p_entry_id IS NULL AND p_store_id IS NOT NULL THEN
    -- First save for an in-app store; if someone else saved it meanwhile, update theirs.
    SELECT e.id INTO p_entry_id FROM public.store_detail_entries e WHERE e.store_id = p_store_id;
  END IF;

  IF p_entry_id IS NULL THEN
    INSERT INTO public.store_detail_entries (store_id, store_name, entered_by, updated_by)
    VALUES (p_store_id, r.store_name, v_admin_id, v_admin_id)
    RETURNING id INTO p_entry_id;
  END IF;

  UPDATE public.store_detail_entries e SET
    store_name              = r.store_name,
    store_phone             = r.store_phone,
    store_address           = r.store_address,
    locality                = r.locality,
    pincode                 = r.pincode,
    latitude                = v_lat,
    longitude               = v_lng,
    store_photos_count      = v_photos,
    owner_name              = r.owner_name,
    owner_phone             = r.owner_phone,
    owner_email             = r.owner_email,
    owner_photo_received    = COALESCE((d ->> 'owner_photo_received')::boolean, FALSE),
    aadhaar_number          = r.aadhaar_number,
    aadhaar_photos_received = COALESCE((d ->> 'aadhaar_photos_received')::boolean, FALSE),
    pan_number              = r.pan_number,
    pan_photos_received     = COALESCE((d ->> 'pan_photos_received')::boolean, FALSE),
    trade_licence_number    = r.trade_licence_number,
    gstin                   = r.gstin,
    fssai_number            = r.fssai_number,
    licence_copies          = v_copies,
    account_holder_name     = r.account_holder_name,
    account_number          = r.account_number,
    ifsc_code               = r.ifsc_code,
    bank_name               = r.bank_name,
    bank_branch             = r.bank_branch,
    passbook_received       = COALESCE((d ->> 'passbook_received')::boolean, FALSE),
    upi_id                  = r.upi_id,
    remarks                 = r.remarks,
    updated_by              = v_admin_id,
    updated_at              = NOW()
  WHERE e.id = p_entry_id
  RETURNING e.* INTO r;

  IF r.id IS NULL THEN
    RAISE EXCEPTION 'That entry no longer exists. Refresh the list.' USING ERRCODE = '22023';
  END IF;

  RETURN public.store_entry_json(r) || jsonb_build_object(
    'in_app', r.store_id IS NOT NULL,
    'is_approved', COALESCE((SELECT s.is_approved FROM public.stores s WHERE s.id = r.store_id), FALSE)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.store_entry_phone(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.store_entry_json(public.store_detail_entries) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_store_detail_entries() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_save_store_detail_entry(UUID, UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.store_entry_phone(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.store_entry_json(public.store_detail_entries) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_store_detail_entries() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_save_store_detail_entry(UUID, UUID, JSONB) TO anon, authenticated, service_role;

-- PostgREST caches the schema; make the new functions callable straight away.
NOTIFY pgrst, 'reload schema';
