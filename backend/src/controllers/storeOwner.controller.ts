import { isShutdownActive } from '../services/contingency.service.js';
import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { supabaseAdmin } from '../config/database.js';
import { verifySignupTicket } from '../utils/signupTicket.js';
import { fileMatchesDeclaredExt } from '../utils/fileSignature.js';
import { sendError } from '../utils/httpError.js';
import { runInBackground } from '../utils/background.js';
import { alertIfPincodeUnassigned } from '../services/loosePrices.service.js';
import { selectStoreBillingRow } from '../utils/storeBilling.js';
import { releasePushTokenElsewhere } from '../services/notification.service.js';
import { createImageUploadUrl } from '../services/imageUploadUrls.js';
import {
  ALLOWED_DOC_MIME_TYPES,
  DOC_LABELS,
  DOC_TYPES,
  MAX_DOC_SIZE_BYTES,
  ONBOARDING_REQUIRED_DOC_TYPES,
  SIGNED_URL_TTL_SECONDS,
  VERIFICATION_DOCS_BUCKET,
  type DocType,
  docNumberErrorMessage,
  formatFileSize,
  isDocType,
  validateDocNumber,
} from '../utils/verificationDocuments.js';

/**
 * Builds a signup error message that's useful to both audiences at once:
 * a plain-English sentence explaining what happened for the shopkeeper
 * reading it in an alert, followed by the real Postgres error code/message
 * for whoever's debugging it (support, or the shopkeeper reading it back to
 * a developer over the phone) — instead of either a raw, user-hostile DB
 * error or a bare "failed, try again" that hides what actually went wrong.
 */
function describeSignupDbError(step: 'account' | 'store', error: { code?: string; message?: string } | null): string {
  const friendly =
    step === 'account'
      ? "We couldn't create your account."
      : "We couldn't create your store.";

  // Known, specific cause: duplicate phone on stores.phone. Should no longer
  // be possible once 20260816000000_drop_stores_phone_unique_constraint.sql
  // is applied (owning multiple stores on one phone is intentionally
  // supported), but give a real explanation for it while that's pending or
  // if it somehow recurs, rather than the generic fallback below.
  if (step === 'store' && error?.code === '23505' && error.message?.includes('stores_phone_key')) {
    return (
      "We couldn't create your store: a store is already registered with this phone number. " +
      'If you already have an account, please log in instead of signing up again. If you were ' +
      'trying to add another store on the same number, that is supported — this specific error ' +
      'means a database update is still pending and needs to be applied. ' +
      `[Technical detail: stores insert failed — Postgres ${error.code} unique_violation on stores_phone_key.]`
    );
  }

  const code = error?.code ? ` ${error.code}` : '';
  const detail = error?.message ? `: ${error.message}` : '';
  return (
    `${friendly} Please try again — if this keeps happening, contact support with the detail below. ` +
    `[Technical detail: ${step === 'account' ? 'app_users' : 'stores'} insert failed — Postgres${code}${detail}]`
  );
}

// Matches requireShopkeeperAuth's TTL (shopkeeper.controller.ts) — same
// session_token/session_token_issued_at columns, same role, so a token
// issued for this app's /store-owner routes must expire on the same
// schedule as its sibling /shopkeeper routes, not live forever.
const SHOPKEEPER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

declare module 'express' {
  interface Request {
    /** Set by requireStoreOwnerAuth below — distinct from shopkeeper.controller.ts's
     * req.shopkeeperId, which is a different route family's own session check;
     * the two never run on the same request, but keeping separate names avoids
     * any ambiguity if that ever changes. */
    storeOwnerId?: string;
  }
}

async function resolveShopkeeperFromToken(req: Request, res: Response): Promise<string | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Unauthorized - missing token' });
    return null;
  }
  const token = authHeader.slice(7).trim();
  const { data: user } = await supabaseAdmin
    .from('app_users')
    .select('id, session_token_issued_at')
    .eq('session_token', token)
    .eq('role', 'shopkeeper')
    .maybeSingle();
  if (!user) {
    res.status(401).json({ success: false, error: 'Invalid or expired token' });
    return null;
  }

  if (user.session_token_issued_at) {
    const issuedAt = new Date(user.session_token_issued_at).getTime();
    if (Date.now() - issuedAt > SHOPKEEPER_SESSION_TTL_MS) {
      await supabaseAdmin
        .from('app_users')
        .update({ session_token: null, session_token_issued_at: null })
        .eq('session_token', token);
      res.status(401).json({ success: false, error: 'Session expired — please log in again' });
      return null;
    }
  }

  return user.id;
}

/**
 * Express middleware wrapping resolveShopkeeperFromToken, for the two routes
 * (verification-document and billing-info upload) that also run `multer`.
 * Previously multer ran first (`docUpload.single('file')` was wired ahead of
 * the controller in storeOwner.routes.ts, which does the auth check itself as
 * the first line inside the handler) — so an unauthenticated request still
 * got its multipart body fully parsed into memory, up to MAX_DOC_SIZE_BYTES,
 * before ever being rejected. Running this middleware first means an
 * unauthenticated upload is rejected before multer does any work at all.
 * Stashes the resolved id on req.storeOwnerId so the controller doesn't need
 * a second round-trip to re-resolve the same token. Found 2026-10-01
 * (bug_fixes doc, item 11).
 */
export async function requireStoreOwnerAuth(req: Request, res: Response, next: NextFunction) {
  const userId = await resolveShopkeeperFromToken(req, res);
  if (!userId) return; // resolveShopkeeperFromToken already sent the error response
  req.storeOwnerId = userId;
  next();
}

/**
 * Get stores for the authenticated shopkeeper.
 */
export async function getStores(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    // Soft-deleted stores (admin "delete", or a removed placeholder) are
    // excluded: with multi-store ownership this list feeds the app's store
    // switcher, and a deleted store must not be selectable. Oldest first, so
    // an owner's original store stays first and the order is stable.
    const { data: stores, error } = await supabaseAdmin
      .from('stores')
      .select('*')
      .eq('owner_id', userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('❌ Error fetching stores:', error);
      return sendError(res, 'storeOwner.getStores', 'Could not load the stores', error, undefined, { success: false });
    }

    res.json({ success: true, stores: stores || [] });
  } catch (error) {
    return sendError(res, 'storeOwner.getStores', 'Could not load the stores', error, undefined, { success: false });
  }
}

/**
 * Update store online/offline status — caller must own the store.
 */
export async function updateStoreStatus(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    const { is_active } = req.body;

    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'is_active (boolean) required' });
    }

    // Ownership check: the store must belong to this shopkeeper
    const { data: owned } = await supabaseAdmin
      .from('stores')
      .select('id, is_approved')
      .eq('id', storeId)
      .eq('owner_id', userId)
      .maybeSingle();

    if (!owned) return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });

    if (is_active === true && !owned.is_approved) {
      return res.status(403).json({ success: false, error: 'Store pending admin approval' });
    }
    // Emergency shutdown: stores stay offline until an admin presses Master Reset.
    if (is_active === true && (await isShutdownActive())) {
      return res.status(503).json({ success: false, error: 'Near & Now is temporarily closed, so stores cannot go online right now. Please try again later.', code: 'PLATFORM_SHUTDOWN' });
    }

    const { data, error } = await supabaseAdmin
      .from('stores')
      .update({ is_active, updated_at: new Date().toISOString() })
      .eq('id', storeId)
      .select()
      .single();

    if (error) {
      console.error('❌ Error updating store status:', error);
      return sendError(res, 'storeOwner.updateStoreStatus', 'Could not update store status', error, undefined, { success: false });
    }

    res.json({ success: true, store: data });
  } catch (error) {
    return sendError(res, 'storeOwner.updateStoreStatus', 'Could not update store status', error, undefined, { success: false });
  }
}

/**
 * Delete a product from a store's inventory (removes the products row).
 * Uses service-role key to bypass RLS. Verifies the product belongs to the
 * requesting shopkeeper's store before deleting.
 */
export async function deleteStoreProduct(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const productId = req.params.productId;

    // Verify this product row belongs to one of the shopkeeper's *approved*
    // stores. This route has no middleware at all (routes/storeOwner.routes.ts)
    // beyond resolveShopkeeperFromToken — previously it never checked
    // is_approved, so a suspended store's owner could still delete/modify
    // inventory by hitting it directly (curl/Postman), even though the
    // mobile UI's client-side gate (useRequireStoreApproval) blocks
    // navigation to the screen that would normally call it.
    const { data: stores } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('owner_id', userId)
      .eq('is_approved', true);

    const storeIds = (stores || []).map((s: any) => s.id);
    if (!storeIds.length) {
      return res.status(403).json({ success: false, error: 'No approved store found for this account' });
    }

    const { data: product } = await supabaseAdmin
      .from('products')
      .select('id, store_id')
      .eq('id', productId)
      .in('store_id', storeIds)
      .maybeSingle();

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found or not owned by you' });
    }

    const { error } = await supabaseAdmin.from('products').delete().eq('id', productId);
    if (error) throw error;

    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'storeOwner.deleteStoreProduct', 'Could not delete product', error, undefined, { success: false });
  }
}

