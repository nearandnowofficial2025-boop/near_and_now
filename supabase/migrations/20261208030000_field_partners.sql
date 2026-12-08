-- =============================================================================
-- Field partners, live location, and a guard on super admin accounts
-- (2026-12-08).
--
-- 1. New admin role `field_partner`: marketing partners who go shop to shop
--    with the KeepCheck app and key in store details (store, owner, KYC
--    numbers, bank details). They can add entries and change the ones they
--    made. Nothing else: is_admin_authenticated() is now false for them, so
--    every table that trusts "any signed-in admin" (orders, sessions, KYC
--    documents, customers, riders) is closed to them, in the panel and
--    through the database API alike.
-- 2. Live location: KeepCheck reports a field partner's position to the
--    backend, which keeps the latest one in admin_live_locations. A field
--    partner whose location has not arrived in the last 15 minutes cannot
--    list or save entries (hint `location_required`).
-- 3. A super admin can no longer delete or change another super admin
--    straight through the database API. The backend asks for that account's
--    password before it does either.
-- 4. The entry of a deleted store leaves the KeepCheck list.
--
-- APPLY THIS BEFORE DEPLOYING the backend that knows `field_partner`
-- (creating one fails on the enum without it). Until it is applied nothing
-- changes for existing admins. Safe to run more than once.
-- =============================================================================

-- Only text comparisons below: a new enum value cannot be used in the
-- transaction that adds it.
ALTER TYPE public.admin_role ADD VALUE IF NOT EXISTS 'field_partner';

