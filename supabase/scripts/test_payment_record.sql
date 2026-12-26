-- Checks for migration 20261226000000 (B56). Run by test_payment_record.sh on a
-- throwaway local database; never run it against a real one.
\set ON_ERROR_STOP on
\set QUIET on
SET client_min_messages = warning;

CREATE TYPE public.payment_status AS ENUM ('pending','authorized','paid','failed','completed','cancelled','refunded','partially_refunded');
CREATE TYPE public.payment_method AS ENUM ('cod','razorpay','wallet','upi');
CREATE TYPE public.order_status AS ENUM ('pending_at_store','store_accepted','in_transit','order_delivered','order_cancelled');
CREATE TABLE public.customer_orders (
  id int PRIMARY KEY, status public.order_status DEFAULT 'pending_at_store',
  payment_status public.payment_status DEFAULT 'pending', payment_method public.payment_method,
  subtotal_amount numeric, delivery_fee numeric, discount_amount numeric, total_amount numeric,
  delivered_at timestamptz, updated_at timestamptz DEFAULT now(), notes text);
CREATE TABLE public.customer_payments (
  customer_order_id int UNIQUE NOT NULL REFERENCES public.customer_orders(id),
  status public.payment_status NOT NULL DEFAULT 'pending', payment_method public.payment_method,
  items_total numeric NOT NULL, delivery_fee numeric NOT NULL DEFAULT 0, discount_amount numeric DEFAULT 0,
  total_amount numeric NOT NULL, paid_at timestamptz, updated_at timestamptz DEFAULT now());
CREATE TABLE public.wallet_transactions (
  reference_type text, reference_id int, reason text, created_at timestamptz);
CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER update_customer_orders_updated_at BEFORE UPDATE ON public.customer_orders
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_customer_payments_updated_at BEFORE UPDATE ON public.customer_payments
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE FUNCTION public.set_delivered_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.status = 'order_delivered' THEN NEW.delivered_at := COALESCE(NEW.delivered_at, '2026-12-26 10:00+00'); END IF; RETURN NEW; END $$;
CREATE TRIGGER trg_customer_orders_set_delivered_at BEFORE UPDATE OF status ON public.customer_orders
  FOR EACH ROW EXECUTE FUNCTION public.set_delivered_at();
\ir ../migrations/20261115030000_settle_cod_payment_status.sql

-- Rows as they were in production before the fix.
INSERT INTO public.customer_orders (id, status, payment_status, payment_method, subtotal_amount, delivery_fee, discount_amount, total_amount, delivered_at, updated_at) VALUES
  (1, 'order_delivered', 'paid',      'wallet',   5,   0, 0, 20,    '2026-12-19 10:00+00', '2026-12-19 10:00+00'),
  (2, 'order_delivered', 'paid',      'cod',      177, 0, 0, 191.9, '2026-12-24 12:00+00', '2026-12-24 12:00+00'),
  (3, 'order_cancelled', 'cancelled', 'cod',      0,   0, 0, 15,    NULL, '2026-12-24 12:00+00'),
  (4, 'order_cancelled', 'cancelled', 'razorpay', 199, 0, 0, 199,   NULL, '2026-10-03 12:00+00'),
  (5, 'order_cancelled', 'refunded',  'wallet',   70,  0, 0, 85,    NULL, '2026-11-25 12:00+00');
INSERT INTO public.customer_payments (customer_order_id, status, payment_method, items_total, total_amount, paid_at, updated_at) VALUES
  (1, 'pending',   'razorpay', 5,    20,   NULL, '2026-12-19 09:00+00'),
  (2, 'paid',      'cod',      2681, 2696, '2026-12-24 12:00+00', '2026-12-24 12:00+00'),
  (3, 'cancelled', 'cod',      414,  429,  NULL, '2026-12-24 12:00+00'),
  (4, 'paid',      'razorpay', 199,  199,  '2026-10-03 11:00+00', '2026-10-03 11:00+00'),
  (5, 'pending',   'razorpay', 70,   85,   NULL, '2026-11-25 12:00+00');
INSERT INTO public.wallet_transactions VALUES
  ('order', 1, 'order_payment', '2026-12-19 09:05+00'), ('order', 5, 'order_payment', '2026-11-25 11:00+00'),
  ('order', 5, 'refund', '2026-11-25 11:30+00');

\if :with_fix
\ir ../migrations/20261226000000_payment_record_follows_order.sql
\ir ../migrations/20261226000000_payment_record_follows_order.sql
\endif

CREATE TEMP TABLE results (name text, ok boolean);
CREATE FUNCTION pg_temp.pay(int) RETURNS public.customer_payments LANGUAGE sql AS
  'SELECT * FROM public.customer_payments WHERE customer_order_id = $1';