/**
 * Update product quantity — caller must own the store the product belongs to.
 */
export async function updateProductQuantity(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const productId = req.params.productId;
    const { quantity } = req.body;

    if (typeof quantity !== 'number' || quantity < 0) {
      return res.status(400).json({ success: false, error: 'quantity (non-negative number) required' });
    }

    // Ownership + approval check via store lookup — same reasoning as
    // deleteStoreProduct above; this route also has no approval-gating
    // middleware of its own.
    const { data: stores } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('owner_id', userId)
      .eq('is_approved', true);

    const storeIds = (stores || []).map((s: any) => s.id);
    if (!storeIds.length) {
      return res.status(403).json({ success: false, error: 'No approved store found for this account' });
    }

    const { data: existing } = await supabaseAdmin
      .from('products')
      .select('id')
      .eq('id', productId)
      .in('store_id', storeIds)
      .maybeSingle();

    if (!existing) return res.status(403).json({ success: false, error: 'Product not found or not owned by you' });

    const { data, error } = await supabaseAdmin
      .from('products')
      .update({ quantity, in_stock: quantity > 0, updated_at: new Date().toISOString() })
      .eq('id', productId)
      .select();

    if (error) {
      console.error('❌ Error updating product quantity:', error);
      return sendError(res, 'storeOwner.updateProductQuantity', 'Could not update product quantity', error, undefined, { success: false });
    }

    if (!data || data.length === 0) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    res.json({ success: true, product: data[0] });
  } catch (error) {
    return sendError(res, 'storeOwner.updateProductQuantity', 'Could not update product quantity', error, undefined, { success: false });
  }
}

/**
 * Toggle a product's is_active flag. The store-owner app writes this
 * directly to Supabase (lib/storeProducts.ts's updateProductActiveState)
 * and only falls back to this route if that write fails — but no matching
 * route existed here, so the fallback 404'd and the toggle failed silently
 * (only a console.warn, no error surfaced to the shopkeeper) whenever the
 * primary Supabase write hit an RLS denial or a transient network error.
 * Found 2026-08-13 during a full-codebase audit.
 */
export async function updateProductActiveState(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const productId = req.params.productId;
    const { is_active } = req.body;

    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'is_active (boolean) required' });
    }

    const { data: stores } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('owner_id', userId)
      .eq('is_approved', true);

    const storeIds = (stores || []).map((s: any) => s.id);
    if (!storeIds.length) {
      return res.status(403).json({ success: false, error: 'No approved store found for this account' });
    }

    const { data: existing } = await supabaseAdmin
      .from('products')
      .select('id')
      .eq('id', productId)
      .in('store_id', storeIds)
      .maybeSingle();

    if (!existing) return res.status(403).json({ success: false, error: 'Product not found or not owned by you' });

    const { data, error } = await supabaseAdmin
      .from('products')
      .update({ is_active, updated_at: new Date().toISOString() })
      .eq('id', productId)
      // A stale list must not put a removed product back on sale.
      .is('deleted_at', null)
      .select();

    if (error) {
      console.error('❌ Error updating product active state:', error);
      return sendError(res, 'storeOwner.updateProductActiveState', 'Could not update product', error, undefined, { success: false });
    }

    if (!data || data.length === 0) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    res.json({ success: true, product: data[0] });
  } catch (error) {
    return sendError(res, 'storeOwner.updateProductActiveState', 'Could not update product', error, undefined, { success: false });
  }
}

/**
 * Complete shopkeeper registration after OTP verification.
 * Inserts app_users with role 'shopkeeper'.
 */
const PINCODE_RE = /^[1-9]\d{5}$/;

/**
 * The shop's pincode (it decides the shop's loose price region, 2026-11-17):
 * the one entered at sign-up, else the last six-digit number in the address
 * (app builds before that don't send one). `invalid` when one was entered but
 * isn't six digits.
 */
function storePincode(given: unknown, address: string | null): { pincode: string | null; invalid: boolean } {
  const g = typeof given === 'string' || typeof given === 'number' ? String(given).trim() : '';
  if (g) return PINCODE_RE.test(g) ? { pincode: g, invalid: false } : { pincode: null, invalid: true };
  const all = (address ?? '').match(/\b[1-9]\d{5}\b/g);
  return { pincode: all ? all[all.length - 1] : null, invalid: false };
}

export async function signupComplete(req: Request, res: Response) {
  try {
    const {
      phone,
      ownerName,
      storeName,
      storeAddress,
      radiusKm,
      email,
      ownerEmail,
      owner_email,
      latitude,
      longitude,
      signupTicket,
      pincode: pincodeInput
    } = req.body;

    if (!phone || !ownerName || !storeName) {
      return res.status(400).json({
        success: false,
        error: 'Phone, owner name and store name are required'
      });
    }

    if (!verifySignupTicket(signupTicket, String(phone), 'shopkeeper')) {
      return res.status(403).json({
        success: false,
        error: 'Phone number was not verified via OTP, or verification expired. Please verify OTP again.'
      });
    }

    const name = String(ownerName).trim();
    const storeNameTrim = String(storeName).trim();
    const address = storeAddress ? String(storeAddress).trim() : null;
    const pin = storePincode(pincodeInput, address);
    if (pin.invalid) {
      return res.status(400).json({ success: false, error: 'Pincode must be 6 digits' });
    }
    void radiusKm;
    const lat = latitude != null ? Number(latitude) : null;
    const lng = longitude != null ? Number(longitude) : null;
    const rawEmail = email ?? ownerEmail ?? owner_email;
    const emailVal =
      rawEmail != null && String(rawEmail).trim() !== '' ? String(rawEmail).trim().toLowerCase() : null;

    const { data: newUser, error: userError } = await supabaseAdmin
      .from('app_users')
      .insert({
        name,
        phone,
        email: emailVal,
        password_hash: null,
        role: 'shopkeeper',
        is_activated: true
      })
      .select()
      .single();

    if (userError || !newUser) {
      console.error('❌ Store owner signup: app_users insert failed', userError);
      return sendError(res, 'storeOwner.signupComplete', describeSignupDbError('account', userError), userError, undefined, { success: false });
    }

    const { error: storeError } = await supabaseAdmin
      .from('stores')
      .insert({
        owner_id: newUser.id,
        name: storeNameTrim,
        phone,
        address: address || '',
        pincode: pin.pincode,
        latitude: lat ?? 0,
        longitude: lng ?? 0,
        is_active: false  // Start offline - shopkeeper must go online manually
      });

    if (storeError) {
      console.error('❌ Store owner signup: stores insert failed', storeError);
      await supabaseAdmin.from('app_users').delete().eq('id', newUser.id);
      return sendError(res, 'storeOwner.signupComplete', describeSignupDbError('store', storeError), storeError, undefined, { success: false });
    }
    // A pincode in no price region yet: admin is told to add it to one.
    if (pin.pincode) runInBackground('[signup] pincode region check', () => alertIfPincodeUnassigned(pin.pincode!));

    const token = crypto.randomUUID();
    const { password_hash: _, ...userWithoutPassword } = newUser;

    // Persist the token so the shopkeeper middleware can authenticate subsequent requests
    await supabaseAdmin
      .from('app_users')
      .update({ session_token: token, session_token_issued_at: new Date().toISOString() })
      .eq('id', newUser.id);

    console.log('✅ Store owner registered:', newUser.id, storeNameTrim);

    res.json({
      success: true,
      message: 'Registration complete',
      token,
      user: userWithoutPassword
    });
  } catch (error: any) {
    console.error('❌ Store owner signup error:', error);
    return sendError(res, 'storeOwner.signupComplete', 'Could not complete the shopkeeper registration', error, undefined, { success: false });
  }
}

/** How many live (not soft-deleted) stores one owner may have. */
export const MAX_STORES_PER_OWNER = 10;

