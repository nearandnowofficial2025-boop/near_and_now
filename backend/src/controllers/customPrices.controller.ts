/**
 * Shops changing the price of their own custom items (2026-12-02).
 *
 * An admin turns the switch on per store (stores.can_edit_custom_prices). A
 * shop with it on may then change the MRP and selling price of an item that
 * came from its own approved custom-product submission. The rules and the
 * write live in the set_custom_product_price database function
 * (supabase/migrations/20261202010000_custom_price_editing.sql); the list
 * endpoint here applies the same rules so the app can show which items are
 * open and why the others are not.
 */
import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { sendError, AppError } from '../utils/httpError.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_CUSTOM_PRICE = 100000;

/** Refusals raised by set_custom_product_price, as a status and a sentence for the shopkeeper. */
export const PRICE_REFUSALS: Record<string, { status: number; message: string }> = {
  INVALID_PRICE: { status: 400, message: 'Enter a selling price above 0 that is not more than the MRP.' },
  PRICE_EDIT_NOT_ALLOWED: { status: 403, message: 'Price changes are not turned on for your shop. Ask Near & Now support to turn them on.' },
  ITEM_NOT_FOUND: { status: 404, message: 'This item is no longer in your shop.' },
  NOT_CUSTOM_ITEM: { status: 403, message: 'You can only change the price of items you added yourself.' },
  PRICE_LOCKED: { status: 409, message: 'The price of this item is set elsewhere and cannot be changed here.' },
  SHARED_ITEM: { status: 409, message: 'Other shops also sell this item, so its price can only be changed by Near & Now.' },
};

/** Why an item's price cannot be changed, or null when it can. Mirrors set_custom_product_price. */
export function lockedReason(item: { is_active?: boolean | null; is_loose?: boolean | null; fees_waived?: boolean | null }, soldByOtherShops: boolean): string | null {
  if (item.is_active !== true) return 'This item is switched off in the catalogue.';
  if (item.is_loose === true) return 'Loose items follow the daily loose price.';
  if (item.fees_waived === true) return PRICE_REFUSALS.PRICE_LOCKED.message;
  if (soldByOtherShops) return PRICE_REFUSALS.SHARED_ITEM.message;
  return null;
}

/** Checks a price pair before it reaches the database; returns the rounded pair. */
export function checkPrices(base: unknown, selling: unknown): { base: number; selling: number } {
  const b = Math.round(Number(base) * 100) / 100;
  const s = Math.round(Number(selling) * 100) / 100;
  if (base === null || base === '' || selling === null || selling === '' || !Number.isFinite(b) || !Number.isFinite(s)) {
    throw new AppError('Enter the MRP and the selling price.', 400);
  }
  if (s <= 0 || s > b) throw new AppError(PRICE_REFUSALS.INVALID_PRICE.message, 400);
  if (b > MAX_CUSTOM_PRICE) throw new AppError(`The MRP cannot be more than ₹${MAX_CUSTOM_PRICE}.`, 400);
  return { base: b, selling: s };
}

/** True for "that column/table/function does not exist": the migration has not been run yet. */
function migrationMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return ['42703', '42P01', '42883', 'PGRST204', 'PGRST205', 'PGRST202'].includes(String(error.code)) ||
    /can_edit_custom_prices|custom_price_changes|set_custom_product_price/.test(error.message ?? '') && /does not exist|could not find/i.test(error.message ?? '');
}

/** Whether a store has the switch on. False (not an error) before the migration is run. */
export async function storeCanEditCustomPrices(storeId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from('stores').select('can_edit_custom_prices').eq('id', storeId).maybeSingle();
  if (error) {
    if (migrationMissing(error)) return false;
    throw error;
  }
  return data?.can_edit_custom_prices === true;
}

/** The approved store the shopkeeper is acting for: ?store_id / body.store_id, else their default store. */
function shopStoreId(req: Request): string {
  const requested = (req.body?.store_id ?? req.query?.store_id) as string | undefined;
  const approved = req.shopkeeperApprovedStoreIds ?? [];
  if (requested) {
    if (!approved.includes(requested)) throw new AppError('Store not found', 404);
    return requested;
  }
  const fallback = req.shopkeeperStoreId;
  if (!fallback || !approved.includes(fallback)) throw new AppError('Store not approved', 403);
  return fallback;
}

