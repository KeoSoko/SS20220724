import type { RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { hasLargeUploadBody, normalizeApiPath } from "./request-body-parser";

const authEndpoints = new Set([
  '/api/login',
  '/api/register',
  '/api/logout',
  '/api/forgot-password',
  '/api/reset-password',
  '/api/verify-email',
  '/api/resend-verification',
  '/api/token',
  '/api/invalidate-tokens',
]);

const searchPathPrefixes = [
  '/api/search',
  '/api/smart-search',
  '/api/receipts/search',
  '/api/receipts/smart-search',
  '/api/tax/ask',
  '/api/tax-assistant',
];

export function createApiRateLimiter(config: {
  windowMs: number;
  auth: number;
  upload: number;
  search: number;
  general: number;
}): RequestHandler {
  const createLimiter = (max: number, message: string) => rateLimit({
    windowMs: config.windowMs,
    max,
    message,
    standardHeaders: true,
    legacyHeaders: false,
  });

  const auth = createLimiter(config.auth, 'Too many authentication requests, please try again later.');
  const upload = createLimiter(config.upload, 'Too many upload requests, please try again later.');
  const search = createLimiter(config.search, 'Too many search requests, please try again later.');
  const general = createLimiter(config.general, 'Too many requests from this IP, please try again later.');

  return (req, res, next) => {
    const path = normalizeApiPath(req.path);
    if (!path.startsWith('/api')) return next();
    if (authEndpoints.has(path)) return auth(req, res, next);
    if (hasLargeUploadBody(req.method, path) || path === '/api/webhooks/inbound-email') {
      return upload(req, res, next);
    }
    if (searchPathPrefixes.some(prefix => path.startsWith(prefix))) return search(req, res, next);
    return general(req, res, next);
  };
}
