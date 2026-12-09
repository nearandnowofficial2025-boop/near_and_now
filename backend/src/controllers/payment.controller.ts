import { Request, Response } from 'express';
import { RazorpayApiError, paymentService } from '../services/payment.service.js';
import { databaseService } from '../services/database.service.js';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';
import { runInBackground } from '../utils/background.js';
import { addToRefunded, claimRefund, releaseRefundClaim } from '../services/refundLedger.js';

export class PaymentController {
  // Create payment order (for online payment)
  async createPaymentOrder(req: Request, res: Response) {
    try {
      const { orderId, amount, currency = 'INR' } = req.body;

      if (!orderId || !amount) {
        return res.status(400).json({ error: 'Order ID and amount are required' });
      }

      const customerId = req.customerId;
      if (!customerId) return res.status(401).json({ error: 'Unauthorized' });

      const orderCtx = await databaseService.getOrderPaymentContext(orderId);
      if (!orderCtx) {
        return res.status(404).json({ error: 'Order not found' });
      }
      if (orderCtx.customer_id !== customerId) {
        return res.status(403).json({ error: 'This order does not belong to you' });
      }

      // Create payment order with payment gateway (Razorpay/Stripe)
      const paymentOrder = await paymentService.createPaymentOrder({
        orderId,
        amount,
        currency
      }, orderCtx);

      res.json(paymentOrder);
    } catch (error) {
      console.error('Error creating payment order:', error);
      const statusCode = (error as any)?.statusCode === 400 ? 400 : 500;
      const msg = statusCode === 400 && error instanceof Error ? error.message : 'Failed to create payment order';
      res.status(statusCode).json({ error: msg });
    }
  }

