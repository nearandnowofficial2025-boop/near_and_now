-- =============================================================================
-- Cluster: price regions drawn on a map (2026-12-07).
--
-- Until now a shop's price region came only from its pincode
-- (price_region_pincodes). The admin Cluster page lets a region have a boundary
-- drawn on the map, a colour, a nickname, tags and notes. From now on:
--
--   * A region with a boundary takes every shop whose location is inside it.
--     Where boundaries overlap, the smaller region wins.
--   * A shop inside no boundary keeps the region of its pincode, as before.
--
-- Which boundary a shop is inside is worked out by the backend (it has the
-- geometry code) and saved in price_region_stores with the date it applies
-- from. Like pincode changes, a change always applies from the next midnight
-- in India, so prices never jump in the middle of a day. The database only
-- reads that table: loose_region_of_store() returns a shop's region on a day,
-- and the four functions that used the pincode lookup now call it instead.
--
-- Nothing changes for any shop until a boundary is saved: with
-- price_region_stores empty, loose_region_of_store() gives exactly what
-- loose_region_of_pincode() gave.
--
-- APPLY THIS BEFORE DEPLOYING the backend that serves /api/admin/clusters.
-- =============================================================================

-- ── What the Cluster page stores on a region ─────────────────────────────────
ALTER TABLE public.price_regions
  ADD COLUMN IF NOT EXISTS nickname            text,
  ADD COLUMN IF NOT EXISTS color               text,
  ADD COLUMN IF NOT EXISTS tags                text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS notes               text,
  ADD COLUMN IF NOT EXISTS boundary            jsonb,
  ADD COLUMN IF NOT EXISTS boundary_source     text,
  ADD COLUMN IF NOT EXISTS boundary_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS boundary_updated_by uuid,
  ADD COLUMN IF NOT EXISTS archived_at         timestamptz,
  ADD COLUMN IF NOT EXISTS archived_by         uuid;

ALTER TABLE public.price_regions DROP CONSTRAINT IF EXISTS price_regions_nickname_len;
ALTER TABLE public.price_regions ADD CONSTRAINT price_regions_nickname_len
  CHECK (nickname IS NULL OR length(btrim(nickname)) BETWEEN 1 AND 40);
ALTER TABLE public.price_regions DROP CONSTRAINT IF EXISTS price_regions_color_format;
ALTER TABLE public.price_regions ADD CONSTRAINT price_regions_color_format
  CHECK (color IS NULL OR color ~ '^#[0-9a-f]{6}$');
ALTER TABLE public.price_regions DROP CONSTRAINT IF EXISTS price_regions_tags_count;
ALTER TABLE public.price_regions ADD CONSTRAINT price_regions_tags_count
  CHECK (cardinality(tags) <= 12);
ALTER TABLE public.price_regions DROP CONSTRAINT IF EXISTS price_regions_notes_len;
ALTER TABLE public.price_regions ADD CONSTRAINT price_regions_notes_len
  CHECK (notes IS NULL OR length(notes) <= 1000);
ALTER TABLE public.price_regions DROP CONSTRAINT IF EXISTS price_regions_boundary_shape;
ALTER TABLE public.price_regions ADD CONSTRAINT price_regions_boundary_shape
  CHECK (boundary IS NULL OR (boundary ->> 'type' IN ('Polygon', 'MultiPolygon') AND jsonb_typeof(boundary -> 'coordinates') = 'array'));
ALTER TABLE public.price_regions DROP CONSTRAINT IF EXISTS price_regions_boundary_source_values;
ALTER TABLE public.price_regions ADD CONSTRAINT price_regions_boundary_source_values
  CHECK (boundary_source IS NULL OR boundary_source IN ('pincode', 'manual'));

COMMENT ON COLUMN public.price_regions.nickname IS 'Short name the team uses for the region (map labels).';
COMMENT ON COLUMN public.price_regions.color IS 'Map colour, #rrggbb in lower case.';
COMMENT ON COLUMN public.price_regions.boundary IS
  'GeoJSON Polygon or MultiPolygon ([lng, lat]). NULL = the region has no boundary of its own and takes shops by pincode only.';
