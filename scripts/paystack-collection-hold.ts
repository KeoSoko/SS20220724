// Operator tool: record the external collection freeze before preview, release
// it only after reconciliation. Do not use provider credentials here.
import pg from "pg";

const [action, owner, invoiceCode, ticket] = process.argv.slice(2);
const userId = Number(owner);
if (!["place", "release"].includes(action) || !Number.isSafeInteger(userId) || userId <= 0
  || !/^INV_[A-Za-z0-9]+$/.test(invoiceCode ?? "") || !ticket?.trim() || !process.env.DATABASE_URL) {
  throw new Error("Expected place|release OWNER_ID INVOICE_CODE CHANGE_TICKET and DATABASE_URL");
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock($1, 36)", [userId]);
  const holds = await db.query(`SELECT id,event_data FROM billing_events WHERE user_id=$1
    AND event_type='admin_paystack_collection_hold' AND processed=false`, [userId]);
  if (action === "place") {
    if (holds.rowCount) throw new Error("An account hold already exists");
    const pending = await db.query(`SELECT id FROM paystack_checkout_attempts
      WHERE billing_owner_user_id=$1 AND status='pending' LIMIT 1`, [userId]);
    if (pending.rowCount) throw new Error("Reconcile pending checkouts before placing a hold");
    await db.query(`INSERT INTO billing_events(user_id,event_type,processed,event_data)
      VALUES($1,'admin_paystack_collection_hold',false,
        jsonb_build_object('invoiceCode',$2::text,'ticket',$3::text,'operator',current_user))`, [userId, invoiceCode, ticket]);
  } else {
    if (holds.rows.length !== 1 || holds.rows[0].event_data.invoiceCode !== invoiceCode) throw new Error("Hold mismatch");
    const outstanding = await db.query(`SELECT id FROM billing_events WHERE user_id=$1
      AND event_type='admin_paystack_catchup_attempt' AND processed=false LIMIT 1`, [userId]);
    if (outstanding.rowCount) throw new Error("Resolve the outstanding catch-up first");
    await db.query(`UPDATE billing_events SET processed=true,event_data=event_data ||
      jsonb_build_object('releaseTicket',$2::text,'releasedBy',current_user,'releasedAt',now()) WHERE id=$1`,
      [holds.rows[0].id, ticket]);
  }
  await db.query("COMMIT");
} catch (error) {
  await db.query("ROLLBACK");
  throw error;
} finally { await db.end(); }
