import type { Request, Response } from 'express';
import { claimKeyFor, claimOrderPlacement, claimStatus, completeOrderPlacement, releaseOrderPlacement } from '../utils/orderPlacementGuard.js';
import { isShutdownActive, SHUTDOWN_CUSTOMER_MESSAGE } from '../services/contingency.service.js';
import {
  databaseService,
  CHECKOUT_PRICE_MISMATCH_MESSAGE,
  CHECKOUT_UPDATE_APP_MESSAGE,
  ItemsUnavailableError,
  OrderOutcomeUnknownError,
} from '../services/database.service.js';
import { AppError } from '../utils/httpError.js';
import { gstinRejectionMessage, verifyGstin, type GstinVerification } from '../services/gstVerification.service.js';

/**
 * Placing an order. Served on two channels that share this code and the
 * one-checkout-one-order claim (utils/orderPlacementGuard.ts):
 *
 *  - POST /api/checkout/place: its own serverless function (checkoutServer.ts),
 *    so it never waits behind the polling traffic of the four apps;
 *  - POST /api/orders/place: the main API, as before. Installed app builds use
 *    it, and newer ones fall back to it when the first channel is slow.
 *
 * The same Idempotency-Key on both channels yields one order.
 */

// A second attempt at a checkout waits this long for the first to finish: 20 x 600 ms.
const HELD_CLAIM_POLLS = 20;
const HELD_CLAIM_POLL_MS = 600;

const ORDER_IN_PROGRESS_MESSAGE = 'Your order is already being placed. Check My Orders in a moment before trying again.';

/** The registry lookup may take 8 s; checkout waits this long, then accepts the number unverified (as when the provider is down). */
export const CHECKOUT_GSTIN_WAIT_MS = 2_500;

async function verifyGstinForCheckout(gstin: string): Promise<GstinVerification> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<GstinVerification>((resolve) => {
    timer = setTimeout(() => resolve({ result: 'unavailable', gstin, reason: 'no answer in time for checkout' }), CHECKOUT_GSTIN_WAIT_MS);
  });
  try {
    return await Promise.race([verifyGstin(gstin), tooSlow]);
  } finally {
    clearTimeout(timer);
  }
}

