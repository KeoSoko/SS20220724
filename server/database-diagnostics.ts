import pg from "pg";
import { performance } from "node:perf_hooks";
import {
  acquireDiagnosticContext, bindDiagnosticContext, currentDiagnosticContext,
  diagnosticEvent, finishDiagnosticContext, type DiagnosticContext,
} from "./incident-diagnostics";

type Lease = { context: DiagnosticContext; autonomous: boolean; started: number };
const round = (start: number) => Math.round((performance.now() - start) * 100) / 100;
const installed = new WeakSet<pg.Pool>();

/** Observe public pg APIs only. Never retain query configs, text or parameters. */
export function installDatabaseDiagnostics(pool: pg.Pool) {
  if (installed.has(pool)) return;
  installed.add(pool);
  const leases = new WeakMap<pg.PoolClient, Lease>();
  const instrumented = new WeakSet<pg.PoolClient>();
  const snapshot = () => ({
    total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options.max,
  });
  function instrument(client: pg.PoolClient) {
    if (instrumented.has(client)) return;
    instrumented.add(client);
    const query = client.query;
    client.query = function (this: pg.PoolClient, ...args: any[]) {
      const lease = leases.get(client);
      const current = currentDiagnosticContext();
      const context = current && current.root === lease?.context.root ? current : lease?.context;
      const start = performance.now();
      // Inspect only the verb transiently; do not save text/config/parameters.
      const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
      const verb = typeof text === "string" ? text.trimStart().split(/\s+/, 1)[0].toLowerCase() : "";
      const operation = verb === "release" ? "db.release_savepoint"
        : ["select", "insert", "update", "delete", "begin", "commit", "rollback", "savepoint", "with"].includes(verb)
          ? `db.${verb}` : ["create", "alter", "drop"].includes(verb) ? "db.ddl" : "db.other";
      const done = (error?: unknown) => diagnosticEvent(operation, {
        phase: error ? "error" : "ok", durationMs: round(start), error,
      }, context);
      const callbackIndex = args.length - 1;
      if (typeof args[callbackIndex] === "function") {
        const callback = args[callbackIndex];
        args[callbackIndex] = function (this: unknown, ...values: any[]) {
          done(values[0]);
          return context ? bindDiagnosticContext(context, () => callback.apply(this, values))
            : callback.apply(this, values);
        };
        try { return (query as any).apply(this, args); }
        catch (error) { done(error); throw error; }
      }
      try {
        const result = (query as any).apply(this, args);
        if (result && typeof result.then === "function") {
          return result.then((value: unknown) => { done(); return value; },
            (error: unknown) => { done(error); throw error; });
        }
        // Preserve the pg Query/event-emitter API without adding an error
        // listener that would change its unhandled-error semantics.
        diagnosticEvent(operation, { phase: "unobserved_completion" }, context);
        return result;
      } catch (error) { done(error); throw error; }
    } as typeof client.query;
  }

  const connect = pool.connect.bind(pool);
  pool.connect = ((callback?: (...args: any[]) => void) => {
    const { context, autonomous } = acquireDiagnosticContext();
    // Elapsed acquisition includes queueing AND any new-connection handshake.
    // Public pg APIs do not expose their individual durations. Pool counts
    // below are reporting-time snapshots, not a history of queue occupancy.
    const started = performance.now();
    const acquired = (error: Error | undefined, client?: pg.PoolClient, release?: (error?: Error | boolean) => void) => {
      if (error || !client || !release) {
        diagnosticEvent("db.acquire", { phase: "error", durationMs: round(started), error, pool: snapshot() }, context);
        if (autonomous) finishDiagnosticContext(context);
        return;
      }
      instrument(client);
      const lease = { context, autonomous, started: performance.now() };
      leases.set(client, lease);
      const originalRelease = release;
      let released = false;
      client.release = (destroy?: boolean | Error) => {
        const heldMs = round(lease.started);
        // pg can synchronously hand this client to another waiter on release.
        // Remove only this lease BEFORE calling pg, not the next owner's lease.
        if (!released && leases.get(client) === lease) leases.delete(client);
        try { originalRelease(destroy); }
        finally {
          if (!released) {
            released = true;
            diagnosticEvent("db.release", {
              phase: "released", durationMs: heldMs, destroyed: !!destroy, pool: snapshot(),
            }, context);
            if (autonomous) finishDiagnosticContext(context);
          }
        }
      };
      diagnosticEvent("db.acquire", { phase: "ok", durationMs: round(started), pool: snapshot() }, context);
    };
    if (callback) {
      return connect((error: Error | undefined, client: pg.PoolClient | undefined, release: any) => {
        acquired(error, client, release);
        return bindDiagnosticContext(context, () => callback(error, client, client?.release));
      });
    }
    return connect().then(client => {
      acquired(undefined, client, client.release);
      return client;
    }, error => {
      acquired(error);
      throw error;
    });
  }) as typeof pool.connect;
}
