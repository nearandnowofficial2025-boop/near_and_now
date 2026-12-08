-- B19 (docs/bug-register-2026-12.md): coupon limits never worked.
--
-- 1. record_coupon_redemption_if_available inserted into coupon_redemptions
--    without discount_amount, which is NOT NULL with no default: every call
--    failed (checked 8 Dec 2026 in a rolled-back transaction). The backend
--    only logged it, so no redemption was ever stored, usage_count never
--    moved, and usage_limit / per_user_limit never applied.
-- 2. It ran after the order was placed, so two checkouts at once with a
--    single-use coupon could both keep the discount.
--
-- Now the coupon is reserved (row-locked, limits checked, redemption stored
-- with its discount) BEFORE the order is placed, with p_order_id NULL; the
-- backend then attaches the order, or releases the reservation if placing
-- failed. A reservation never attached within 10 minutes (a crashed request)
-- is freed the next time the coupon is reserved.
--
-- Returns the redemption id, or NULL when a limit is reached. The old
-- 3-argument call (order id known, discount defaulted) still works, and a
-- uuid is truthy where the old boolean was checked.

DROP FUNCTION IF EXISTS public.record_coupon_redemption_if_available(uuid, uuid, uuid);

CREATE OR REPLACE FUNCTION public.record_coupon_redemption_if_available(
  p_coupon_id uuid,
  p_customer_id uuid,
  p_order_id uuid,
  p_discount_amount numeric DEFAULT 0
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_usage_count INTEGER;
  v_usage_limit INTEGER;
  v_per_user_limit INTEGER;
  v_stale INTEGER;
  v_redeemed_by_user INTEGER;
  v_id uuid;
BEGIN
  SELECT usage_count, usage_limit, per_user_limit
    INTO v_usage_count, v_usage_limit, v_per_user_limit
    FROM coupons
   WHERE id = p_coupon_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Reservations whose order never got attached (the request died between reserving and placing).
  WITH stale AS (
    DELETE FROM coupon_redemptions
     WHERE coupon_id = p_coupon_id
       AND order_id IS NULL
       AND redeemed_at < now() - interval '10 minutes'
    RETURNING 1
  )
  SELECT count(*) INTO v_stale FROM stale;
  IF v_stale > 0 THEN
    v_usage_count := GREATEST(COALESCE(v_usage_count, 0) - v_stale, 0);
    UPDATE coupons SET usage_count = v_usage_count WHERE id = p_coupon_id;
  END IF;

  IF v_usage_limit IS NOT NULL AND COALESCE(v_usage_count, 0) >= v_usage_limit THEN
    RETURN NULL; -- global limit reached
  END IF;

  IF v_per_user_limit IS NOT NULL THEN
    SELECT count(*) INTO v_redeemed_by_user
      FROM coupon_redemptions
     WHERE coupon_id = p_coupon_id AND customer_id = p_customer_id;
    IF v_redeemed_by_user >= v_per_user_limit THEN
      RETURN NULL; -- this customer's limit reached
    END IF;
  END IF;

  INSERT INTO coupon_redemptions (coupon_id, customer_id, order_id, discount_amount)
  VALUES (p_coupon_id, p_customer_id, p_order_id, COALESCE(p_discount_amount, 0))
  RETURNING id INTO v_id;

  UPDATE coupons SET usage_count = COALESCE(v_usage_count, 0) + 1 WHERE id = p_coupon_id;

  RETURN v_id;
END;
$$;

-- The placed order for a reservation (only one still without an order).
CREATE OR REPLACE FUNCTION public.attach_coupon_redemption(p_redemption_id uuid, p_order_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH u AS (
    UPDATE coupon_redemptions SET order_id = p_order_id
     WHERE id = p_redemption_id AND order_id IS NULL
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM u);
$$;

-- Gives back a reservation whose order was never placed.
CREATE OR REPLACE FUNCTION public.release_coupon_redemption(p_redemption_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_coupon_id uuid;
BEGIN
  DELETE FROM coupon_redemptions
   WHERE id = p_redemption_id AND order_id IS NULL
  RETURNING coupon_id INTO v_coupon_id;
  IF v_coupon_id IS NULL THEN
    RETURN FALSE;
  END IF;
  UPDATE coupons SET usage_count = GREATEST(usage_count - 1, 0) WHERE id = v_coupon_id;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.record_coupon_redemption_if_available(uuid, uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attach_coupon_redemption(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_coupon_redemption(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_coupon_redemption_if_available(uuid, uuid, uuid, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.attach_coupon_redemption(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_coupon_redemption(uuid) TO service_role;
