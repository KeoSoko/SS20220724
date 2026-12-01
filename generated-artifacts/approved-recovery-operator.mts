// Authorized, single-invoice operator runner. NEVER imported by the app.
// Defaults to a read-only assessment. Customer-specific approval stays ignored.
import pg from "pg";
import { writeFile } from "node:fs/promises";
import {
  assessApprovedPausedInvoiceRecovery, executeApprovedPausedInvoiceRecovery,
  pausedInvoiceRecoveryFingerprint,
  type ApprovedPausedInvoiceRecovery, type PausedInvoiceRecoverySnapshot,
} from "../server/approved-paused-invoice-recovery";
import { extractPaystackCustomerCode, extractPaystackPlanCode,
  extractPaystackSubscriptionCode, getPaystackInvoices, isPaystackInvoicePaid } from "../server/paystack-renewal";
import { getPaystackSecretKey } from "../server/paystack-credential";

const approval: ApprovedPausedInvoiceRecovery = {
  target: { billingOwnerUserId: 250, localSubscriptionId: 220, identityId: 43,
    reference: "37149c7588073320f4403f24819dcee687237e91654dd916",
    subscriptionCode: "SUB_z5hg2tplgs9ouhu", customerCode: "CUS_05g3qnmg9u889al",
    planCode: "PLN_8l8p7v1mergg804" },
  approvedPayment: { transactionId: "6769642924", invoiceCode: "INV_6l71b9ugiex4b04",
    amount: 4900, currency: "ZAR", paidAt: "2026-11-16T12:15:31.000Z",
    periodStart: "2026-11-16T12:04:00.000Z", inclusivePeriodEnd: "2026-12-16T12:03:59.000Z",
    exclusivePaidThrough: "2026-12-16T12:04:00.000Z" },
  reviewedPrior: { nextBillingDate: "2026-09-16T12:15:22.733Z",
    entitlementExpiresAt: "2026-09-16T12:15:22.733Z", lastPaymentDate: "2026-08-16T12:15:22.733Z",
    paystackReference: "dc6c6238b3dc0d85a453cef63cc30ac9a28615771e6f1f5d",
    totalPaid: 19600, subscriptionTier: "monthly" },
};
const args = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1];
const authenticatedAt = option("--authenticated-at");
if (!args.includes("--authenticated-at") || !Number.isFinite(Date.parse(authenticatedAt))) {
  throw new Error("observed_authenticated_administrator_time_required");
}
const administrator = { id: 7, authenticatedAt };
const mode = args.includes("--execute") ? "execute" : "preview";
const key = getPaystackSecretKey();
if (!key?.startsWith("sk_live_")) throw new Error("live_paystack_read_credential_required");
if (!process.env.NEON_DATABASE_URL) throw new Error("verified_external_database_configuration_required");
const client = new pg.Client({ connectionString: process.env.NEON_DATABASE_URL,
  connectionTimeoutMillis: 10_000, statement_timeout: 15_000 });
