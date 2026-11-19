import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Request, Response, NextFunction } from "express";

// This allowlist, not a caller-provided label, defines the logging vocabulary.
const operations = new Set([
  "ingress", "readiness", "authentication", "handler", "request.error", "db.unscoped", "db.acquire",
  "db.release", "db.pool", "db.transaction", "db.select", "db.insert", "db.update",
  "db.delete", "db.begin", "db.commit", "db.rollback", "db.savepoint", "db.release_savepoint",
  "db.with", "db.ddl", "db.other", "worker.export", "worker.reconciliation",
  "export.csv", "export.pdf", "export.tax", "export.job_lookup",
  "export.data_load", "export.image_prefetch", "export.render",
  "azure.export_upload", "azure.export_download", "azure.export_stream", "azure.image",
  "background.detached",
]);
export type Operation = string; // Enforced at runtime too, including tests/cast callers.
const safeOperation = (value: string) => operations.has(value) ? value : "db.other";
const codes = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ABORT_ERR",
  "57P01", "57014", "53300", "08006", "08001", "40001", "40P01", "23505", "42501", "25P02", "42601",
]);
const azureCodes = new Set([
  "AuthorizationFailure", "AuthenticationFailed", "BlobNotFound", "ContainerNotFound",
  "BlobArchived", "BlobBeingRehydrated", "ServerBusy", "OperationTimedOut", "ConditionNotMet",
  "InvalidRange", "ResourceNotFound", "AccountIsDisabled", "RequestBodyTooLarge",
]);
const frameNames = new Set([
  "downloadBlob", "downloadExportFile", "uploadExportFile", "processClaimedJob",
  "processExportQueue", "exportReceiptsToPDF", "generateTaxReport", "query", "connect", "transaction",
]);
const get = (value: any, key: string): any => {
  try { return value?.[key]; } catch { return undefined; }
};
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value)
  ? Math.max(0, Math.min(value, 604800000)) : undefined;
const duration = (start: number) => Math.round((performance.now() - start) * 100) / 100;

export function failureEvidence(error: unknown, azure = false) {
  let cursor = error;
  let code = "unclassified", causeClass = "unknown", deadlineClass: string | undefined;
  for (let i = 0; cursor && i < 3; i++, cursor = get(cursor, "cause")) {
    const candidate = get(cursor, "code");
    if (codes.has(candidate)) {
      code = candidate;
      causeClass = candidate === "57014" ? "statement_cancelled"
        : /^[0-9]/.test(candidate) ? "postgres_rejection" : "network";
    }
    if (azure && azureCodes.has(candidate)) { code = candidate; causeClass = "azure_rejection"; }
    const message = get(cursor, "message");
    if (message === "timeout exceeded when trying to connect") deadlineClass = "checkout_timeout";
    if (message === "Connection terminated due to connection timeout") deadlineClass = "connect_timeout";
  }
  const name = get(error, "name");
  const requestId = get(error, "requestId");
  const status = get(error, "statusCode");
  const stack = azure ? get(error, "stack") : undefined;
  return {
    errorType: ["Error", "TypeError", "AbortError", "DatabaseError"].includes(name) ? name : "Error",
    code, causeClass: deadlineClass ?? causeClass,
    azureStatus: azure && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    azureRequestId: azure && typeof requestId === "string"
      && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId) ? requestId : null,
    // Only exact known function symbols, never raw frame text, paths or lines.
    frames: typeof stack === "string" ? stack.slice(0, 8192).split("\n").slice(1, 5)
      .map(line => line.match(/^\s*at ([A-Za-z0-9_.$<>]+)/)?.[1])
      .filter((name): name is string => !!name && frameNames.has(name)) : [],
  };
}

type Event = Record<string, unknown>;
type Root = {
  id: string; kind: "request" | "background"; route: string; start: number; startedAt: string;
  events: Event[]; omitted: number; closed: boolean; retained: boolean;
  failure?: Event; late: number; parentId?: string;
  method?: string; gate?: string;
};
export type DiagnosticContext = { root: Root; stage: string };
const contexts = new AsyncLocalStorage<DiagnosticContext>();
const instance = randomUUID();
declare const __SOURCE_REVISION__: string;
const revision = typeof __SOURCE_REVISION__ !== "undefined" && /^[a-f0-9]{40}$/.test(__SOURCE_REVISION__)
  ? __SOURCE_REVISION__ : "unavailable";