/**
 * POST /store-owner/stores — an existing, signed-in shopkeeper adds another
 * store (multi-store ownership, 2026-10-02). Signup (signupComplete) still
 * creates the account + first store in one go; this is only for additional
 * stores. The new store starts exactly like a fresh signup's: offline, not
 * approved, no documents — it goes through the same per-store verification
 * (Aadhaar/PAN upload, photos, billing) and admin approval. Owner decisions:
 * KYC is re-uploaded per store; billing starts blank; at most
 * MAX_STORES_PER_OWNER live stores.
 *
 * Copied from the owner's existing store, because they're per-store columns
 * that are really per-owner: `expo_push_token` (otherwise the new store gets
 * no order pushes until the app happens to re-register) and
 * `owner_image_url` (the owner's own photo).
 */
export async function createStore(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    // No client-supplied phone: the store phone is shown to riders for calls,
    // so it comes from the owner's existing store / account, never the body.
    // A different number goes through the profile-change review like any
    // other store's.
    const { name, address, latitude, longitude, pincode: pincodeInput } = (req.body ?? {}) as Record<string, unknown>;
    const storeName = typeof name === 'string' ? name.trim() : '';
    const storeAddress = typeof address === 'string' ? address.trim() : '';
    const pin = storePincode(pincodeInput, storeAddress);
    if (pin.invalid) {
      return res.status(400).json({ success: false, error: 'Pincode must be 6 digits' });
    }
    const lat = Number(latitude);
    const lng = Number(longitude);

    if (!storeName || storeName.length > 100) {
      return res.status(400).json({ success: false, error: 'Store name is required (up to 100 characters).' });
    }
    if (!storeAddress || storeAddress.length > 500) {
      return res.status(400).json({ success: false, error: 'Store address is required (up to 500 characters).' });
    }
    // Unlike signup (which tolerated a missing pin as 0,0), an added store must
    // be placed: it can't be dispatched orders without a real location.
    if (
      latitude == null || longitude == null ||
      !Number.isFinite(lat) || !Number.isFinite(lng) ||
      Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)
    ) {
      return res.status(400).json({ success: false, error: 'Set the store location on the map.' });
    }

    const { data: existing, error: existingErr } = await supabaseAdmin
      .from('stores')
      .select('id, phone, expo_push_token, owner_image_url, created_at')
      .eq('owner_id', userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });
    if (existingErr) throw existingErr;
    if ((existing?.length ?? 0) >= MAX_STORES_PER_OWNER) {
      return res.status(409).json({
        success: false,
        error: `You can have up to ${MAX_STORES_PER_OWNER} stores. Contact support if you need more.`,
      });
    }

    const latest = existing?.[0] as
      | { phone?: string | null; expo_push_token?: string | null; owner_image_url?: string | null }
      | undefined;
    const { data: owner } = await supabaseAdmin.from('app_users').select('name, phone').eq('id', userId).maybeSingle();
    const storePhone = latest?.phone || (owner as { phone?: string } | null)?.phone || null;

    const { data: created, error: insertErr } = await supabaseAdmin
      .from('stores')
      .insert({
        owner_id: userId,
        name: storeName,
        address: storeAddress,
        pincode: pin.pincode,
        phone: storePhone,
        latitude: lat,
        longitude: lng,
        is_active: false,
        is_approved: false,
        expo_push_token: latest?.expo_push_token ?? null,
        owner_image_url: latest?.owner_image_url ?? null,
      })
      .select('*')
      .single();
    if (insertErr) throw insertErr;
    if (pin.pincode) runInBackground('[createStore] pincode region check', () => alertIfPincodeUnassigned(pin.pincode!));

    await notifyAdmins(
      'store_added',
      'New store added',
      `${(owner as { name?: string } | null)?.name || 'A shopkeeper'} added a new store: ${storeName}. It will appear for verification once documents are uploaded.`,
      { store_id: created.id, store_name: storeName, owner_id: userId }
    );

    res.status(201).json({ success: true, store: created });
  } catch (error) {
    return sendError(res, 'storeOwner.createStore', 'Could not add the store', error, undefined, { success: false });
  }
}

/**
 * Update store profile fields — caller must own the target store.
 * Only whitelisted fields are applied; unknown keys are ignored.
 */
export async function updateStore(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;

    // Ownership check
    const { data: owned } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('id', storeId)
      .eq('owner_id', userId)
      .maybeSingle();

    if (!owned) return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });

    // name/address/phone are deliberately NOT in this list — those identity
    // fields now go through requestProfileChange()'s admin-review queue
    // instead of taking effect immediately. Image fields stay immediate.
    const allowed = ['image_url', 'owner_image_url'] as const;
    type AllowedKey = typeof allowed[number];

    const patch: Partial<Record<AllowedKey, string>> = {};
    for (const key of allowed) {
      const val = (req.body as Record<string, unknown>)[key];
      if (typeof val === 'string' && val.trim() !== '') {
        patch[key] = val.trim();
      }
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, error: 'No valid fields to update' });
    }

    const { data, error } = await supabaseAdmin
      .from('stores')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', storeId)
      .select()
      .single();

    if (error) {
      console.error('❌ updateStore error:', error);
      return sendError(res, 'storeOwner.updateStore', 'Could not update the store', error, undefined, { success: false });
    }

    if (patch.owner_image_url) {
      // The owner's photo describes the person, not one shop, but it's stored
      // per store row. With multi-store ownership (2026-10-02), keep every one
      // of the owner's live stores in step instead of only the store edited.
      // Non-fatal: the edited store is already updated.
      const { error: syncErr } = await supabaseAdmin
        .from('stores')
        .update({ owner_image_url: patch.owner_image_url, updated_at: new Date().toISOString() })
        .eq('owner_id', userId)
        .is('deleted_at', null)
        .neq('id', storeId);
      if (syncErr) console.error('❌ updateStore: owner photo sync to other stores failed', syncErr);
      await notifyAdmins(
        'owner_photo_updated',
        'Store owner photo updated',
        `${data?.name || 'A store'} updated their owner photo.`,
        { store_id: storeId }
      );
    }

    res.json({ success: true, store: data });
  } catch (error) {
    return sendError(res, 'storeOwner.updateStore', 'Could not update store', error, undefined, { success: false });
  }
}

const PROFILE_CHANGE_FIELDS = ['name', 'address', 'phone'] as const;
type ProfileChangeField = typeof PROFILE_CHANGE_FIELDS[number];
const BILLING_CHANGE_FIELDS = ['bank_account_number', 'bank_ifsc_code', 'bank_branch_name', 'bank_account_holder_name', 'bank_passbook_storage_path', 'payout_upi_id'] as const;

type ProfileChangeSubmitResult =
  | { saved: Record<string, unknown>; cancelled: false }
  | { saved: null; cancelled: boolean };

/**
 * Submit (or merge into an existing pending) a store_profile_change_requests
 * row. Shared by requestProfileChange (name/address/phone) and
 * saveBillingInfo (bank_* fields) — both now go through this same review
 * queue instead of one of them writing to `stores` directly. Merges into an
 * existing pending row's `changes` rather than overwriting it wholesale, so
 * submitting a billing change while an identity change is still pending
 * (or vice versa) can't silently drop the other's pending fields.
 *
 * `ownedFields` is the full set of fields this caller manages (identity vs.
 * billing) — used to reconcile the merge correctly: a field in `ownedFields`
 * that's absent from `newChanges` means the caller just resubmitted with
 * that field back at its committed value, so any stale pending entry for it
 * must be DROPPED, not left behind. If reconciling drops every field the
 * pending row had, the whole row is deleted (withdrawn) instead of being
 * left as a zero-key pending request with nothing left to review — this is
 * what a reverted-then-resubmitted field previously left behind forever,
 * with no cancel endpoint anywhere to remove it (found 2026-08-11).
 */
