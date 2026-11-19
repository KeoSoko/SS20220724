import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { DrizzleConfig } from "drizzle-orm";
import { diagnosticSpan, withDiagnosticOperation } from "./incident-diagnostics";

/**
 * Own the checkout outside Drizzle 0.39's transaction entry. That release path
 * starts after BEGIN, so a rejected BEGIN otherwise strands the checked-out
 * client. Binding Drizzle to a public PoolClient API leaves isolation, commit,
 * rollback, nested savepoints and exception propagation in the existing driver.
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
    try {
      const result = await diagnosticSpan("db.transaction",
        () => drizzle(client, config).transaction(callback, transactionConfig));
      committed = true;
      return result;
    } finally {
      // Conservative public-API disposal on ANY unsuccessful transaction.
      // Avoid private driver flags or a cleanup query that could hide the
      // original error or return an unknown transaction state to another user.
      client.release(!committed);
    }
  });
  return database;
}
