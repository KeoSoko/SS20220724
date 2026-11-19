import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, request } from "node:http";
import { performance } from "node:perf_hooks";
import express from "express";
import pg from "pg";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { writeFileSync } from "node:fs";
import { createOwnedDatabase } from "./owned-database";
import { installDatabaseDiagnostics } from "./database-diagnostics";
import {
  currentDiagnosticContext, diagnosticEvent, diagnosticSpan, diagnosticStage,
  incidentRequestDiagnostics, withDiagnosticOperation,
} from "./incident-diagnostics";

const suite = process.env.INCIDENT_DISPOSABLE_PG === "yes" ? describe : describe.skip;
const connectionString = "postgresql://runner@127.0.0.1:55439/incident_disposable";
suite("real PostgreSQL and HTTP concurrent correlation", () => {
  const records: any[] = [];
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 2000 });
  const db = createOwnedDatabase(pool, {});
  const server = createServer();
  let base: string, spy: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    expect((await pool.query("select current_database() as name")).rows[0].name).toBe("incident_disposable");
    installDatabaseDiagnostics(pool);
    installDatabaseDiagnostics(pool); // idempotent, not two observers
    spy = vi.spyOn(console, "log").mockImplementation((value: string) => {
      const record = JSON.parse(value);
      if (record.diagnostic === "incident.v1") records.push(record);
    });
    const app = express();
    app.use(incidentRequestDiagnostics);
    app.use(diagnosticStage("authentication"));
    app.use((req, res, next) => {
      if (req.headers.authorization !== "Bearer synthetic-private-canary") return res.status(401).json({ privateBody: "PRIVATE_BODY" });
      next();
    });
    app.use(diagnosticStage("handler"));
    app.get("/api/export/pdf", async (_req, res, next) => {
      try {
        const insideId = await diagnosticSpan("export.pdf", () => db.transaction(async tx => {
          await tx.execute(sql`select pg_sleep(0.01), ${"PRIVATE_SQL_VALUE"}`);
          return currentDiagnosticContext()!.root.id;
        }));
        res.json({ insideId, privateBody: "PRIVATE_BODY" });
      } catch (error) { next(error); }
    });
    app.get("/api/export/csv", async (_req, res, next) => {
      try {
        const insideId = await diagnosticSpan("export.csv", () => new Promise<string>((resolve, reject) => {
          pool.connect((error, client, release) => {
            if (error || !client) return reject(error);
            client.query("select pg_sleep(0.01), $1::text", ["PRIVATE_SQL_VALUE"], (queryError) => {
              const id = currentDiagnosticContext()!.root.id;
              release();
              if (queryError) reject(queryError); else resolve(id);
            });
          });
        }));
        res.status(201).json({ insideId, privateBody: "PRIVATE_BODY" });
      } catch (error) { next(error); }
    });
    app.get("/api/export/jobs/:id/download", async (_req, res) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      res.end("synthetic");
    });
    server.on("request", app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.end(); spy?.mockRestore();
  });
  const headers = { Authorization: "Bearer synthetic-private-canary", "X-Request-ID": "ATTACKER_REQUEST_ID" };

  it("isolates queued promise/callback transactions from other requests and both workers", async () => {
    records.length = 0;
    const results = await Promise.all([
      fetch(`${base}/api/export/pdf?email=PRIVATE_QUERY`, { headers }),
      fetch(`${base}/api/export/csv?sig=PRIVATE_QUERY`, { headers }),
      withDiagnosticOperation("worker.export", () => pool.query("select pg_sleep(0.01)")),
      withDiagnosticOperation("worker.reconciliation", () => pool.query("select pg_sleep(0.01)")),
    ]);
    const responses = results.slice(0, 2) as Response[];
    for (const response of responses) {
      const payload = await response.json();
      const id = response.headers.get("x-request-id");
      expect(id).toMatch(/^[a-f0-9-]{36}$/);
      expect(payload.insideId).toBe(id);
      expect(payload.privateBody).toBe("PRIVATE_BODY");
      const summary = records.find(r => r.correlationId === id);
      expect(summary.status).toBe(response.status);
      expect(summary.events.filter((e: any) => e.op === "db.acquire")).toHaveLength(1);
      expect(summary.events.filter((e: any) => e.op === "db.release")).toHaveLength(1);
      expect(summary.events.find((e: any) => e.op === "db.release").durationMs).toBeGreaterThan(0);
      expect(summary.interrupted).toBe(false);
      expect(summary.firstFailure).toBeUndefined();
    }
    expect(responses.map(r => r.status)).toEqual([200, 201]);
    expect(records).toHaveLength(4);
    expect(new Set(records.map(r => r.correlationId)).size).toBe(4);
    expect(records.every(r => r.firstFailure === undefined)).toBe(true);
    expect(records.filter(r => r.kind === "background").map(r => r.route).sort())
      .toEqual(["worker.export", "worker.reconciliation"]);
    expect(pool.idleCount).toBe(1);
    expect(JSON.stringify(records)).not.toMatch(/PRIVATE_|synthetic-private-canary|ATTACKER_REQUEST_ID|pg_sleep|select /);
  });

  it("correlates pre-authentication failures without weakening their response", async () => {
    records.length = 0;
    const response = await fetch(`${base}/api/export/pdf?token=PRIVATE_QUERY`);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ privateBody: "PRIVATE_BODY" });
    expect(records).toHaveLength(1);
    expect(records[0].correlationId).toBe(response.headers.get("x-request-id"));
    expect(records[0].gate).toBe("authentication");
    expect(records[0].events).toHaveLength(0);
    expect(JSON.stringify(records)).not.toContain("PRIVATE_");
  });

  it("records close without finish once and never logs a raw job or query string", async () => {
    records.length = 0;
    await new Promise<void>((resolve, reject) => {
      const req = request(`${base}/api/export/jobs/PRIVATE_JOB/download?sig=PRIVATE_URL`, { headers });
      req.on("error", () => resolve());
      req.on("socket", () => setTimeout(() => req.destroy(), 15));
      req.end();
      setTimeout(() => reject(new Error("synthetic abort did not complete")), 1000).unref();
    });
    await new Promise(resolve => setTimeout(resolve, 75));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ interrupted: true, route: "/api/export/jobs/:jobId/download" });
    expect(JSON.stringify(records)).not.toContain("PRIVATE_");
  });

  it("preserves double-release errors and classifies an actual queued checkout timeout", async () => {
    records.length = 0;
    const short = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 200 });
    installDatabaseDiagnostics(short);
    try {
      await withDiagnosticOperation("worker.export", async () => {
        const client = await short.connect();
        try {
          await expect(createOwnedDatabase(short, {}).transaction(async () => undefined))
            .rejects.toThrow("timeout exceeded when trying to connect");
        } finally { client.release(); }
        expect(() => client.release()).toThrow(/already been released/);
      });
      expect(records[0].firstFailure.failure.causeClass).toBe("checkout_timeout");
      expect(records[0].events.filter((e: any) => e.op === "db.release")).toHaveLength(1);
      expect(short.waitingCount).toBe(0);
    } finally { await short.end(); }
  });

  it("measures warm alternating query overhead without imposing a noisy performance assertion", async () => {
    const plain = new pg.Pool({ connectionString, max: 1 });
    let plainMs = 0, observedMs = 0;
    try {
      await plain.query("select 1"); await pool.query("select 1");
      await withDiagnosticOperation("worker.export", async () => {
        for (let i = 0; i < 120; i++) {
          let start = performance.now(); await plain.query("select 1"); plainMs += performance.now() - start;
          start = performance.now(); await pool.query("select 1"); observedMs += performance.now() - start;
        }
        // Sanitized synthetic aggregate only; no database/query information.
        diagnosticEvent("db.other", { durationMs: observedMs });
      });
      // Also measure the complete ownership + telemetry stack with the same
      // full relational schema the application passes, not just SELECT wrappers.
      const schema = await import("../shared/schema");
      const plainDatabase = drizzle(plain, { schema });
      const observedDatabase = createOwnedDatabase(pool, { schema });
      let plainTransactionMs = 0, observedTransactionMs = 0;
      await plainDatabase.transaction(tx => tx.execute(sql`select 1`));
      await observedDatabase.transaction(tx => tx.execute(sql`select 1`));
      for (let i = 0; i < 40; i++) {
        let start = performance.now();
        await plainDatabase.transaction(tx => tx.execute(sql`select 1`));
        plainTransactionMs += performance.now() - start;
        start = performance.now();
        await observedDatabase.transaction(tx => tx.execute(sql`select 1`));
        observedTransactionMs += performance.now() - start;
      }
      const evidence = {
        alternatingWarmQueries: 120, plainMs, observedMs, extraMsPerQuery: (observedMs - plainMs) / 120,
        alternatingFullSchemaTransactions: 40, plainTransactionMs, observedTransactionMs,
        extraMsPerTransaction: (observedTransactionMs - plainTransactionMs) / 40,
      };
      writeFileSync(new URL("../../incident-overhead.json", import.meta.url), JSON.stringify(evidence));
      console.error("SYNTHETIC_OBSERVATION_OVERHEAD", JSON.stringify(evidence));
    } finally { await plain.end(); }
  });
});