export async function placeCheckout(req: Request, res: Response) {
  try {
    // Emergency shutdown (services/contingency.service.ts): no new orders until Master Reset.
    if (await isShutdownActive()) {
      return res.status(503).json({ error: SHUTDOWN_CUSTOMER_MESSAGE, code: 'PLATFORM_SHUTDOWN' });
    }
    // Never trust the client-sent user_id — the order must belong to whoever
    // actually authenticated (requireCustomer), not whoever the body claims.
    const body = { ...req.body, user_id: req.customerId };

    // Live GSTIN check (2026-10-02). The route already enforced format +
    // check character; this asks the GST registry. A cancelled/suspended/
    // unknown GSTIN is refused (it would go on a tax invoice), and an Active
    // one gets the registry's legal name instead of whatever was typed. If
    // the check can't run (no key, provider down, out of credits) the order
    // goes through unchanged — checkout is never blocked on the provider.
    if (body.gstin) {
      const v = await verifyGstinForCheckout(body.gstin);
      const rejection = gstinRejectionMessage(v);
      if (rejection) return res.status(400).json({ error: rejection, field: 'gstin' });
      if (v.result === 'active' && v.legalName) body.gstin_business_name = v.legalName;
      if (v.result === 'unavailable') console.warn('[placeCheckout] GSTIN not verified (accepted)', { gstin: v.gstin, reason: v.reason });
    }

    // Customer app builds from 2026-11-17 on send their build number; the
    // checkout uses it to tell an outdated app to update (loose area prices).
    const appBuild = Number(req.headers?.['x-app-build']);
    const client = { appBuild: Number.isInteger(appBuild) && appBuild > 0 ? appBuild : null };

    // One checkout, one order: a second attempt at the same cart while the
    // first is still running waits for it and gets the first one's order.
    const customerId = req.customerId as string;
    const claimKey = claimKeyFor(body, req.headers?.['idempotency-key']);
    let claim = await claimOrderPlacement(customerId, claimKey);
    if (claim.state === 'held') {
      let orderId = claim.orderId;
      for (let i = 0; !orderId && i < HELD_CLAIM_POLLS; i++) {
        await new Promise((resolve) => setTimeout(resolve, HELD_CLAIM_POLL_MS));
        const status = await claimStatus(customerId, claimKey);
        if (status.state === 'placed') orderId = status.orderId;
        if (status.state === 'gone') {
          // The first attempt failed and gave the claim back: this request
          // takes it and places the order now instead of waiting out the loop.
          claim = await claimOrderPlacement(customerId, claimKey);
          if (claim.state === 'held') orderId = claim.orderId;
          else break;
        }
      }
      if (claim.state === 'held' && !orderId) {
        return res.status(409).json({
          error: ORDER_IN_PROGRESS_MESSAGE,
          code: 'ORDER_IN_PROGRESS',
        });
      }
      if (claim.state === 'held' && orderId) {
        const order = await databaseService.placeCheckoutOrder(body, { ...client, knownDuplicateOrderId: orderId });
        // That order had been cancelled, so this placed a new one: the claim now stands for it.
        if (order.id !== orderId) await completeOrderPlacement(customerId, claimKey, order.id);
        return res.status(201).json(order);
      }
    }

    let order;
    // The claim is recorded alongside the last writes of the placement, not after them.
    let recordedOrderId: string | null = null;
    const onPlaced = async (orderId: string) => {
      if (claim.state !== 'claimed') return;
      await completeOrderPlacement(customerId, claimKey, orderId);
      recordedOrderId = orderId;
    };
    try {
      const unfinishedSince = claim.state === 'claimed' ? claim.unfinishedSince : undefined;
      order = await databaseService.placeCheckoutOrder(body, { ...client, onPlaced, ...(unfinishedSince ? { unfinishedSince } : {}) });
    } catch (placeError) {
      // The order may still be written: keep the claim, so a retry waits for it instead of placing another.
      if (claim.state === 'claimed' && !(placeError instanceof OrderOutcomeUnknownError)) await releaseOrderPlacement(customerId, claimKey);
      throw placeError;
    }
    // Not a new order (an earlier one answered): record that one.
    if (claim.state === 'claimed' && recordedOrderId !== order.id) await completeOrderPlacement(customerId, claimKey, order.id);
    res.status(201).json(order);
  } catch (error: unknown) {
    // Not a failure: the order may exist, so the app must not say "Order failed".
    if (error instanceof OrderOutcomeUnknownError) {
      console.error('[placeCheckout] the database did not say whether the order exists; claim kept', { customerId: req.customerId });
      return res.status(409).json({ error: ORDER_IN_PROGRESS_MESSAGE, code: 'ORDER_IN_PROGRESS' });
    }
    // A normal refusal, not a fault (a warning, so it stays out of the error feed). The app needs the ids to offer to
    // take exactly these items out of the cart (B52).
    if (error instanceof ItemsUnavailableError) {
      console.warn('[placeCheckout] refused:', error.message);
      return res.status(400).json({ error: error.message, code: 'ITEMS_UNAVAILABLE', product_ids: error.productIds });
    }
    console.error('Error placing checkout order:', error);
    const msg = error instanceof Error ? error.message : 'Failed to place order';
    // Prices moved under the cart: a 4xx, so every app shows the message
    // (apps replace any 5xx with a generic "something went wrong").
    if (msg === CHECKOUT_PRICE_MISMATCH_MESSAGE || msg === CHECKOUT_UPDATE_APP_MESSAGE) {
      return res.status(409).json({ error: msg, code: 'PRICE_CHANGED' });
    }
    // A refusal that carries its own 4xx (coupon refusals, B19) keeps it: apps replace any 5xx with generic text.
    const status = error instanceof AppError && error.status < 500 ? error.status :
      msg.includes('not available') ||
      msg.includes('No store') ||
      msg.includes('verify delivery') ||
      msg.includes('No valid products') ||
      msg.includes('No items') ||
      msg.includes('verify your email') ||
      msg.includes('Invalid quantity') ||
      msg.includes('Quantity for') ||
      msg.includes('Split payment amounts')
        ? 400
        : 500;
    res.status(status).json({ error: msg });
  }
}

/**
 * GET /api/checkout/ready: the app calls it when the checkout screen opens, so
 * the function has started and its database connection is open before the
 * customer taps Pay. One small database call, cached for 20 s per instance.
 */
export async function checkoutReady(_req: Request, res: Response) {
  const shutdown = await isShutdownActive();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ready: !shutdown });
}
