/**
 * Read-only receipt verification for an already completed, explicitly approved
 * operator recovery. No provider calls, server imports or mutation capability.
 * Environment identity must be established independently against production;
 * an environment-variable name alone does not establish production provenance.
 */
import pg from "pg";

class EvidenceError extends Error {}
function check(value: unknown, reason: string): asserts value {
  if (!value) throw new EvidenceError(reason);
}
const args = process.argv.slice(2);
const positiveId = (name: string) => {
  const index = args.indexOf(name);
  const result = index < 0 ? NaN : Number(args[index + 1]);
  check(Number.isSafeInteger(result) && result > 0, "explicit_scoped_record_ids_required");
  return result;
};
const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

async function main() {
  const ownerId = positiveId("--owner-id");
  const ledgerId = positiveId("--ledger-id");
  const auditId = positiveId("--audit-id");
  check(process.env.NEON_DATABASE_URL, "existing_external_database_configuration_required");
  const client = new pg.Client({
    connectionString: process.env.NEON_DATABASE_URL,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 10_000,
  });
  client.on("error", () => { /* Query/end error handling below never logs credentials. */ });
  let transactionOpen = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    transactionOpen = true;
    const result = await client.query(`
      SELECT p.id AS ledger_id,p.user_id,p.subscription_id,p.amount,p.currency,p.status AS payment_status,
        p.platform,p.platform_transaction_id,p.provider_transaction_id,
        s.status,s.plan_id,s.subscription_start_date,s.next_billing_date,s.last_payment_date,s.total_paid,
        s.paystack_reference,u.is_active,u.subscription_tier,u.subscription_expires_at,
        e.id AS audit_id,e.event_type,e.event_data,e.processed,e.created_at,
        a.is_admin AS actor_is_admin,i.id AS identity_id,i.status AS identity_status,
        i.subscription_code,i.customer_code,i.plan_code,
        (SELECT count(*)::int FROM payment_transactions other WHERE other.platform='paystack'
          AND other.platform_transaction_id=p.platform_transaction_id) AS reference_count,
        (SELECT count(*)::int FROM billing_events other WHERE other.user_id=p.user_id
          AND other.event_type='admin_verified_paused_invoice_recovered'
          AND other.event_data->>'paymentReference'=p.platform_transaction_id) AS audit_count,
        (SELECT count(*)::int FROM user_subscriptions other WHERE other.user_id=p.user_id) AS subscription_count
      FROM payment_transactions p JOIN user_subscriptions s ON s.id=p.subscription_id AND s.user_id=p.user_id
      JOIN users u ON u.id=p.user_id
      JOIN billing_events e ON e.user_id=p.user_id AND e.id=$3
      LEFT JOIN users a ON a.id=(e.event_data->>'adminUserId')::int
      LEFT JOIN paystack_subscription_identities i ON i.user_id=p.user_id
        AND i.id=(e.event_data->>'identityId')::int
      WHERE p.user_id=$1 AND p.id=$2`, [ownerId, ledgerId, auditId]);
    check(result.rows.length === 1, "scoped_receipt_not_found");
    const row = result.rows[0];
    const audit = row.event_data;
    check(audit?.schemaVersion === 1 && row.processed === true
      && row.event_type === "admin_verified_paused_invoice_recovered", "recovery_audit_invalid");
    const payment = audit.verifiedPaymentAndInterval;
    check(audit.paymentTransactionId === ledgerId && audit.localSubscriptionId === row.subscription_id
      && audit.paymentReference === row.platform_transaction_id, "ledger_audit_link_mismatch");
    check(row.actor_is_admin && audit.administratorAuthentication === "observed_existing_production_admin_session"
      && Number.isFinite(Date.parse(audit.administratorAuthenticatedAt)), "administrator_attribution_missing");
    check(row.platform === "paystack" && row.payment_status === "completed"
      && row.amount === payment?.amount && row.currency === payment.currency
      && row.provider_transaction_id === payment.transactionId, "verified_payment_mismatch");
    check(row.reference_count === 1 && row.audit_count === 1 && row.subscription_count === 1,
      "duplicate_or_missing_record");
    check(row.is_active === true && row.status === "active"
      && row.subscription_tier === audit.resulting?.subscriptionTier, "account_not_active");
    const boundary = payment.exclusivePaidThrough;
    check(iso(row.next_billing_date) === boundary && iso(row.subscription_expires_at) === boundary
      && boundary === audit.resulting.nextBillingDate
      && boundary === audit.resulting.entitlementExpiresAt, "paid_boundary_mismatch");
    check(Date.parse(boundary) - Date.parse(payment.inclusivePeriodEnd) === 1000,
      "exclusive_provider_boundary_invalid");
    check(iso(row.last_payment_date) === payment.paidAt && row.paystack_reference === audit.paymentReference,
      "latest_payment_mismatch");
    check(row.total_paid === audit.prior.totalPaid + row.amount
      && row.total_paid === audit.resulting.totalPaid, "single_credit_total_mismatch");
    check(iso(row.subscription_start_date) === audit.preservedSubscriptionStartDate,
      "original_subscription_start_changed");
    check(row.identity_id === audit.identityId && row.identity_status === "active"
      && row.subscription_code === audit.subscriptionCode && row.customer_code === audit.customerCode
      && row.plan_code === audit.planCode, "trusted_provider_identity_changed");
    check(audit.providerMutation === "none" && audit.interveningHistoricalPayments === "not_backfilled"
      && audit.customerNotification === "not_sent_dedicated_manual_recovery", "operation_scope_mismatch");
    await client.query("ROLLBACK");
    transactionOpen = false;
    console.log(JSON.stringify({
      verified: true, checkedAt: new Date().toISOString(), connection: "configured_external_writer",
      ownerId, subscriptionId: row.subscription_id, planId: row.plan_id, ledgerId, auditId,
      status: row.status, paidThrough: boundary, amount: row.amount, currency: row.currency,
      ledgerCount: row.reference_count, auditCount: row.audit_count, subscriptionCount: row.subscription_count,
      administratorId: audit.adminUserId, originalStartPreserved: true,
      providerMutation: "none", databaseMutation: "none",
    }));
  } finally {
    if (transactionOpen) { try { await client.query("ROLLBACK"); } catch {} }
    await client.end().catch(() => {});
  }
}

main().catch(error => {
  console.error(JSON.stringify({ verified: false,
    reason: error instanceof EvidenceError ? error.message : "read_only_evidence_check_failed",
    databaseMutation: "none" }));
  process.exitCode = 1;
});
