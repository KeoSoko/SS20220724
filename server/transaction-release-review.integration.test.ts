import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { createOwnedDatabase } from "./owned-database";
import { installDatabaseDiagnostics } from "./database-diagnostics";

const enabled = process.env.INCIDENT_DISPOSABLE_PG === "yes";
const suite = enabled ? describe : describe.skip;
const target = "postgresql://runner@127.0.0.1:55439/incident_disposable";
// These are the application's unchanged options, not proposed pool tuning.
const options = { max: 10, idleTimeoutMillis: 60000, connectionTimeoutMillis: 10000, keepAlive: true };
const evidence: Record<string, unknown>[] = [];
suite("isolated final transaction release review", () => {
  const observer = new pg.Pool({ connectionString: target, ...options });
  let logger: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    expect((await observer.query("select current_database() as name")).rows[0].name).toBe("incident_disposable");
    await observer.query("create table if not exists synthetic_review_parent(id int primary key)");
    await observer.query(`create table if not exists synthetic_review_child(
      id int primary key, parent_id int references synthetic_review_parent(id) deferrable initially deferred)`);
    await observer.query("truncate synthetic_review_child, synthetic_review_parent");
    logger = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterAll(async () => {
    await observer.query("drop table synthetic_review_child, synthetic_review_parent");
    await observer.end();
    logger?.mockRestore();
    writeFileSync(new URL("../../incident-final-transaction-review.json", import.meta.url), JSON.stringify(evidence, null, 2));
  });

  it("reuses healthy commits and handles concurrent successful and failing work at unchanged pool settings", async () => {
    const pool = new pg.Pool({ connectionString: target, ...options });
    let connections = 0, checkouts = 0, releases = 0, destroyed = 0;
    pool.on("connect", () => connections++);
    pool.on("acquire", () => checkouts++);
    pool.on("release", error => { releases++; if (error) destroyed++; });
    installDatabaseDiagnostics(pool);
    const db = createOwnedDatabase(pool, {});
    const start = performance.now();
    try {
      for (let id = 1; id <= 10; id++) {
        await db.transaction(tx => tx.execute(sql`insert into synthetic_review_parent values (${id})`));
      }
      expect(connections).toBe(1);
      const healthyReused = connections;
      const results = await Promise.allSettled(Array.from({ length: 100 }, (_, index) => db.transaction(async tx => {
        await tx.execute(sql`select pg_sleep(0.003)`);
        await tx.execute(sql`insert into synthetic_review_parent values (${100 + index})`);
        if (index % 10 === 0) throw new Error("synthetic callback rejection");
      })));
      expect(results.filter(result => result.status === "rejected")).toHaveLength(10);
      expect(checkouts).toBe(110);
      expect(releases).toBe(checkouts);
      expect(destroyed).toBe(10);
      expect(Number((await observer.query("select count(*) from synthetic_review_parent")).rows[0].count)).toBe(100);
      const active = await observer.query(`select count(*) from pg_stat_activity
        where datname=current_database() and state='idle in transaction'`);
      expect(Number(active.rows[0].count)).toBe(0);
      evidence.push({ scenario: "unchanged-options-100-concurrent", options, healthyConnectionsFor10SequentialCommits: healthyReused,
        transactions: 110, successes: 100, failures: 10, connections, checkouts, releases, destroyed,
        idle: pool.idleCount, total: pool.totalCount, waiting: pool.waitingCount, elapsedMs: performance.now() - start });
    } finally { await pool.end(); }
  });

  for (const fault of ["callback_and_rollback", "commit", "commit_and_rollback"] as const) {
    it(`preserves the primary error and disposes safely after ${fault}`, async () => {
      const pool = new pg.Pool({ connectionString: target, ...options });
      let primary: unknown, rollbackError: unknown, removed = 0, releases = 0;
      const callbackError = new Error("synthetic primary callback failure");
      pool.on("remove", () => removed++);
      pool.on("release", () => releases++);
      pool.on("connect", client => {
        const query = client.query;
        client.query = (async function (this: pg.PoolClient, ...args: any[]) {
          const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
          if (text === "rollback" && fault !== "commit") {
            try { return await query.call(this, "rollback synthetic_invalid"); }
            catch (error) { rollbackError = error; throw error; }
          }
          try { return await (query as any).apply(this, args); }
          catch (error) { if (text === "commit") primary = error; throw error; }
        }) as typeof client.query;
      });
      installDatabaseDiagnostics(pool);
      const db = createOwnedDatabase(pool, {});
      try {
        let actual: unknown;
        try {
          await db.transaction(async tx => {
            if (fault === "callback_and_rollback") { primary = callbackError; throw callbackError; }
            await tx.execute(sql`insert into synthetic_review_child values (1, -1)`);
          });
        } catch (error) { actual = error; }
        evidence.push({ scenario: fault, preservedPrimary: actual === primary,
          primaryCode: (primary as any)?.code ?? "synthetic_callback",
          actualCode: (actual as any)?.code ?? "synthetic_callback",
          rollbackCode: (rollbackError as any)?.code ?? null, releases });
        expect(primary).toBeDefined();
        expect(actual).toBe(primary);
        if (fault !== "callback_and_rollback") expect((primary as any).code).toBe("23503");
        expect(releases).toBe(1);
        // A fresh query must work even when the failed rollback left the old backend in a transaction.
        expect((await pool.query("select 1 as ok")).rows[0].ok).toBe(1);
        expect(removed).toBeGreaterThanOrEqual(1);
        expect(Number((await observer.query("select count(*) from synthetic_review_child")).rows[0].count)).toBe(0);
      } finally { await pool.end(); }
    });
  }

  it("retains a nested callback error when rollback to its savepoint also rejects", async () => {
    const pool = new pg.Pool({ connectionString: target, ...options });
    const primary = new Error("synthetic nested primary");
    pool.on("connect", client => {
      const query = client.query;
      client.query = (function (this: pg.PoolClient, ...args: any[]) {
        const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
        return /^rollback to savepoint/.test(text)
          ? query.call(this, "rollback synthetic_invalid") : (query as any).apply(this, args);
      }) as typeof client.query;
    });
    installDatabaseDiagnostics(pool);
    try {
      const db = createOwnedDatabase(pool, {});
      await expect(db.transaction(tx => tx.transaction(() => Promise.reject(primary)))).rejects.toBe(primary);
      expect((await pool.query("select 1 as ok")).rows[0].ok).toBe(1);
    } finally { await pool.end(); }
  });

  it("survives a real refused reconnect and becomes usable again without automatic transaction retry", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(downstream => {
      const upstream = net.connect(55439, "127.0.0.1");
      sockets.add(downstream); sockets.add(upstream);
      downstream.pipe(upstream); upstream.pipe(downstream);
      downstream.on("error", () => upstream.destroy()); upstream.on("error", () => downstream.destroy());
      downstream.on("close", () => { sockets.delete(downstream); upstream.destroy(); });
      upstream.on("close", () => { sockets.delete(upstream); downstream.destroy(); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const pool = new pg.Pool({ host: "127.0.0.1", port, user: "runner", database: "incident_disposable", ...options });
    let callbacks = 0, checkouts = 0, releases = 0;
    pool.on("acquire", () => checkouts++);
    pool.on("release", () => releases++);
    installDatabaseDiagnostics(pool);
    const db = createOwnedDatabase(pool, {});
    try {
      await expect(db.transaction(async () => { callbacks++; throw new Error("synthetic disposal"); })).rejects.toThrow("synthetic disposal");
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      const started = performance.now();
      await expect(db.transaction(async () => { callbacks++; })).rejects.toMatchObject({ code: "ECONNREFUSED" });
      const refusedMs = performance.now() - started;
      expect(callbacks).toBe(1); // Failed acquisition never enters a callback or retries.
      await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
      await Promise.all(Array.from({ length: 20 }, () => db.transaction(async tx => {
        callbacks++;
        expect((await tx.execute(sql`select 1 as ok`)).rows[0].ok).toBe(1);
      })));
      expect(callbacks).toBe(21);
      expect(checkouts).toBe(21);
      expect(releases).toBe(checkouts);
      evidence.push({ scenario: "real-tcp-reconnect-refused-then-recovered", options, refusedMs,
        callbacks, checkouts, releases, total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount });
    } finally {
      await pool.end();
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