  // Verify payment
  async verifyPayment(req: Request, res: Response) {
    try {
      const { paymentId, razorpayOrderId, signature, internalOrderId } = req.body;
      console.log('[PAYMENT] Verification start', { internalOrderId, paymentId, razorpayOrderId });

      if (!paymentId || !razorpayOrderId || !signature || !internalOrderId) {
        return res.status(400).json({ error: 'paymentId, razorpayOrderId, signature, and internalOrderId are required' });
      }

      // Never trust a client-supplied internalOrderId on its own — the caller
      // must only ever verify payment for their own order, enforced by
      // requireCustomer (routes/payment.routes.ts) + this ownership check,
      // not by whatever id happens to be in the request body.
      const customerId = req.customerId;
      if (!customerId) return res.status(401).json({ error: 'Unauthorized' });

      const isValid = await paymentService.verifyPayment({
        paymentId,
        orderId: razorpayOrderId,
        signature
      });

      if (!isValid) {
        console.warn('[PAYMENT] Signature mismatch', { internalOrderId, paymentId, razorpayOrderId });
        res.status(400).json({ success: false, error: 'Payment verification failed' });
        return;
      }

      const orderCtx = await databaseService.getOrderPaymentContext(internalOrderId);
      if (!orderCtx) {
        return sendError(res, 'PaymentController.verifyPayment', 'Could not verify payment', undefined);
      }
      if (orderCtx.customer_id !== customerId) {
        console.warn('[PAYMENT] Order does not belong to caller', { internalOrderId, customerId, orderOwnerId: orderCtx.customer_id });
        return res.status(403).json({ success: false, error: 'This order does not belong to you' });
      }
      // The order must not already be cancelled (e.g. cancelIfPaymentAbandoned
      // racing a very late verify call) before we capture real money for it —
      // capturing is a one-way action (undoing it needs a separate refund, not
      // just a DB rollback). Found 2026-10-01 (bug_fixes doc, item 2).
      if (orderCtx.status === 'order_cancelled') {
        console.warn('[PAYMENT] Order already cancelled — refusing to capture', { internalOrderId, paymentId });
        return res.status(409).json({ success: false, error: 'This order has already been cancelled' });
      }

      // Fetch payment details read-only — no capture yet — so every check below
      // (amount, notes.internal_order_id, order ownership/status above) runs
      // against real Razorpay data *before* the irreversible capture call.
      // Previously ensurePaymentCaptured ran first, so a payment could be
      // captured before these checks ever ran, including for a payment that
      // turned out not to actually belong to this order (notes mismatch) or an
      // order that was already cancelled — found 2026-10-01 (bug_fixes doc,
      // item 2).
      const prelimPayment = await paymentService.getPaymentDetails(paymentId) as any;
      const prelimStatus = String(prelimPayment?.status || '').toLowerCase();
      const razorpayAmountPaise = Number(prelimPayment?.amount || 0);

      // For split payments the Razorpay order covers only the UPI portion, not the full order total.
      const isSplit = orderCtx.split_upi_amount != null && orderCtx.split_upi_amount > 0;
      const trustedAmountPaise = isSplit
        ? Math.round(orderCtx.split_upi_amount! * 100)
        : Math.round(Number(orderCtx.total_amount || 0) * 100);

      // payment?.order_id === razorpayOrderId only proves paymentId/razorpayOrderId/
      // signature are internally consistent with EACH OTHER — it does NOT prove
      // this specific payment was ever created for internalOrderId. Without the
      // notes check below, a real captured payment for one order could be replayed
      // against a different internalOrderId of the same amount (same class of bug
      // fixed in wallet.controller.ts's verifyTopup — see its own comment for the
      // full exploit writeup). createPaymentOrder stamps notes.internal_order_id
      // on the Razorpay order at creation time specifically so this can be checked
      // against Razorpay's own trusted record, never a client-supplied value.
      // Accepts 'authorized' here (pre-capture, the normal state at this point)
      // as well as 'captured' (e.g. a retried verify call after a prior success).
      const notes = prelimPayment?.notes || {};
      const strictChecksPassed =
        (prelimStatus === 'captured' || prelimStatus === 'authorized') &&
        prelimPayment?.order_id === razorpayOrderId &&
        razorpayAmountPaise === trustedAmountPaise &&
        notes.internal_order_id === internalOrderId;

      if (!strictChecksPassed) {
        console.warn('[PAYMENT] Strict source-of-truth checks failed', {
          internalOrderId,
          paymentId,
          prelimStatus,
          razorpayOrderId,
          paymentOrderId: prelimPayment?.order_id,
          notesInternalOrderId: notes.internal_order_id,
          razorpayAmountPaise,
          trustedAmountPaise,
          isSplit
        });
        return res.status(400).json({
          success: false,
          error: 'Payment verification failed'
        });
      }

      // Only now, after every read-only check above passed, actually capture
      // the money — explicitly, so dashboard amount/transactions reflect
      // successful payments.
      // Already paid another way (the wallet, or another attempt): never capture or keep this one too (B18).
      if (paymentService.isPaidByAnotherPayment(orderCtx, paymentId)) {
        await paymentService.returnDuplicatePayment({ orderId: internalOrderId, paymentId, payment: prelimPayment, source: 'verify' });
        return res.status(409).json({
          success: false,
          code: 'ALREADY_PAID',
          error: 'This order was already paid. This payment will be returned to you.',
        });
      }

      const captureResult = await paymentService.ensurePaymentCaptured(paymentId, prelimPayment);
      if (captureResult.status !== 'captured') {
        console.warn('[PAYMENT] Capture did not result in captured status', {
          internalOrderId,
          paymentId,
          status: captureResult.status
        });
        return res.status(400).json({
          success: false,
          error: `Payment not captured (status: ${captureResult.status})`
        });
      }

      // Idempotent DB update prevents verify + webhook race from double-updating.
      // First, and on its own: the money is captured, so the one thing that
      // must happen now is the order becoming 'paid'. Storing Razorpay's
      // payment record used to run before this and could fail the request
      // after the capture, leaving a charged customer with an unpaid order.
      await databaseService.updateOrderPaymentStatus(
        internalOrderId,
        'paid',
        paymentId,
        razorpayOrderId
      );

      // The payment as Razorpay reports it after capture, kept for support and
      // refunds. ensurePaymentCaptured already has it (no third fetch), and it
      // is stored after the answer goes out: the customer does not wait on it.
      runInBackground('[PAYMENT] store gateway response', async () => {
        const payment = captureResult.payment ?? (await paymentService.getPaymentDetails(paymentId));
        await paymentService.persistGatewayResponse(internalOrderId, payment);
      });
      console.log('[PAYMENT] Verification end', { internalOrderId, paymentId, razorpayOrderId, status: 'paid' });

      // No invoice here: an online order is paid before any store accepts it, so it has no store
      // orders yet. The invoice is written when the order is delivered (B6, docs/bug-register-2026-12.md).
      res.json({ success: true, message: 'Payment verified successfully' });
    } catch (error) {
      console.error('[PAYMENT] Error verifying payment:', error);
      if (error instanceof RazorpayApiError) {
        return res.status(502).json({ error: 'Failed to verify payment' });
      }
      if (error instanceof Error && error.message.toLowerCase().includes('not capturable')) {
        return res.status(400).json({ success: false, error: 'Payment not captured' });
      }
      return sendError(res, 'PaymentController.verifyPayment', 'Could not verify payment', undefined);
    }
  }

