# Near & Now — Bug & Optimisation Register

As of 2026-12-07. Nothing listed here is fixed yet; update the Status column as work happens.

## How to use this register

- **Scope:** customer app, shopkeeper app, rider app, backend (Vercel) and admin panel. The website is out of scope for now.
- **Severity:** High = customers, shops or riders hit it today, or money is at risk. Medium = wrong behaviour in a narrower case, or a security or cost exposure. Low = noise, dead code or data hygiene.
- **Verified** means checked against production (Sentry, Vercel errors, the database or its policies), not only read in code. Items that need a device to reproduce say so.
- **IDs** are stable: B = bug, R = rider-app bug, O = optimisation gap. Quote the ID in commits.
- **Paths** are relative to each repo: `backend/`, `admin/`, `supabase/` live in near-and-now; customer = nearandnowcustomerapp, shopkeeper = near-now-store_owner, rider = NAT_Near-Now_Rider-.

## High-severity bugs

| ID | App | What goes wrong | Evidence | Where | Status |
| --- | --- | --- | --- | --- | --- |
| B1 | Customer | Every category tap shows "Category not found". The app looks categories up by `slug`, but the `categories` table has no `slug` (or `is_active`) column, so tiles open `/category/undefined`. | Verified: Sentry REACT-NATIVE-7 (4 users); prod schema. | customer `lib/categoryService.ts:97`; `app/(tabs)/categories.tsx:326`; `app/category/[slug].tsx:80,139`; `app/(tabs)/home.tsx:865,902,970` | Fixed 2026-12-07: migration `20261207030000_categories_slug.sql` applied to prod (generated `slug`, 50/50 unique); anon lookup by slug verified. No app release needed. |
| B2 | Customer | The rider marker on the tracking map never moves. `driver_locations` is readable only by service_role; the app subscribes with the anon key, gets SUBSCRIBED but no events, and SUBSCRIBED switches off the 2 s fallback poll. | Verified from code and the live RLS policy; not reproduced on a device. | customer `hooks/useOrderTracking.ts:419-423`; `app/order/track/[id].tsx:169` | Fix ready in customer app (dead channel removed, 5 s poll); needs a new build. |
| B3 | Customer | Fatal crash right after the OTP check (`IllegalStateException: addViewAt`), 4 users on build 1.1.0+9. Probable cause: a Reanimated enter/exit animation; `OfflineBanner` toggles on a network change, which both crash traces show just before the crash. | Verified crash: Sentry REACT-NATIVE-4 and -8. Root cause not confirmed; needs a device. | customer `app/otp.tsx`; `components/ui/OfflineBanner.tsx:108` | In progress: Sentry now records screen names (customer `app/_layout.tsx`) so the next crash shows where; fix after that or a device repro. |
| B4 | Backend + customer | Loose items added by shops cannot be bought. Submission approval keeps `min_quantity = 1` even for loose items; the app never reads `min_quantity` and offers 50 g steps; checkout fails with "Quantity … must be between 1 and 100". Live items: My Phone, Protidin Special Miniket, Hariyana No-1 (Fiza). | Verified: Vercel error 7 Dec, Sentry REACT-NATIVE-6, prod rows. | `backend/src/controllers/productSubmissions.controller.ts:65`; customer `components/product/LooseAmountPicker.tsx:124` | Fixed 2026-12-07: migration `20261207040000_loose_min_quantity.sql` applied (3 items, 5 submissions now 0.05); backend stores 0.05 for new loose submissions (+ test), live once deployed. |

## Medium-severity bugs