let retainedRoots = 0, windowStart = performance.now(), emitted = 0, suppressed = 0;
const MAX_EVENTS = 24, MAX_RETAINED_ROOTS = 256, MAX_SUMMARIES_PER_MINUTE = 600, MAX_SUMMARY_BYTES = 8192;

function root(kind: Root["kind"], route: string): DiagnosticContext {
  const retained = retainedRoots < MAX_RETAINED_ROOTS;
  if (retained) retainedRoots++;
  return { stage: route, root: {
    id: randomUUID(), kind, route, start: performance.now(), startedAt: new Date().toISOString(),
    events: [], omitted: 0,
    closed: false, retained, late: 0,
  } };
}

function finish(context: DiagnosticContext, status?: number, interrupted = false) {
  const r = context.root;
  if (r.closed) return;
  r.closed = true;
  if (r.retained) retainedRoots--;
  if (performance.now() - windowStart >= 60000) {
    windowStart = performance.now(); emitted = 0;
  }
  if (emitted++ < MAX_SUMMARIES_PER_MINUTE) {
    const record = {
      diagnostic: "incident.v1", at: new Date().toISOString(), startedAt: r.startedAt,
      correlationId: r.id, parentId: r.parentId, instance, revision, kind: r.kind,
      route: r.route, method: r.method, gate: r.gate,
      durationMs: duration(r.start), status: number(status),
      interrupted, events: r.events, firstFailure: r.failure, omitted: r.omitted,
      suppressedSummaries: suppressed,
    };
    suppressed = 0;
    // Logging failure must not change response, transaction or stream behavior.
    try {
      let encoded = JSON.stringify(record);
      // All retained strings come from ASCII allowlists or server UUIDs.
      while (encoded.length > MAX_SUMMARY_BYTES && record.events.length > 0) {
        record.events.shift(); record.omitted++;
        encoded = JSON.stringify(record);
      }
      console.log(encoded);
    } catch { /* bounded best effort */ }
  } else suppressed++;
  r.events = [];
}

export function currentDiagnosticContext() { return contexts.getStore(); }
export function bindDiagnosticContext<T>(context: DiagnosticContext, work: () => T): T {
  return contexts.run(context, work);
}
export function acquireDiagnosticContext(): { context: DiagnosticContext; autonomous: boolean } {
  const current = contexts.getStore();
  if (current && !current.root.closed) return { context: current, autonomous: false };
  return { context: root("background", "db.unscoped"), autonomous: true };
}
export function finishDiagnosticContext(context: DiagnosticContext) { finish(context); }

export function diagnosticEvent(
  operation: Operation,
  details: {
    phase?: "start" | "ok" | "error" | "released" | "unobserved_completion";
    durationMs?: number; error?: unknown; destroyed?: boolean;
    pool?: { total?: number; idle?: number; waiting?: number; max?: number };
    outcome?: string;
  } = {},
  explicitContext?: DiagnosticContext,
) {
  const context = explicitContext ?? contexts.getStore();
  if (!context) return;
  const r = context.root;
  if (r.closed) {
    if (r.late++ >= 4) return;
    const detached = root("background", "background.detached");
    detached.root.parentId = r.id;
    diagnosticEvent(operation, details, detached);
    finish(detached);
    return;
  }
  const op = safeOperation(operation);
  const event = {
    op, stage: safeOperation(context.stage),
    offsetMs: duration(r.start),
    timing: op === "db.acquire" ? "acquire_including_connect" : op === "db.release" ? "connection_held"
      : op === "db.transaction" ? "transaction_after_checkout"
      : op.startsWith("db.") ? "client_query_elapsed" : "stage_elapsed",
    phase: ["start", "ok", "error", "released", "unobserved_completion"].includes(details.phase ?? "")
      ? details.phase : "ok",
    durationMs: number(details.durationMs),
    destroyed: typeof details.destroyed === "boolean" ? details.destroyed : undefined,
    pool: details.pool ? {
      total: number(details.pool.total), idle: number(details.pool.idle),
      waiting: number(details.pool.waiting), max: number(details.pool.max),
    } : undefined,
    outcome: ["available", "missing", "archived", "rehydrating", "inaccessible",
      "timeout", "temporarily_unavailable"].includes(details.outcome ?? "") ? details.outcome : undefined,
    failure: details.phase === "error" ? failureEvidence(details.error, op.startsWith("azure.")) : undefined,
  };
  if (event.failure && !r.failure) r.failure = event;
  if (!r.retained) { r.omitted++; return; }
  if (r.events.length === MAX_EVENTS) { r.events.shift(); r.omitted++; }
  r.events.push(event);
}

