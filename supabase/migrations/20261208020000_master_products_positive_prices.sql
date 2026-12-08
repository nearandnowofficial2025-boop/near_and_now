-- B22 (docs/bug-register-2026-12.md): nothing in the database stopped a
-- catalogue price of 0 or below (only "selling <= MRP" was checked), and the
-- admin panel writes prices straight to this table. Checkout turned a
-- non-positive price into Rs 0 (catalogPrice.ts), so such an item would have
-- been sold free. No row had one on 8 Dec 2026 (0 of 41,392). The backend
-- now also refuses a Rs 0 line at checkout.

ALTER TABLE public.master_products
  ADD CONSTRAINT master_products_prices_positive
  CHECK (discounted_price > 0 AND base_price > 0);