COMMENT ON COLUMN public.price_regions.boundary_source IS
  'pincode = the boundary is a pincode''s official outline, unchanged; manual = drawn or reshaped by an admin.';
COMMENT ON COLUMN public.price_regions.archived_at IS
  'Set when the region is archived: it takes no shops and is hidden, but its price history stays.';

-- A colour for each region that has none yet (the eight starting regions).
WITH palette(n, color) AS (
  VALUES (1, '#e6194b'), (2, '#3cb44b'), (3, '#4363d8'), (4, '#f58231'), (5, '#911eb4'), (6, '#008080'),
         (7, '#f032e6'), (8, '#9a6324'), (9, '#808000'), (10, '#000075'), (11, '#42d4f4'), (12, '#800000')
),
todo AS (
  SELECT id, ((row_number() OVER (ORDER BY name) - 1) % 12) + 1 AS n
  FROM public.price_regions WHERE color IS NULL
)
UPDATE public.price_regions r SET color = p.color
FROM todo t JOIN palette p ON p.n = t.n
WHERE r.id = t.id;

-- ── Which region a shop is in because of a boundary, from a date ─────────────
-- The row with the latest valid_from on or before a day decides. region_id
-- NULL = inside no boundary from that date: the shop's pincode decides again.
CREATE TABLE IF NOT EXISTS public.price_region_stores (
  store_id   uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  valid_from date NOT NULL,
  region_id  uuid REFERENCES public.price_regions(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  PRIMARY KEY (store_id, valid_from)
);
CREATE INDEX IF NOT EXISTS price_region_stores_region_idx ON public.price_region_stores (region_id);

ALTER TABLE public.price_region_stores ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.price_region_stores FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.price_region_stores TO service_role;

-- The region a shop is in on a day: the boundary it is inside, else its
-- pincode's region, else NULL.
CREATE OR REPLACE FUNCTION public.loose_region_of_store(p_store uuid, p_date date)
RETURNS uuid LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE(
    (SELECT a.region_id
     FROM public.price_region_stores a
     WHERE a.store_id = p_store AND a.valid_from <= p_date
     ORDER BY a.valid_from DESC
     LIMIT 1),
    (SELECT public.loose_region_of_pincode(st.pincode, p_date)
     FROM public.stores st WHERE st.id = p_store)
  );
$$;
REVOKE ALL ON FUNCTION public.loose_region_of_store(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.loose_region_of_store(uuid, date) TO service_role;

-- ── The four functions that looked a shop's region up by pincode ─────────────
-- Copied unchanged from 20261117010000 and 20261117030000 except for that one
-- lookup (and, in the daily calculation, a shop no longer needs a pincode to
-- count: being inside a boundary is enough).

CREATE OR REPLACE FUNCTION public.loose_price_bounds(p_store_id uuid, p_master uuid, p_for_date date)
RETURNS TABLE (min_price numeric, max_price numeric, base_price numeric, catalogue_price numeric, mrp numeric)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  s public.loose_price_settings%ROWTYPE;
  v_cat numeric; v_mrp numeric; v_region uuid; v_base numeric;
  v_lo numeric; v_hi numeric;
BEGIN
  SELECT * INTO s FROM public.loose_price_settings WHERE id;
  -- base_price is the MRP; discounted_price is the catalogue selling price.
  SELECT m.discounted_price, NULLIF(m.base_price, 0) INTO v_cat, v_mrp
  FROM public.master_products m WHERE m.id = p_master;
  IF v_cat IS NULL OR v_cat <= 0 THEN
    RETURN;
  END IF;
  v_region := public.loose_region_of_store(p_store_id, p_for_date - 1);
  v_base := COALESCE(public.loose_region_price(v_region, p_master, p_for_date - 1), v_cat);

  v_lo := GREATEST(v_cat * (1 - s.band_below_pct / 100), v_base * (1 - s.daily_move_pct / 100));
  v_hi := LEAST(v_cat * (1 + s.band_above_pct / 100), v_base * (1 + s.daily_move_pct / 100));
  IF v_lo > v_hi THEN
    v_lo := v_cat * (1 - s.band_below_pct / 100);
    v_hi := v_cat * (1 + s.band_above_pct / 100);
  END IF;
  IF v_mrp IS NOT NULL THEN
    v_hi := LEAST(v_hi, v_mrp);
    v_lo := LEAST(v_lo, v_hi);
  END IF;

  min_price := round(v_lo, 2); max_price := round(v_hi, 2);
  base_price := round(v_base, 2); catalogue_price := v_cat; mrp := v_mrp;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.loose_compute_region_prices(
  p_date date, p_region uuid DEFAULT NULL, p_master uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s public.loose_price_settings%ROWTYPE;
  v_rows bigint := 0; v_cleared bigint := 0; v_flags bigint := 0;
BEGIN
  SELECT * INTO s FROM public.loose_price_settings WHERE id;

  -- Flags are rebuilt for everything in scope (own statement: a delete and an
  -- insert of the same key can't share one).
  DELETE FROM public.loose_price_flags f
  WHERE f.price_date = p_date
    AND (p_region IS NULL OR f.region_id = p_region)
    AND (p_master IS NULL OR f.master_product_id = p_master);

  WITH listing AS (
    SELECT st.id AS store_id, sr.region_id, p.master_product_id
    FROM public.stores st
    CROSS JOIN LATERAL (SELECT public.loose_region_of_store(st.id, p_date) AS region_id) sr
    JOIN public.products p ON p.store_id = st.id AND p.is_active AND p.deleted_at IS NULL
    JOIN public.master_products m ON m.id = p.master_product_id AND m.is_loose AND m.is_active
    WHERE st.deleted_at IS NULL AND st.is_approved AND st.loose_price_counts
      AND sr.region_id IS NOT NULL
      AND (p_region IS NULL OR sr.region_id = p_region)
      AND (p_master IS NULL OR p.master_product_id = p_master)
  ),
  latest AS (
    SELECT DISTINCT ON (l.store_id, l.master_product_id)
           l.region_id, l.master_product_id, l.store_id, e.price_per_kg AS price
    FROM listing l
    JOIN public.loose_price_entries e
      ON e.store_id = l.store_id AND e.master_product_id = l.master_product_id
     AND e.price_date BETWEEN p_date - (s.stale_days - 1) AND p_date
    ORDER BY l.store_id, l.master_product_id, e.price_date DESC, e.id DESC
  ),
  sp AS (SELECT * FROM latest WHERE price IS NOT NULL),
  med AS (
    SELECT region_id, master_product_id,
           (percentile_cont(0.5) WITHIN GROUP (ORDER BY price))::numeric AS middle
    FROM sp GROUP BY 1, 2
  ),
  flagged AS (
    INSERT INTO public.loose_price_flags (region_id, master_product_id, price_date, store_id, price_per_kg, middle_price)
    SELECT sp.region_id, sp.master_product_id, p_date, sp.store_id, sp.price, round(med.middle, 2)
    FROM sp JOIN med USING (region_id, master_product_id)
    WHERE sp.price > med.middle * (1 + s.outlier_pct / 100)
    RETURNING 1
  ),
  result AS (
    -- Never NULL: the median itself is never above the outlier line.
    SELECT sp.region_id, sp.master_product_id,
           max(sp.price) FILTER (WHERE sp.price <= med.middle * (1 + s.outlier_pct / 100)) AS price,
           count(*) AS shops
    FROM sp JOIN med USING (region_id, master_product_id)
    GROUP BY 1, 2
  ),
  upserted AS (
    INSERT INTO public.loose_region_prices
      (region_id, master_product_id, price_date, computed_price, computed_at, shop_count)
    SELECT region_id, master_product_id, p_date, price, now(), shops FROM result
    ON CONFLICT (region_id, master_product_id, price_date) DO UPDATE
      SET computed_price = EXCLUDED.computed_price,
          computed_at    = EXCLUDED.computed_at,
          shop_count     = EXCLUDED.shop_count
    RETURNING 1
  ),
  -- Items in scope that no longer have any counted shop price lose their
  -- computed price (an admin price, if any, stays). Disjoint from `upserted`.
  cleared AS (
    UPDATE public.loose_region_prices rp
    SET computed_price = NULL, computed_at = now(), shop_count = 0
    WHERE rp.price_date = p_date
      AND (p_region IS NULL OR rp.region_id = p_region)
      AND (p_master IS NULL OR rp.master_product_id = p_master)
      AND rp.computed_price IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sp
        WHERE sp.region_id = rp.region_id AND sp.master_product_id = rp.master_product_id
      )
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM upserted), (SELECT count(*) FROM flagged), (SELECT count(*) FROM cleared)
  INTO v_rows, v_flags, v_cleared;

  RETURN jsonb_build_object('price_date', p_date, 'priced', v_rows, 'cleared', v_cleared, 'flagged', v_flags);
END;
$$;

CREATE OR REPLACE FUNCTION public.loose_prices_near(
  p_lat double precision, p_lng double precision, p_radius_km double precision DEFAULT 4
) RETURNS TABLE (master_product_id uuid, price numeric, region_id uuid, store_id uuid, price_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH d AS (SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS today),
  near AS (
    SELECT st.id, st.pincode,
           2 * 6371 * asin(sqrt(
             power(sin(radians(st.latitude::float8 - p_lat) / 2), 2) +
             cos(radians(p_lat)) * cos(radians(st.latitude::float8)) *
             power(sin(radians(st.longitude::float8 - p_lng) / 2), 2)
           )) AS km
    FROM public.stores st
    WHERE st.is_active AND st.is_approved AND st.deleted_at IS NULL
      AND st.latitude IS NOT NULL AND st.longitude IS NOT NULL
      -- bounding box first (1° latitude ≈ 111 km)
      AND st.latitude  BETWEEN p_lat - p_radius_km / 111.0 AND p_lat + p_radius_km / 111.0
      AND st.longitude BETWEEN p_lng - p_radius_km / (111.0 * GREATEST(cos(radians(p_lat)), 0.01))
                           AND p_lng + p_radius_km / (111.0 * GREATEST(cos(radians(p_lat)), 0.01))
  ),
  nearest AS (
    SELECT DISTINCT ON (p.master_product_id) p.master_product_id, n.id AS store_id, n.pincode
    FROM near n
    JOIN public.products p ON p.store_id = n.id AND p.is_active AND p.deleted_at IS NULL
    JOIN public.master_products m ON m.id = p.master_product_id AND m.is_loose AND m.is_active
    WHERE n.km <= p_radius_km
    ORDER BY p.master_product_id, n.km, n.id
  )
  SELECT x.master_product_id,
         COALESCE(public.loose_region_price(x.region_id, x.master_product_id, d.today), m.discounted_price),
         x.region_id, x.store_id, d.today
  FROM (
    SELECT nr.master_product_id, nr.store_id,
           public.loose_region_of_store(nr.store_id, (SELECT today FROM d)) AS region_id
    FROM nearest nr
  ) x
  CROSS JOIN d
  JOIN public.master_products m ON m.id = x.master_product_id;
$$;

CREATE OR REPLACE FUNCTION public.loose_shop_sheet(p_store_id uuid)
RETURNS TABLE (
  master_product_id uuid, name text, unit text, image_url text, piece_weight_g integer,
  catalogue_price numeric, mrp numeric,
  today_price numeric, tomorrow_price numeric, tomorrow_region_priced boolean,
  saved_price numeric, saved_at timestamptz, saved_source text, locked boolean,
  min_price numeric, max_price numeric
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH s AS (SELECT * FROM loose_price_settings WHERE id),
  d AS (SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS today),
  reg AS (
    SELECT loose_region_of_store(st.id, d.today)     AS r_today,
           loose_region_of_store(st.id, d.today + 1) AS r_tomorrow
    FROM stores st, d WHERE st.id = p_store_id
  ),
  sheet AS (
    SELECT sh.reopened_at FROM loose_price_sheets sh, d
    WHERE sh.store_id = p_store_id AND sh.price_date = d.today + 1
  ),
  items AS (
    SELECT DISTINCT m.id, m.name, m.unit, m.image_url, m.piece_weight_g,
           m.discounted_price AS cat, NULLIF(m.base_price, 0) AS mrp
    FROM products p
    JOIN master_products m ON m.id = p.master_product_id AND m.is_loose AND m.is_active
    WHERE p.store_id = p_store_id AND p.is_active AND p.deleted_at IS NULL
  ),
  x AS (
    SELECT i.*,
           COALESCE(loose_region_price(reg.r_today, i.id, d.today), i.cat) AS today_price,
           loose_region_price(reg.r_tomorrow, i.id, d.today + 1)           AS tomorrow_region,
           e.price_per_kg AS saved_price, e.created_at AS saved_at, e.source AS saved_source,
           EXISTS (
             SELECT 1 FROM loose_price_entries e2
             WHERE e2.store_id = p_store_id AND e2.master_product_id = i.id
               AND e2.price_date = d.today + 1 AND e2.source = 'shop'
               AND e2.created_at > COALESCE((SELECT reopened_at FROM sheet), '-infinity'::timestamptz)
           ) AS locked
    FROM items i
    CROSS JOIN d
    LEFT JOIN reg ON true
    LEFT JOIN LATERAL (
      SELECT e.price_per_kg, e.created_at, e.source
      FROM loose_price_entries e
      WHERE e.store_id = p_store_id AND e.master_product_id = i.id AND e.price_date = d.today + 1
      ORDER BY e.id DESC LIMIT 1
    ) e ON true
  ),
  b AS (
    SELECT x.*,
           GREATEST(x.cat * (1 - s.band_below_pct / 100), x.today_price * (1 - s.daily_move_pct / 100)) AS lo1,
           LEAST(x.cat * (1 + s.band_above_pct / 100), x.today_price * (1 + s.daily_move_pct / 100))    AS hi1,
           x.cat * (1 - s.band_below_pct / 100) AS band_lo,
           x.cat * (1 + s.band_above_pct / 100) AS band_hi
    FROM x CROSS JOIN s
  ),
  c AS (
    SELECT b.*,
           CASE WHEN b.lo1 > b.hi1 THEN b.band_lo ELSE b.lo1 END AS lo2,
           CASE WHEN b.lo1 > b.hi1 THEN b.band_hi ELSE b.hi1 END AS hi2
    FROM b
  )
  SELECT c.id, c.name, c.unit, c.image_url, c.piece_weight_g,
         c.cat, c.mrp,
         c.today_price,
         COALESCE(c.tomorrow_region, c.cat), c.tomorrow_region IS NOT NULL,
         c.saved_price, c.saved_at, c.saved_source, c.locked,
         round(CASE WHEN c.mrp IS NOT NULL THEN LEAST(c.lo2, LEAST(c.hi2, c.mrp)) ELSE c.lo2 END, 2),
         round(CASE WHEN c.mrp IS NOT NULL THEN LEAST(c.hi2, c.mrp) ELSE c.hi2 END, 2)
  FROM c
  WHERE c.cat IS NOT NULL AND c.cat > 0
  ORDER BY c.name;
$$;

-- CREATE OR REPLACE keeps each function's existing grants; stated again so the
-- file stands on its own.
REVOKE ALL ON FUNCTION public.loose_price_bounds(uuid, uuid, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loose_compute_region_prices(date, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.loose_shop_sheet(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.loose_price_bounds(uuid, uuid, date),
  public.loose_compute_region_prices(date, uuid, uuid),
  public.loose_shop_sheet(uuid)
TO service_role;
GRANT EXECUTE ON FUNCTION public.loose_prices_near(double precision, double precision, double precision) TO anon, authenticated, service_role;