/** A store's own custom items that it still sells, each with whether its price is open. */
async function customItemsFor(storeId: string) {
  const { data: subs, error: subsErr } = await supabaseAdmin
    .from('product_submissions')
    .select('master_product_id')
    .eq('store_id', storeId)
    .eq('status', 'approved')
    .not('master_product_id', 'is', null);
  if (subsErr) throw subsErr;
  const masterIds = [...new Set((subs ?? []).map((s: any) => s.master_product_id as string))];
  if (!masterIds.length) return [];

  const [mine, others] = await Promise.all([
    supabaseAdmin
      .from('products')
      .select('id, master_product_id, is_active, master_products(name, brand, unit, image_url, base_price, discounted_price, is_loose, is_active, fees_waived, updated_at)')
      .eq('store_id', storeId)
      .in('master_product_id', masterIds)
      .is('deleted_at', null),
    supabaseAdmin
      .from('products')
      .select('master_product_id, stores!inner(deleted_at)')
      .in('master_product_id', masterIds)
      .neq('store_id', storeId)
      .is('deleted_at', null)
      .is('stores.deleted_at', null),
  ]);
  if (mine.error) throw mine.error;
  if (others.error) throw others.error;
  const shared = new Set((others.data ?? []).map((r: any) => r.master_product_id as string));

  return (mine.data ?? [])
    .filter((row: any) => row.master_products)
    .map((row: any) => {
      const m = row.master_products;
      const reason = lockedReason(m, shared.has(row.master_product_id));
      return {
        master_product_id: row.master_product_id as string,
        product_id: row.id as string,
        name: m.name as string,
        brand: m.brand ?? null,
        unit: m.unit ?? null,
        image_url: m.image_url ?? null,
        base_price: Number(m.base_price),
        discounted_price: Number(m.discounted_price),
        in_stock: row.is_active === true,
        price_open: reason === null,
        locked_reason: reason,
        price_updated_at: m.updated_at ?? null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Shopkeeper ───────────────────────────────────────────────────────────────

/** GET /shopkeeper/custom-products — the shop's own custom items and whether it may change their prices. */
export async function getShopCustomProducts(req: Request, res: Response) {
  try {
    const storeId = shopStoreId(req);
    const [allowed, items] = await Promise.all([storeCanEditCustomPrices(storeId), customItemsFor(storeId)]);
    res.json({
      success: true,
      store_id: storeId,
      can_edit_prices: allowed,
      max_price: MAX_CUSTOM_PRICE,
      items: items.map((i) => ({ ...i, editable: allowed && i.price_open })),
    });
  } catch (err) {
    return sendError(res, 'customPrices.getShopCustomProducts', 'Could not load your items', err);
  }
}

/** POST /shopkeeper/custom-products/:masterProductId/price {base_price, discounted_price} */
export async function setShopCustomProductPrice(req: Request, res: Response) {
  try {
    const { masterProductId } = req.params;
    if (!UUID_RE.test(String(masterProductId))) throw new AppError(PRICE_REFUSALS.ITEM_NOT_FOUND.message, 404);
    const storeId = shopStoreId(req);
    const { base, selling } = checkPrices(req.body?.base_price, req.body?.discounted_price);

    const { data, error } = await supabaseAdmin.rpc('set_custom_product_price', {
      p_store_id: storeId,
      p_master_product_id: masterProductId,
      p_base_price: base,
      p_discounted_price: selling,
      p_changed_by: req.shopkeeperId ?? null,
    });
    if (error) {
      const code = Object.keys(PRICE_REFUSALS).find((k) => error.message?.includes(k));
      if (code) throw new AppError(PRICE_REFUSALS[code].message, PRICE_REFUSALS[code].status, { code });
      if (migrationMissing(error)) throw new AppError(PRICE_REFUSALS.PRICE_EDIT_NOT_ALLOWED.message, 403, { code: 'PRICE_EDIT_NOT_ALLOWED' });
      throw error;
    }
    const row: any = Array.isArray(data) ? data[0] : data;
    res.json({
      success: true,
      master_product_id: masterProductId,
      base_price: Number(row?.out_base_price ?? base),
      discounted_price: Number(row?.out_discounted_price ?? selling),
      changed: row?.out_changed !== false,
    });
  } catch (err) {
    return sendError(res, 'customPrices.setShopCustomProductPrice', 'Could not change the price', err);
  }
}

// ── Admin (panel and KeepCheck) ──────────────────────────────────────────────

/** The switch, the store's custom items and its latest price changes. */
export async function customPriceSummary(storeId: string) {
  const [enabled, items, changes] = await Promise.all([
    storeCanEditCustomPrices(storeId),
    customItemsFor(storeId),
    supabaseAdmin
      .from('custom_price_changes')
      .select('id, master_product_id, product_name, old_base_price, old_discounted_price, new_base_price, new_discounted_price, created_at')
      .eq('store_id', storeId)
      .order('created_at', { ascending: false })
      .limit(20),
  ]);
  if (changes.error && !migrationMissing(changes.error)) throw changes.error;
  return {
    enabled,
    custom_items: items.length,
    open_items: items.filter((i) => i.price_open).length,
    custom_master_product_ids: items.map((i) => i.master_product_id),
    recent_changes: (changes.data ?? []).map((c: any) => ({
      id: c.id,
      master_product_id: c.master_product_id,
      name: c.product_name,
      old_base_price: Number(c.old_base_price),
      old_discounted_price: Number(c.old_discounted_price),
      new_base_price: Number(c.new_base_price),
      new_discounted_price: Number(c.new_discounted_price),
      at: c.created_at,
    })),
  };
}

/** GET /api/admin/stores/:storeId/custom-price-editing */
export async function adminGetCustomPriceEditing(req: Request, res: Response) {
  try {
    const { storeId } = req.params;
    if (!UUID_RE.test(String(storeId))) throw new AppError('Store not found', 404);
    res.json({ success: true, ...(await customPriceSummary(storeId)) });
  } catch (err) {
    return sendError(res, 'customPrices.adminGetCustomPriceEditing', 'Could not load the price setting', err, undefined, { success: false });
  }
}

/** POST /api/admin/stores/:storeId/custom-price-editing {enabled} */
export async function adminSetCustomPriceEditing(req: Request, res: Response) {
  try {
    const { storeId } = req.params;
    const enabled = req.body?.enabled;
    if (!UUID_RE.test(String(storeId))) throw new AppError('Store not found', 404);
    if (typeof enabled !== 'boolean') throw new AppError('enabled must be true or false', 400);

    const { data, error } = await supabaseAdmin
      .from('stores')
      .update({ can_edit_custom_prices: enabled })
      .eq('id', storeId)
      .is('deleted_at', null)
      .select('id, name');
    if (error) {
      if (migrationMissing(error)) {
        throw new AppError('This needs database migration 20261202010000_custom_price_editing.sql, which has not been run yet.', 409, { code: 'MIGRATION_NEEDED' });
      }
      throw error;
    }
    if (!data?.length) throw new AppError('Store not found', 404);

    const { error: logErr } = await supabaseAdmin.from('audit_logs').insert({
      admin_id: req.adminId,
      action: enabled ? 'STORE_CUSTOM_PRICE_EDITING_ON' : 'STORE_CUSTOM_PRICE_EDITING_OFF',
      resource_type: 'store',
      resource_id: storeId,
      status: 'success',
      new_values: { store_name: data[0].name, can_edit_custom_prices: enabled },
    });
    if (logErr) console.error('audit log write failed (non-blocking):', logErr);

    res.json({ success: true, enabled });
  } catch (err) {
    return sendError(res, 'customPrices.adminSetCustomPriceEditing', 'Could not change the price setting', err, undefined, { success: false });
  }
}
