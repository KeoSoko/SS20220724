import express, { type Request, type RequestHandler } from "express";

export const uploadEndpointsWithLargeBodies = new Set([
  '/api/profile/picture',
  '/api/receipts',
  '/api/receipts/scan',
  '/api/business-profile/logo',
]);

export function createRequestBodyParser(defaultLimit: string, uploadLimit: string): RequestHandler {
  return (req, res, next) => {
    const isAttachment = req.method === 'POST' && /^\/api\/receipts\/\d+\/attach-image\/?$/i.test(req.path);
    const limit = uploadEndpointsWithLargeBodies.has(req.path) || isAttachment ? uploadLimit : defaultLimit;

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
