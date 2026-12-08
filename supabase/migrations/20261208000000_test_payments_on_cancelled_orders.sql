-- B15 (docs/bug-register-2026-12.md): three cancelled orders still read
-- payment_status = 'paid' with nothing refunded, so they looked like money
-- owed to customers (and the admin Refund action was offered for them).
-- All three were Razorpay payments made while production ran on test keys
-- (the live switch was 23 Nov 2026): 3 Oct (Rs 199), 4 Oct (Rs 504) and
-- 19 Nov (Rs 22). The live account confirms it: a refund attempt for the
-- 19 Nov payment on 8 Dec got "The id provided does not exist". No real
-- money was taken, so they get the status every other unpaid cancelled
-- order has ('cancelled'), with a history note saying why.

UPDATE public.customer_orders
   SET payment_status = 'cancelled', updated_at = now()
 WHERE id IN (
         '057377f5-f21a-49d0-9bda-991815d02491',
         '0f6151a8-dc5e-496c-9ce5-63a12b449873',
         '943f2a46-d607-43d4-b34b-2e78d3f67e09'
       )
   AND status = 'order_cancelled'
   AND payment_status = 'paid'
   AND COALESCE(refunded_amount, 0) = 0;

INSERT INTO public.order_status_history (customer_order_id, status, notes)
SELECT o.id, 'order_cancelled',
       'Payment status corrected: Razorpay test-mode payment (before the 23 Nov 2026 live switch), no real money taken, nothing to refund (B15)'
  FROM public.customer_orders o
 WHERE o.id IN (
         '057377f5-f21a-49d0-9bda-991815d02491',
         '0f6151a8-dc5e-496c-9ce5-63a12b449873',
         '943f2a46-d607-43d4-b34b-2e78d3f67e09'
       )
   AND o.payment_status = 'cancelled'
   AND NOT EXISTS (
         SELECT 1 FROM public.order_status_history h
          WHERE h.customer_order_id = o.id AND h.notes LIKE 'Payment status corrected:%(B15)'
       );
