-- Field partners carry out the whole onboarding of a store (2026-12-08).
--
-- 20261208030000 let a field partner see and change only the entries they had
-- made themselves, and add new ones. That was the wrong way round. Their job
-- is to go from store to store and finish the onboarding of stores that the
-- shopkeeper has already registered in the shopkeeper app. So now:
--
--   * the list (admin_store_detail_entries) gives a field partner everything
--     an admin sees: every entry, and every store in the app that has no
--     entry yet, filled with what the app already knows;
--   * saving (admin_save_store_detail_entry) works for any of those, but a
--     field partner cannot start an entry for a store that does not exist:
--     a store is added from the shopkeeper app only.
--
-- A fresh live location is still required for both. Documents, photos,
-- billing details and approval go through the backend, which checks the role
-- and the location itself; nothing else in the database opens up: orders,
-- customers, sessions and direct writes to `stores` stay closed to this role.
--
-- Only these two functions change. Run after 20261208030000_field_partners.sql.
-- Safe to run more than once. It can go in before or after the backend deploy,
-- but until it is in a field partner sees an empty or partial list in KeepCheck.

-- The list. As 20261208030000, without the "own entries only" rule.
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
           || CASE WHEN s.id IS NULL THEN '{}'::jsonb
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
    -- The entry of a deleted store leaves the list (it comes back if the store is restored).
    WHERE NOT EXISTS (SELECT 1 FROM public.stores x WHERE x.id = e.store_id AND x.deleted_at IS NOT NULL)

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
      AND NOT EXISTS (SELECT 1 FROM public.store_detail_entries e WHERE e.store_id = s.id)
  ) r;

  RETURN v_result;
END;
$$;

-- Save one entry. As 20261208030000; a field partner may save any existing
-- store or entry, never a new one.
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

  -- A field partner completes the details of stores that exist. A store is
  -- added from the shopkeeper app only, so they cannot start a new entry.
  IF v_field AND p_entry_id IS NULL AND p_store_id IS NULL THEN
    RAISE EXCEPTION 'A new store is added from the shopkeeper app. Ask the shopkeeper to register, then fill in its details here.'
      USING ERRCODE = '42501', HINT = 'no_permission';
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
