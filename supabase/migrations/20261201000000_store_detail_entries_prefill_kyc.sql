-- N&N Store Entry app: show what the platform already holds for a store.
--
-- admin_store_detail_entries() pre-filled an in-app store from the stores row
-- and its owner only, so the KYC part opened blank even for a store whose
-- shopkeeper had already uploaded Aadhaar, PAN and licence documents. And once
-- a store had a saved entry, nothing was read from the store at all, so a
-- half-filled entry stayed half-filled on screen however much the app knew.
--
-- Now every in-app store is read through store_entry_known_data(), which adds:
--   aadhaar_number / pan_number / trade_licence_number / fssai_number / gstin
--     from store_verification_documents.number (rejected documents ignored)
--   aadhaar_photos_received / pan_photos_received  both sides uploaded
--   licence_copies            which of trade / gst / fssai have a file
--   store_photos_count        store_images rows, capped at 5
--   owner_photo_received      stores.owner_image_url is set
--   passbook_received         stores.bank_passbook_storage_path is set
-- and a saved entry linked to a store shows those values wherever its own
-- field is still blank or unticked. What an admin typed always wins.
--
-- Display only: nothing is written to store_detail_entries until someone
-- presses Save in the app, exactly as before, and is_complete stays the
-- stored value until then. The live store, its documents and payouts are
-- still untouched.
--
-- Run after 20261127000000_store_detail_entries.sql. Safe to run more than
-- once. No backend deploy and no new app build are needed.

-- What the platform already knows about one in-app store, in the entry app's
-- field names. Values that would not pass the entry form's own format checks
-- are left out rather than shown, so a pre-filled form can always be saved.
-- to_jsonb(s) ->> is used for columns added by later migrations, so this
-- still works on a database that does not have them yet.
CREATE OR REPLACE FUNCTION public.store_entry_known_data(s public.stores)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH sj AS (
    SELECT to_jsonb(s) AS j
  ),
  docs AS (
    SELECT
      max(regexp_replace(d.number, '[\s-]', '', 'g')) FILTER (WHERE d.doc_type = 'aadhaar_front') AS aadhaar,
      max(upper(regexp_replace(d.number, '\s', '', 'g'))) FILTER (WHERE d.doc_type = 'pan_front') AS pan,
      max(btrim(d.number)) FILTER (WHERE d.doc_type = 'trade') AS trade,
      max(upper(regexp_replace(d.number, '\s', '', 'g'))) FILTER (WHERE d.doc_type = 'gst') AS gst,
      max(regexp_replace(d.number, '\s', '', 'g')) FILTER (WHERE d.doc_type = 'fssai') AS fssai,
      COALESCE(array_agg(d.doc_type) FILTER (WHERE d.storage_path IS NOT NULL), '{}') AS files
    FROM public.store_verification_documents d
    WHERE d.store_id = s.id
      AND d.status <> 'rejected'
  ),
  v AS (
    SELECT
      upper(regexp_replace(COALESCE(NULLIF(btrim(sj.j ->> 'gstin'), ''), docs.gst, ''), '\s', '', 'g')) AS gstin,
      regexp_replace(COALESCE(sj.j ->> 'bank_account_number', ''), '\s', '', 'g') AS account_number,
      upper(regexp_replace(COALESCE(sj.j ->> 'bank_ifsc_code', ''), '\s', '', 'g')) AS ifsc,
      -- The column is payout_upi_id (migration 20261123000000); upi_id is read too in case it is ever renamed.
      lower(regexp_replace(COALESCE(sj.j ->> 'payout_upi_id', sj.j ->> 'upi_id', ''), '\s', '', 'g')) AS upi,
      regexp_replace(COALESCE(sj.j ->> 'pincode', ''), '\s', '', 'g') AS pincode,
      (SELECT LEAST(count(*), 5)::int FROM public.store_images i WHERE i.store_id = s.id) AS photos
    FROM sj, docs
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'store_name', s.name,
    'store_phone', public.store_entry_phone(s.phone),
    'store_address', NULLIF(btrim(s.address), ''),
    'pincode', CASE WHEN v.pincode ~ '^[1-9][0-9]{5}$' THEN v.pincode END,
    'latitude', CASE WHEN s.latitude BETWEEN -90 AND 90 AND s.longitude BETWEEN -180 AND 180 THEN s.latitude END,
    'longitude', CASE WHEN s.latitude BETWEEN -90 AND 90 AND s.longitude BETWEEN -180 AND 180 THEN s.longitude END,
    'store_photos_count', NULLIF(v.photos, 0),

    'owner_name', NULLIF(btrim(u.name), ''),
    'owner_phone', public.store_entry_phone(u.phone),
    'owner_email', CASE WHEN lower(btrim(u.email)) ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN lower(btrim(u.email)) END,
    'owner_photo_received', CASE WHEN COALESCE(btrim(sj.j ->> 'owner_image_url'), '') <> '' THEN TRUE END,

    'aadhaar_number', CASE WHEN docs.aadhaar ~ '^[2-9][0-9]{11}$' THEN docs.aadhaar END,
    'aadhaar_photos_received', CASE WHEN docs.files @> ARRAY['aadhaar_front', 'aadhaar_back'] THEN TRUE END,
    'pan_number', CASE WHEN docs.pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$' THEN docs.pan END,
    'pan_photos_received', CASE WHEN docs.files @> ARRAY['pan_front', 'pan_back'] THEN TRUE END,
    'trade_licence_number', NULLIF(docs.trade, ''),
    'gstin', CASE WHEN v.gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' THEN v.gstin END,
    'fssai_number', CASE WHEN docs.fssai ~ '^[0-9]{14}$' THEN docs.fssai END,
    'licence_copies', (
      SELECT to_jsonb(array_agg(x ORDER BY x))
      FROM unnest(docs.files) AS t(x)
      WHERE x IN ('trade', 'gst', 'fssai')
    ),

    'account_holder_name', NULLIF(btrim(sj.j ->> 'bank_account_holder_name'), ''),
    'account_number', CASE WHEN v.account_number ~ '^[0-9]{9,18}$' THEN v.account_number END,
    'ifsc_code', CASE WHEN v.ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$' THEN v.ifsc END,
    'bank_branch', NULLIF(btrim(sj.j ->> 'bank_branch_name'), ''),
    'passbook_received', CASE WHEN COALESCE(btrim(sj.j ->> 'bank_passbook_storage_path'), '') <> '' THEN TRUE END,
    'upi_id', CASE WHEN v.upi ~ '^[a-z0-9._-]{2,255}@[a-z][a-z0-9]{1,63}$' THEN v.upi END
  ))
  FROM sj
  CROSS JOIN docs
  CROSS JOIN v
  LEFT JOIN public.app_users u ON u.id = s.owner_id