async function submitProfileChangeRequest(
  storeId: string,
  ownedFields: readonly string[],
  newChanges: Record<string, { old: string | null; new: string }>
): Promise<ProfileChangeSubmitResult> {
  const now = new Date().toISOString();

  const { data: existing } = await supabaseAdmin
    .from('store_profile_change_requests')
    .select('id, changes')
    .eq('store_id', storeId)
    .eq('status', 'pending')
    .maybeSingle();

  if (existing) {
    const mergedChanges: Record<string, unknown> = { ...(existing.changes as Record<string, unknown>) };
    for (const field of ownedFields) {
      if (field in newChanges) mergedChanges[field] = newChanges[field];
      else delete mergedChanges[field];
    }

    if (Object.keys(mergedChanges).length === 0) {
      await supabaseAdmin
        .from('store_profile_change_requests')
        .delete()
        .eq('id', existing.id)
        .eq('status', 'pending');
      return { saved: null, cancelled: true };
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('store_profile_change_requests')
      .update({ changes: mergedChanges, created_at: now })
      .eq('id', existing.id)
      .eq('status', 'pending')
      .select()
      .maybeSingle();
    if (updateErr) throw updateErr;
    if (updated) return { saved: updated, cancelled: false };
    // Resolved by a concurrent review between the select above and here —
    // fall through to the insert path below as if no pending row existed.
  }

  if (Object.keys(newChanges).length === 0) {
    // Nothing pending to reconcile (or it just got fully withdrawn above)
    // and nothing new to submit either — genuinely nothing to do.
    return { saved: null, cancelled: false };
  }

  const { data: inserted, error: insertErr } = await supabaseAdmin
    .from('store_profile_change_requests')
    .insert({ store_id: storeId, changes: newChanges })
    .select()
    .single();

  if (!insertErr) return { saved: inserted, cancelled: false };
  if (insertErr.code !== '23505') throw insertErr;

  // Lost the race to a concurrent insert (e.g. a second tab submitting at
  // the same instant) — retry as a merge-update against whatever just won.
  const { data: retried } = await supabaseAdmin
    .from('store_profile_change_requests')
    .select('id, changes')
    .eq('store_id', storeId)
    .eq('status', 'pending')
    .maybeSingle();
  if (!retried) throw insertErr;
  const mergedChanges = { ...(retried.changes as Record<string, unknown>), ...newChanges };
  const { data: finalRow, error: finalErr } = await supabaseAdmin
    .from('store_profile_change_requests')
    .update({ changes: mergedChanges, created_at: now })
    .eq('id', retried.id)
    .select()
    .single();
  if (finalErr) throw finalErr;
  return { saved: finalRow, cancelled: false };
}

/**
 * Get the caller's store's current pending profile-change request, if any —
 * so the profile screen can show a "pending review" banner across sessions
 * instead of only right after submitting.
 */
export async function getProfileChangeRequest(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const { data, error } = await supabaseAdmin
      .from('store_profile_change_requests')
      .select('*')
      .eq('store_id', storeId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error('❌ getProfileChangeRequest error:', error);
      return sendError(res, 'storeOwner.getProfileChangeRequest', 'Could not load the profile change request', error, undefined, { success: false });
    }

    res.json({ success: true, request: data ?? null });
  } catch (error) {
    return sendError(res, 'storeOwner.getProfileChangeRequest', 'Could not load the change request', error, undefined, { success: false });
  }
}

/**
 * Submit a change to the store's name/address/phone for admin review — does
 * NOT apply anything to `stores` directly. Diffs the request against the
 * store's current values so `changes` only ever holds fields that actually
 * changed. Resubmitting while a request is still pending replaces it in
 * place (one open request per store) rather than stacking duplicates.
 */
export async function requestProfileChange(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    const { data: store } = await supabaseAdmin
      .from('stores')
      .select('id, name, address, phone, owner_id')
      .eq('id', storeId)
      .maybeSingle();

    if (!store || store.owner_id !== userId) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const changes: Partial<Record<ProfileChangeField, { old: string | null; new: string }>> = {};
    for (const field of PROFILE_CHANGE_FIELDS) {
      const val = (req.body as Record<string, unknown>)[field];
      if (typeof val === 'string' && val.trim() !== '' && val.trim() !== (store[field] ?? '')) {
        changes[field] = { old: store[field] ?? null, new: val.trim() };
      }
    }

    const result = await submitProfileChangeRequest(storeId, PROFILE_CHANGE_FIELDS, changes);
    if (result.cancelled) {
      return res.json({ success: true, cancelled: true, request: null });
    }
    if (!result.saved) {
      return res.status(400).json({ success: false, error: 'No changes to submit' });
    }

    const fieldList = Object.keys(changes).join(', ');
    await notifyAdmins(
      'profile_change_request',
      'Store Profile Change Requested',
      `${store.name || 'A store'} requested a change to: ${fieldList}`,
      { storeId, requestId: result.saved.id, changes }
    );

    res.json({ success: true, request: result.saved });
  } catch (error) {
    return sendError(res, 'storeOwner.requestProfileChange', 'Could not submit the change request', error, undefined, { success: false });
  }
}

export const STORE_IMAGES_BUCKET = 'store-images';
export const MAX_STORE_IMAGES = 5;

/** Recovers the Storage object path from a public URL for this bucket —
 * everything after `${STORE_IMAGES_BUCKET}/`, query string stripped. */
