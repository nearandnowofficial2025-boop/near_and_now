// Loads .env: the settings below are read when this file loads, before server.ts gets to its own dotenv calls.
import '../config/database.js';
import cors from 'cors';
import { AppError } from '../utils/httpError.js';

class CorsError extends AppError {
  constructor(message: string) {
    super(message, 403, { code: 'CORS_ORIGIN_REJECTED', expose: true });
  }
}

// CORS: reflect any browser Origin (works with credentials). Same idea as a permissive Railway setup.
// Optional: set ALLOWED_ORIGINS=comma,separated,origins to restrict; leave unset for allow-all via reflection.
const allowlist = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const isProd = process.env.NODE_ENV === 'production';

/** One CORS policy for server.ts and checkoutServer.ts. */
export const corsPolicy = cors({
  origin: (origin, callback) => {
    // Non-browser requests (server-to-server, curl) have no Origin header — always allow.
    if (!origin) {
      callback(null, true);
      return;
    }
    if (allowlist.length > 0) {
      if (allowlist.includes(origin)) {
        callback(null, true);
      } else {
        callback(new CorsError(`Requests from ${origin} are not allowed by this API's CORS policy (server.ts ALLOWED_ORIGINS).`));
      }
      return;
    }
    // No allowlist configured.
    if (isProd) {
      // Fail closed in production: operators MUST set ALLOWED_ORIGINS.
      console.error(`[CORS] Rejected origin "${origin}" — set ALLOWED_ORIGINS env var in production`);
      callback(new CorsError('This API has no ALLOWED_ORIGINS configured for production, so browser requests are rejected (server.ts).'));
    } else {
      // Development: allow all origins for convenience.
      callback(null, true);
    }
  },
  credentials: true,
  exposedHeaders: ['X-Request-Id']
});
