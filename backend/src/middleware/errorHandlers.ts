// Loads .env: the settings below are read when this file loads, before server.ts gets to its own dotenv calls.
import '../config/database.js';
import type { NextFunction, Request, Response } from 'express';
import { MulterError } from 'multer';
import { AppError, errorCode, errorReason, inferStatus } from '../utils/httpError.js';
import { reportServerError, routeOf } from '../utils/monitoring.js';

const isProd = process.env.NODE_ENV === 'production';

// 404 as JSON (Express's default is an HTML "Cannot GET /x" page that the SPA cannot parse).
export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({
    success: false,
    error: `No API route matches ${req.method} ${req.originalUrl.split('?')[0]}`,
    where: 'server.notFound',
    requestId: req.requestId
  });
}

// Multer (e.g. the verification-document upload route) reports violations like
// an oversized file by calling next(err) directly, before any route handler's
// own try/catch runs — without this, Express's default handler would return a
// non-JSON error body that client-side error parsing can't surface a useful
// message from.
//
// Every body has the same shape as controller errors (see utils/httpError.ts):
// { success:false, error, where:'server.errorHandler', requestId, detail? } so the
// client can show a sentence that points at the failing route and the log line.
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);
  const requestId = req.requestId;
  const bodyParserType = (err as { type?: string })?.type;
  let status = inferStatus(err);
  let message: string;

  if (err instanceof MulterError) {
    status = 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? 'File exceeds the maximum allowed size' : err.message;
  } else if (err instanceof AppError) {
    message = err.message;
  } else if (bodyParserType === 'entity.parse.failed') {
    status = 400;
    message = `The request body sent to ${req.method} ${req.path} is not valid JSON.`;
  } else if (bodyParserType === 'entity.too.large') {
    // express.json({ limit }) throws this (via body-parser) when a request body
    // exceeds its route's cap (middleware/jsonBody.ts: 1mb, or 4mb on the
    // product-submission routes) — a client/attacker error, not a server bug.
    status = 413;
    message = `The request body sent to ${req.method} ${req.path} is larger than this route allows.`;
  } else if (status >= 500) {
    message = `The server hit an unexpected error while handling ${req.method} ${req.path}.`;
  } else {
    message = errorReason(err) || `Request to ${req.method} ${req.path} failed.`;
  }

  const reason = errorReason(err);
  console.error(`[${requestId ?? '-'}] server.errorHandler ${req.method} ${req.originalUrl} → ${status}: ${reason}`, err instanceof Error ? err.stack : err);
  if (status >= 500) {
    void reportServerError(err, {
      where: 'server.errorHandler',
      status,
      requestId,
      method: req.method,
      route: routeOf(req),
      reason,
      code: errorCode(err),
    });
  }
  res.status(status).json({
    success: false,
    error: message,
    where: 'server.errorHandler',
    requestId,
    ...(status < 500 || !isProd ? { detail: reason } : {})
  });
}
