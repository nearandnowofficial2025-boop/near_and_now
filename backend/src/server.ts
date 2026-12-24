import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import compression from 'compression';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { requestContext } from './middleware/requestContext.js';
import { mountJsonBodyParsers } from './middleware/jsonBody.js';
import { corsPolicy } from './middleware/corsPolicy.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandlers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import productsRoutes from './routes/products.routes.js';
import ordersRoutes from './routes/orders.routes.js';
import checkoutRoutes from './routes/checkout.routes.js';
import customersRoutes from './routes/customers.routes.js';
import couponsRoutes from './routes/coupons.routes.js';
import authRoutes from './routes/auth.routes.js';
import storeOwnerRoutes from './routes/storeOwner.routes.js';
import placesRoutes from './routes/places.routes.js';
import deliveryRoutes from './routes/delivery.routes.js';
import deliveryPartnerRoutes from './routes/deliveryPartner.routes.js';
import trackingRoutes from './routes/tracking.routes.js';
import notificationsRoutes from './routes/notifications.routes.js';
import paymentRoutes from './routes/payment.routes.js';
import invoiceRoutes from './routes/invoice.routes.js';
import shopkeeperRoutes from './routes/shopkeeper.routes.js';
import pushTokenRoutes from './routes/pushToken.routes.js';
import adminRoutes from './routes/admin.routes.js';
import adminStoresRoutes from './routes/adminStores.routes.js';
import adminStoreProductsRoutes from './routes/adminStoreProducts.routes.js';
import adminProductSubmissionsRoutes from './routes/adminProductSubmissions.routes.js';
import adminActivityLogRoutes from './routes/adminActivityLog.routes.js';
import adminProductImagesRoutes from './routes/adminProductImages.routes.js';
import adminSupportMessagesRoutes from './routes/adminSupportMessages.routes.js';
import adminRiderPayoutsRoutes from './routes/adminRiderPayouts.routes.js';
import adminCodCollectionsRoutes from './routes/adminCodCollections.routes.js';
import adminContingencyRoutes from './routes/adminContingency.routes.js';
import adminDiagnosticsRoutes from './routes/adminDiagnostics.routes.js';
import adminOverviewRoutes from './routes/adminOverview.routes.js';
import adminStorePayoutsRoutes from './routes/adminStorePayouts.routes.js';
import adminLoosePricesRoutes from './routes/adminLoosePrices.routes.js';
import adminClustersRoutes from './routes/adminClusters.routes.js';
import adminFieldPartnersRoutes from './routes/adminFieldPartners.routes.js';
import adminProfilesRoutes from './routes/adminProfiles.routes.js';
import internalRoutes from './routes/internal.routes.js';
import adminSecurityLogRoutes from './routes/adminSecurityLog.routes.js';
import walletRoutes from './routes/wallet.routes.js';
import reviewsRoutes from './routes/reviews.routes.js';
import adminReviewsRoutes from './routes/adminReviews.routes.js';
import wishlistRoutes from './routes/wishlist.routes.js';
import gstinRoutes from './routes/gstin.routes.js';
import { triggerOrderSweep } from './controllers/shopkeeper.controller.js';

// Load .env from backend and project root
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Backstop only — the real fix for known unguarded async paths (e.g. the
// six auth middleware functions that had no try/catch, found 2026-08-26) is
// fixing them directly, not relying on this. But Node's default behavior on
// an unhandled promise rejection is to crash the whole process (fatal since
// Node 15), taking down every other in-flight request along with whatever
// future code path someone forgets to wrap in try/catch. Logging instead of
// crashing here means one overlooked gap degrades to a single failed
// request instead of an outage for every concurrent user. Does not apply
// under Vercel's serverless runtime (each invocation is its own process
// anyway, and `!process.env.VERCEL` already gates the long-running
// `app.listen` below the same way).
if (!process.env.VERCEL) {
  process.on('unhandledRejection', (reason) => {
    console.error('❌ Unhandled promise rejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught exception:', err);
  });
}

const app = express();
const PORT = process.env.PORT || 3000;

// Behind an AWS ALB / App Runner / CloudFront the client IP and protocol arrive in
// X-Forwarded-* headers. Without this, rate limiting keys on the load balancer's IP.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Apply CORS before Helmet so preflight (OPTIONS) always gets Access-Control-* headers.
app.use(corsPolicy);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// gzip compression: product/catalogue JSON shrinks 5-10x on the wire.
app.use(compression({ threshold: 1024 }));

// Request id + per-request latency log line (JSON, for CloudWatch Logs Insights).
app.use(requestContext);

// On Vercel there is no long-running process, so the order-flow sweep's
// setInterval (see app.listen below) never runs. Piggy-back on traffic
// instead: every request may start a sweep, throttled to one per minute per
// warm instance, kept alive past the response with waitUntil. The apps poll
// constantly while orders are in flight, so this tracks real activity.
if (process.env.VERCEL) {
  // Not on the requests that place or pay for an order: they must not compete with a sweep.
  const NO_SWEEP = /^\/api\/(orders\/place|checkout\/|orders\/create|payment\/|wallet\/pay-order)/;
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (!(req.method === 'POST' && NO_SWEEP.test(req.path))) triggerOrderSweep();
    next();
  });
}

