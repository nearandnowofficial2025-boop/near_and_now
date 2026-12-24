/**
 * The checkout channel: a second, small serverless function that only places
 * orders (routes in vercel.json: /api/checkout/*).
 *
 * The main API (server.ts) answers every poll of the customer, shop, rider and
 * admin apps and runs the order sweep; an order placed there shares its
 * instances with all of that. This function has its own instances and loads
 * only what a checkout needs. Same handlers, same rules, same duplicate guard.
 */
import express from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { requestContext } from './middleware/requestContext.js';
import { corsPolicy } from './middleware/corsPolicy.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandlers.js';
import { JSON_BODY_LIMIT } from './middleware/jsonBody.js';
import checkoutRoutes from './routes/checkout.routes.js';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(corsPolicy);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(compression({ threshold: 1024 }));
app.use(requestContext);
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use('/api/checkout', checkoutRoutes);
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
