import { createHash, randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { createServerLogger } from "./logger";

const logger = createServerLogger("export-download");
const pseudonym = (value: unknown) => value == null ? null :
  createHash("sha256").update(String(value)).digest("hex").slice(0, 12);

export function exportRequestDiagnostics(req: Request, res: Response, next: NextFunction) {
  const started = Date.now();
  const requestId = randomUUID();
  // Express restores req.params after the route returns; capture it now.
  const job = pseudonym(req.params?.jobId);
  res.locals.exportRequestId = requestId;
  res.setHeader("X-Request-ID", requestId);
  logger.info("Export request started", {
    requestId, route: "/api/export/jobs/:jobId/download", job,
  });
  let finished = false;
  const record = (closed: boolean) => {
    if (finished) return;
    finished = true;
    logger.info("Export request ended", {
      requestId, route: "/api/export/jobs/:jobId/download",
      job,
      account: pseudonym((req.user as any)?.id),
      workspace: pseudonym((req.user as any)?.workspaceId),
      status: res.statusCode, interrupted: closed && !res.writableFinished,
      durationMs: Date.now() - started,
    });
  };
  res.once("finish", () => record(false));
  res.once("close", () => record(true));
  next();
}

export function exportFailureEvidence(error: any) {
  return {
    // Never log arbitrary messages, URLs, SAS query strings or response bodies.
    errorType: /^[A-Za-z]+Error$/.test(error?.name ?? "") ? error.name : "Error",
    code: /^[A-Z][A-Za-z_]{0,48}$/.test(error?.code ?? "") ? error.code : "unclassified",
    azureStatus: Number.isInteger(error?.statusCode) ? error.statusCode : null,
    azureRequestId: /^[a-f0-9-]{16,64}$/i.test(error?.requestId ?? "") ? error.requestId : null,
    frames: typeof error?.stack === "string" ? error.stack.split("\n").slice(1, 5)
      .map((line: string) => line.match(/^\s*at ([A-Za-z0-9_.$<>]+)/)?.[1]).filter(Boolean) : [],
  };
}

export function logExportDownloadFailure(res: Response, stage: string, error: unknown) {
  logger.error("Export download failed", {
    requestId: res.locals.exportRequestId, stage, ...exportFailureEvidence(error),
  });
}