// Capture raw body for the Razorpay webhook route BEFORE express.json() parses it.
// verifyWebhook() needs the exact bytes that Razorpay signed; JSON.stringify of an
// already-parsed object produces different bytes and always fails HMAC verification.
app.use('/api/payment/webhook', express.raw({ type: 'application/json' }));

// JSON body caps: 1mb everywhere, 4mb for the two product-submission routes
// that carry an inline base64 product photo. Limits and the reasoning live in
// middleware/jsonBody.ts; the raw webhook parser above must stay before this.
mountJsonBodyParsers(app);

app.use('/api/auth', authRoutes);
app.use('/store-owner', storeOwnerRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/orders', ordersRoutes);
// On Vercel these paths go to their own function (checkoutServer.ts); mounted here for every other host.
app.use('/api/checkout', checkoutRoutes);
app.use('/api/customers', customersRoutes);
app.use('/api/coupons', couponsRoutes);
app.use('/api/places', placesRoutes);
app.use('/api/delivery', deliveryRoutes);
app.use('/delivery-partner', deliveryPartnerRoutes);
app.use('/api/tracking', trackingRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/shopkeeper', shopkeeperRoutes);
app.use('/api/push-token', pushTokenRoutes);
app.use('/api/admin', adminOverviewRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/admin', adminStoresRoutes);
app.use('/api/admin', adminStoreProductsRoutes);
app.use('/api/admin', adminProductSubmissionsRoutes);
app.use('/api/admin', adminActivityLogRoutes);
app.use('/api/admin', adminProductImagesRoutes);
app.use('/api/admin', adminSupportMessagesRoutes);
app.use('/api/admin', adminRiderPayoutsRoutes);
app.use('/api/admin', adminCodCollectionsRoutes);
app.use('/api/admin', adminContingencyRoutes);
app.use('/api/admin', adminDiagnosticsRoutes);
app.use('/api/admin', adminLoosePricesRoutes);
app.use('/api/admin', adminClustersRoutes);
app.use('/api/admin', adminFieldPartnersRoutes);
app.use('/api/admin', adminProfilesRoutes);
app.use('/api/internal', internalRoutes);
app.use('/api/admin', adminStorePayoutsRoutes);
app.use('/api/admin', adminSecurityLogRoutes);
app.use('/api/admin', adminReviewsRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/reviews', reviewsRoutes);
app.use('/api/wishlist', wishlistRoutes);
app.use('/api/gstin', gstinRoutes);

const healthHandler = (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok', timestamp: new Date().toISOString(), uptimeSeconds: Math.round(process.uptime()) });
};
app.get('/health', healthHandler);
// Same probe under /api so the admin SPA can reach it through the Vite dev
// proxy (which only forwards /api) and a same-origin deployment (where /health
// would be answered by index.html, a false positive).
app.get('/api/health', healthHandler);

app.use(notFoundHandler);
app.use(errorHandler);

// For local dev: listen so phone/device can reach API (Vercel uses api/index.ts, no listen)
if (!process.env.VERCEL) {
  const port = Number(PORT) || 3000;
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${port} (and http://localhost:${port})`);
  });
  // ALB/App Runner idle timeout is 60 s by default; keep ours slightly longer so the LB closes first.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // Order-flow sweep (shopkeeper.controller.ts sweepStuckOrders): stores that
  // never answered an allocation, and items orphaned between stores by a
  // crash mid-reallocation. The tracking-endpoint watchdogs only run while a
  // customer has the tracking screen open; this runs regardless. Safe across
  // several instances (status-guarded writes + a locked database function).
  const ORDER_SWEEP_INTERVAL_MS = 60_000;
  const orderSweep = setInterval(triggerOrderSweep, ORDER_SWEEP_INTERVAL_MS);
  orderSweep.unref();

  // Graceful shutdown so in-flight requests finish during ECS/App Runner deploys.
  const shutdown = (signal: string) => {
    console.log(`[process] ${signal} received, closing HTTP server`);
    clearInterval(orderSweep);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export default app;
