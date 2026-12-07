-- B1 (docs/bug-register-2026-12.md): the customer app opens a category by its
-- slug (/category/<slug>, getCategoryBySlug), but public.categories never had
-- a slug column, so every category tile opened /category/undefined and showed
-- "Category not found" (Sentry REACT-NATIVE-7).
--
-- The slug is derived from the name ("Rice, Atta, Dal and Maida" ->
-- "rice-atta-dal-and-maida"), so it always matches the name and the admin
-- panel needs no change (it never sends a slug). Fixes app builds already in
-- customers' hands: no app release is needed.
--
-- A rename changes the slug; old /category/<slug> links then show
-- "Category not found" until updated.

ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS slug text
  GENERATED ALWAYS AS (btrim(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), '-')) STORED;

-- One category per slug, so a link always opens the same category. A new
-- name whose slug matches an existing one (e.g. "Car & Bike" next to
-- "Car Bike") is refused at insert.
CREATE UNIQUE INDEX IF NOT EXISTS categories_slug_key ON public.categories (slug);

COMMENT ON COLUMN public.categories.slug IS
  'URL key for /category/<slug> in the customer app; generated from name.';