function storagePathFromUrl(url: string): string | null {
  const marker = `${STORE_IMAGES_BUCKET}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  return url.slice(idx + marker.length).split('?')[0];
}

/**
 * Keeps `stores.image_url` pointing at the lowest-sort_order image, or NULL
 * if the gallery is empty — a plain re-derive-and-write rather than a
 * trigger, matching how this schema already hand-syncs denormalized fields
 * elsewhere (e.g. stores.is_approved/approved_at). Nothing customer-facing
 * currently reads this column (confirmed via repo-wide grep), but it's kept
 * in sync anyway as a cheap single-field convenience for any future reader
 * that doesn't want to join store_images for a quick cover thumbnail.
 */
export async function syncStoreCoverImage(storeId: string) {
  const { data: cover } = await supabaseAdmin
    .from('store_images')
    .select('url')
    .eq('store_id', storeId)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  await supabaseAdmin
    .from('stores')
    .update({ image_url: cover?.url ?? null, updated_at: new Date().toISOString() })
    .eq('id', storeId);
}

/** List a store's gallery images, ordered. */
export async function getStoreImages(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const { data, error } = await supabaseAdmin
      .from('store_images')
      .select('*')
      .eq('store_id', storeId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) {
      console.error('❌ getStoreImages error:', error);
      return sendError(res, 'storeOwner.getStoreImages', 'Could not load the store images', error, undefined, { success: false });
    }

    res.json({ success: true, images: data ?? [] });
  } catch (error) {
    return sendError(res, 'storeOwner.getStoreImages', 'Could not load store images', error, undefined, { success: false });
  }
}

/**
 * POST /store-owner/upload-url
 *   { kind: 'store_image', store_id, content_type } — a gallery photo for a store
 *     the caller owns and that is approved (addStoreImage, which records it,
 *     requires the same);
 *   { kind: 'owner_photo', content_type } — the owner's own photo (no store
 *     needed: signup uploads it before the store is approved).
 * Returns a one-photo upload token for a fresh path in that store's / owner's
 * folder; the app uploads with uploadToSignedUrl and then records the
 * public_url as before. Replaces the anon-key uploads the buckets had to
 * allow (services/imageUploadUrls.ts).
 */
export async function getImageUploadUrl(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const kind = req.body?.kind;
    if (kind === 'owner_photo') {
      const upload = await createImageUploadUrl('store-owner-images', userId, req.body?.content_type, 'avatar-');
      return res.json({ success: true, ...upload });
    }
    if (kind === 'store_image') {
      const storeId = typeof req.body?.store_id === 'string' ? req.body.store_id : '';
      if (!storeId || !(await assertOwnsApprovedStore(storeId, userId))) {
        return res.status(403).json({ success: false, error: 'Store not found, not owned by you, or not yet approved' });
      }
      const upload = await createImageUploadUrl('store-images', storeId, req.body?.content_type);
      return res.json({ success: true, ...upload });
    }
    return res.status(400).json({ success: false, error: "kind must be 'store_image' or 'owner_photo'" });
  } catch (error) {
    return sendError(res, 'storeOwner.getImageUploadUrl', 'Could not prepare the photo upload', error, undefined, { success: false });
  }
}

/**
 * Register a newly-uploaded image as the next slot in the store's gallery.
 * The file itself is already uploaded directly to Storage by the app (same
 * anon-key flow as before — see lib/storage.ts) before calling this; this
 * endpoint only records it in `store_images` and re-syncs the cover column.
 */
export async function addStoreImage(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    if (!(await assertOwnsApprovedStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found, not owned by you, or not yet approved' });
    }

    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!url) {
      return res.status(400).json({ success: false, error: 'url is required' });
    }
    const storagePath = storagePathFromUrl(url);
    if (!storagePath) {
      return res.status(400).json({ success: false, error: 'url is not a recognized store-images Storage URL' });
    }

    const { count } = await supabaseAdmin
      .from('store_images')
      .select('id', { count: 'exact', head: true })
      .eq('store_id', storeId);

    if ((count ?? 0) >= MAX_STORE_IMAGES) {
      return res.status(400).json({ success: false, error: `A store can have at most ${MAX_STORE_IMAGES} images. Remove one before adding another.` });
    }

    const { data: inserted, error: insertErr } = await supabaseAdmin
      .from('store_images')
      .insert({ store_id: storeId, url, storage_path: storagePath, sort_order: count ?? 0, status: 'pending' })
      .select()
      .single();

    if (insertErr) {
      console.error('❌ addStoreImage error:', insertErr);
      return sendError(res, 'storeOwner.addStoreImage', 'Could not add the store image', insertErr, undefined, { success: false });
    }

    await syncStoreCoverImage(storeId);

    const storeName = await getStoreName(storeId);
    await notifyAdmins(
      'store_image_added',
      'Store photo added',
      `${storeName} added a new storefront photo.`,
      { store_id: storeId, image_id: inserted.id }
    );

    res.json({ success: true, image: inserted });
  } catch (error) {
    return sendError(res, 'storeOwner.addStoreImage', 'Could not add store image', error, undefined, { success: false });
  }
}

/** Remove one image from the gallery (row + underlying Storage object). */
export async function deleteStoreImage(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { id: storeId, imageId } = req.params;
    if (!(await assertOwnsApprovedStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found, not owned by you, or not yet approved' });
    }

    const { data: image, error: fetchErr } = await supabaseAdmin
      .from('store_images')
      .select('id, storage_path')
      .eq('id', imageId)
      .eq('store_id', storeId)
      .maybeSingle();

    if (fetchErr || !image) {
      return res.status(404).json({ success: false, error: 'Image not found' });
    }

    const { error: deleteErr } = await supabaseAdmin
      .from('store_images')
      .delete()
      .eq('id', imageId);

    if (deleteErr) {
      console.error('❌ deleteStoreImage error:', deleteErr);
      return sendError(res, 'storeOwner.deleteStoreImage', 'Could not delete the store image', deleteErr, undefined, { success: false });
    }

    // Best-effort — an orphaned Storage object is a much smaller problem than
    // failing the delete the shopkeeper is actively waiting on. Storage calls
    // report failure via a returned `error`, not a rejection, so check both.
    try {
      const { error: storageErr } = await supabaseAdmin.storage.from(STORE_IMAGES_BUCKET).remove([image.storage_path]);
      if (storageErr) console.error('❌ deleteStoreImage storage cleanup error:', storageErr);
    } catch (err) {
      console.error('❌ deleteStoreImage storage cleanup error:', err);
    }

    await syncStoreCoverImage(storeId);

    const storeName = await getStoreName(storeId);
    await notifyAdmins(
      'store_image_removed',
      'Store photo removed',
      `${storeName} removed a storefront photo.`,
      { store_id: storeId, image_id: imageId }
    );

    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'storeOwner.deleteStoreImage', 'Could not delete store image', error, undefined, { success: false });
  }
}

type UploadedFile = { buffer: Buffer; mimetype: string; size: number };

async function assertOwnsStore(storeId: string, userId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from('stores')
    .select('id')
    .eq('id', storeId)
    .eq('owner_id', userId)
    .is('deleted_at', null)
    .maybeSingle();
  return !!data;
}

/**
 * Like assertOwnsStore, but also requires the store to currently be
 * `is_approved` — for customer-facing storefront actions (adding/removing
 * gallery photos) where a suspended store's owner shouldn't be able to keep
 * managing what customers see, same reasoning as deleteStoreProduct /
 * updateProductQuantity / updateProductActiveState above. Not used for
 * verification-document or billing routes, which must stay reachable
 * regardless of approval state so a suspended/pending shopkeeper can still
 * fix the documents admin is waiting on. Found 2026-10-01 during an
 * access-control audit (backlog item 8's shopkeeper side).
 */
async function assertOwnsApprovedStore(storeId: string, userId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from('stores')
    .select('id')
    .eq('id', storeId)
    .eq('owner_id', userId)
    .eq('is_approved', true)
    .is('deleted_at', null)
    .maybeSingle();
  return !!data;
}

/**
 * Editing or removing an *onboarding-required* verification document
 * (Aadhaar/PAN — see ONBOARDING_REQUIRED_DOC_TYPES) after the store has
 * already been approved sends it back for full re-verification — same as a
 * manual admin revoke (is_approved false, approved_at/approved_by cleared) —
 * since the identity documents admin signed off on are no longer what's on
 * file. Trade License/GST/FSSAI are optional and post-approval-only by
 * design (collected from the profile screen once the shopkeeper is already
 * live), so editing *those* never suspends the store — admin never reviewed
 * them as a condition of approval in the first place. Returns whether the
 * store was suspended by this call (was approved, now isn't), plus its name
 * — fetched in the same round-trip since every caller needs both (the name
 * for the admin-notification message).
 *
 * Also doubles as the thing that keeps `stores.updated_at` honest for a
 * document event on a store that ISN'T yet approved (the common case during
 * onboarding) — `stores`'s own `BEFORE UPDATE` trigger only stamps
 * `updated_at` when a `stores` row is actually written, and neither
 * `store_verification_documents` inserts/deletes touch that row on their
 * own. Without this, uploading documents during normal pre-approval
 * onboarding never bumped `stores.updated_at` at all (found 2026-08-04).
 */
export async function suspendStoreIfApprovedAndGetName(
  storeId: string,
  docType: DocType
): Promise<{ suspended: boolean; name: string }> {
  const { data: store } = await supabaseAdmin
    .from('stores')
    .select('name, is_approved')
    .eq('id', storeId)
    .maybeSingle();

  const name = store?.name || 'A store';

  if (!store?.is_approved || !ONBOARDING_REQUIRED_DOC_TYPES.has(docType)) {
    // Not approved yet, or this is an optional post-approval-only document
    // type — no suspension to do, but still a real "this store was touched"
    // event worth reflecting in updated_at.
    await supabaseAdmin
      .from('stores')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', storeId);
    return { suspended: false, name };
  }

  // Checked — this revokes approval when a required identity document is
  // removed. A silent failure here would leave is_approved: true in the DB
  // while every caller believes (and tells the admin/store) the store was
  // just suspended — the store would keep operating as approved with no
  // trace that the demotion never actually happened.
  const { error: suspendErr } = await supabaseAdmin
    .from('stores')
    .update({ is_approved: false, approved_at: null, approved_by: null, updated_at: new Date().toISOString() })
    .eq('id', storeId);
  if (suspendErr) {
    console.error('❌ Failed to suspend store after document removal:', suspendErr, { storeId, docType });
    throw suspendErr;
  }

  return { suspended: true, name };
}

/**
 * Atomically flips stores.verification_submitted_at from NULL to now() the
 * first time all required onboarding documents (Aadhaar front/back + PAN
 * front/back — Trade License/GST/FSSAI are optional and post-approval-only,
 * see ONBOARDING_REQUIRED_DOC_TYPES) are uploaded, returning true only for
 * whichever call actually performed that flip. Backed by a Postgres function
 * (mark_verification_submitted_if_ready, migration 20260803000000, updated
 * 20260930060000 to count 4 instead of 7) that locks the store row FOR
 * UPDATE before deciding — this is what makes it safe to call on every save
 * without a "was this the first upload for this slot" check in Node: two
 * concurrent requests completing the last 2 empty slots both call this, but
 * only one can win the row lock first and see
 * `verification_submitted_at IS NULL`, so only one ever gets `true` back.
 */
async function markVerificationSubmittedIfReady(storeId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc('mark_verification_submitted_if_ready', {
    p_store_id: storeId,
  });
  if (error) {
    console.error('❌ markVerificationSubmittedIfReady error:', error);
    return false;
  }
  return !!data;
}

/**
 * Store name for a notification message, with no suspend side effect —
 * unlike suspendStoreIfApprovedAndGetName above, which is specifically for
 * the harsher document-edit-after-approval flow. Image changes (owner photo,
 * storefront gallery) are lower-stakes by design and shouldn't suspend the
 * store, just inform admins.
 */
async function getStoreName(storeId: string): Promise<string> {
  const { data } = await supabaseAdmin.from('stores').select('name').eq('id', storeId).maybeSingle();
  return data?.name || 'A store';
}

/** Best-effort — a notification failure should never block the shopkeeper's request. */
async function notifyAdmins(type: string, title: string, message: string, data: Record<string, unknown>) {
  try {
    await supabaseAdmin.from('admin_notifications').insert({ type, title, message, data });
  } catch (error) {
    console.error(`❌ notifyAdmins (${type}) error:`, error);
  }
}

/**
 * List the required verification documents for the caller's store, each
 * with a freshly signed URL (never a stored permanent one — the bucket is
 * private).
 */
export async function getVerificationDocuments(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const { data: rows, error } = await supabaseAdmin
      .from('store_verification_documents')
      .select('*')
      .eq('store_id', storeId);

    if (error) {
      console.error('❌ getVerificationDocuments error:', error);
      return sendError(res, 'storeOwner.getVerificationDocuments', 'Could not load the verification documents', error, undefined, { success: false });
    }

    const byType = new Map((rows ?? []).map((r) => [r.doc_type, r]));

    const documents = await Promise.all(
      DOC_TYPES.map(async (docType) => {
        const row = byType.get(docType);
        let url: string | null = null;
        if (row?.storage_path) {
          const { data: signed } = await supabaseAdmin.storage
            .from(VERIFICATION_DOCS_BUCKET)
            .createSignedUrl(row.storage_path, SIGNED_URL_TTL_SECONDS);
          url = signed?.signedUrl ?? null;
        }
        return {
          doc_type: docType,
          number: row?.number ?? null,
          url,
          status: row?.status ?? null,
          rejection_reason: row?.rejection_reason ?? null,
          uploaded_at: row?.uploaded_at ?? null,
          reviewed_at: row?.reviewed_at ?? null,
          approved_at: row?.approved_at ?? null,
          file_size: row?.file_size ?? null,
        };
      })
    );

    res.json({ success: true, documents });
  } catch (error) {
    return sendError(res, 'storeOwner.getVerificationDocuments', 'Could not load the verification documents', error, undefined, { success: false });
  }
}

/**
 * Save one verification document — proxies the file upload through this
 * server (service-role Storage write) instead of letting the app write to
 * Storage directly, since the app has no real Supabase Auth session to scope
 * a client-side storage policy to. Always resets status to 'pending' so a
 * re-upload after a rejection goes back into review.
 */
export async function saveVerificationDocument(req: Request, res: Response) {
  try {
    // Already resolved by requireStoreOwnerAuth (storeOwner.routes.ts), which runs
    // before multer on this route specifically so an unauthenticated upload is
    // rejected before its file body is parsed at all.
    const userId = req.storeOwnerId!;

    const { id: storeId, docType } = req.params;
    if (!isDocType(docType)) {
      return res.status(400).json({ success: false, error: 'Invalid document type' });
    }
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const number = typeof req.body?.number === 'string' ? req.body.number.trim().toUpperCase() : '';
    const file = (req as Request & { file?: UploadedFile }).file;

    if (!number && !file) {
      return res.status(400).json({ success: false, error: 'Provide a document number and/or file' });
    }

    if (number && !validateDocNumber(docType, number)) {
      return res.status(400).json({ success: false, error: docNumberErrorMessage(docType) });
    }

    const { data: existing } = await supabaseAdmin
      .from('store_verification_documents')
      .select('number, storage_path, file_size, approved_at, approved_by')
      .eq('store_id', storeId)
      .eq('doc_type', docType)
      .maybeSingle();

    let storagePath: string | undefined;
    if (file) {
      const ext = ALLOWED_DOC_MIME_TYPES[file.mimetype];
      if (!ext) {
        return res.status(400).json({ success: false, error: 'Unsupported file type' });
      }
      if (!fileMatchesDeclaredExt(file.buffer, ext)) {
        return res.status(400).json({ success: false, error: 'File content does not match its declared type' });
      }
      if (file.size > MAX_DOC_SIZE_BYTES) {
        return res.status(400).json({
          success: false,
          error: `File exceeds ${MAX_DOC_SIZE_BYTES / (1024 * 1024)}MB limit`,
        });
      }
      storagePath = `${storeId}/${docType}.${ext}`;
      const { error: uploadError } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: true });
      if (uploadError) {
        console.error('❌ saveVerificationDocument upload error:', uploadError);
        return sendError(res, 'storeOwner.saveVerificationDocument', 'Could not save the verification document', uploadError, undefined, { success: false });
      }

      // upsert only overwrites an existing object at the exact same path —
      // re-uploading as a different format (e.g. JPG -> PDF) lands at a
      // different path, orphaning the old file unless removed explicitly.
      if (existing?.storage_path && existing.storage_path !== storagePath) {
        const { error: removeError } = await supabaseAdmin.storage
          .from(VERIFICATION_DOCS_BUCKET)
          .remove([existing.storage_path]);
        if (removeError) {
          console.error('❌ saveVerificationDocument old-file cleanup error:', removeError);
        }
      }
    }

    const { data, error } = await supabaseAdmin
      .from('store_verification_documents')
      .upsert(
        {
          store_id: storeId,
          doc_type: docType,
          number: number || existing?.number || null,
          storage_path: storagePath || existing?.storage_path || null,
          file_size: file ? formatFileSize(file.size) : existing?.file_size ?? null,
          status: 'pending',
          rejection_reason: null,
          reviewed_by: null,
          reviewed_at: null,
          // Deliberately NOT reset here — approved_at/approved_by should
          // survive a re-upload so a prior approval's record isn't lost just
          // because the document is back in review.
          approved_at: existing?.approved_at ?? null,
          approved_by: existing?.approved_by ?? null,
          uploaded_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'store_id,doc_type' }
      )
      .select()
      .single();

    if (error) {
      console.error('❌ saveVerificationDocument upsert error:', error);
      return sendError(res, 'storeOwner.saveVerificationDocument', 'Could not save the verification document', error, undefined, { success: false });
    }

    const { suspended: storeSuspended, name: storeName } = await suspendStoreIfApprovedAndGetName(storeId, docType);

    const isFirstUploadForThisSlot = !!file && !existing?.storage_path;
    await notifyAdmins(
      'document_uploaded',
      isFirstUploadForThisSlot ? 'Verification document uploaded' : 'Verification document updated',
      `${storeName} ${isFirstUploadForThisSlot ? 'uploaded' : 'updated'} ${DOC_LABELS[docType]}.`,
      { store_id: storeId, doc_type: docType }
    );

    // Safe to call unconditionally on every save — the DB-side row lock
    // guarantees this only ever returns true once per submission cycle, even
    // if two requests complete the last 2 empty slots concurrently.
    if (await markVerificationSubmittedIfReady(storeId)) {
      await notifyAdmins(
        'verification_submitted',
        'Store ready for verification review',
        `${storeName} has uploaded all required documents and is ready for review.`,
        { store_id: storeId }
      );
    }

    res.json({ success: true, document: data, storeSuspended });
  } catch (error) {
    return sendError(res, 'storeOwner.saveVerificationDocument', 'Could not save the document', error, undefined, { success: false });
  }
}

/**
 * Delete one verification document — removes both the storage object and the
 * DB row so the shopkeeper can start that document over from scratch. The
 * storage removal is best-effort: if it fails, the DB row is still deleted
 * so the shopkeeper isn't stuck unable to re-upload over a stale error.
 */
export async function deleteVerificationDocument(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { id: storeId, docType } = req.params;
    if (!isDocType(docType)) {
      return res.status(400).json({ success: false, error: 'Invalid document type' });
    }
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const { data: existing } = await supabaseAdmin
      .from('store_verification_documents')
      .select('storage_path')
      .eq('store_id', storeId)
      .eq('doc_type', docType)
      .maybeSingle();

    if (!existing) {
      return res.status(404).json({ success: false, error: 'No document uploaded for this type' });
    }

    if (existing.storage_path) {
      const { error: removeError } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .remove([existing.storage_path]);
      if (removeError) {
        console.error('❌ deleteVerificationDocument storage remove error:', removeError);
      }
    }

    const { error } = await supabaseAdmin
      .from('store_verification_documents')
      .delete()
      .eq('store_id', storeId)
      .eq('doc_type', docType);

    if (error) {
      console.error('❌ deleteVerificationDocument error:', error);
      return sendError(res, 'storeOwner.deleteVerificationDocument', 'Could not delete the verification document', error, undefined, { success: false });
    }

    // Removing an onboarding-required document (Aadhaar/PAN) ends the current
    // "all required docs complete" submission cycle — clear the flag so a
    // later re-completion fires a fresh "ready for review" notification
    // instead of staying silently suppressed. Trade/GST/FSSAI are optional
    // and never part of that cycle, so removing one leaves the flag alone.
    if (ONBOARDING_REQUIRED_DOC_TYPES.has(docType)) {
      await supabaseAdmin
        .from('stores')
        .update({ verification_submitted_at: null })
        .eq('id', storeId);
    }

    const { suspended: storeSuspended, name: storeName } = await suspendStoreIfApprovedAndGetName(storeId, docType);

    await notifyAdmins(
      'document_removed',
      'Verification document removed',
      `${storeName} removed ${DOC_LABELS[docType]}.`,
      { store_id: storeId, doc_type: docType }
    );

    res.json({ success: true, storeSuspended });
  } catch (error) {
    return sendError(res, 'storeOwner.deleteVerificationDocument', 'Could not delete the document', error, undefined, { success: false });
  }
}

/**
 * Get the caller's store's billing info — owner name (from app_users, for
 * display only), owner photo (already-existing owner_image_url, not a new
 * field), bank details, and a freshly signed URL for the passbook/cheque
 * photo (kept out of store_verification_documents/DOC_TYPES on purpose — see
 * the billing_info migration comment — so it never affects the 7-document
 * completeness count admins rely on for "ready for review").
 */
export async function getBillingInfo(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const storeId = req.params.id;
    const { data: store } = await selectStoreBillingRow(
      storeId,
      'owner_id, owner_image_url, bank_account_number, bank_ifsc_code, bank_branch_name, bank_passbook_storage_path'
    );

    if (!store || store.owner_id !== userId) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const { data: owner } = await supabaseAdmin
      .from('app_users')
      .select('name')
      .eq('id', userId)
      .maybeSingle();

    let passbookUrl: string | null = null;
    if (store.bank_passbook_storage_path) {
      const { data: signed } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .createSignedUrl(store.bank_passbook_storage_path, SIGNED_URL_TTL_SECONDS);
      passbookUrl = signed?.signedUrl ?? null;
    }

    res.json({
      success: true,
      billingInfo: {
        ownerName: owner?.name ?? null,
        ownerImageUrl: store.owner_image_url ?? null,
        bankAccountNumber: store.bank_account_number ?? null,
        bankIfscCode: store.bank_ifsc_code ?? null,
        bankBranchName: store.bank_branch_name ?? null,
        bankAccountHolderName: store.bank_account_holder_name ?? null,
        payoutUpiId: store.payout_upi_id ?? null,
        passbookUrl,
      },
    });
  } catch (error) {
    return sendError(res, 'storeOwner.getBillingInfo', 'Could not load the billing info', error, undefined, { success: false });
  }
}

/**
 * GET /store-owner/stores/:id/payouts — this store's bank transfers (RazorpayX
 * store payouts, storePayouts.service.ts): amount, orders covered, paid / in
 * progress / failed, and the bank UTR once paid.
 */
export async function getStorePayoutHistory(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;
    const storeId = req.params.id;
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }
    const { listForStore } = await import('../services/storePayouts.service.js');
    res.json({ success: true, ...(await listForStore(storeId)) });
  } catch (error) {
    return sendError(res, 'storeOwner.getStorePayoutHistory', 'Could not load your payouts', error, undefined, { success: false });
  }
}

export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const ACCOUNT_HOLDER_PATTERN = /^[A-Za-z][A-Za-z .'&-]{2,119}$/;
// name@handle, e.g. ramesh.das@okhdfcbank or 9876543210@ybl (stored lowercased).
export const UPI_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,255}@[a-z][a-z0-9.-]{1,63}$/;

/**
 * Submit a change to the store's bank/payout details for admin review — does
 * NOT apply anything to `stores` directly. Bank account number and IFSC
 * determine where payouts actually go, higher-stakes than the name/address/
 * phone fields that already went through this same review queue — a
 * shopkeeper (or a compromised shopkeeper session) could previously
 * redirect their own payout account with zero admin visibility. Freely
 * resubmittable while a request is still pending (merges into it via
 * submitProfileChangeRequest) — same as name/address/phone, a shopkeeper
 * can correct a typo'd account number before it's reviewed.
 */
export async function saveBillingInfo(req: Request, res: Response) {
  try {
    // Already resolved by requireStoreOwnerAuth (storeOwner.routes.ts), which runs
    // before multer on this route specifically so an unauthenticated upload is
    // rejected before its file body is parsed at all.
    const userId = req.storeOwnerId!;

    const storeId = req.params.id;
    if (!(await assertOwnsStore(storeId, userId))) {
      return res.status(403).json({ success: false, error: 'Store not found or not owned by you' });
    }

    const bankAccountNumber = typeof req.body?.bank_account_number === 'string' ? req.body.bank_account_number.trim() : undefined;
    const bankIfscCode = typeof req.body?.bank_ifsc_code === 'string' ? req.body.bank_ifsc_code.trim().toUpperCase() : undefined;
    const bankBranchName = typeof req.body?.bank_branch_name === 'string' ? req.body.bank_branch_name.trim() : undefined;
    // Collapsed whitespace: RazorpayX compares this with the bank's own record.
    const bankAccountHolderName = typeof req.body?.bank_account_holder_name === 'string'
      ? req.body.bank_account_holder_name.trim().replace(/\s+/g, ' ')
      : undefined;
    // UPI ID: an alternative (or addition) to the bank account for payouts.
    const payoutUpiId = typeof req.body?.payout_upi_id === 'string' ? req.body.payout_upi_id.trim().toLowerCase() : undefined;
    const file = (req as Request & { file?: UploadedFile }).file;

    // Unlike the IFSC check right below (which has a `&& bankIfscCode` truthy
    // guard), this one previously fired even on an empty string — blocking a
    // shopkeeper who only wants to upload the passbook photo first (leaving
    // account number/IFSC/branch blank, intending to add them later) with a
    // confusing "must be 6-20 digits" error on a field they never touched.
    if (bankAccountNumber !== undefined && bankAccountNumber && !/^[0-9]{6,20}$/.test(bankAccountNumber)) {
      return res.status(400).json({ success: false, error: 'Bank account number must be 6-20 digits' });
    }
    if (bankIfscCode !== undefined && bankIfscCode && !IFSC_PATTERN.test(bankIfscCode)) {
      return res.status(400).json({ success: false, error: 'Invalid IFSC code — expected format e.g. SBIN0001234' });
    }
    if (bankAccountHolderName !== undefined && bankAccountHolderName && !ACCOUNT_HOLDER_PATTERN.test(bankAccountHolderName)) {
      return res.status(400).json({ success: false, error: 'Account holder name must be 3-120 letters, spaces or . \' & -' });
    }
    if (payoutUpiId !== undefined && payoutUpiId && !UPI_ID_PATTERN.test(payoutUpiId)) {
      return res.status(400).json({ success: false, error: 'Invalid UPI ID — expected format e.g. name@okhdfcbank' });
    }

    const { data: store } = await selectStoreBillingRow(
      storeId,
      'name, bank_account_number, bank_ifsc_code, bank_branch_name, bank_passbook_storage_path'
    );
    if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

    const changes: Record<string, { old: string | null; new: string }> = {};
    if (bankAccountNumber !== undefined && bankAccountNumber !== (store.bank_account_number ?? '')) {
      changes.bank_account_number = { old: store.bank_account_number ?? null, new: bankAccountNumber };
    }
    if (bankIfscCode !== undefined && bankIfscCode !== (store.bank_ifsc_code ?? '')) {
      changes.bank_ifsc_code = { old: store.bank_ifsc_code ?? null, new: bankIfscCode };
    }
    if (bankBranchName !== undefined && bankBranchName !== (store.bank_branch_name ?? '')) {
      changes.bank_branch_name = { old: store.bank_branch_name ?? null, new: bankBranchName };
    }
    if (bankAccountHolderName !== undefined && bankAccountHolderName !== (store.bank_account_holder_name ?? '')) {
      changes.bank_account_holder_name = { old: store.bank_account_holder_name ?? null, new: bankAccountHolderName };
    }
    if (payoutUpiId !== undefined && payoutUpiId !== (store.payout_upi_id ?? '')) {
      changes.payout_upi_id = { old: store.payout_upi_id ?? null, new: payoutUpiId };
    }

    if (file) {
      const ext = ALLOWED_DOC_MIME_TYPES[file.mimetype];
      if (!ext) {
        return res.status(400).json({ success: false, error: 'Unsupported file type' });
      }
      if (!fileMatchesDeclaredExt(file.buffer, ext)) {
        return res.status(400).json({ success: false, error: 'File content does not match its declared type' });
      }
      if (file.size > MAX_DOC_SIZE_BYTES) {
        return res.status(400).json({ success: false, error: `File exceeds ${MAX_DOC_SIZE_BYTES / (1024 * 1024)}MB limit` });
      }
      // Uploaded immediately (same as before) — the file sitting in storage is
      // harmless on its own; only pointing stores.bank_passbook_storage_path
      // at it needs review, same treatment as the account number/IFSC above.
      // A fresh timestamped path (not the old fixed "passbook_cheque.<ext>")
      // so a pending-but-not-yet-approved upload can never silently replace
      // whatever the currently-approved passbook photo points to.
      const storagePath = `${storeId}/passbook_cheque_${Date.now()}.${ext}`;
      const { error: uploadError } = await supabaseAdmin.storage
        .from(VERIFICATION_DOCS_BUCKET)
        .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: true });
      if (uploadError) {
        console.error('❌ saveBillingInfo upload error:', uploadError);
        return sendError(res, 'storeOwner.saveBillingInfo', 'Could not save the billing info', uploadError, undefined, { success: false });
      }
      changes.bank_passbook_storage_path = { old: store.bank_passbook_storage_path ?? null, new: storagePath };
    }

    const result = await submitProfileChangeRequest(storeId, BILLING_CHANGE_FIELDS, changes);
    if (result.cancelled) {
      return res.json({ success: true, cancelled: true, request: null });
    }
    if (!result.saved) {
      return res.status(400).json({ success: false, error: 'No changes to submit' });
    }

    const fieldList = Object.keys(changes).join(', ');
    await notifyAdmins(
      'profile_change_request',
      'Store Billing Change Requested',
      `${store.name || 'A store'} requested a change to: ${fieldList}`,
      { storeId, requestId: result.saved.id, changes }
    );

    res.json({ success: true, request: result.saved });
  } catch (error) {
    return sendError(res, 'storeOwner.saveBillingInfo', 'Could not submit the billing change', error, undefined, { success: false });
  }
}

/**
 * Register shopkeeper's Expo push token.
 * Stores the token on all stores owned by the authenticated shopkeeper so the
 * backend can reach them when a new order arrives.
 */
export async function registerPushToken(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    // pushToken: null explicitly clears the stored token (called on logout, so a
    // shared device doesn't keep delivering this shopkeeper's order notifications
    // to whoever logs in next) — distinct from omitting the field, which is still
    // rejected as a client error.
    const { pushToken } = req.body as { pushToken?: string | null };
    if (pushToken === undefined) return res.status(400).json({ success: false, error: 'pushToken required' });

    // .select('id') turns this into an UPDATE ... RETURNING, so a write that's
    // silently filtered to 0 rows (e.g. by RLS, if this ever runs under
    // anything other than service_role) surfaces as an empty array instead of
    // a bare "success" with nothing actually persisted — this exact silent
    // failure mode is why every store's expo_push_token was null in
    // production despite the app reporting successful registration every
    // time (see riderAuthBridge.service.ts's session-leakage fix).
    const { data: updated, error } = await supabaseAdmin
      .from('stores')
      .update({ expo_push_token: pushToken })
      .eq('owner_id', userId)
      .select('id');

    if (error) {
      console.error('❌ registerPushToken update failed:', error);
      return sendError(res, 'storeOwner.registerPushToken', 'Could not register push token', error, undefined, { success: false });
    }
    if (!updated || updated.length === 0) {
      console.error(`❌ registerPushToken: no store row updated for owner_id ${userId}`);
      return sendError(res, 'storeOwner.registerPushToken', 'Could not register push token', undefined, undefined, { success: false });
    }
    // This phone now belongs to this owner's stores only (B44): another
    // owner's stores keep sending their new-order alerts here otherwise.
    await releasePushTokenElsewhere('stores', 'owner_id', userId, pushToken);

    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'storeOwner.registerPushToken', 'Could not register push token', error, undefined, { success: false });
  }
}

/**
 * Update notification preferences for the authenticated shopkeeper.
 * The mobile app already persists these locally in AsyncStorage; this endpoint
 * lets the backend store them for future server-driven preference gating.
 */
export async function updateNotificationPreferences(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    // Preferences are stored in the app_users metadata column if it exists,
    // otherwise this is a no-op acknowledgement (mobile already persists locally).
    const preferences = req.body as Record<string, unknown>;
    await supabaseAdmin
      .from('app_users')
      .update({ notification_preferences: preferences })
      .eq('id', userId)
      .eq('role', 'shopkeeper');

    res.json({ success: true });
  } catch (error: any) {
    console.error('❌ updateNotificationPreferences error:', error);
    // Non-fatal — mobile stores preferences locally too.
    res.json({ success: true });
  }
}

/**
 * List in-app notifications for all stores owned by the authenticated shopkeeper.
 */
export async function getStoreNotifications(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { data: stores } = await supabaseAdmin.from('stores').select('id').eq('owner_id', userId);
    const storeIds = (stores || []).map((s: any) => s.id);
    if (storeIds.length === 0) return res.json([]);

    const { unreadOnly } = req.query;
    let query = supabaseAdmin
      .from('notifications')
      .select('*')
      .eq('recipient_type', 'store')
      .in('recipient_id', storeIds)
      .order('created_at', { ascending: false })
      .limit(100);
    if (unreadOnly === 'true') query = query.eq('is_read', false);

    const { data, error } = await query;
    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    return sendError(res, 'storeOwner.getStoreNotifications', 'Could not load the notifications', error, undefined, { success: false });
  }
}

/**
 * Mark a single store notification as read.
 */
export async function markStoreNotificationRead(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { data: stores } = await supabaseAdmin.from('stores').select('id').eq('owner_id', userId);
    const storeIds = (stores || []).map((s: any) => s.id);
    if (storeIds.length === 0) return res.status(404).json({ success: false, error: 'Notification not found' });

    const { notificationId } = req.params;
    // Scoped to this shopkeeper's own stores so one shopkeeper can't flip
    // is_read on another store's notification by guessing an id.
    const { error } = await supabaseAdmin
      .from('notifications')
      .update({ is_read: true })
      .eq('id', notificationId)
      .eq('recipient_type', 'store')
      .in('recipient_id', storeIds);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'storeOwner.markStoreNotificationRead', 'Could not mark notification as read', error, undefined, { success: false });
  }
}

/**
 * Mark all notifications read for every store owned by the authenticated shopkeeper.
 */
export async function markAllStoreNotificationsRead(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { data: stores } = await supabaseAdmin.from('stores').select('id').eq('owner_id', userId);
    const storeIds = (stores || []).map((s: any) => s.id);
    if (storeIds.length === 0) return res.json({ success: true });

    const { error } = await supabaseAdmin
      .from('notifications')
      .update({ is_read: true })
      .eq('recipient_type', 'store')
      .in('recipient_id', storeIds)
      .eq('is_read', false);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'storeOwner.markAllStoreNotificationsRead', 'Could not mark all notifications as read', error, undefined, { success: false });
  }
}

/**
 * Persists a shopkeeper's Help & Support message and broadcasts it to the
 * admin_notifications feed (the same channel already used for approve/reject/
 * review actions, so it shows up on admins' existing bell/NotificationsPage
 * in real time, no new polling mechanism needed) — previously this screen's
 * "Send" button was a fake `setTimeout`, and nothing was ever transmitted
 * anywhere.
 */
export async function createSupportMessage(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { message, store_id: requestedStoreId } = req.body as { message?: string; store_id?: string };
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Message is required' });
    }

    // Multi-store owners: file the message under the store they're working in
    // (the app sends its selected store). Validated against the caller's own
    // live stores; anything else falls back to their first store, as before.
    const [{ data: user }, { data: stores }] = await Promise.all([
      supabaseAdmin.from('app_users').select('name, phone').eq('id', userId).maybeSingle(),
      supabaseAdmin.from('stores').select('id, name').eq('owner_id', userId).is('deleted_at', null).order('created_at', { ascending: true }),
    ]);
    const store = (requestedStoreId && stores?.find((s: { id: string }) => s.id === requestedStoreId)) || stores?.[0];

    const { data: inserted, error } = await supabaseAdmin
      .from('support_messages')
      .insert({
        sender_role: 'shopkeeper',
        sender_id: userId,
        sender_name: (user as any)?.name || null,
        sender_phone: (user as any)?.phone || null,
        store_id: store?.id || null,
        message: message.trim(),
      })
      .select('id')
      .single();
    if (error) throw error;

    const senderLabel = (user as any)?.name || store?.name || 'A shopkeeper';
    await supabaseAdmin.from('admin_notifications').insert({
      type: 'support_message',
      title: `Support message from ${senderLabel}`,
      message: message.trim().slice(0, 200),
      data: { support_message_id: inserted.id, store_id: store?.id || null, store_name: store?.name || null, sender_phone: (user as any)?.phone || null },
    });

    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'storeOwner.createSupportMessage', 'Could not send the message', error, undefined, { success: false });
  }
}

/**
 * A shopkeeper's own submitted messages, including any admin reply — the
 * "does the user ever see the response" half of the support flow, which
 * previously had no answer at all (admin had no way to reply, so there was
 * nothing to surface here either). Found 2026-08-11 during a support-flow audit.
 */
export async function getMySupportMessages(req: Request, res: Response) {
  try {
    const userId = await resolveShopkeeperFromToken(req, res);
    if (!userId) return;

    const { data, error } = await supabaseAdmin
      .from('support_messages')
      .select('id, message, status, admin_reply, replied_at, created_at')
      .eq('sender_role', 'shopkeeper')
      .eq('sender_id', userId)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) throw error;

    res.json({ success: true, messages: data || [] });
  } catch (error) {
    return sendError(res, 'storeOwner.getMySupportMessages', 'Could not load the messages', error, undefined, { success: false });
  }
}