| ID | App | What goes wrong | Evidence | Where | Status |
| --- | --- | --- | --- | --- | --- |
| B5 | Backend | Split cash + UPI orders would be charged the full total. `getOrderPaymentContext` selects `customer_orders.razorpay_order_id`, which does not exist, so it always falls back to a query without `notes`; `split_upi_amount` is then always null. Latent: only the website sends split payments. | Verified: prod schema; code path. | `backend/src/services/database.service.ts:108-152`; `services/payment.service.ts:147`; `controllers/payment.controller.ts:105` | Fix ready (backend): payment context no longer selects or writes the missing column; split amount read from notes (+ test). Live on deploy. |
| B6 | Backend | An invoice is frozen the first time it is generated. Online orders have no store order at payment time (stores are offered after payment), so the verify and webhook invoice attempts always fail; the first later success is final. A split order's invoice can miss the second store's items if generated before that store accepts (the shopkeeper app can trigger it from Previous orders). | Verified: Sentry BACKEND-4/6/7/8; order 744b33a1. | `backend/src/services/invoice.service.ts:1599` (generateForOrder), `:1541` (items skip); `controllers/payment.controller.ts:184`; `services/payment.service.ts:746` | Fix ready (backend): no invoice while the order is still with the stores; written on delivery; payment-time attempts removed (+ tests). Live on deploy. No existing invoice was found missing items. |
| B7 | Backend + shopkeeper | Shop answer window mismatch. The popup counts down 2 minutes and partial answers settle at 2 minutes, but a shop that never answers is timed out at 5 minutes, so an order nobody accepts stays open 3 minutes after the countdown disappears. | Verified in code. | `backend/src/controllers/shopkeeper.controller.ts:719` (`STALE_ALLOCATION_MS`), `:764`, `:801`, `:1474`; shopkeeper `components/orders/AnswerTimeLeft.tsx` | Fix ready (backend): STALE_ALLOCATION_MS is 2 minutes, matching the offer window and the countdown. Live on deploy. |
| B8 | Rider + admin | Dead live updates. `delivery_partners`, `store_images` and `store_profile_change_requests` are not in the `supabase_realtime` publication, so their listeners never fire. Once a rider is active the app stops polling and relies on this channel, so a suspended rider's app keeps showing them as active until restarted. Admin Stores and Delivery pages do not live-update. | Verified: prod publication list. | rider `app/(tabs)/home.tsx:476-537`, `app/pending-verification.tsx:130`; admin `pages/admin/StoresPage.tsx:992,999`, `pages/admin/DeliveryPage.tsx:329,343` | Fix ready in rider app: status polled every 60 s while active (not via realtime: delivery_partners churns on every location ping). Needs a rider build. |
| B9 | Database | Anyone with the public anon key can read every order's status history (167 rows: order ids, statuses, notes incl. refund amounts, `updated_by`). The open policy exists so the customer status channel works, so closing it needs a customer-scoped token or the poll alone. | Verified with an anon REST read. | policy "Allow read for tracking" on `order_status_history` | Fixed 2026-12-07: migration `20261207050000_status_history_private_and_realtime_trim.sql` applied; anon now reads 0 rows (was 167). Customer app channel removed (next build); installed builds get status by polling. |
| B10 | Backend | `/api/places/*` (Google Maps proxy: autocomplete, details, geocode, directions, road-route) is public. Its only guard is 60 req/min per IP in an in-memory store, which is per Vercel instance, so the Google quota can be spent by anyone. | Verified in code. | `backend/src/routes/places.routes.ts` | Fix ready (backend): places limiter uses the shared Postgres store (one count across instances). Live on deploy. |

## Low-severity bugs

| ID | App | What goes wrong | Evidence | Where | Status |
| --- | --- | --- | --- | --- | --- |
| B11 | Customer | Home queries a `banners` table that does not exist, on every load (404 + Sentry event). | Verified: Sentry REACT-NATIVE-5 (21 events, escalating). | customer `lib/bannerService.ts:88,96` | Fixed 2026-12-07: migration `20261207060000_banners_table.sql` applied; anon `GET /banners` now 200 `[]` (was 404). No app release needed. |
| B12 | Rider | `GET /delivery-partner/support-contacts` has no backend route (404); the app falls back to hardcoded contacts. | Verified: Sentry RIDER-2. | rider `lib/supportContacts.ts:16`, `lib/diagnostics.ts:224` | Open |
| B13 | Rider + config | COD UPI QR fails: QR Codes are not enabled on the live Razorpay account, but riders are still offered the QR button. | Verified: Sentry RIDER-4; Vercel "requested URL was not found". | backend `services/payment.service.ts:568`; rider `components/CodCollectionBox.tsx` | Open |
| B14 | Backend | `GET /delivery/partners/:partnerId/agents` always returns 500 (selects `delivery_partners.id`). No admin screen calls it. | Verified: prod schema. | `backend/src/services/database.service.ts:1954` | Fix ready (backend): selects and filters on `user_id`. Live on deploy. |
| B15 | Data | Order 943f2a46 (₹22, 19 Nov) is cancelled, `payment_status = paid`, ₹0 refunded. Probably a test-mode payment from before the 23 Nov live switch; confirm and correct the row. | Verified: prod row. | `customer_orders` | Open |
| B16 | Shopkeeper | `__tests__/ringCountdownBar.test.tsx` fails under full-suite load and passes alone (timing). | Seen 7 Dec. | shopkeeper `__tests__/ringCountdownBar.test.tsx` | Open |
| B17 | Sentry | BACKEND-5 (`column d.id does not exist`, contingency) was fixed by migration 20261201040000 but is still unresolved in Sentry. | Verified: prod function body. | Sentry | Open |