INSERT INTO results SELECT 'old wallet order: paid, at the time of the wallet debit',
  p.status = 'paid' AND p.payment_method = 'wallet' AND p.paid_at = '2026-12-19 09:05+00' FROM pg_temp.pay(1) p;
INSERT INTO results SELECT 'old rows keep their updated_at', p.updated_at = '2026-12-19 09:00+00' FROM pg_temp.pay(1) p;
INSERT INTO results SELECT 'old cash order: the amount that was collected', p.total_amount = 191.9 AND p.items_total = 177 FROM pg_temp.pay(2) p;
INSERT INTO results SELECT 'old cancelled order: keeps the real total, not the 15 left by B51', p.total_amount = 429 FROM pg_temp.pay(3) p;
INSERT INTO results SELECT 'old payment on a cancelled order stays paid', p.status = 'paid' FROM pg_temp.pay(4) p;
INSERT INTO results SELECT 'old refunded wallet order: refunded, with its payment time',
  p.status = 'refunded' AND p.paid_at = '2026-11-25 11:00+00' FROM pg_temp.pay(5) p;

INSERT INTO public.customer_orders (id, payment_method, subtotal_amount, delivery_fee, discount_amount, total_amount)
  SELECT g, CASE WHEN g IN (11, 12) THEN 'cod' ELSE 'razorpay' END::public.payment_method, 100, 0, 0, 115 FROM generate_series(10, 16) g;
INSERT INTO public.customer_payments (customer_order_id, payment_method, items_total, total_amount)
  SELECT id, payment_method, 100, 115 FROM public.customer_orders WHERE id BETWEEN 10 AND 16;

UPDATE public.customer_orders SET payment_status = 'paid', payment_method = 'wallet' WHERE id = 10;
INSERT INTO results SELECT 'wallet payment is recorded with its time',
  p.status = 'paid' AND p.payment_method = 'wallet' AND p.paid_at IS NOT NULL FROM pg_temp.pay(10) p;

UPDATE public.customer_orders SET subtotal_amount = 60, total_amount = 75 WHERE id = 11;
INSERT INTO results SELECT 'dropped items lower the amounts', p.total_amount = 75 AND p.items_total = 60 AND p.status = 'pending' FROM pg_temp.pay(11) p;
UPDATE public.customer_orders SET status = 'order_delivered' WHERE id = 11;
INSERT INTO results SELECT 'cash order delivered: paid at delivery time',
  p.status = 'paid' AND p.paid_at = '2026-12-26 10:00+00' FROM pg_temp.pay(11) p;
UPDATE public.customer_orders SET status = 'order_cancelled' WHERE id = 12;
INSERT INTO results SELECT 'cash order cancelled', p.status = 'cancelled' AND p.paid_at IS NULL FROM pg_temp.pay(12) p;

UPDATE public.customer_orders SET payment_status = 'paid' WHERE id = 13;
UPDATE public.customer_payments SET paid_at = '2026-12-26 08:00+00' WHERE customer_order_id = 13;
UPDATE public.customer_orders SET payment_status = 'partially_refunded', total_amount = 90 WHERE id = 13;
INSERT INTO results SELECT 'partial refund keeps the payment time',
  p.status = 'partially_refunded' AND p.paid_at = '2026-12-26 08:00+00' AND p.total_amount = 90 FROM pg_temp.pay(13) p;

UPDATE public.customer_orders SET payment_status = 'paid' WHERE id = 14;
UPDATE public.customer_orders SET payment_status = 'cancelled', status = 'order_cancelled' WHERE id = 14;
INSERT INTO results SELECT 'money received is never recorded as cancelled', p.status = 'paid' FROM pg_temp.pay(14) p;

UPDATE public.customer_orders SET payment_status = 'failed' WHERE id = 15;
INSERT INTO results SELECT 'failed payment', p.status = 'failed' AND p.paid_at IS NULL FROM pg_temp.pay(15) p;

ALTER TABLE public.customer_payments ADD CONSTRAINT broken CHECK (total_amount < 1000) NOT VALID;
SET client_min_messages = error;
UPDATE public.customer_orders SET total_amount = 5000 WHERE id = 16;
INSERT INTO results SELECT 'a failing copy never blocks the order', o.total_amount = 5000 FROM public.customer_orders o WHERE id = 16;

\pset format unaligned
\pset tuples_only on
SELECT CASE WHEN ok THEN 'ok      ' ELSE 'NOT OK  ' END || name FROM results;
SELECT count(*) FILTER (WHERE ok) || ' of ' || count(*) || ' passed' FROM results;
SELECT count(*) FILTER (WHERE ok IS NOT TRUE) = 0 AS passed FROM results \gset
\if :passed
\else
DO $$ BEGIN RAISE EXCEPTION 'payment record checks failed'; END $$;
\endif
