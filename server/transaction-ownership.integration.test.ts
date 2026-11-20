import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { installDatabaseDiagnostics } from "./database-diagnostics";
import { appendFileSync, writeFileSync } from "node:fs";

// Deliberately not DATABASE_URL: importing the application is also forbidden here.
const enabled = process.env.INCIDENT_DISPOSABLE_PG === "yes";
const useOwned = process.env.INCIDENT_PINNED_BASELINE !== "yes";
const evidenceFile = new URL(`../../incident-${useOwned ? "owned" : "pinned"}-transactions.jsonl`, import.meta.url);
const url = "postgresql://runner@127.0.0.1:55439/incident_disposable";
const suite = enabled ? describe : describe.skip;
const schema = { syntheticOwnedRecords: pgTable("synthetic_owned_records", { scenario: text("scenario") }) };
type Fault = "none" | "callback" | "server_begin" | "network_begin" | "rollback";

suite("real disposable PostgreSQL transaction ownership", () => {
  const observer = new pg.Pool({ connectionString: url, max: 2 });
  beforeAll(async () => {
    writeFileSync(evidenceFile, "");
    await observer.query("create table if not exists synthetic_owned_records(scenario text)");
  });
  afterAll(async () => {
    await observer.query("drop table synthetic_owned_records");
    await observer.end();
  });

  for (const fault of ["none", "callback", "server_begin", "network_begin", "rollback"] as Fault[]) {
    it(`returns or disposes its connection after ${fault}`, async () => {
      expect((await observer.query("select current_database() as name")).rows[0].name)
        .toBe("incident_disposable");
      await observer.query("delete from synthetic_owned_records where scenario=$1", [fault]);
      // A one-slot synthetic pool makes a missing release deterministic, not a
      // claim that production's pool size or timeout should change.
      const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 200 });
      const connect = pool.connect.bind(pool);
      let checkouts = 0, releases = 0, removals = 0, callbackEntered = false;
      let backend = 0, first = true;
      const commands: string[] = [];
      const borrowed = new Set<pg.PoolClient>();
      pool.on("remove", () => removals++);
      const acquire = async () => {
        const client = await connect();
        checkouts++;
        backend = client.processID;
        borrowed.add(client);
        const release = client.release.bind(client);
        client.release = (destroy?: boolean | Error) => {
          releases++;
          borrowed.delete(client);
          release(destroy);
        };
        if (first) {
          first = false;
          client.on("error", () => { /* expected synthetic backend termination */ });
          const query = client.query.bind(client);
          // No artificial rejected Promise for BEGIN: the real server either
          // rejects the statement or actually terminates the acquired backend.
          client.query = (async (...args: any[]) => {
            const text = typeof args[0] === "string" ? args[0] : args[0].text;
            const verb = text.trimStart().split(/\s+/, 1)[0].toLowerCase();
            commands.push(["begin", "insert", "select", "commit", "rollback"].includes(verb) ? verb : "other");
            if (/^begin\b/i.test(text) && fault === "server_begin") {
              return query("begin synthetic_invalid");
            }
            if ((/^begin\b/i.test(text) && fault === "network_begin")
              || (/^rollback\b/i.test(text) && fault === "rollback")) {
              const disconnected = new Promise<void>(resolve => client.once("error", () => resolve()));
              await observer.query("select pg_terminate_backend($1)", [client.processID]);
              await disconnected;
            }
            return (query as any)(...args);
          }) as typeof client.query;
        }
        return client;
      };
      pool.connect = ((callback?: any) => {
        const pending = acquire();
        if (!callback) return pending;
        void pending.then(client => callback(null, client, client.release), error => callback(error));
      }) as typeof pool.connect;
      installDatabaseDiagnostics(pool);
      let operationError: any;
      let subsequentUsable = false;
      const callbackError = new Error("synthetic callback");
      try {
        const db = useOwned
          ? (await import("./owned-database")).createOwnedDatabase(pool, { schema })
          : drizzle(pool, { schema });
        try {
          await db.transaction(async tx => {
            callbackEntered = true;
            await tx.execute(sql`insert into synthetic_owned_records values (${fault})`);
            expect((await tx.query.syntheticOwnedRecords.findMany()).some(row => row.scenario === fault)).toBe(true);
            if (fault === "callback" || fault === "rollback") throw callbackError;
          });
        } catch (error) { operationError = error; }
        let backendState = (await observer.query(
          "select state, xact_start is not null as transaction_open from pg_stat_activity where pid=$1", [backend],
        )).rows[0] ?? { state: "absent", transaction_open: false };
        const committed = Number((await observer.query(
          "select count(*) from synthetic_owned_records where scenario=$1", [fault],
        )).rows[0].count);
        // pg emits remove after its asynchronous client.end callback.
        if (useOwned && fault !== "none") {
          for (let i = 0; i < 20 && removals === 0; i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          for (let i = 0; i < 20 && backendState.state !== "absent"; i++) {
            backendState = (await observer.query(
              "select state, xact_start is not null as transaction_open from pg_stat_activity where pid=$1", [backend],
            )).rows[0] ?? { state: "absent", transaction_open: false };
            if (backendState.state !== "absent") await new Promise(resolve => setTimeout(resolve, 5));
          }
        }
        const beforeProbe = { checkouts, releases, removals, total: pool.totalCount, idle: pool.idleCount };
        const transactionCommands = commands.slice();
        try { await pool.query("select 1"); subsequentUsable = true; } catch { /* recorded below */ }
        const evidence = {
          implementation: useOwned ? "owned" : "pinned",
          fault, ...beforeProbe, backendState, callbackEntered, subsequentUsable,
          errorCode: operationError?.code ?? null, committed, commands: transactionCommands,
        };
        appendFileSync(evidenceFile, JSON.stringify(evidence) + "\n");
        console.log("SYNTHETIC_TRANSACTION_EVIDENCE", JSON.stringify(evidence));
        expect(beforeProbe.checkouts).toBe(1);
        expect(transactionCommands.filter(command => command === "begin")).toHaveLength(1);
        expect(callbackEntered).toBe(!["server_begin", "network_begin"].includes(fault));
        expect(beforeProbe.releases).toBe(1);
        expect(subsequentUsable).toBe(true);
        expect(committed).toBe(fault === "none" ? 1 : 0);
        if (fault === "none") expect(operationError).toBeUndefined();
        else expect(operationError).toBeDefined();
        if (fault === "server_begin") expect(operationError.code).toBe("42601");
        if (fault === "callback") expect(operationError).toBe(callbackError);
        if (fault === "rollback") {
          if (useOwned) expect(operationError).toBe(callbackError);
          else expect(operationError).not.toBe(callbackError);
        }
        if (useOwned) {
          expect(beforeProbe.removals).toBe(fault === "none" ? 0 : 1);
          expect(backendState.transaction_open).toBe(false);
          if (fault !== "none") expect(backendState.state).toBe("absent");
        }
      } finally {
        // Cleanup the deliberately reproduced baseline leak, never customer work.
        for (const client of borrowed) client.release(true);
        await pool.end();
      }
    });
  }

  it("preserves serializable isolation and nested savepoint rollback without a second checkout", async () => {
    const { createOwnedDatabase } = await import("./owned-database");
    const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 200 });
    installDatabaseDiagnostics(pool);
    const db = useOwned ? createOwnedDatabase(pool, { schema }) : drizzle(pool, { schema });
    const nestedError = new Error("synthetic nested rollback");
    try {
      const value = await db.transaction(async tx => {
        expect((await tx.execute(sql`show transaction_isolation`)).rows[0].transaction_isolation)
          .toBe("serializable");
        await tx.execute(sql`create temp table synthetic_nested (id integer) on commit drop`);
        await tx.execute(sql`insert into synthetic_nested values (1)`);
        await expect(tx.transaction(async nested => {
          await nested.execute(sql`insert into synthetic_nested values (2)`);
          throw nestedError;
        })).rejects.toBe(nestedError);
        expect(Number((await tx.execute(sql`select count(*) from synthetic_nested`)).rows[0].count)).toBe(1);
        expect(pool.totalCount).toBe(1);
        return 42;
      }, { isolationLevel: "serializable" });
      expect(value).toBe(42);
      expect(pool.idleCount).toBe(1);
    } finally { await pool.end(); }
  });
});
