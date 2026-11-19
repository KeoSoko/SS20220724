import { afterEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { performance } from "node:perf_hooks";
import {
  currentDiagnosticContext, diagnosticEvent, diagnosticSpan, failureEvidence,
  observeDiagnosticStream, withDiagnosticOperation,
  withBackgroundDiagnostics,
} from "./incident-diagnostics";

const canary = "PRIVATE_DIAGNOSTIC_CANARY";
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const capture = () => {
  const records: any[] = [];
  vi.spyOn(console, "log").mockImplementation((value: string) => {
    const record = JSON.parse(value);
    if (record.diagnostic === "incident.v1") records.push(record);
  });
  return records;
};

describe("bounded allowlisted incident evidence", () => {
  it("never serializes error messages, SQL, tokens, stack, headers, payloads or unknown labels", async () => {
    const records = capture();
    const error = Object.assign(new Error(`postgresql://${canary}@fixture.invalid/?sig=${canary}`), {
      name: canary, code: canary, stack: canary, requestId: canary,
      cause: Object.assign(new Error(`select '${canary}'`), { code: "53300" }),
      response: { body: canary }, authorization: canary,
    });
    await withDiagnosticOperation("worker.export", async () => {
      diagnosticEvent(canary, {
        phase: "error", error, outcome: canary,
        pool: { total: Infinity, idle: NaN, waiting: 0, max: 10 },
        durationMs: NaN, authorization: canary, sql: canary,
      } as any);
    });
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain(canary);
    expect(records[0].firstFailure.failure).toMatchObject({ code: "53300", causeClass: "postgres_rejection" });
    const hostile = { get message() { throw new Error(canary); }, get code() { throw new Error(canary); } };
    expect(() => failureEvidence(hostile)).not.toThrow();
  });

  it("classifies acquisition deadlines separately from network and PostgreSQL errors", () => {
    expect(failureEvidence(new Error("timeout exceeded when trying to connect")).causeClass).toBe("checkout_timeout");
    expect(failureEvidence(new Error("Connection terminated due to connection timeout")).causeClass).toBe("connect_timeout");
    expect(failureEvidence({ code: "ECONNRESET" }).causeClass).toBe("network");
    expect(failureEvidence({ code: "57014" }).causeClass).toBe("statement_cancelled");
    expect(failureEvidence({ message: `timeout ${canary}` }).causeClass).toBe("unknown");
    expect(failureEvidence({ statusCode: 403, requestId: "01234567-1234-1234-1234-123456789abc" }, true))
      .toMatchObject({ azureStatus: 403, azureRequestId: "01234567-1234-1234-1234-123456789abc" });
    expect(failureEvidence({ statusCode: 403 }).azureStatus).toBeNull();
  });

  it("keeps independent concurrent background contexts and original exceptions", async () => {
    const records = capture();
    const sentinel = new Error(canary);
    const a = withDiagnosticOperation("worker.export", () => diagnosticSpan("export.pdf", async () => {
      await new Promise(resolve => setTimeout(resolve, 8));
      const id = currentDiagnosticContext()!.root.id;
      diagnosticEvent("export.pdf");
      return id;
    }));
    const b = withDiagnosticOperation("worker.reconciliation",
      () => diagnosticSpan("db.transaction", async () => { throw sentinel; }));
    const result = await Promise.allSettled([a, b]);
    expect(result[1]).toMatchObject({ status: "rejected", reason: sentinel });
    expect(records).toHaveLength(2);
    expect(new Set(records.map(r => r.correlationId)).size).toBe(2);
    expect(records.find(r => r.route === "worker.reconciliation").firstFailure.op).toBe("db.transaction");
    expect(JSON.stringify(records)).not.toContain(canary);
    expect(currentDiagnosticContext()).toBeUndefined();
  });

  it("caps retained events and preserves the first failure despite later image/query events", async () => {
    const records = capture();
    await withDiagnosticOperation("worker.export", async () => {
      diagnosticEvent("db.acquire", { phase: "error", error: { code: "ECONNRESET" } });
      for (let i = 0; i < 10000; i++) diagnosticEvent("azure.image", { outcome: "missing" });
    });
    expect(records[0].events).toHaveLength(24);
    expect(records[0].omitted).toBe(9977);
    expect(records[0].firstFailure.op).toBe("db.acquire");
    expect(JSON.stringify(records[0]).length).toBeLessThan(10000);
  });

  it("gives a nested worker independent ownership and restores its caller context", async () => {
    const records = capture();
    await withDiagnosticOperation("worker.reconciliation", async () => {
      const parent = currentDiagnosticContext()!.root.id;
      await withBackgroundDiagnostics("worker.export", async () => {
        expect(currentDiagnosticContext()!.root.id).not.toBe(parent);
        diagnosticEvent("worker.export");
      });
      expect(currentDiagnosticContext()!.root.id).toBe(parent);
    });
    expect(records).toHaveLength(2);
    expect(records[0].parentId).toBe(records[1].correlationId);
  });

  it("enforces an eight-kibibyte output ceiling while keeping the first failure", async () => {
    const records = capture();
    await withDiagnosticOperation("worker.export", async () => {
      for (let i = 0; i < 50; i++) diagnosticEvent("azure.export_download", {
        phase: "error", durationMs: 604800000, destroyed: true, outcome: "temporarily_unavailable",
        pool: { total: 604800000, idle: 604800000, waiting: 604800000, max: 604800000 },
        error: {
          code: "AuthorizationFailure", statusCode: 403,
          requestId: "01234567-1234-1234-1234-123456789abc",
          stack: "redacted\n at generateTaxReport (PRIVATE:1)\n at generateTaxReport (PRIVATE:2)"
            + "\n at generateTaxReport (PRIVATE:3)\n at generateTaxReport (PRIVATE:4)",
        },
      });
    });
    expect(Buffer.byteLength(JSON.stringify(records[0]))).toBeLessThanOrEqual(8192);
    expect(records[0].firstFailure.failure.code).toBe("AuthorizationFailure");
    expect(records[0].omitted).toBeGreaterThan(26);
    expect(JSON.stringify(records[0])).not.toContain("PRIVATE");
  });

  it("bounds full event buffers to 256 simultaneously retained contexts", async () => {
    const records = capture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tasks = Array.from({ length: 300 }, () => withDiagnosticOperation("worker.export", async () => {
      diagnosticEvent("worker.export");
      await gate;
    }));
    release(); await Promise.all(tasks);
    expect(records).toHaveLength(300);
    expect(records.filter(r => r.events.length === 1)).toHaveLength(256);
    expect(records.filter(r => r.events.length === 0 && r.omitted === 1)).toHaveLength(44);
  });

  it("does not consume a stream or add error listeners; links late completion to its original context", async () => {
    const records = capture();
    const stream = new Readable({ read() {} });
    await withDiagnosticOperation("worker.export", async () => {
      observeDiagnosticStream(stream);
      expect(stream.listenerCount("error")).toBe(0);
      expect(stream.readableFlowing).toBeNull();
    });
    stream.emit("end");
    stream.emit("close");
    expect(records).toHaveLength(2);
    expect(records[1].parentId).toBe(records[0].correlationId);
    expect(records[1].events[0].op).toBe("azure.export_stream");
  });

  it("does not replace application exceptions when console output fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => { throw new Error(canary); });
    const sentinel = new Error("original");
    await expect(withDiagnosticOperation("worker.export", async () => { throw sentinel; })).rejects.toBe(sentinel);
  });

  it("limits emitted summaries per minute and records suppression after the window resets", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.resetModules();
    const fresh = await import("./incident-diagnostics");
    const records = capture();
    for (let i = 0; i < 620; i++) await fresh.withDiagnosticOperation("worker.export", async () => {});
    expect(records).toHaveLength(600);
    now = 60001;
    await fresh.withDiagnosticOperation("worker.export", async () => {});
    expect(records).toHaveLength(601);
    expect(records[600].suppressedSummaries).toBe(20);
  });
});
