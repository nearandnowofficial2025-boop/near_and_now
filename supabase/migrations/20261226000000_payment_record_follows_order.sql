-- customer_payments follows its order (B56).
--
-- customer_payments is one row per order, written at checkout and by the
-- Razorpay flow. Nothing updated it when a wallet payment settled an order
-- (pay_order_with_wallet writes customer_orders only) or when items were
-- dropped or added afterwards, so on 2026-12-25 a wallet order that was paid
-- and delivered still read 'pending', and NN20261224-0012 read 2,696 paid
-- where 191.90 was collected. No screen shows these amounts, but they are the
-- payment record. The missing paid_at also mattered: the shop's answer window
-- and the customer's "add items" window start at it.
--
-- Now a trigger copies status, method and amounts from the order whenever one
-- of them changes. It replaces mirror_cod_payment_status (20261115030000),
-- which did this for the status of cash orders only.
--
-- A payment recorded as received is never turned back into pending, failed or
-- cancelled: that money still has to be refunded, which has its own statuses.
-- The copy must never stop an order from being updated, so an error in it is a
-- warning.

BEGIN;

CREATE OR REPLACE FUNCTION public.mirror_order_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.customer_payments cp
     SET status = CASE
           WHEN cp.status IN ('paid', 'completed', 'partially_refunded', 'refunded')
            AND NEW.payment_status IN ('pending', 'authorized', 'failed', 'cancelled') THEN cp.status
           ELSE COALESCE(NEW.payment_status, cp.status) END,
         paid_at = CASE
           WHEN NEW.payment_status IN ('paid', 'completed')
             THEN COALESCE(cp.paid_at, CASE WHEN NEW.payment_method = 'cod' THEN NEW.delivered_at END, now())
           ELSE cp.paid_at END,
         payment_method = COALESCE(NEW.payment_method, cp.payment_method),
         items_total = COALESCE(NEW.subtotal_amount, cp.items_total),
         delivery_fee = COALESCE(NEW.delivery_fee, cp.delivery_fee),
         discount_amount = COALESCE(NEW.discount_amount, cp.discount_amount),
         total_amount = COALESCE(NEW.total_amount, cp.total_amount)
   WHERE cp.customer_order_id = NEW.id;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'mirror_order_payment: order % not copied to customer_payments: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_orders_mirror_cod_payment ON public.customer_orders;
DROP TRIGGER IF EXISTS trg_customer_orders_mirror_payment ON public.customer_orders;
-- No column list: settle_cod_payment_status changes payment_status from inside
-- another trigger, which a column list would not see.
CREATE TRIGGER trg_customer_orders_mirror_payment
  AFTER UPDATE ON public.customer_orders
  FOR EACH ROW
  WHEN (OLD.payment_status IS DISTINCT FROM NEW.payment_status
     OR OLD.payment_method IS DISTINCT FROM NEW.payment_method
     OR OLD.subtotal_amount IS DISTINCT FROM NEW.subtotal_amount
     OR OLD.delivery_fee IS DISTINCT FROM NEW.delivery_fee
     OR OLD.discount_amount IS DISTINCT FROM NEW.discount_amount
     OR OLD.total_amount IS DISTINCT FROM NEW.total_amount)
  EXECUTE FUNCTION public.mirror_order_payment();
DROP FUNCTION IF EXISTS public.mirror_cod_payment_status();

-- Existing rows, updated_at untouched.
ALTER TABLE public.customer_payments DISABLE TRIGGER update_customer_payments_updated_at;

-- Amounts. Cancelled orders are left out: until 2026-12-25 cancelling took
-- every item off the bill (B51), so for those the payment row still holds the
-- real total and the order does not.
UPDATE public.customer_payments cp
   SET items_total = COALESCE(co.subtotal_amount, cp.items_total),
       delivery_fee = COALESCE(co.delivery_fee, cp.delivery_fee),
       discount_amount = COALESCE(co.discount_amount, cp.discount_amount),
       total_amount = co.total_amount
  FROM public.customer_orders co
 WHERE co.id = cp.customer_order_id
   AND co.status <> 'order_cancelled'
   AND co.total_amount IS DISTINCT FROM cp.total_amount;

-- Statuses, with the same rule as the trigger. A wallet payment's time is its
-- wallet debit.
UPDATE public.customer_payments cp
   SET status = co.payment_status,
       payment_method = COALESCE(co.payment_method, cp.payment_method),
       paid_at = CASE WHEN co.payment_status IN ('paid', 'completed', 'partially_refunded', 'refunded')
                      THEN COALESCE(cp.paid_at,
                                    (SELECT min(w.created_at) FROM public.wallet_transactions w
                                      WHERE w.reference_type = 'order' AND w.reference_id = co.id
                                        AND w.reason = 'order_payment'),
                                    co.delivered_at, co.updated_at)
                      ELSE cp.paid_at END
  FROM public.customer_orders co
 WHERE co.id = cp.customer_order_id
   AND co.payment_status IS DISTINCT FROM cp.status
   AND NOT (cp.status IN ('paid', 'completed', 'partially_refunded', 'refunded')
            AND co.payment_status IN ('pending', 'authorized', 'failed', 'cancelled'));

ALTER TABLE public.customer_payments ENABLE TRIGGER update_customer_payments_updated_at;

COMMIT;
