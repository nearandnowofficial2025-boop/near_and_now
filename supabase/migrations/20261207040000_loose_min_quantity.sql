-- B4 (docs/bug-register-2026-12.md): loose items approved from shop
-- submissions kept min_quantity = 1 (the shopkeeper app sends 1 for a blank
-- field). The customer app sells loose items from one 50 g step and never
-- reads min_quantity, so checkout refused every amount under 1 kg
-- ("Quantity for "My Phone" must be between 1 and 100").
--
-- The backend now stores 0.05 for every loose submission
-- (productSubmissions.controller.ts). This moves the rows already written:
-- loose catalogue items and loose submissions (pending ones are approved
-- later with their stored minimum) with a minimum above one 50 g step.

UPDATE public.master_products
   SET min_quantity = 0.05, updated_at = now()
 WHERE is_loose IS TRUE
   AND min_quantity > 0.05;

UPDATE public.product_submissions
   SET min_quantity = 0.05
 WHERE is_loose IS TRUE
   AND min_quantity > 0.05;