## Rider app deep dive

Reviewed on 2026-12-07: session and API handling, Home (online toggle, foreground and background location, offers, ring), the delivery screen (pickup codes, delivery OTP, delivered, cash collection), earnings, push registration, logout and session expiry, document uploads, plus the backend rider endpoints and RLS they rely on. Rider-side items already listed above: B8 (suspended rider still shown active), B12 (support contacts 404), B13 (COD QR), O8 (request load).

| ID | App | What goes wrong | Evidence | Where | Status |
| --- | --- | --- | --- | --- | --- |
| R1 | Rider + backend | Verification documents between ~4.4 MB and 5 MB cannot be uploaded. The app and backend both allow 5 MB, but the upload is a multipart POST to the Vercel function, which rejects bodies over 4.5 MB with a non-JSON 413; the rider sees only "Failed to save document". Admin store-document and store-image uploads use the same 5 MB multipart path. | Verified in code; Vercel's 4.5 MB limit is already noted in `backend/src/middleware/jsonBody.ts:20`. | rider `app/documents.tsx:58,195,253`, `lib/riderVerificationDocuments.ts:111`; `backend/src/utils/deliveryPartnerVerificationDocuments.ts:12`, `utils/verificationDocuments.ts:23`, `routes/adminStores.routes.ts:22` | Fix ready: 4 MB cap in backend (rider, store and admin multipart routes), rider app and shopkeeper app; both apps explain a 413. Needs rider + shopkeeper builds. The KeepCheck admin app (not in these repos) must cap its uploads at 4 MB too. |
| R2 | Rider + config | Pickup codes are not enforced by the server: `REQUIRE_PICKUP_CODE` is not set on Vercel, so `POST /orders/:id/picked-up` succeeds without any store's code. The current app never calls that endpoint (it always goes through per-store `verify-code`), so only old builds or crafted requests can skip the code. | Verified: Vercel env list; app code. | `backend/src/controllers/deliveryPartner.controller.ts:1227` | Open |
| R3 | Rider | "Mark delivered" hides the server's reason. Any failure shows "Failed to update order status." even when the backend says why ("Order must be picked up before…", "This order is not assigned to you.", "Delivery OTP has not been verified…"). | Verified in code. | rider `app/delivery/[orderId].tsx:504-506`; backend `deliveryPartner.controller.ts:1314,1344,1349` | Fix ready in rider app: shows the server's reason. Needs a rider build. |
| R4 | Rider + database | Fix path for B8: `delivery_partners` already has a rider-own RLS policy (`partner_own_record`), so adding it back to the `supabase_realtime` publication makes the rider's status channel work without exposing other riders. A migration (20260428000000) added it once; it is missing in prod now. | Verified: prod policies and publication. | `supabase/migrations/20260428000000_realtime_delivery_partners.sql` | Superseded: B8 is fixed by polling instead (publishing delivery_partners would stream every location ping). |

**Needs a device check (not confirmed):**

- A rider who stays in one place may stop getting offers. The location watch only reports after 50 m of movement; the 60 s heartbeat sends `getLastKnownPositionAsync()`, and the backend drops any fix older than 2 minutes (`deliveryPartner.controller.ts:716`). If the last-known fix keeps its old timestamp, the rider's location goes stale after 5 minutes and dispatch skips them. Android usually refreshes the last-known fix while a 10 s watch is running, so this may not happen; test with a phone left still for 10 minutes while online. Where: rider `app/(tabs)/home.tsx:587-605`.