const iso = (value: unknown): string | null => value == null ? null : new Date(value as string).toISOString();
const fail = (reason: string): never => { throw new Error(reason); };
const get = async (path: string) => {
  const response = await fetch(`https://api.paystack.co${path}`, { method: "GET",
    headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) fail("provider_read_failed");
  const body = await response.json() as any;
  if (!body.status || !body.data) fail("provider_read_unavailable");
  return body.data;
};

let loaded: PausedInvoiceRecoverySnapshot;
let paymentId: number | undefined;
let providerCheckedAt: string;
async function providerFacts() {
  const { target: t, approvedPayment: p } = approval;
  const [payment, subscription] = await Promise.all([
    get(`/transaction/verify/${encodeURIComponent(t.reference)}`),
    get(`/subscription/${encodeURIComponent(t.subscriptionCode)}`),
  ]);
  const invoices = getPaystackInvoices(subscription).filter(i => i.invoice_code === p.invoiceCode);
  const txId = (i: any) => typeof i.transaction === "object" ? i.transaction?.id : i.transaction;
  const exact = invoices.filter(i => String(txId(i)) === String(payment.id));
  if (!exact.length || String(payment.id) !== p.transactionId) fail("paid_invoice_transaction_link_unverified");
  for (const invoice of invoices) {
    if ((txId(invoice) != null && String(txId(invoice)) !== p.transactionId)
      || (invoice.transaction?.reference != null && invoice.transaction.reference !== t.reference)
      || iso(invoice.period_start) !== p.periodStart || iso(invoice.period_end) !== p.inclusivePeriodEnd
      || Number(invoice.amount) !== p.amount || !isPaystackInvoicePaid(invoice)) {
      fail("conflicting_invoice_evidence");
    }
  }
  providerCheckedAt = new Date().toISOString();
  return { payment, subscription, invoice: exact[0] };
}
let facts: Awaited<ReturnType<typeof providerFacts>>;
async function loadSnapshot(locked = false): Promise<PausedInvoiceRecoverySnapshot> {
  const t = approval.target;
  if (Date.now() - Date.parse(providerCheckedAt) > 30_000) fail("provider_evidence_stale");
  const result = await client.query(`SELECT s.id,s.user_id,s.plan_id,s.status,
    s.subscription_start_date,s.next_billing_date,s.last_payment_date,s.total_paid,
    s.paystack_reference,s.paystack_customer_code,s.cancelled_at,
    u.is_active,u.subscription_tier,u.subscription_expires_at,
    p.paystack_plan_code,p.price,p.currency,p.billing_period,
    EXISTS(SELECT 1 FROM workspaces w WHERE w.owner_id=u.id)
    AND NOT EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.user_id=u.id
      AND wm.role IN ('editor','viewer')) AS canonical_owner
    FROM user_subscriptions s JOIN users u ON u.id=s.user_id
    JOIN subscription_plans p ON p.id=s.plan_id WHERE s.user_id=$1 AND s.id=$2
    ${locked ? "FOR UPDATE OF s,u" : ""}`, [t.billingOwnerUserId, t.localSubscriptionId]);
  const row = result.rows[0];
  if (!row || row.plan_id !== 2 || row.billing_period !== "monthly") fail("unexpected_target_subscription");
  const admin = await client.query(`SELECT id,is_admin,is_active FROM users WHERE id=$1 ${locked ? "FOR SHARE" : ""}`,
    [administrator.id]);
  const identities = await client.query(`SELECT id,user_id,subscription_code,customer_code,plan_code,status
    FROM paystack_subscription_identities WHERE user_id=$1`, [t.billingOwnerUserId]);
  const identity = identities.rows.find(i => i.id === t.identityId);
  const prior = await client.query(`SELECT id,user_id,subscription_id,platform_transaction_id,
    provider_transaction_id,status,amount,currency FROM payment_transactions WHERE platform='paystack'
    AND (platform_transaction_id=$1 OR provider_transaction_id=$2 OR metadata->>'reference'=$1)`,
    [t.reference, approval.approvedPayment.transactionId]);
  if (prior.rows.length > 1) fail("multiple_payment_records_require_review");
  const existing = prior.rows[0];
  const cancellations = await client.query(`SELECT COUNT(*)::int AS count FROM paystack_cancellation_attempts
    WHERE billing_owner_user_id=$1 AND subscription_code=$2 AND status NOT IN
    ('completed','provider_non_renewing','provider_disabled')`, [t.billingOwnerUserId, t.subscriptionCode]);
  const events = await client.query(`SELECT id,event_type,event_data,created_at FROM billing_events
    WHERE user_id=$1 AND event_type IN ('admin_verified_renewal_entitlement_compensation',
    'admin_action_activate_subscription')`, [t.billingOwnerUserId]);
  const { payment, subscription, invoice } = facts;
  loaded = {
    administrator: admin.rows[0] ? { id: admin.rows[0].id, isAdmin: admin.rows[0].is_admin,
      isActive: admin.rows[0].is_active } : null,
    accountActive: row.is_active, cancellationPending: !!row.cancelled_at || cancellations.rows[0].count > 0,
    existingPaymentMatchesEvidence: !!existing && existing.status === "completed"
      && existing.amount === approval.approvedPayment.amount && existing.currency === approval.approvedPayment.currency
      && existing.provider_transaction_id === approval.approvedPayment.transactionId,
    billingOwner: { id: t.billingOwnerUserId, isCanonicalBillingOwner: row.canonical_owner },
    localSubscription: { id: row.id, userId: row.user_id, planId: row.plan_id, status: row.status,
      planCode: row.paystack_plan_code, planAmount: row.price, planCurrency: row.currency,
      paystackCustomerCode: row.paystack_customer_code, subscriptionStartDate: iso(row.subscription_start_date),
      nextBillingDate: iso(row.next_billing_date), totalPaid: row.total_paid,
      lastPaymentDate: iso(row.last_payment_date), paystackReference: row.paystack_reference },
    entitlement: { subscriptionTier: row.subscription_tier, expiresAt: iso(row.subscription_expires_at) },
    identity: identity ? { id: identity.id, userId: identity.user_id, subscriptionCode: identity.subscription_code,
      customerCode: identity.customer_code, planCode: identity.plan_code, status: identity.status } : null,
    activeIdentityCount: identities.rows.filter(i => i.status === "active").length,
    providerPayment: { valid: payment.status === "success", status: payment.status, reference: payment.reference,
      providerTransactionId: String(payment.id), customerCode: extractPaystackCustomerCode(payment),
      subscriptionCode: extractPaystackSubscriptionCode(payment), planCode: extractPaystackPlanCode(payment),
      amount: payment.amount, currency: payment.currency, paidAt: iso(payment.paid_at ?? payment.paidAt)! },
    providerSubscription: { valid: true, subscriptionCode: extractPaystackSubscriptionCode(subscription),
      customerCode: extractPaystackCustomerCode(subscription), planCode: extractPaystackPlanCode(subscription),
      status: subscription.status, renewalPeriodStart: iso(invoice.period_start),
      renewalPeriodEnd: iso(invoice.period_end), nextPaymentDate: iso(subscription.next_payment_date) },
    providerInvoice: { valid: true, invoiceCode: invoice.invoice_code, state: isPaystackInvoicePaid(invoice) ? "paid" : "unpaid",
      // Exact numeric invoice transaction ID was matched to the separately verified transaction above.
      transactionReference: payment.reference, sourceSubscriptionCode: extractPaystackSubscriptionCode(subscription)!,
      subscriptionCode: extractPaystackSubscriptionCode(invoice), customerCode: extractPaystackCustomerCode(invoice),
      planCode: extractPaystackPlanCode(invoice), amount: invoice.amount, currency: invoice.currency ?? null,
      periodStart: iso(invoice.period_start), periodEnd: iso(invoice.period_end) },
    structuredCompensationEvents: events.rows.filter(e => e.event_type === "admin_verified_renewal_entitlement_compensation")
      .map(e => ({ ...e.event_data, billingEventId: e.id })),
    legacyActivationEvents: events.rows.filter(e => e.event_type === "admin_action_activate_subscription")
      .map(e => ({ eventId: e.id, createdAt: iso(e.created_at)!, adminUserId: e.event_data?.adminUserId ?? null,
        reason: e.event_data?.reason ?? null })),
    existingPayment: existing ? { userId: existing.user_id, subscriptionId: existing.subscription_id,
      reference: existing.platform_transaction_id, outcome: "payment_and_entitlement_applied" } : null,
  };
  return loaded;
}

try {
  facts = await providerFacts(); // GET only, before checkout of any database transaction.
  await client.connect();
  let result: any;
  if (mode === "preview") {
    await client.query("BEGIN READ ONLY");
    result = assessApprovedPausedInvoiceRecovery(approval, await loadSnapshot(), administrator, new Date());
    await client.query("ROLLBACK");
    console.log(JSON.stringify({ mode, outcome: result.outcome, reason: result.reason,
      fingerprint: pausedInvoiceRecoveryFingerprint(approval, result),
      paidThrough: approval.approvedPayment.exclusivePaidThrough, providerMutation: "none", databaseMutation: "none" }));
  } else {
    result = await executeApprovedPausedInvoiceRecovery(approval, administrator,
      { confirmed: args.includes("--confirmed"), fingerprint: option("--execute") },
      async work => {
        await client.query("BEGIN");
        try {
          await client.query("SELECT pg_advisory_xact_lock($1,36)", [approval.target.billingOwnerUserId]);
          const answer = await work({
            loadSnapshot: () => loadSnapshot(true),
            claimPayment: async () => {
              const inserted = await client.query(`INSERT INTO payment_transactions
                (user_id,subscription_id,amount,currency,status,platform,payment_method,
                 platform_transaction_id,platform_subscription_id,provider_transaction_id,provider_verified_at,
                 recurring_readiness,description,metadata)
                VALUES ($1,$2,$3,$4,'completed','paystack','legacy_verified_renewal',$5,$6,$7,$8,
                 'ready','Explicitly approved current paid invoice recovery',$9::jsonb)
                ON CONFLICT DO NOTHING RETURNING id`, [approval.target.billingOwnerUserId,
                approval.target.localSubscriptionId, approval.approvedPayment.amount, approval.approvedPayment.currency,
                approval.target.reference, approval.target.subscriptionCode, approval.approvedPayment.transactionId,
                providerCheckedAt, JSON.stringify({ settlementType: "admin_verified_paused_invoice_recovered",
                  reference: approval.target.reference, identityId: approval.target.identityId,
                  invoiceCode: approval.approvedPayment.invoiceCode, paidAt: approval.approvedPayment.paidAt,
                  serviceInterval: approval.approvedPayment, providerMutation: "none" })]);
              paymentId = inserted.rows[0]?.id;
              return inserted.rowCount === 1;
            },
            apply: async proposed => {
              const sub = await client.query(`UPDATE user_subscriptions SET status='active',next_billing_date=$1,
                last_payment_date=$2,paystack_reference=$3,total_paid=COALESCE(total_paid,0)+$4,updated_at=NOW()
                WHERE id=$5 AND user_id=$6 AND status='paused' RETURNING id`, [proposed.nextBillingDate,
                proposed.lastPaymentDate, proposed.paystackReference, approval.approvedPayment.amount,
                approval.target.localSubscriptionId, approval.target.billingOwnerUserId]);
              if (sub.rowCount !== 1) fail("subscription_write_conflict");
              const user = await client.query(`UPDATE users SET subscription_expires_at=$1,updated_at=NOW()
                WHERE id=$2 AND subscription_expires_at IS NOT DISTINCT FROM $3::timestamp RETURNING id`,
                [proposed.entitlementExpiresAt, approval.target.billingOwnerUserId, approval.reviewedPrior.entitlementExpiresAt]);
              if (user.rowCount !== 1) fail("entitlement_write_conflict");
            },
            audit: async assessment => {
              await client.query(`INSERT INTO billing_events(user_id,event_type,event_data,processed)
                VALUES($1,'admin_verified_paused_invoice_recovered',$2::jsonb,true)`, [approval.target.billingOwnerUserId,
                JSON.stringify({ schemaVersion: 1, adminUserId: administrator.id,
                  administratorAuthentication: "observed_existing_production_admin_session",
                  administratorAuthenticatedAt: administrator.authenticatedAt,
                  localSubscriptionId: approval.target.localSubscriptionId, identityId: approval.target.identityId,
                  paymentTransactionId: paymentId, paymentReference: approval.target.reference,
                  subscriptionCode: approval.target.subscriptionCode, customerCode: approval.target.customerCode,
                  planCode: approval.target.planCode, verifiedPaymentAndInterval: approval.approvedPayment,
                  prior: assessment.prior, resulting: assessment.proposed,
                  preservedSubscriptionStartDate: loaded.localSubscription!.subscriptionStartDate,
                  ordinarySettlementDecision: "entitlement_boundary_mismatch",
                  interveningHistoricalPayments: "not_backfilled", providerMutation: "none",
                  customerNotification: "not_sent_dedicated_manual_recovery" })]);
            },
          });
          await client.query("COMMIT");
          return answer;
        } catch (error) { try { await client.query("ROLLBACK"); } catch {} throw error; }
      });
    console.log(JSON.stringify({ mode, outcome: result.outcome, reason: result.reason,
      paymentId, paidThrough: approval.approvedPayment.exclusivePaidThrough,
      providerMutation: "none", emailSent: false }));
  }
  await writeFile("generated-artifacts/approved-recovery-last-result.json",
    JSON.stringify({ checkedAt: new Date().toISOString(), mode, outcome: result.outcome,
      reason: result.reason, paymentId, paidThrough: approval.approvedPayment.exclusivePaidThrough,
      providerMutation: "none", emailSent: false }, null, 2));
} catch (error: any) {
  // Never emit raw connection/provider errors, payloads or URLs.
  console.log(JSON.stringify({ outcome: "stopped", errorCode: error?.code ?? null,
    reason: /^[a-z_]+$/.test(error?.message ?? "") ? error.message : "operator_error_redacted",
    providerMutation: "none", emailSent: false }));
  process.exitCode = 1;
} finally { await client.end().catch(() => {}); }
