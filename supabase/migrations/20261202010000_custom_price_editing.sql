-- =============================================================================
-- Shops may change the price of their own custom items (2026-12-02).
--
-- Prices live on master_products and are shared by every shop that sells the
-- item. Until now only an admin could change them. This adds a per-store
-- switch, off by default, that an admin turns on for chosen shops. A shop with
-- the switch on may change the MRP and selling price of an item only when:
--   * the item came from that shop's own approved "add custom product"
--     submission (product_submissions),
--   * the shop still sells it and the item is active,
--   * no other shop sells it (the price is shared, so one shop must not move
--     another shop's price),
--   * it is not a loose item (those follow the daily loose price sheet) and
--     not an internal fees-waived test item.
-- Every change is written to custom_price_changes.
--
-- All access goes through the Express backend (service_role), like
-- product_submissions.
-- =============================================================================

ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS can_edit_custom_prices boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.stores.can_edit_custom_prices IS
  'Set by an admin: this shop may change the price of its own custom items (set_custom_product_price).';

CREATE TABLE IF NOT EXISTS public.custom_price_changes (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  master_product_id     uuid NOT NULL REFERENCES public.master_products(id) ON DELETE CASCADE,
  product_name          text NOT NULL,
  changed_by            uuid,
  old_base_price        numeric NOT NULL,
  old_discounted_price  numeric NOT NULL,
  new_base_price        numeric NOT NULL,
  new_discounted_price  numeric NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_custom_price_changes_store
  ON public.custom_price_changes (store_id, created_at DESC);

ALTER TABLE public.custom_price_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.custom_price_changes FROM anon, authenticated;
GRANT SELECT, INSERT ON public.custom_price_changes TO service_role;

-- One call does every check and the write under a lock on the catalog row, so
-- two saves at once cannot interleave and a check cannot go stale before the
-- write. Each refusal raises its own code for the backend to turn into a
-- message.
CREATE OR REPLACE FUNCTION public.set_custom_product_price(
  p_store_id          uuid,
  p_master_product_id uuid,
  p_base_price        numeric,
  p_discounted_price  numeric,
  p_changed_by        uuid
)
RETURNS TABLE (out_base_price numeric, out_discounted_price numeric, out_changed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_base   numeric := round(p_base_price, 2);
  v_sell   numeric := round(p_discounted_price, 2);
  v_item   public.master_products%ROWTYPE;
BEGIN
  IF v_base IS NULL OR v_sell IS NULL OR v_sell <= 0 OR v_sell > v_base OR v_base > 100000 THEN
    RAISE EXCEPTION 'INVALID_PRICE';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.stores s
    WHERE s.id = p_store_id AND s.can_edit_custom_prices AND s.is_approved AND s.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'PRICE_EDIT_NOT_ALLOWED';
  END IF;

  SELECT * INTO v_item FROM public.master_products WHERE id = p_master_product_id FOR UPDATE;
  IF NOT FOUND OR v_item.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'ITEM_NOT_FOUND';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.product_submissions ps
    WHERE ps.store_id = p_store_id AND ps.master_product_id = p_master_product_id AND ps.status = 'approved'
  ) THEN
    RAISE EXCEPTION 'NOT_CUSTOM_ITEM';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.store_id = p_store_id AND p.master_product_id = p_master_product_id AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'ITEM_NOT_FOUND';
  END IF;

  IF v_item.is_loose IS TRUE OR v_item.fees_waived IS TRUE THEN
    RAISE EXCEPTION 'PRICE_LOCKED';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.products p
    JOIN public.stores s ON s.id = p.store_id AND s.deleted_at IS NULL
    WHERE p.master_product_id = p_master_product_id AND p.store_id <> p_store_id AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'SHARED_ITEM';
  END IF;

  IF v_item.base_price = v_base AND v_item.discounted_price = v_sell THEN
    RETURN QUERY SELECT v_base, v_sell, false;
    RETURN;
  END IF;

  UPDATE public.master_products
  SET base_price = v_base, discounted_price = v_sell, updated_at = now()
  WHERE id = p_master_product_id;

  INSERT INTO public.custom_price_changes (
    store_id, master_product_id, product_name, changed_by,
    old_base_price, old_discounted_price, new_base_price, new_discounted_price
  ) VALUES (
    p_store_id, p_master_product_id, v_item.name, p_changed_by,
    v_item.base_price, v_item.discounted_price, v_base, v_sell
  );

  RETURN QUERY SELECT v_base, v_sell, true;
END;
$$;

REVOKE ALL ON FUNCTION public.set_custom_product_price(uuid, uuid, numeric, numeric, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_custom_product_price(uuid, uuid, numeric, numeric, uuid) TO service_role;
