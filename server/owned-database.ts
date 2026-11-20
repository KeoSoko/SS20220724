import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { DrizzleConfig } from "drizzle-orm";
import { diagnosticSpan, withDiagnosticOperation } from "./incident-diagnostics";

/**
 * Own the checkout outside Drizzle 0.39's transaction entry. That release path
 * starts after BEGIN, so a rejected BEGIN otherwise strands the checked-out
 * client. Binding Drizzle to a public PoolClient API leaves isolation, commit,
 * rollback and nested savepoints in the existing driver. Preserve a primary
 * error if Drizzle's rollback also rejects; never report cleanup as the cause.
 * Never retry a transaction here.
 */
export function createOwnedDatabase<T extends Record<string, unknown>>(
  pool: pg.Pool,
  config: DrizzleConfig<T>,
) {
  const database = drizzle(pool, config);
  database.transaction = (callback, transactionConfig) => withDiagnosticOperation("db.transaction", async () => {
    const client = await pool.connect();
    let committed = false;
    type Failure = { error: unknown };
    const frames: { failure?: Failure }[] = [];
    const originalQuery = client.query;
    // Use the public query API only; do not replace transaction SQL or return a
    // fake successful rollback. Capture commit/savepoint-release failures before
    // Drizzle attempts cleanup, including the callback-style query contract.
    client.query = function (this: pg.PoolClient, ...args: any[]) {
      const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
      if (typeof text !== "string" || !/^\s*(?:commit\b|release\s+savepoint\b)/i.test(text)) {
        return (originalQuery as any).apply(this, args);
      }
      const frame = frames[frames.length - 1];
      const failed = (error: unknown) => { if (frame && !frame.failure) frame.failure = { error }; };
      const index = args.length - 1;
      if (typeof args[index] === "function") {
        const callback = args[index];
        args[index] = function (this: unknown, ...values: any[]) {
          if (values[0]) failed(values[0]);
          return callback.apply(this, values);
        };
      }
      try {
        const result = (originalQuery as any).apply(this, args);
        return result && typeof result.then === "function"
          ? result.catch((error: unknown) => { failed(error); throw error; }) : result;
      } catch (error) { failed(error); throw error; }
    } as typeof client.query;
    const invoke = async <R>(
      run: (work: (tx: any) => Promise<R>) => Promise<R>,
      work: (tx: any) => Promise<R>,
    ): Promise<R> => {
      const frame: { failure?: Failure } = {};
      frames.push(frame);
      try {
        return await run(async tx => {
          const nested = tx.transaction.bind(tx);
          tx.transaction = (callback: any, ...args: any[]) =>
            invoke(next => nested(next, ...args), callback);
          try {
            const result = await work(tx);
            // A query failure explicitly handled by the callback is not the
            // transaction's terminal error.
            frame.failure = undefined;
            return result;
          } catch (error) { frame.failure = { error }; throw error; }
        });
      } catch (error) { throw frame.failure ? frame.failure.error : error; }
      finally { frames.pop(); }
    };
    try {
      const result = await diagnosticSpan("db.transaction",
        () => invoke(work => drizzle(client, config).transaction(work, transactionConfig), callback));
      committed = true;
      return result;
    } finally {
      // Restore before pg may synchronously hand the client to another waiter.
      client.query = originalQuery;
      // Conservative public-API disposal on ANY unsuccessful transaction.
      // Avoid private driver flags or a cleanup query that could hide the
      // original error or return an unknown transaction state to another user.
      client.release(!committed);
    }
  });
  return database;
}