  // Saved payment methods (cards/UPIs) for the mobile "Preferred Payment" section.
  // Response shape is consumed as-is by nearandnowcustomerapp/lib/razorpayService.ts.
  async getSavedMethods(req: Request, res: Response) {
    try {
      // Never trust a client-supplied user_id here — the caller must only
      // ever see their own saved methods, enforced by requireCustomer
      // (routes/payment.routes.ts), not by whatever id happens to be in
      // the query string.
      const userId = req.customerId;
      if (!userId) return res.status(401).json({ error: 'Unauthorized' });
      const methods = await paymentService.getSavedMethods(userId);
      res.json({ methods });
    } catch (error) {
      return sendError(res, 'PaymentController.getSavedMethods', 'Could not load saved methods', error);
    }
  }

  // Get payment details
  async getPaymentDetails(req: Request, res: Response) {
    try {
      const { paymentId } = req.params;
      const details = await paymentService.getPaymentDetails(paymentId);
      res.json(details);
    } catch (error) {
      return sendError(res, 'PaymentController.getPaymentDetails', 'Could not load payment details', error);
    }
  }

  // Process refund
  async processRefund(req: Request, res: Response) {
    try {
      const { paymentId, amount, reason } = req.body;

      if (!paymentId) {
        return res.status(400).json({ error: 'Payment ID is required' });
      }
      // paymentService.processRefund's `if (data.amount) body.amount = ...` is
      // falsy for 0, so `amount: 0` previously fell through to omitting the
      // amount entirely — which Razorpay treats as "refund everything left on
      // this payment" — instead of being rejected outright. Found 2026-10-01
      // (bug_fixes doc, item 3).
      if (amount !== undefined && (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0)) {
        return res.status(400).json({ error: 'amount must be a positive number, or omitted for a full refund' });
      }

      // This endpoint previously had no order linkage at all: a successful
      // Razorpay refund never updated customer_orders.refunded_amount/
      // payment_status, so a later cancelOrder saw stale state (still 'paid',
      // refunded_amount still 0) and issued a SECOND, full refund for money
      // already refunded here. Require the order up front — reject before
      // calling Razorpay, not after — so every refund through this endpoint is
      // trackable and can't silently overshoot what's actually been paid.
      // Mirrors resolveItemRefund's own amount-vs-total guard. Found 2026-10-01
      // (bug_fixes doc, item 3).
      const { data: order, error: orderLookupErr } = await supabaseAdmin
        .from('customer_orders')
        .select('id, total_amount, refunded_amount')
        .eq('razorpay_payment_id', paymentId)
        .maybeSingle();
      if (orderLookupErr) throw orderLookupErr;
      if (!order) {
        return res.status(404).json({ error: 'No order found for this payment ID' });
      }
      const alreadyRefunded = Number(order.refunded_amount || 0);
      const totalAmount = Number(order.total_amount || 0);
      const requestedAmount = amount != null ? Number(amount) : totalAmount - alreadyRefunded;
      // An omitted amount on an already fully-refunded order computes to 0,
      // which paymentService.processRefund's `if (data.amount)` would again
      // turn into "no amount" (= full refund). Nothing left to refund is a 409.
      if (requestedAmount <= 0.009) {
        return res.status(409).json({ error: 'This payment has already been fully refunded' });
      }
      if (alreadyRefunded + requestedAmount > totalAmount + 0.01) {
        return res.status(409).json({ error: 'Refund would exceed the amount paid for this order' });
      }

      const refund = await paymentService.processRefund({
        paymentId,
        amount: requestedAmount,
        reason
      });

      // Checked but not thrown — the Razorpay refund has already happened by
      // this point, so failing the request now would be misleading. But a
      // silent failure here would leave payment_status/refunded_amount stale
      // with real money already refunded, risking exactly the double-refund
      // this fix closes — log it loudly instead, same pattern as cancelOrder's
      // own refund-then-mark-refunded step.
      // Added to the stored total, never written over it, so a refund booked
      // at the same moment is kept (B21).
      const booked = await addToRefunded(order.id, refund.amount, { known: order, setStatus: true, capAtTotal: true });
      if (booked == null) {
        console.error('CRITICAL: Razorpay refund succeeded but failed to persist order state (double-refund risk):', { orderId: order.id, paymentId });
      }

      res.json(refund);
    } catch (error) {
      return sendError(res, 'PaymentController.processRefund', 'Could not process the refund', error);
    }
  }