export async function withDiagnosticOperation<T>(operation: Operation, work: () => Promise<T>): Promise<T> {
  const current = contexts.getStore();
  if (current && !current.root.closed) return work();
  const context = root("background", safeOperation(operation));
  try { return await contexts.run(context, work); } finally { finish(context); }
}

/** A worker gets independent ownership even when launched by an active request. */
export async function withBackgroundDiagnostics<T>(operation: Operation, work: () => Promise<T>): Promise<T> {
  const context = root("background", safeOperation(operation));
  context.root.parentId = contexts.getStore()?.root.id;
  try { return await contexts.run(context, work); } finally { finish(context); }
}

export async function diagnosticSpan<T>(operation: Operation, work: () => Promise<T>): Promise<T> {
  return withDiagnosticOperation(operation, async () => {
    const context = { ...contexts.getStore()!, stage: safeOperation(operation) };
    return contexts.run(context, async () => {
      const start = performance.now();
      diagnosticEvent(operation, { phase: "start" });
      try {
        const result = await work();
        diagnosticEvent(operation, { phase: "ok", durationMs: duration(start) });
        return result;
      } catch (error) {
        diagnosticEvent(operation, { phase: "error", durationMs: duration(start), error });
        throw error;
      }
    });
  });
}

function routeLabel(req: Request) {
  const value = req.path;
  if (/^\/api\/export\/jobs\/[^/]+\/download$/.test(value)) return "/api/export/jobs/:jobId/download";
  if (/^\/api\/export\/jobs\/[^/]+\/retry$/.test(value)) return "/api/export/jobs/:jobId/retry";
  if (/^\/api\/export\/tax-report\/[^/]+$/.test(value)) return "/api/export/tax-report/:year";
  return new Set(["/api/export/pdf", "/api/export/csv", "/api/export/jobs", "/api/login",
    "/api/register", "/api/health", "/"]).has(value) ? value
    : value.startsWith("/api/") ? "api.other" : "static.other";
}

/** First application middleware: never accept an inbound correlation ID. */
export function incidentRequestDiagnostics(req: Request, res: Response, next: NextFunction) {
  // Reuse this entry point in extracted-route fixtures without double summaries.
  const existing = contexts.getStore();
  if (existing && !existing.root.closed) return next();
  const context = root("request", routeLabel(req));
  context.stage = "ingress";
  context.root.gate = "ingress";
  context.root.method = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(req.method)
    ? req.method : "OTHER";
  res.locals.exportRequestId = context.root.id; // compatibility with candidate diagnostics
  res.setHeader("X-Request-ID", context.root.id);
  res.once("finish", () => finish(context, res.statusCode, false));
  res.once("close", () => finish(context, res.statusCode, !res.writableFinished));
  contexts.run(context, next);
}

export function diagnosticStage(stage: Operation) {
  return (_req: Request, _res: Response, next: NextFunction) => {
    const context = contexts.getStore();
    if (!context) return next();
    context.root.gate = safeOperation(stage);
    contexts.run({ ...context, stage: safeOperation(stage) }, next);
  };
}

/** Observe without consuming, piping, cancelling or adding an error listener. */
export function observeDiagnosticStream(stream: NodeJS.ReadableStream) {
  const context = currentDiagnosticContext();
  const start = performance.now();
  let ended = false;
  stream.once("end", () => {
    ended = true;
    diagnosticEvent("azure.export_stream", { phase: "ok", durationMs: duration(start) }, context);
  });
  stream.once("close", () => {
    if (!ended) diagnosticEvent("azure.export_stream",
      { phase: "unobserved_completion", durationMs: duration(start) }, context);
  });
}
