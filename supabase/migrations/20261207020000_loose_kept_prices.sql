-- Loose prices an admin keeps until they clear them (2026-12-07).
--
-- Until now a price set by an admin applied to one day only. At midnight it
-- lapsed and the shops' older prices (each shop's latest within stale_days)
-- decided again, so a manual correction undid itself the next day. Meanwhile
-- the range shops could enter for the next day was drawn around the admin's
-- price, so the two rules pulled against each other.
--
-- A kept price holds from a date until an admin clears it. The order for what
-- a region sells an item at on a day is now:
--   1. the admin's price for that day only (loose_region_prices.admin_price),
--   2. the admin's kept price in force on that day (this table),
--   3. the price worked out from the shops (loose_region_prices.computed_price),
--   4. none: the caller uses the catalogue price.
-- Never above the MRP, as before. Shops still save their prices every day; they
-- decide again from the day a kept price is cleared.
--
-- Rows are dated and add-only in spirit, like price_region_pincodes: the row
-- with the latest valid_from on or before a day decides; price NULL = no kept
-- price from that date. Past days therefore keep the price they really had.
--
-- Only loose_region_price() changes. Every reader of a region's price in the
-- database (loose_prices_near, loose_shop_sheet, loose_price_bounds) calls it.
-- Safe to run more than once. Run after 20261207010000_clusters.sql.

CREATE TABLE IF NOT EXISTS public.loose_region_price_holds (
  region_id         uuid NOT NULL REFERENCES public.price_regions(id) ON DELETE CASCADE,
  master_product_id uuid NOT NULL REFERENCES public.master_products(id) ON DELETE CASCADE,
  valid_from        date NOT NULL,
  price             numeric(10,2) CHECK (price IS NULL OR price > 0),
  set_by            uuid,
  set_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (region_id, master_product_id, valid_from)
);
CREATE INDEX IF NOT EXISTS loose_region_price_holds_from_idx ON public.loose_region_price_holds (valid_from);

COMMENT ON TABLE public.loose_region_price_holds IS
  'Loose prices an admin keeps until cleared. The row with the latest valid_from on or before a day decides; price NULL = no kept price from that date.';

ALTER TABLE public.loose_region_price_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.loose_region_price_holds FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.loose_region_price_holds TO service_role;

-- The price a region sells an item at on a day: admin's for that day, else
-- admin's kept price, else the computed one, never above the MRP; NULL when
-- none exists (caller uses the catalogue price).
CREATE OR REPLACE FUNCTION public.loose_region_price(p_region uuid, p_master uuid, p_date date)
RETURNS numeric LANGUAGE sql STABLE AS $$
  -- (LEAST ignores NULLs, so the NULL case must come first or an item with no
  -- price would come back at its MRP.)
  SELECT CASE WHEN x.raw IS NULL THEN NULL
              WHEN m.base_price > 0 THEN LEAST(x.raw, m.base_price)
              ELSE x.raw END
  FROM public.master_products m
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      (SELECT rp.admin_price FROM public.loose_region_prices rp
        WHERE rp.region_id = p_region AND rp.master_product_id = p_master AND rp.price_date = p_date),
      (SELECT h.price FROM public.loose_region_price_holds h
        WHERE h.region_id = p_region AND h.master_product_id = p_master AND h.valid_from <= p_date
        ORDER BY h.valid_from DESC LIMIT 1),
      (SELECT rp.computed_price FROM public.loose_region_prices rp
        WHERE rp.region_id = p_region AND rp.master_product_id = p_master AND rp.price_date = p_date)
    ) AS raw
  ) x
  WHERE m.id = p_master;
$$;

REVOKE ALL ON FUNCTION public.loose_region_price(uuid, uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.loose_region_price(uuid, uuid, date) TO service_role;
