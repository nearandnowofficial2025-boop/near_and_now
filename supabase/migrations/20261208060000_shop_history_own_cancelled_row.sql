-- B25 (docs/bug-register-2026-12.md): the shopkeeper app's order history and
-- Payments screen ("Value of your delivered orders") read this function. It
-- labelled each row from the customer's order first, so a shop that declined
-- or timed out (its store_orders row closed as 'order_cancelled') saw the order
-- as "delivered" once another shop delivered it, and, its own subtotal being 0
-- by then, valued it at the whole order's total. Display only: store payouts
-- are worked out on the backend. No shop row was affected on 8 Dec 2026.
--
-- Same function as in production on 8 Dec 2026 with two changes: the shop's
-- own cancelled row reads 'cancelled', and such a row on an order that went
-- ahead is valued at 0. Signature and privileges are unchanged.

CREATE OR REPLACE FUNCTION public.get_orders_for_store(p_store_id uuid, p_limit integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  result jsonb;
BEGIN
  IF p_store_id IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  IF NOT public.shopkeeper_owns_store(p_store_id) THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Cast status to text so we never pass '' to enum order_status (avoids "invalid input value for enum order_status: """
  WITH base AS (
    SELECT
      so.id,
      so.store_id,
      so.customer_order_id,
      so.subtotal_amount,
      so.delivery_fee,
      so.created_at,
      so.status::text AS so_status,
      co.order_code,
      co.status::text AS co_status,
      co.placed_at,
      co.total_amount AS co_total_amount,
      co.delivered_at AS co_delivered_at,
      co.cancelled_at AS co_cancelled_at,
      (coalesce(so.subtotal_amount, 0) + coalesce(so.delivery_fee, 0)) AS store_total,
      (SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'id', oi.id,
          'product_name', coalesce(oi.product_name, 'Item'),
          'quantity', coalesce(oi.quantity, 0),
          'unit', coalesce(oi.unit, 'pcs'),
          'image_url', oi.image_url,
          'price', oi.unit_price
        )
      ), '[]'::jsonb) FROM order_items oi WHERE oi.store_order_id = so.id) AS order_items
    FROM store_orders so
    LEFT JOIN customer_orders co ON co.id = so.customer_order_id
    WHERE so.store_id = p_store_id
  ),
  with_status AS (
    SELECT
      b.*,
      CASE
        -- B25: this shop's own row decides first. A shop that declined or timed out (its row closed as
        -- order_cancelled) was shown "delivered" once another shop delivered the order.
        WHEN lower(coalesce(b.so_status, '')) = 'order_cancelled' THEN 'cancelled'
        WHEN b.co_delivered_at IS NOT NULL THEN 'delivered'
        WHEN b.co_cancelled_at IS NOT NULL THEN 'cancelled'
        WHEN lower(replace(coalesce(b.co_status, ''), '-', '_')) IN ('order_delivered', 'delivered', 'completed', 'cancelled', 'canceled', 'rejected') THEN
          CASE lower(replace(b.co_status, '-', '_'))
            WHEN 'order_delivered' THEN 'delivered' WHEN 'delivered' THEN 'delivered' WHEN 'completed' THEN 'delivered'
            WHEN 'cancelled' THEN 'cancelled' WHEN 'canceled' THEN 'cancelled' WHEN 'rejected' THEN 'rejected'
            ELSE coalesce(b.so_status, 'pending_store')
          END
        WHEN b.so_status IS NOT NULL AND lower(replace(b.so_status, '-', '_')) = 'pending_at_store' THEN 'pending_store'
        ELSE coalesce(b.so_status, 'pending_store')
      END AS resolved_status
    FROM base b
  )
  SELECT COALESCE(jsonb_agg(obj), '[]'::jsonb)
  INTO result
  FROM (
    SELECT jsonb_build_object(
      'id', id,
      'store_id', store_id,
      'customer_order_id', customer_order_id,
      'order_code', coalesce(order_code, 'ORD-' || left(id::text, 8)),
      'status', resolved_status,
      'total_amount', CASE
        WHEN store_total > 0 THEN store_total
        -- B25: a shop that dropped out of an order that went ahead supplied nothing; never the whole order's total.
        WHEN so_status = 'order_cancelled' AND co_status IS DISTINCT FROM 'order_cancelled' THEN 0
        ELSE coalesce(co_total_amount, 0)
      END,
      'created_at', coalesce(created_at::text, placed_at::text, (now() AT TIME ZONE 'utc')::text),
      'order_items', order_items
    ) AS obj
    FROM with_status
    ORDER BY created_at DESC NULLS LAST
    LIMIT p_limit
  ) AS ordered;

  RETURN result;
END;
$function$;