-- ── Permissions by role (database copy) ──────────────────────────────────────
-- As 20260821000000, plus field_partner. Keep in step with
-- backend/src/utils/adminPermissions.ts.
CREATE OR REPLACE FUNCTION public.admin_role_has_permission(p_role TEXT, p_permission TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_perms TEXT[];
  v_resource TEXT;
BEGIN
  v_perms := CASE p_role
    WHEN 'super_admin' THEN ARRAY['*']
    WHEN 'admin' THEN ARRAY[
      'products.*', 'orders.*', 'categories.*', 'customers.view', 'customers.edit',
      'reports.view', 'dashboard.view', 'coupons.*', 'delivery_partners.*',
      'store_verification.*', 'invoices.*', 'notifications.*', 'payments.*'
    ]
    WHEN 'manager' THEN ARRAY[
      'products.view', 'products.edit', 'orders.*', 'categories.view', 'customers.view',
      'reports.view', 'dashboard.view', 'coupons.view', 'delivery_partners.view',
      'store_verification.view', 'invoices.view', 'notifications.view', 'payments.view'
    ]
    WHEN 'viewer' THEN ARRAY[
      'products.view', 'orders.view', 'categories.view', 'customers.view',
      'reports.view', 'dashboard.view', 'coupons.view', 'delivery_partners.view',
      'store_verification.view', 'invoices.view', 'notifications.view', 'payments.view'
    ]
    -- Store details keyed in from KeepCheck, and nothing else.
    WHEN 'field_partner' THEN ARRAY['store_entry.view', 'store_entry.edit']
    ELSE ARRAY[]::TEXT[]
  END;

  IF '*' = ANY(v_perms) THEN RETURN TRUE; END IF;
  IF p_permission = ANY(v_perms) THEN RETURN TRUE; END IF;

  v_resource := split_part(p_permission, '.', 1);
  RETURN (v_resource || '.*') = ANY(v_perms);
END;
$$;

-- ── Who is signed in ─────────────────────────────────────────────────────────
-- The admin and role behind the x-admin-token header; no row when the session
-- is missing, expired, signed out, or the account is not active.
CREATE OR REPLACE FUNCTION public.admin_session_actor()
RETURNS TABLE (admin_id UUID, role TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
  v_token TEXT;
BEGIN
  BEGIN
    v_token := (current_setting('request.headers', true)::jsonb) ->> 'x-admin-token';
  EXCEPTION WHEN OTHERS THEN
    v_token := NULL;
  END;
  IF v_token IS NULL OR v_token = '' THEN
    BEGIN
      v_token := current_setting('request.header.x-admin-token', true);
    EXCEPTION WHEN OTHERS THEN
      v_token := NULL;
    END;
  END IF;
  IF v_token IS NULL OR v_token = '' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT a.id, a.role::text
  FROM public.admin_sessions s
  JOIN public.admins a ON a.id = s.admin_id
  WHERE s.session_token = v_token
    AND s.expires_at > NOW()
    AND s.logged_out_at IS NULL
    AND a.status::text = 'active'
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_session_actor() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_session_actor() TO service_role;

-- As 20261001000000, plus: never true for a field partner. Every policy that
-- lets "any signed-in admin" read or write a table calls this.
CREATE OR REPLACE FUNCTION public.is_admin_authenticated()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
  v_token TEXT;
BEGIN
  -- Preferred: aggregated JSON headers GUC (newer PostgREST).
  BEGIN
    v_token := (current_setting('request.headers', true)::jsonb) ->> 'x-admin-token';
  EXCEPTION WHEN OTHERS THEN
    v_token := NULL;
  END;

  -- Fallback: individual per-header GUC (works on older/all PostgREST versions).
  IF v_token IS NULL OR v_token = '' THEN
    BEGIN
      v_token := current_setting('request.header.x-admin-token', true);
    EXCEPTION WHEN OTHERS THEN
      v_token := NULL;
    END;
  END IF;

  IF v_token IS NULL OR v_token = '' THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.admin_sessions s
    JOIN public.admins a ON a.id = s.admin_id
    WHERE s.session_token = v_token
      AND s.expires_at > NOW()
      AND s.logged_out_at IS NULL
      AND a.status = 'active'
      AND a.role::text <> 'field_partner'
  );
END;
$$;

-- ── Live location ────────────────────────────────────────────────────────────
-- The latest position of each field partner. Written and read by the backend
-- only (POST /api/admin/field/location, GET /api/admin/field/locations).
CREATE TABLE IF NOT EXISTS public.admin_live_locations (
  admin_id    UUID PRIMARY KEY REFERENCES public.admins(id) ON DELETE CASCADE,
  latitude    NUMERIC NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude   NUMERIC NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m  NUMERIC NULL CHECK (accuracy_m IS NULL OR accuracy_m >= 0),
  -- When the phone took the fix, and when it reached the server.
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.admin_live_locations IS
  'Latest position of each field partner, reported by KeepCheck. service_role only; super admins read it through the backend.';

ALTER TABLE public.admin_live_locations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_live_locations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_live_locations TO service_role;

-- True when this admin's location reached the server in the last 15 minutes.
CREATE OR REPLACE FUNCTION public.admin_location_is_fresh(p_admin_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.admin_live_locations l
    WHERE l.admin_id = p_admin_id AND l.received_at > NOW() - INTERVAL '15 minutes'
  );
$$;

REVOKE ALL ON FUNCTION public.admin_location_is_fresh(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_location_is_fresh(UUID) TO service_role;

-- ── Super admin accounts ─────────────────────────────────────────────────────
-- The database API let any super admin delete or rewrite any admin row,
-- which would walk around the backend's password check. Through the database
-- API a super admin can now delete only accounts that are not super admins,
-- and change only those or their own. The backend (service role) is
-- unaffected and does its own checks.
ALTER POLICY admin_delete_requires_super_admin ON public.admins
  USING (( SELECT admin_has_permission('*'::text) AS admin_has_permission) AND role::text <> 'super_admin');

ALTER POLICY admin_update_requires_super_admin ON public.admins
  USING (( SELECT admin_has_permission('*'::text) AS admin_has_permission)
         AND (role::text <> 'super_admin' OR id = ( SELECT current_admin_id() AS current_admin_id)))
  WITH CHECK (( SELECT admin_has_permission('*'::text) AS admin_has_permission)
         AND (role::text <> 'super_admin' OR id = ( SELECT current_admin_id() AS current_admin_id)));

-- ── Store entries (KeepCheck) ────────────────────────────────────────────────
-- The list. As 20261201000000, plus: a field partner sees only their own
-- entries and must have a fresh location; the entry of a deleted store is
-- left out.
CREATE OR REPLACE FUNCTION public.admin_store_detail_entries()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result JSONB;
  v_admin  UUID;
  v_role   TEXT;
  v_field  BOOLEAN;
BEGIN
  SELECT a.admin_id, a.role INTO v_admin, v_role FROM public.admin_session_actor() a;
  IF v_admin IS NULL THEN
    RAISE EXCEPTION 'Your admin session has expired. Sign in again.'
      USING ERRCODE = '42501', HINT = 'session_expired';
  END IF;
  v_field := v_role = 'field_partner';
  IF NOT (public.admin_role_has_permission(v_role, 'store_verification.view')
          OR public.admin_role_has_permission(v_role, 'store_entry.view')) THEN
    RAISE EXCEPTION 'Your admin role cannot view store details.'
      USING ERRCODE = '42501', HINT = 'no_permission';
  END IF;
  IF v_field AND NOT public.admin_location_is_fresh(v_admin) THEN
    RAISE EXCEPTION 'Turn on location for KeepCheck to continue. Your location has not reached us in the last 15 minutes.'
      USING ERRCODE = '42501', HINT = 'location_required';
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
    SELECT j.item
           || CASE WHEN s.id IS NULL OR v_field THEN '{}'::jsonb
                   ELSE jsonb_build_object(
                     'data', public.store_entry_fill_blanks(j.item -> 'data', public.store_entry_known_data(s))
                   )
              END
           || jsonb_build_object(
                'in_app', s.id IS NOT NULL,
                'is_approved', COALESCE(s.is_approved, FALSE)
              ) AS item
    FROM public.store_detail_entries e
    LEFT JOIN public.stores s ON s.id = e.store_id AND s.deleted_at IS NULL
    CROSS JOIN LATERAL (SELECT public.store_entry_json(e) AS item) j
    -- A field partner sees only the entries they made.
    WHERE (NOT v_field OR e.entered_by = v_admin)
      -- The entry of a deleted store leaves the list (it comes back if the store is restored).
      AND NOT EXISTS (SELECT 1 FROM public.stores x WHERE x.id = e.store_id AND x.deleted_at IS NOT NULL)

    UNION ALL

    SELECT jsonb_build_object(
      'entry_id', NULL,
      'store_id', s.id,
      'saved', FALSE,
      'is_complete', FALSE,
      'updated_at', NULL,
      'updated_by_name', NULL,
      'in_app', TRUE,
      'is_approved', s.is_approved,
      'data', public.store_entry_known_data(s)
    )
    FROM public.stores s
    WHERE s.deleted_at IS NULL
      AND NOT v_field
      AND NOT EXISTS (SELECT 1 FROM public.store_detail_entries e WHERE e.store_id = s.id)
  ) r;

  RETURN v_result;
END;
$$;

-- Save one entry. As 20261127000000, plus the field partner rules.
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
  v_role     TEXT;
  v_field    BOOLEAN;
  d          JSONB := COALESCE(p_data, '{}'::jsonb);
  r          public.store_detail_entries;
  v_copies   TEXT[];
  v_lat      NUMERIC;
  v_lng      NUMERIC;
  v_photos   INT;
BEGIN
  SELECT a.admin_id, a.role INTO v_admin_id, v_role FROM public.admin_session_actor() a;
  IF v_admin_id IS NULL THEN
    RAISE EXCEPTION 'Your admin session has expired. Sign in again.'
      USING ERRCODE = '42501', HINT = 'session_expired';
  END IF;
  v_field := v_role = 'field_partner';
  IF NOT (public.admin_role_has_permission(v_role, 'store_verification.edit')
          OR public.admin_role_has_permission(v_role, 'store_entry.edit')) THEN
    RAISE EXCEPTION 'Your admin role can view store details but not save them.'
      USING ERRCODE = '42501', HINT = 'no_permission';
  END IF;
  IF v_field AND NOT public.admin_location_is_fresh(v_admin_id) THEN
    RAISE EXCEPTION 'Turn on location for KeepCheck to continue. Your location has not reached us in the last 15 minutes.'
      USING ERRCODE = '42501', HINT = 'location_required';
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

  -- A field partner adds new entries and changes their own. They cannot open
  -- an entry for a store that is already in the app, or someone else's entry.
  IF v_field THEN
    IF p_entry_id IS NULL AND p_store_id IS NOT NULL THEN
      RAISE EXCEPTION 'This store is already in the app. Ask an admin to add its details.'
        USING ERRCODE = '42501', HINT = 'no_permission';
    END IF;
    IF p_entry_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.store_detail_entries e WHERE e.id = p_entry_id AND e.entered_by = v_admin_id
    ) THEN
      RAISE EXCEPTION 'You can only change the entries you made.'
        USING ERRCODE = '42501', HINT = 'no_permission';
    END IF;
  END IF;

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

-- PostgREST caches the schema; make the changes visible straight away.
NOTIFY pgrst, 'reload schema';
