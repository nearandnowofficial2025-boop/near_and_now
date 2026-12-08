import crypto from 'crypto';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from './database.service.js';
import { fetchJsonWithTimeout, UPSTREAM_TIMEOUTS_MS } from '../utils/fetchWithTimeout.js';
import { razorpayEnv, razorpayEnvName, razorpayKeys } from '../config/razorpay.js';

// Test or live keys, picked by RAZORPAY_MODE (config/razorpay.ts).
const {
  mode: RAZORPAY_MODE,
  keyId: RAZORPAY_KEY_ID,
  keySecret: RAZORPAY_KEY_SECRET,
  webhookSecret: RAZORPAY_WEBHOOK_SECRET,
} = razorpayKeys();
const RAZORPAY_BASE_URL = 'https://api.razorpay.com/v1';
// A key from the other mode pasted into the wrong variable is easy to miss
// until money moves (or doesn't), so say so at startup.
if (RAZORPAY_KEY_ID && RAZORPAY_KEY_ID.startsWith('rzp_test_') !== (RAZORPAY_MODE === 'test')) {
  console.error(`[PAYMENT] RAZORPAY_MODE is "${RAZORPAY_MODE}" but the key id in use starts with "${RAZORPAY_KEY_ID.slice(0, 9)}"`);
}

export class RazorpayApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RazorpayApiError';
  }
}