  // Admin-only: approve and issue the refund for items an order couldn't fulfil
  // (flagged by reallocateMissingItems in shopkeeper.controller.ts via an
  // admin_notifications row of type 'refund_required'). Nothing auto-refunds —
  // an admin must call this explicitly after reviewing the notification.
  async resolveItemRefund(req: Request, res: Response) {
    try {
      const { notificationId } = req.params;

      const { data: notif } = await supabaseAdmin
        .from('admin_notifications')
        .select('id, type, data')
        .eq('id', notificationId)
        .maybeSingle();

      if (!notif) return res.status(404).json({ error: 'Notification not found' });
      if (notif.type !== 'refund_required') {
        return res.status(400).json({ error: 'Notification is not a refund request' });
      }
      const data = (notif.data || {}) as any;
      if (data.resolved) return res.status(409).json({ error: 'Already refunded' });
      const refundMethod: 'wallet' | 'razorpay' = data.refund_method === 'wallet' ? 'wallet' : 'razorpay';

      // Checked before the claim below: returning here after claiming left the
      // notification marked resolved with no refund and nothing to undo it.
      if (!data.refund_eligible || (refundMethod === 'razorpay' && !data.payment_id)) {
        return res.status(400).json({ error: 'This order has no online payment to refund (COD or unpaid)' });
      }

      // Claim the notification BEFORE moving money: two admins clicking at
      // once both passed the read-check above and both refunded. The JSON
      // filter makes exactly one of them win. Released again below if the
      // refund itself fails. (2026-10-04 audit)
      const { data: claimed, error: claimErr } = await supabaseAdmin
        .from('admin_notifications')
        .update({ data: { ...data, resolved: true, resolving: true } })
        .eq('id', notificationId)
        .eq('data->>resolved', 'false')
        .select('id');
      if (claimErr) throw claimErr;
      if (!claimed?.length) return res.status(409).json({ error: 'Already refunded' });
      const releaseClaim = async () => {
        const { error } = await supabaseAdmin.from('admin_notifications').update({ data: { ...data, resolved: false } }).eq('id', notificationId);
        if (error) console.error('resolveItemRefund: could not release claim:', error, { notificationId });
      };

      const { data: order } = await supabaseAdmin
        .from('customer_orders')
        .select('id, total_amount, refunded_amount, razorpay_payment_id, payment_method, customer_id, payment_status')
        .eq('id', data.order_id)
        .maybeSingle();

      if (!order) { await releaseClaim(); return res.status(409).json({ error: 'Order not found' }); }
      if (refundMethod === 'razorpay' && order.razorpay_payment_id !== data.payment_id) {
        await releaseClaim();
        return res.status(409).json({ error: 'Order payment record has changed — refund aborted' });
      }
      if (refundMethod === 'wallet' && order.payment_method !== 'wallet') {
        await releaseClaim();
        return res.status(409).json({ error: 'Order payment record has changed — refund aborted' });
      }

      const amount = Number(data.refund_amount || 0);
      const alreadyRefunded = Number(order.refunded_amount || 0);
      if (amount <= 0) { await releaseClaim(); return res.status(400).json({ error: 'Nothing to refund' }); }
      if (alreadyRefunded + amount > Number(order.total_amount || 0) + 0.01) {
        await releaseClaim();
        return res.status(409).json({ error: 'Refund would exceed the amount paid for this order' });
      }

      // A wallet credit has no gateway cap: book it on the order first, so a
      // second refund of the same order at the same moment (another missing
      // item, or the order's cancellation) sees it and cannot credit the same
      // money twice (B21).
      if (refundMethod === 'wallet' && !(await claimRefund(order.id, order, amount, true))) {
        await releaseClaim();
        return res.status(409).json({ error: 'Another refund changed this order just now. Reload it and try again.' });
      }

      let razorpayRefundId: string | null = null;
      try {
        if (refundMethod === 'razorpay') {
          const refund = await paymentService.processRefund({
            paymentId: data.payment_id,
            amount,
            reason: data.reason === 'payment_after_cancel'
              ? 'Payment received after the order was cancelled'
              : 'Item unavailable at any nearby store — admin approved',
          });
          razorpayRefundId = refund.id;
        } else {
          const { error: rpcErr } = await supabaseAdmin.rpc('credit_wallet', {
            p_user_id: order.customer_id,
            p_amount: amount,
            p_reason: 'refund',
            p_reference_type: 'order',
            p_reference_id: order.id,
            p_razorpay_payment_id: null,
          });
          if (rpcErr) throw rpcErr;
        }
      } catch (moneyErr) {
        // nothing moved — let the admin retry
        if (refundMethod === 'wallet') await releaseRefundClaim(order.id, order, amount, true);
        await releaseClaim();
        throw moneyErr;
      }

      // Checked — the actual refund (Razorpay or wallet credit) has already
      // happened by this point, so a silent failure here would leave the
      // order showing as unrefunded despite the money already having moved,
      // risking a double-refund on retry. supabase-js resolves (doesn't
      // reject) on a PostgREST error, so Promise.all alone doesn't surface it.
      // A wallet refund is already booked; a Razorpay one is added to the
      // stored total, never written over it (B21).
      const [orderBooked, notificationUpdate] = await Promise.all([
        refundMethod === 'wallet'
          ? Promise.resolve(true)
          : addToRefunded(order.id, amount, { known: order, setStatus: true }).then((v) => v != null),
        supabaseAdmin.from('admin_notifications').update({
          data: {
            ...data,
            resolved: true,
            resolved_at: new Date().toISOString(),
            ...(razorpayRefundId ? { razorpay_refund_id: razorpayRefundId } : { wallet_refund: true }),
          },
        }).eq('id', notificationId),
      ]);
      if (!orderBooked) {
        console.error('Failed to persist refund on order (refund already processed!):', { orderId: order.id, razorpayRefundId });
        throw new Error('The refund went through but could not be recorded on the order');
      }
      if (notificationUpdate.error) {
        console.error('Failed to mark refund notification resolved:', notificationUpdate.error, { notificationId });
        throw notificationUpdate.error;
      }

      res.json({ success: true, refund_method: refundMethod });
    } catch (error) {
      return sendError(res, 'PaymentController.resolveItemRefund', 'Could not process the refund', error);
    }
  }

  // Webhook handler for payment gateway.
  // express.raw() is registered for this route in server.ts so req.body is a Buffer.
  async handleWebhook(req: Request, res: Response) {
    try {
      const rawBody: Buffer = req.body as Buffer;

      // Verify before parsing — signature is over the exact raw bytes
      const isValid = await paymentService.verifyWebhook(req.headers as Record<string, any>, rawBody);
      if (!isValid) {
        console.warn('[WEBHOOK] Signature verification failed');
        return res.status(400).json({ error: 'Invalid webhook signature' });
      }

      let event: any;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid JSON in webhook body' });
      }

      console.log('[WEBHOOK] Incoming webhook', { event: event?.event, id: event?.id });

      await paymentService.processWebhookEvent(event);
      console.log('[WEBHOOK] Processed webhook', { event: event?.event, id: event?.id });
      res.json({ success: true });
    } catch (error) {
      console.error('[WEBHOOK] Error handling webhook:', error);
      if (error instanceof RazorpayApiError) {
        return res.status(502).json({ error: 'Failed to handle webhook' });
      }
      return sendError(res, 'PaymentController.handleWebhook', 'Could not handle webhook', error);
    }
  }
}
