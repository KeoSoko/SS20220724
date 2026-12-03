import type { RequestHandler } from "express";
import path from "node:path";

type ReceiptImage = { userId: number; blobUrl: string | null };

export function createLocalReceiptImageHandler(
  getOwnerId: (req: Parameters<RequestHandler>[0]) => number | undefined,
  getReceipt: (id: number) => Promise<ReceiptImage | undefined>,
  root = path.resolve("uploads/receipts"),
): RequestHandler {
  return async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");

    const ownerId = getOwnerId(req);
    if (ownerId === undefined) return res.sendStatus(401);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(404);

    try {
      const receipt = await getReceipt(id);
      if (!receipt || receipt.userId !== ownerId) return res.sendStatus(404);
      const match = receipt.blobUrl?.match(/^\/uploads\/receipts\/(receipt_[a-z0-9_-]+\.(?:jpe?g|png|webp|heic|heif|gif|pdf))$/i);
      if (!match) return res.sendStatus(404);

      res.set("X-Content-Type-Options", "nosniff");
      res.sendFile(match[1], { root, cacheControl: false }, (error) => {
        if (!error) return;
        if (!res.headersSent && "status" in error && error.status === 404) return void res.sendStatus(404);
        next(error);
      });
    } catch (error) {
      next(error);
    }
  };
}