function razorpayRequest(method: string, path: string, body?: object, idempotencyKey?: string) {
  const credentials = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
  const headers: Record<string, string> = {
    Authorization: `Basic ${credentials}`,
    'Content-Type': 'application/json'
  };
  if (idempotencyKey) {
    headers['X-Razorpay-Idempotency-Key'] = idempotencyKey;
  }
  return fetchJsonWithTimeout<any>('Razorpay', `${RAZORPAY_BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  }, method === 'GET' ? UPSTREAM_TIMEOUTS_MS.razorpayRead : UPSTREAM_TIMEOUTS_MS.razorpay).then(({ response, json }) => {
    if (!response.ok) throw new RazorpayApiError(json?.error?.description || 'Razorpay API error');
    return json;
  });
}

export class PaymentService {
  /**
   * Ensure the app_user behind an internal order has a Razorpay customer_id.
   * Fail-open: any error (lookup, create, persist) is logged and returns null
   * so the caller can proceed without attaching a customer. We never want to
   * block a checkout just because saved-tokens bootstrapping failed.
   */
  private async ensureRazorpayCustomerForOrder(internalOrderId: string, knownCustomerId?: string | null): Promise<string | null> {
    try {
      // The caller usually has the order in hand already: no second read of it.
      let userId = knownCustomerId ?? null;
      if (!userId) {
        const { data: order, error: orderErr } = await supabaseAdmin
          .from('customer_orders')
          .select('customer_id')
          .eq('id', internalOrderId)
          .maybeSingle();
        if (orderErr || !order?.customer_id) {
          if (orderErr) console.warn('[PAYMENT] Customer lookup (order) failed, proceeding without customer_id', { internalOrderId, error: orderErr });
          return null;
        }
        userId = order.customer_id as string;
      }

      const { data: user, error: userErr } = await supabaseAdmin
        .from('app_users')
        .select('id, name, email, phone, razorpay_customer_id')
        .eq('id', userId)
        .maybeSingle();
      if (userErr || !user) {
        if (userErr) console.warn('[PAYMENT] Customer lookup (user) failed, proceeding without customer_id', { userId, error: userErr });
        return null;
      }

      const existing = (user as { razorpay_customer_id?: string | null }).razorpay_customer_id;
      if (existing && typeof existing === 'string' && existing.startsWith('cust_')) {
        console.log('[PAYMENT] Reusing existing Razorpay customer', { internalOrderId, userId, customerId: existing });
        return existing;
      }

      const payload: Record<string, unknown> = {
        name: (user as { name?: string }).name || 'Customer',
        fail_existing: '0'
      };
      const email = (user as { email?: string }).email;
      if (email) payload.email = email;
      const phone = (user as { phone?: string }).phone;
      if (phone) payload.contact = phone;

      console.log('[PAYMENT] Creating new Razorpay customer', {
        internalOrderId,
        userId,
        name: payload.name,
        email: email || null,
        contact: phone || null
      });
      const customer = (await razorpayRequest('POST', '/customers', payload)) as { id?: string };
      const customerId = customer?.id;
      if (!customerId || !customerId.startsWith('cust_')) {
        console.warn('[PAYMENT] Razorpay customer create returned no id', { userId, response: customer });
        return null;
      }
      console.log('[PAYMENT] Razorpay customer created', { internalOrderId, userId, customerId });

      const { error: updateErr } = await supabaseAdmin
        .from('app_users')
        .update({ razorpay_customer_id: customerId, updated_at: new Date().toISOString() })
        .eq('id', userId);
      if (updateErr) {
        console.warn('[PAYMENT] Failed to persist razorpay_customer_id (continuing)', { userId, customerId, error: updateErr });
      } else {
        console.log('[PAYMENT] Persisted razorpay_customer_id on app_users', { userId, customerId });
      }
      return customerId;
    } catch (error) {
      console.warn('[PAYMENT] ensureRazorpayCustomerForOrder failed, proceeding without customer_id', { internalOrderId, error });
      return null;
    }
  }

  // Create a Razorpay order (amount in paise)
  async createPaymentOrder(data: {
    orderId: string;
    amount: number;
    currency: string;
  }, known?: Awaited<ReturnType<typeof databaseService.getOrderPaymentContext>>) {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
      throw new Error('Razorpay credentials not configured');
    }
    // `known`: the order as the controller read it a moment ago for the
    // ownership check. Reading it again here was a wasted round trip on a
    // screen where the customer is waiting for the payment sheet to open.
    const orderCtx = known ?? (await databaseService.getOrderPaymentContext(data.orderId));
    if (!orderCtx) {
      throw new Error('Order not found');
    }

    // For split payments, charge only the UPI portion stored in order notes.
    // For full payments, use the trusted DB total_amount.
    const isSplit = orderCtx.split_upi_amount != null && orderCtx.split_upi_amount > 0;
    const trustedAmountPaise = isSplit
      ? Math.round(orderCtx.split_upi_amount! * 100)
      : Math.round(Number(orderCtx.total_amount || 0) * 100);

    if (!Number.isFinite(trustedAmountPaise) || trustedAmountPaise <= 0) {
      const err = new Error('Invalid order amount in database');
      (err as any).statusCode = 400;
      throw err;
    }
    const clientAmountPaise = Math.round(Number(data.amount || 0) * 100);
    if (clientAmountPaise !== trustedAmountPaise) {
      console.warn('[PAYMENT] Client amount mismatch. Using DB amount.', {
        orderId: data.orderId,
        clientAmountPaise,
        trustedAmountPaise,
        isSplit
      });
    }

    // Attach a Razorpay customer so remember_customer actually tokenizes the method.
    // Fail-open: if we can't get one, still create the order.
    const razorpayCustomerId = await this.ensureRazorpayCustomerForOrder(data.orderId, orderCtx.customer_id);

    const orderBody: Record<string, unknown> = {
      amount: trustedAmountPaise,
      currency: data.currency || 'INR',
      receipt: `rcpt_${data.orderId.slice(0, 20)}`,
      notes: { internal_order_id: data.orderId, is_split_upi: isSplit }
    };
    if (razorpayCustomerId) {
      orderBody.customer_id = razorpayCustomerId;
      console.log('[PAYMENT] Attaching customer_id to Razorpay order', { internalOrderId: data.orderId, customerId: razorpayCustomerId });
    } else {
      console.warn('[PAYMENT] Creating Razorpay order WITHOUT customer_id (saved tokens will not populate)', { internalOrderId: data.orderId });
    }

    // Idempotency key: same order always creates the same Razorpay order on retry
    const idempotencyKey = `ord_${data.orderId}${isSplit ? '_split' : ''}`;
    const order = await razorpayRequest('POST', '/orders', orderBody, idempotencyKey) as any;
    console.log('[PAYMENT] Razorpay order created', {
      internalOrderId: data.orderId,
      razorpayOrderId: order.id,
      customerId: razorpayCustomerId || null,
      amount: order.amount
    });
    return {
      razorpay_order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      status: order.status,
      key_id: RAZORPAY_KEY_ID,
      razorpay_mode: RAZORPAY_KEY_ID.startsWith('rzp_test_') ? ('test' as const) : ('live' as const)
    };
  }

  /**
   * Separate Razorpay order for an "add more items" delta (see
   * order_addition_requests / orderAdditions.controller.ts) — unlike
   * createPaymentOrder, the trusted amount isn't re-derived from
   * customer_orders here; the caller already computed and stored it on the
   * addition-request row at creation time, since that's a different total
   * than the main order's. No split-payment concept applies to this charge.
   */
  async createAdditionPaymentOrder(data: {
    additionRequestId: string;
    customerOrderId: string;
    amount: number; // rupees
  }) {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
      throw new Error('Razorpay credentials not configured');
    }
    const amountPaise = Math.round(data.amount * 100);
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
      const err = new Error('Invalid addition amount');
      (err as any).statusCode = 400;
      throw err;
    }

    const razorpayCustomerId = await this.ensureRazorpayCustomerForOrder(data.customerOrderId);

    const orderBody: Record<string, unknown> = {
      amount: amountPaise,
      currency: 'INR',
      receipt: `addn_${data.additionRequestId.slice(0, 20)}`,
      // Deliberately NOT internal_order_id — processWebhookEvent's
      // payment.authorized/payment.captured/payment.failed handlers all key
      // off that field to update customer_orders, and payment.authorized has
      // no idempotent-skip guard at all. Reusing it here would let this
      // addition payment's own webhook events overwrite the *main* order's
      // payment_status/razorpay_payment_id (e.g. flipping an already-'paid'
      // order back to 'authorized' with the addition's payment id) on every
      // real transaction, since Razorpay fires payment.authorized before/
      // alongside payment.captured for most methods. Addition payments are
      // verified synchronously (verifyAdditionPayment), not via webhook, so
      // the webhook has no legitimate reason to touch customer_orders for
      // these at all — a distinctly-named field ensures every handler's
      // `if (internalOrderId && ...)` guard just skips them.
      notes: { addition_order_id: data.customerOrderId, addition_request_id: data.additionRequestId }
    };
    if (razorpayCustomerId) orderBody.customer_id = razorpayCustomerId;

    // Idempotency key scoped to the addition request, not the order — the
    // main checkout's `ord_<orderId>` key must never collide with this.
    const idempotencyKey = `addn_${data.additionRequestId}`;
    const order = await razorpayRequest('POST', '/orders', orderBody, idempotencyKey) as any;
    console.log('[PAYMENT] Addition Razorpay order created', {
      additionRequestId: data.additionRequestId,
      customerOrderId: data.customerOrderId,
      razorpayOrderId: order.id,
      amount: order.amount
    });
    return {
      razorpay_order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: RAZORPAY_KEY_ID,
      razorpay_mode: RAZORPAY_KEY_ID.startsWith('rzp_test_') ? ('test' as const) : ('live' as const)
    };
  }

  /**
   * Razorpay order for a wallet top-up. Not tied to any customer_orders
   * row — uses a distinct `wallet_topup` notes marker (not
   * `internal_order_id`/`addition_order_id`) for the same reason
   * createAdditionPaymentOrder does: the shared webhook handler's
   * payment.authorized/captured/failed handlers key off those exact fields
   * to mutate customer_orders, and would silently do the wrong thing if a
   * wallet top-up's events were mistaken for an order's.
   */
  async createWalletTopupOrder(userId: string, amountRupees: number) {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
      throw new Error('Razorpay credentials not configured');
    }
    const amountPaise = Math.round(amountRupees * 100);
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
      const err = new Error('Invalid top-up amount');
      (err as any).statusCode = 400;
      throw err;
    }

    const { data: user } = await supabaseAdmin
      .from('app_users')
      .select('id, name, email, phone, razorpay_customer_id')
      .eq('id', userId)
      .maybeSingle();
    const razorpayCustomerId = (user as { razorpay_customer_id?: string | null } | null)?.razorpay_customer_id ?? null;

    const orderBody: Record<string, unknown> = {
      amount: amountPaise,
      currency: 'INR',
      receipt: `wallet_${userId.slice(0, 20)}_${Date.now()}`,
      notes: { wallet_topup: true, user_id: userId },
    };
    if (razorpayCustomerId) orderBody.customer_id = razorpayCustomerId;

    const order = await razorpayRequest('POST', '/orders', orderBody) as any;
    console.log('[PAYMENT] Wallet top-up Razorpay order created', { userId, razorpayOrderId: order.id, amount: order.amount });
    return {
      razorpay_order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: RAZORPAY_KEY_ID,
      razorpay_mode: RAZORPAY_KEY_ID.startsWith('rzp_test_') ? ('test' as const) : ('live' as const),
    };
  }

  /**
   * Saved cards/UPIs for the mobile app "Preferred Payment" section.
   * Shape matches what nearandnowcustomerapp/lib/razorpayService.ts consumes.
   * Returns [] (never throws) when the user has no Razorpay customer yet,
   * on network errors, or on any unexpected Razorpay response.
   */
  async getSavedMethods(userId: string): Promise<Array<{
    tokenId: string;
    method: 'card' | 'upi';
    label: string;
    subLabel?: string;
    network?: string;
    last4?: string;
  }>> {
    try {
      if (!userId) return [];
      const { data: user, error } = await supabaseAdmin
        .from('app_users')
        .select('razorpay_customer_id')
        .eq('id', userId)
        .maybeSingle();
      if (error) {
        console.warn('[PAYMENT] getSavedMethods: app_users lookup failed', { userId, error });
        return [];
      }
      const customerId = (user as { razorpay_customer_id?: string | null } | null)?.razorpay_customer_id;
      if (!customerId) {
        console.log('[PAYMENT] getSavedMethods: user has no razorpay_customer_id yet, returning []', { userId });
        return [];
      }
      if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) return [];

      console.log('[PAYMENT] getSavedMethods: fetching tokens from Razorpay', { userId, customerId });
      const response = (await razorpayRequest('GET', `/customers/${customerId}/tokens`)) as {
        items?: Array<{
          id?: string;
          method?: string;
          card?: { last4?: string; network?: string; issuer?: string };
          vpa?: { username?: string; handle?: string; name?: string };
          expired_at?: number;
          used_at?: number;
          recurring?: boolean;
          status?: string;
        }>;
      };

      const items = Array.isArray(response?.items) ? response.items : [];
      const nowSec = Math.floor(Date.now() / 1000);

      const methods: Array<{
        tokenId: string;
        method: 'card' | 'upi';
        label: string;
        subLabel?: string;
        network?: string;
        last4?: string;
      }> = [];

      for (const item of items) {
        if (!item?.id) continue;
        if (item.expired_at && typeof item.expired_at === 'number' && item.expired_at <= nowSec) continue;
        if (item.status && typeof item.status === 'string' && item.status.toLowerCase() !== 'active') continue;

        if (item.method === 'card' && item.card) {
          const network = item.card.network || undefined;
          const last4 = item.card.last4 || undefined;
          const issuer = item.card.issuer || network || 'Card';
          methods.push({
            tokenId: item.id,
            method: 'card',
            label: `${issuer} Card`,
            subLabel: last4 ? `•••• ${last4}` : undefined,
            network,
            last4
          });
        } else if (item.method === 'upi' && item.vpa) {
          const vpa = item.vpa.username && item.vpa.handle
            ? `${item.vpa.username}@${item.vpa.handle}`
            : (item.vpa.name || '');
          if (!vpa) continue;
          methods.push({
            tokenId: item.id,
            method: 'upi',
            label: vpa,
            subLabel: 'UPI ID'
          });
        }
      }

      console.log('[PAYMENT] getSavedMethods: returning mapped methods', {
        userId,
        customerId,
        rawTokenCount: items.length,
        returnedCount: methods.length,
        tokenIds: methods.map((m) => m.tokenId)
      });
      return methods;
    } catch (error) {
      console.warn('[PAYMENT] getSavedMethods failed, returning empty list', { userId, error });
      return [];
    }
  }

  // Verify Razorpay payment signature (HMAC-SHA256)
  async verifyPayment(data: {
    paymentId: string;   // razorpay_payment_id
    orderId: string;     // razorpay_order_id
    signature: string;  // razorpay_signature
  }): Promise<boolean> {
    if (!RAZORPAY_KEY_SECRET) return false;
    const payload = `${data.orderId}|${data.paymentId}`;
    const expected = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(payload)
      .digest('hex');
    try {
      return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(data.signature));
    } catch {
      return false;
    }
  }

  // Fetch payment details from Razorpay
  async getPaymentDetails(paymentId: string) {
    if (!RAZORPAY_KEY_ID) return { id: paymentId, status: 'unknown' };
    return razorpayRequest('GET', `/payments/${paymentId}`);
  }

  // Fetch a Razorpay order. Its notes are set server-side at creation, so
  // unlike a payment's notes (which checkout can add to) they can be trusted.
  async getRazorpayOrder(razorpayOrderId: string) {
    if (!RAZORPAY_KEY_ID) throw new Error('Razorpay credentials not configured');
    return razorpayRequest('GET', `/orders/${razorpayOrderId}`);
  }

  async persistGatewayResponse(orderId: string, gatewayResponse: unknown): Promise<void> {
    try {
      await databaseService.updateOrderPaymentGatewayResponse(orderId, gatewayResponse);
      console.log('[PAYMENT] Stored payment gateway response', { orderId });
    } catch (error) {
      console.error('[PAYMENT] Failed to store payment gateway response', { orderId, error });
      throw error;
    }
  }

  async getPaymentStatus(internalOrderId: string): Promise<{
    db_status: string;
    razorpay_status: string;
    mismatch: boolean;
  }> {
    const orderCtx = await databaseService.getOrderPaymentContext(internalOrderId);
    if (!orderCtx) {
      throw new Error('Order not found');
    }
    if (!orderCtx.razorpay_payment_id) {
      return {
        db_status: orderCtx.payment_status,
        razorpay_status: 'unknown',
        mismatch: orderCtx.payment_status === 'paid'
      };
    }
    const payment = (await this.getPaymentDetails(orderCtx.razorpay_payment_id)) as any;
    const razorpayStatus = String(payment?.status || 'unknown').toLowerCase();
    const mismatch = (orderCtx.payment_status === 'paid') !== (razorpayStatus === 'captured');
    return {
      db_status: orderCtx.payment_status,
      razorpay_status: razorpayStatus,
      mismatch
    };
  }

  /**
   * Ensure payment is captured before we mark internal order as paid.
   * - If already captured, no-op.
   * - If authorized, capture with authorized amount (paise).
   */
  /**
   * `known` is the payment as the caller has just read it from Razorpay: the
   * first attempt uses it instead of fetching the same payment again. The
   * returned `payment` is the payment in its captured state (Razorpay's own
   * answer to the capture call), so the caller need not fetch it a third time.
   * Each skipped fetch is a round trip to Razorpay the customer waits through
   * on the "Verifying…" screen.
   */
  async ensurePaymentCaptured(paymentId: string, known?: unknown): Promise<{ status: string; amount: number; payment?: unknown }> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const payment = (attempt === 1 && known ? known : await this.getPaymentDetails(paymentId)) as any;
      const status = String(payment?.status || '').toLowerCase();
      const amountPaise = Number(payment?.amount || 0);
      console.log('[CAPTURE] Capture pre-check', { paymentId, attempt, status, amountPaise, payment });

      if (status === 'captured') {
        return { status: 'captured', amount: amountPaise, payment };
      }
      if (status !== 'authorized') {
        throw new Error(`Payment is not capturable. Current Razorpay status: ${payment?.status || 'unknown'}`);
      }
      if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
        throw new Error('Invalid authorized amount for capture');
      }

      let captured: any;
      try {
        captured = await razorpayRequest('POST', `/payments/${paymentId}/capture`, {
          amount: Math.round(amountPaise),
          currency: payment?.currency || 'INR'
        });
      } catch (error) {
        // A verify call and the webhook fallback can race to capture the same
        // payment; the loser gets "already captured" back. That is success.
        if (!(error instanceof RazorpayApiError)) throw error;
        const again = (await this.getPaymentDetails(paymentId)) as any;
        if (String(again?.status || '').toLowerCase() === 'captured') {
          return { status: 'captured', amount: Number(again?.amount || amountPaise), payment: again };
        }
        throw error;
      }
      const capturedStatus = String(captured?.status || 'captured').toLowerCase();
      const capturedAmount = Number(captured?.amount || amountPaise);
      console.log('[CAPTURE] Capture response', { paymentId, attempt, captured });

      if (capturedStatus === 'captured') {
        // The capture call answers with the payment entity itself.
        return { status: capturedStatus, amount: capturedAmount, payment: captured?.id ? captured : undefined };
      }
      if (attempt === 2) {
        return { status: capturedStatus, amount: capturedAmount };
      }
    }

    return { status: 'unknown', amount: 0 };
  }

  // Issue a Razorpay refund
  /**
   * True when the order is already settled by something other than this Razorpay payment: the wallet
   * (pay_order_with_wallet leaves razorpay_payment_id as it was) or another payment attempt. Such a payment
   * must never be kept as well (B18, docs/bug-register-2026-12.md).
   */
  isPaidByAnotherPayment(
    order: { payment_status?: string | null; payment_method?: string | null; razorpay_payment_id?: string | null },
    paymentId: string
  ): boolean {
    const settled = ['paid', 'partially_refunded', 'refunded'].includes(String(order.payment_status || ''));
    if (!settled) return false;
    return String(order.payment_method || '').toLowerCase() === 'wallet' || order.razorpay_payment_id !== paymentId;
  }

  /**
   * A Razorpay payment for an order that was already paid another way (B18). A pending order offers both
   * "pay online" and "pay with wallet"; a customer whose online payment had not confirmed yet could pay with
   * the wallet too, and the online one was then captured and kept, with nothing refunded and nobody told.
   * Now: an authorized payment is never captured (Razorpay returns it to the customer on its own), a captured
   * one is refunded in full, and admins get a notification either way (refund_required when the refund failed,
   * so the existing resolve flow can finish it).
   */
  async returnDuplicatePayment(p: { orderId: string; paymentId: string; payment: any; source: 'verify' | 'webhook' }): Promise<void> {
    const status = String(p.payment?.status || '').toLowerCase();
    const amount = Math.round(Number(p.payment?.amount || 0)) / 100;
    let refunded = false;
    let refundError: string | null = null;
    if (status === 'captured' && amount > 0) {
      try {
        await this.processRefund({ paymentId: p.paymentId, amount, reason: 'Duplicate payment: the order was already paid' });
        refunded = true;
      } catch (err) {
        refundError = err instanceof Error ? err.message : String(err);
      }
    }
    console.error('CRITICAL [PAYMENT] payment for an order that was already paid another way', {
      orderId: p.orderId, paymentId: p.paymentId, status, amount, refunded, refundError, source: p.source,
    });
    const needsAdmin = status === 'captured' && !refunded;
    const { error } = await supabaseAdmin.from('admin_notifications').insert({
      type: needsAdmin ? 'refund_required' : 'duplicate_payment',
      title: needsAdmin ? 'Duplicate payment to refund' : 'Duplicate payment returned',
      message: needsAdmin
        ? `Order ${p.orderId} was already paid, and payment ${p.paymentId} (₹${amount.toFixed(2)}) was captured too. The automatic refund failed (${refundError}). Refund it.`
        : `Order ${p.orderId} was already paid; payment ${p.paymentId} (₹${amount.toFixed(2)}) was ${refunded ? 'refunded in full' : 'not captured, so Razorpay returns it'}.`,
      data: {
        order_id: p.orderId,
        item_ids: [],
        items: [],
        refund_amount: amount,
        payment_id: p.paymentId,
        refund_method: 'razorpay',
        refund_eligible: needsAdmin,
        resolved: !needsAdmin,
        reason: 'duplicate_payment',
      },
    });
    if (error) console.error('[PAYMENT] could not write the duplicate-payment notification:', error, { orderId: p.orderId });
  }

  async processRefund(data: {
    paymentId: string;
    amount?: number;   // in ₹; if omitted, full refund
    reason?: string;
  }) {
    if (!RAZORPAY_KEY_ID) throw new Error('Razorpay credentials not configured');
    // recorded_by_api: the caller books this refund into refunded_amount itself;
    // the refund.processed webhook skips such refunds so they are not counted twice.
    const body: Record<string, any> = { notes: { reason: data.reason || 'Order cancelled', recorded_by_api: 'true' } };
    if (data.amount) body.amount = Math.round(data.amount * 100);
    const refund = await razorpayRequest('POST', `/payments/${data.paymentId}/refund`, body) as any;
    return { id: refund.id, status: refund.status, amount: refund.amount / 100 };
  }

  /**
   * Single-use, fixed-amount UPI QR (Razorpay QR Codes API) for collecting a
   * cash-on-delivery amount at the door. Paying it is a normal Razorpay
   * payment, so the money settles to the company bank account. `notes` are
   * set here, server-side, and come back on the qr_code.credited webhook.
   */
  async createUpiQr(data: { amountPaise: number; closeByUnix: number; description: string; notes: Record<string, string> }) {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new Error('Razorpay credentials not configured');
    const qr = await razorpayRequest('POST', '/payments/qr_codes', {
      type: 'upi_qr',
      name: 'Near & Now',
      usage: 'single_use',
      fixed_amount: true,
      payment_amount: data.amountPaise,
      description: data.description,
      close_by: data.closeByUnix,
      notes: data.notes
    }) as any;
    return {
      id: String(qr.id),
      image_url: String(qr.image_url),
      close_by: Number(qr.close_by || data.closeByUnix),
      status: String(qr.status || 'active')
    };
  }

  // Close a QR so it can no longer be paid. Razorpay refuses an already
  // closed one; callers treat this as best-effort.
  async closeQr(qrId: string): Promise<void> {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) return;
    await razorpayRequest('POST', `/payments/qr_codes/${qrId}/close`);
  }

  // Verify Razorpay webhook signature.
  // body must be the raw Buffer captured before express.json() parses it
  // (registered via express.raw() on /api/payment/webhook in server.ts).
  // RazorpayX (store payouts) webhooks are set up in the RazorpayX dashboard
  // and may carry their own secret (RAZORPAYX_WEBHOOK_SECRET); either secret
  // signing the exact bytes is accepted. Only the current mode's secrets
  // (RAZORPAY_MODE, config/razorpay.ts) count: in live mode a test-mode
  // webhook is rejected.
  async verifyWebhook(headers: Record<string, any>, body: Buffer | string): Promise<boolean> {
    const secrets = [
      razorpayKeys().webhookSecret || RAZORPAY_WEBHOOK_SECRET,
      razorpayEnv('RAZORPAYX_WEBHOOK_SECRET', 'RAZORPAYX_LIVE_WEBHOOK_SECRET'),
    ].filter((s): s is string => !!s);
    if (!secrets.length) {
      console.error(`[WEBHOOK] ${razorpayEnvName('RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_LIVE_WEBHOOK_SECRET')} is not set — rejecting all webhooks`);
      return false;
    }
    const signature = headers['x-razorpay-signature'];
    if (!signature) return false;
    // body is either a Buffer (express.raw) or a string; never re-serialize a parsed object
    const rawBytes = Buffer.isBuffer(body) ? body : Buffer.from(body as string);
    return secrets.some((secret) => {
      const expected = crypto
        .createHmac('sha256', secret)
        .update(rawBytes)
        .digest('hex');
      try {
        return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
      } catch {
        return false;
      }
    });
  }

  // Handle Razorpay webhook events
  async processWebhookEvent(event: any) {
    const eventType: string = event.event;
    const eventId = event?.id || 'unknown_event';
    const paymentEntity = event.payload?.payment?.entity;
    const paymentId = paymentEntity?.id || event.payload?.refund?.entity?.payment_id || null;
    console.log('[WEBHOOK] Received', { eventType, eventId, paymentId });

    // Doorstep UPI QR for a cash-on-delivery amount (codCollection.service.ts).
    if (eventType === 'qr_code.credited') {
      const { handleQrCredited } = await import('./codCollection.service.js');
      await handleQrCredited(event, eventId);
      return;
    }

    // RazorpayX store payouts and bank-account checks (storePayouts.service.ts).
    if (eventType.startsWith('payout.') || eventType.startsWith('fund_account.validation.')) {
      const { handleRazorpayXWebhook } = await import('./storePayouts.service.js');
      await handleRazorpayXWebhook(event, eventId);
      return;
    }

    // Wallet top-ups and "add more items" payments are settled by their own
    // verify calls (wallet.controller.ts, orderAdditions.controller.ts). If
    // the app died between paying and that call, nothing else ever captured
    // or credited them — with auto-capture on, the money sat captured with no
    // wallet credit and no added items. Both settle paths are idempotent, so
    // this racing a late verify call for the same payment is safe. The notes
    // only route the event; each handler re-checks against server-side state.
    if ((eventType === 'payment.authorized' || eventType === 'payment.captured') && paymentEntity?.id && !paymentEntity.notes?.internal_order_id) {
      const notes = paymentEntity.notes || {};
      if (notes.wallet_topup === true || notes.wallet_topup === 'true') {
        const { settleTopupFromWebhook } = await import('../controllers/wallet.controller.js');
        await settleTopupFromWebhook(paymentEntity, eventId);
        return;
      }
      if (notes.addition_request_id) {
        const { settleAdditionFromWebhook } = await import('../controllers/orderAdditions.controller.js');
        await settleAdditionFromWebhook(paymentEntity, eventId);
        return;
      }
    }

    if (eventType === 'payment.authorized') {
      const payment = event.payload?.payment?.entity;
      const internalOrderId = payment?.notes?.internal_order_id;
      if (internalOrderId && payment?.id) {
        // Checked and re-thrown — the caller (payment.controller.ts's
        // handleWebhook) responds non-2xx on a thrown error, which makes
        // Razorpay retry the webhook. An unchecked write here would instead
        // silently leave payment_status stale with no retry and no trace.
        //
        // Atomic status guard: Razorpay retries webhook deliveries with no
        // ordering guarantee, so a late/retried payment.authorized event can
        // arrive after payment.captured already marked this order 'paid' (or
        // after a refund settled it). Without this guard it silently downgrades
        // an already-settled order back to merely 'authorized'. Found 2026-10-01
        // (bug_fixes doc, item 1).
        const { data: updated, error } = await supabaseAdmin
          .from('customer_orders')
          .update({ payment_status: 'authorized', razorpay_payment_id: payment.id })
          .eq('id', internalOrderId)
          .not('payment_status', 'in', '(paid,refunded,partially_refunded)')
          .select('id');
        if (error) {
          console.error('[WEBHOOK] Failed to persist payment.authorized', { eventId, internalOrderId, error });
          throw error;
        }
        if (!updated || updated.length === 0) {
          console.log('[WEBHOOK] Skipped payment.authorized — order already settled or not found', { eventId, internalOrderId });
        }
      }
    } else if (eventType === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      const internalOrderId = payment?.notes?.internal_order_id;
      if (internalOrderId && payment?.id) {
        const status = String(payment?.status || '').toLowerCase();
        if (status !== 'captured') {
          console.warn('[WEBHOOK] Skipping non-captured payment.captured event', { eventId, paymentId: payment?.id, status });
          return;
        }
        const orderCtx = await databaseService.getOrderPaymentContext(internalOrderId);
        if (!orderCtx) {
          throw new Error('Order not found');
        }
        if (['paid', 'partially_refunded', 'refunded'].includes(orderCtx.payment_status)) {
          if (this.isPaidByAnotherPayment(orderCtx, payment.id)) {
            // Captured for an order the wallet or another payment already settled: refund it (B18).
            await this.returnDuplicatePayment({ orderId: internalOrderId, paymentId: payment.id, payment, source: 'webhook' });
          } else {
            console.log('[WEBHOOK] Idempotent skip: order already paid', { eventId, paymentId: payment.id, internalOrderId });
          }
          return;
        }
        // For split payments the Razorpay order/payment only ever covers the
        // UPI portion, not the full order total — same adjustment verifyPayment
        // (above) and createPaymentOrder already apply. Without it, this
        // fallback always saw a "mismatch" on split-payment orders and never
        // updated payment_status, relying entirely on the synchronous
        // /verify call to have already succeeded.
        const isSplit = orderCtx.split_upi_amount != null && orderCtx.split_upi_amount > 0;
        const expectedAmountPaise = isSplit
          ? Math.round(orderCtx.split_upi_amount! * 100)
          : Math.round(Number(orderCtx.total_amount || 0) * 100);
        const actualAmountPaise = Number(payment?.amount || 0);
        if (actualAmountPaise !== expectedAmountPaise) {
          console.warn('[WEBHOOK] Amount mismatch. Skipping paid update', {
            eventId,
            paymentId: payment.id,
            internalOrderId,
            expectedAmountPaise,
            actualAmountPaise,
            isSplit
          });
          return;
        }
        await this.persistGatewayResponse(internalOrderId, payment);
        await databaseService.updateOrderPaymentStatus(internalOrderId, 'paid', payment.id, payment.order_id);
        console.log('[WEBHOOK] Payment captured processed', { eventId, paymentId: payment.id, internalOrderId });
        // No invoice here: the order has no store orders until stores accept it. It is written on delivery (B6).
      }
    } else if (eventType === 'payment.failed') {
      const payment = event.payload?.payment?.entity;
      const internalOrderId = payment?.notes?.internal_order_id;
      if (internalOrderId) {
        // Same atomic status guard as payment.authorized above — a late/retried
        // payment.failed event (e.g. the customer's first attempt failed, a
        // retry succeeded and the order is now paid) must not downgrade an
        // already-settled order back to 'failed'. Found 2026-10-01 (bug_fixes
        // doc, item 1).
        const { data: updated, error } = await supabaseAdmin
          .from('customer_orders')
          .update({ payment_status: 'failed' })
          .eq('id', internalOrderId)
          .not('payment_status', 'in', '(paid,refunded,partially_refunded)')
          .select('id');
        if (error) {
          console.error('[WEBHOOK] Failed to persist payment.failed', { eventId, internalOrderId, error });
          throw error;
        }
        if (!updated || updated.length === 0) {
          console.log('[WEBHOOK] Skipped payment.failed — order already settled or not found', { eventId, internalOrderId });
        }
      }
    } else if (eventType === 'refund.processed') {
      const refund = event.payload?.refund?.entity;
      const paymentId = refund?.payment_id;
      // Refunds this backend initiated (cancelOrder, resolveItemRefund,
      // add-on reversal) already updated refunded_amount when they were
      // issued; counting them again here doubled every API refund, so a later
      // cancel refunded too little and a later admin refund was wrongly
      // blocked as "exceeds amount paid". Only dashboard-initiated refunds
      // (no marker) are booked from the webhook. (2026-10-04 audit)
      if (refund?.notes?.recorded_by_api === 'true') {
        console.log('[WEBHOOK] refund.processed already booked by the API call that issued it — skipping', { eventId, paymentId, refundId: refund?.id });
        return;
      }
      if (paymentId) {
        const { data: order, error: fetchErr } = await supabaseAdmin
          .from('customer_orders')
          .select('id, total_amount, refunded_amount')
          .eq('razorpay_payment_id', paymentId)
          .maybeSingle();
        if (fetchErr) {
          console.error('[WEBHOOK] Failed to look up order for refund.processed', { eventId, paymentId, error: fetchErr });
          throw fetchErr;
        }
        if (!order) {
          console.warn('[WEBHOOK] refund.processed for unknown payment_id', { eventId, paymentId });
          return;
        }
        // Previously always set payment_status: 'refunded' regardless of amount,
        // so a partial refund (e.g. resolveItemRefund's per-item admin refund)
        // got reported here as the whole order being refunded. Mirrors
        // resolveItemRefund's own full-vs-partial classification
        // (payment.controller.ts) instead: accumulate into refunded_amount and
        // only mark 'refunded' once that reaches the order total, 'partially_refunded'
        // otherwise. Doesn't fully solve double-counting if this exact webhook is
        // redelivered (no webhook-event ledger exists in this codebase — same
        // business-state-only idempotency payment.captured above already relies
        // on) but that's a narrower edge case than a bug that was wrong on every
        // single partial refund. Found 2026-10-01 (bug_fixes doc, item 1).
        const totalAmount = Number(order.total_amount || 0);
        const alreadyRefunded = Number(order.refunded_amount || 0);
        const refundAmountRupees = Number(refund?.amount || 0) / 100;
        const newRefundedTotal = Math.min(alreadyRefunded + refundAmountRupees, totalAmount);
        const { error } = await supabaseAdmin
          .from('customer_orders')
          .update({
            refunded_amount: newRefundedTotal,
            payment_status: newRefundedTotal >= totalAmount - 0.01 ? 'refunded' : 'partially_refunded',
          })
          .eq('id', order.id);
        if (error) {
          console.error('[WEBHOOK] Failed to persist refund.processed', { eventId, paymentId, error });
          throw error;
        }
      }
    }
  }
}

export const paymentService = new PaymentService();
