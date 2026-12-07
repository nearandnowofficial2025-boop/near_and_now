-- B9 + O2 (docs/bug-register-2026-12.md).
--
-- B9: "Allow read for tracking" let anyone holding the public anon key (it ships
-- inside the apps) read every order's status history: order ids, statuses,
-- notes with refund amounts, who updated it. It existed only so the customer
-- app's tracking screen could hear order_status_history INSERTs over realtime;
-- that screen also polls the order every 5-10 s, so without the policy status
-- changes still arrive, a few seconds later. The backend reads this table with
-- the service role, which RLS does not limit.
DROP POLICY IF EXISTS "Allow read for tracking" ON public.order_status_history;

-- O2: Realtime reads the WAL for every table in the publication (about 41% of
-- all database time). These tables have no realtime subscriber that can
-- receive rows:
--   master_products, order_store_allocations, admin_notifications - no app subscribes;
--   driver_locations - service-role-only RLS; the customer app's anon channel
--     never received a row and is removed (B2); busiest table (every rider ping);
--   customer_orders - no app subscribes; RLS would block the apps' keys;
--   order_status_history - its only reader's policy is dropped above.
-- Kept: delivery_partner_verification_documents, driver_order_offers, products,
-- store_orders, store_verification_documents, stores (each has a subscriber).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'master_products', 'order_store_allocations', 'admin_notifications',
    'driver_locations', 'customer_orders', 'order_status_history'
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