$$;

-- A saved entry's data with the store's known values filled in behind it:
-- text and numbers where the entry is blank, ticks where the entry is
-- unticked, the larger photo count, and both sets of licence copies.
CREATE OR REPLACE FUNCTION public.store_entry_fill_blanks(p_entry JSONB, p_known JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT
    -- Keeps every entry key (blank ones as null), so the app sees the same shape as before.
    p_entry
    || COALESCE(p_known, '{}'::jsonb)
    || jsonb_strip_nulls(p_entry)
    || jsonb_build_object(
         'owner_photo_received',
           COALESCE((p_entry ->> 'owner_photo_received')::boolean, FALSE) OR COALESCE((p_known ->> 'owner_photo_received')::boolean, FALSE),
         'aadhaar_photos_received',
           COALESCE((p_entry ->> 'aadhaar_photos_received')::boolean, FALSE) OR COALESCE((p_known ->> 'aadhaar_photos_received')::boolean, FALSE),
         'pan_photos_received',
           COALESCE((p_entry ->> 'pan_photos_received')::boolean, FALSE) OR COALESCE((p_known ->> 'pan_photos_received')::boolean, FALSE),
         'passbook_received',
           COALESCE((p_entry ->> 'passbook_received')::boolean, FALSE) OR COALESCE((p_known ->> 'passbook_received')::boolean, FALSE),
         'store_photos_count',
           GREATEST(COALESCE((p_entry ->> 'store_photos_count')::int, 0), COALESCE((p_known ->> 'store_photos_count')::int, 0)),
         'licence_copies', (
           SELECT COALESCE(jsonb_agg(DISTINCT x ORDER BY x), '[]'::jsonb)
           FROM (
             SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_entry -> 'licence_copies') = 'array' THEN p_entry -> 'licence_copies' ELSE '[]'::jsonb END)
             UNION ALL
             SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_known -> 'licence_copies') = 'array' THEN p_known -> 'licence_copies' ELSE '[]'::jsonb END)
           ) AS t(x)
         )
       )
$$;

-- Every entry, plus every onboarded store that has no entry yet. Both show
-- what the platform already holds for the store (see above). Ordered by
-- store name.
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

REVOKE ALL ON FUNCTION public.store_entry_known_data(public.stores) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.store_entry_fill_blanks(JSONB, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_store_detail_entries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.store_entry_known_data(public.stores) TO service_role;
GRANT EXECUTE ON FUNCTION public.store_entry_fill_blanks(JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_store_detail_entries() TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