**Checked and fine in the rider app:** token in SecureStore with read-failure handling; a 401 only ever means a bad session; accept-offer errors map to specific messages; cash vs UPI at the door is race-safe on the server (every update is conditioned on `status = 'awaiting'`); the post-delivery steps (rider pay, cash record) catch their own errors; logout clears the push token and marks the rider offline; session expiry stops background location; the Supabase session refreshes and is saved; 4-digit code and OTP attempts are limited to 3 per 3 minutes per order; the order ring starts and stops with the visible offers.

## Optimisation gaps

| ID | Area | Gap | Evidence | Suggested change | Status |
| --- | --- | --- | --- | --- | --- |
| O1 | Admin | The emergency-shutdown banner polls `/api/admin/contingency` every 2 s in every open admin tab (30 calls/min, ~43k/day per tab; each is a function run plus ~4 DB calls). It is the busiest backend endpoint. | Vercel: 277 log entries in 55 min, top route. | Poll every 15–30 s, or listen on Realtime and poll slowly as a fallback. `admin/src/components/admin/ContingencyBanner.tsx:39` | Open |
| O2 | Database | Realtime reads the WAL for every published table; this is ~41% of all DB time. `master_products` (41k rows), `order_store_allocations` and `admin_notifications` are published but nothing subscribes to them. | pg_stat_statements; publication list vs app subscriptions. | Drop those three tables from `supabase_realtime`. | Fixed 2026-12-07 (same migration as B9): realtime now publishes only delivery_partner_verification_documents, driver_order_offers, products, store_orders, store_verification_documents, stores. |
| O3 | Admin | The Products page downloads all 41k `master_products` rows with `select *` (~42 paged requests, ~0.9 s each in the DB). | pg_stat_statements: 1,376 calls, 861 ms mean. | Server-side paging and search, and select only the columns the table shows. `admin/src/services/adminService.ts:228` | Open |
| O4 | Backend | Every payment create and verify runs a query that always fails (B5) before its fallback: one wasted round trip on the payment screen. | Prod schema. | Fix the select in `getOrderPaymentContext` (also fixes B5). | Fixed with B5. |
| O5 | Database | `cron.job_run_details` keeps every minute's tick (28,867 rows since 17 Nov, +1,440/day, 23 MB). `net._http_response` is 45 MB with 0 live rows (bloat). | Prod table stats. | Daily purge job for cron history older than 7 days; vacuum `_http_response`. | Open |
| O6 | Database | Leftover `master_products_old` table (1.5 MB). Overlapping partial indexes on `master_products.category` (`idx_master_products_category_active`, `idx_master_products_active_category`, `idx_master_products_category`). | Prod catalog. | Drop the old table and one redundant index after checking usage. | Open |
| O7 | Customer | Tracking refetches the full order (store orders, items) every 5 s while a rider is on the way. | `hooks/useOrderTracking.ts:23` | Add a light response like `?fields=status` for the poll and fetch the full order only on a status change. | Open |
| O8 | Rider | An online rider makes ~25 requests/min while idle: active orders every 6 s, offers 15 s, notifications 30 s, heartbeat 60 s. | `lib/useRiderOrderPolling.ts:5-8`; backend `utils/requestMetrics.ts:62` | Combine offers + active orders into one call, or use Realtime on `driver_order_offers` (already published). | Open |
| O9 | Ops | The backend is on Vercel's Hobby plan: runtime logs are kept for 1 hour (incidents cannot be investigated later), and Hobby's terms are non-commercial. | Vercel API refusal for longer log windows. | Move the team to Vercel Pro. | Open |

## Checked and found fine

- Duplicate-order guard (claims expire after 60–120 s; a later identical cart places a new order).
- Customer checkout idempotency key (tied to the cart signature, cleared after success).
- Refunds: Razorpay refuses a refund past the captured amount, so concurrent admin refunds cannot over-refund.
- Rider re-dispatch every sweep: no repeated pushes; rejected offers stay rejected.
- Loose price precedence (day admin price → kept price → computed, capped at MRP) matches between SQL and the admin page.
- Shop custom price editing: store taken from the token, admin switch, own unshared submission only.
- Auth on every backend route, including the new admin, contingency, cluster and diagnostics routes.
- Payment verify marks the order paid before the background work, which runs under `waitUntil`.
- Shopkeeper order popup lock is always released (`finally`).
- Admin bundle is code-split (largest chunk 200 KB).
- Apps' direct database queries all match the prod schema except B1, B11 and the website's newsletter table.
