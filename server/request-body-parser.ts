import express, { type Request, type RequestHandler } from "express";

const uploadEndpointsWithLargeBodies = new Set([
  '/api/profile/picture',
  '/api/receipts',
  '/api/receipts/scan',
  '/api/business-profile/logo',
]);

export function normalizeApiPath(path: string): string {
  return path.toLowerCase().replace(/\/$/, '');
}

// Callers use the same normalized path for size limits and rate limits.
export function hasLargeUploadBody(method: string, normalizedPath: string): boolean {
  return uploadEndpointsWithLargeBodies.has(normalizedPath)
    || (method === 'POST' && /^\/api\/receipts\/\d+\/attach-image$/.test(normalizedPath));
}

export function createRequestBodyParser(defaultLimit: string, uploadLimit: string): RequestHandler {
  return (req, res, next) => {
    const limit = hasLargeUploadBody(req.method, normalizeApiPath(req.path)) ? uploadLimit : defaultLimit;

    express.json({
      limit,
      verify: (request, _response, body) => {
        if ((request as Request).path === '/api/billing/paystack/webhook') {
          (request as Request & { rawBody?: Buffer }).rawBody = Buffer.from(body);
        }
      },
    })(req, res, (jsonErr) => {
      if (jsonErr) return next(jsonErr);
      express.urlencoded({ extended: false, limit })(req, res, next);
    });
  };
}
