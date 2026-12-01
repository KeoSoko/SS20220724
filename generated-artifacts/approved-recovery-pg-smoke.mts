import pg from "pg";
import ts from "typescript";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const url = process.env.APPROVED_LOCAL_TEST_DATABASE_URL!;
if (!url || new URL(url).hostname !== "127.0.0.1" || new URL(url).port !== "55439") {
  throw new Error("dedicated_disposable_local_database_required");
}
const source = await readFile("generated-artifacts/approved-recovery-operator.mts", "utf8");
const ast = ts.createSourceFile("operator.mts", source, ts.ScriptTarget.Latest, true);
let literal: string | undefined;
for (const statement of ast.statements) if (ts.isVariableStatement(statement)) {
  for (const declaration of statement.declarationList.declarations) {
    if (declaration.name.getText(ast) === "approval") literal = declaration.initializer!.getText(ast);
  }
}
if (!literal) throw new Error("operator_approval_not_found");
const approval = new Function(ts.transpileModule(`return (${literal});`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText)();
const t = approval.target, p = approval.approvedPayment, prior = approval.reviewedPrior;
// Synthetic rows only, on a newly initialized localhost PostgreSQL cluster.
await writeFile("generated-artifacts/approved-recovery-pg-fixture.json", JSON.stringify({
  payment: { id: Number(p.transactionId), status: "success", reference: t.reference, amount: p.amount,
    currency: p.currency, paid_at: p.paidAt, customer: { customer_code: t.customerCode },
    plan: { plan_code: t.planCode } },
  subscription: { subscription_code: t.subscriptionCode, customer: { customer_code: t.customerCode },
    plan: { plan_code: t.planCode }, status: "active", next_payment_date: p.exclusivePaidThrough,
    invoices_history: [{ invoice_code: p.invoiceCode, transaction: Number(p.transactionId),
      paid: true, amount: p.amount, period_start: p.periodStart, period_end: p.inclusivePeriodEnd }] },
}));
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query(`
CREATE TABLE users(id int PRIMARY KEY,is_admin boolean,is_active boolean,subscription_tier text,subscription_expires_at timestamp,updated_at timestamp);
CREATE TABLE workspaces(id int PRIMARY KEY,owner_id int);
CREATE TABLE workspace_members(id serial,workspace_id int,user_id int,role text);
CREATE TABLE subscription_plans(id int PRIMARY KEY,paystack_plan_code text,price int,currency text,billing_period text);
CREATE TABLE user_subscriptions(id int PRIMARY KEY,user_id int,plan_id int,status text,subscription_start_date timestamp,next_billing_date timestamp,last_payment_date timestamp,total_paid int,paystack_reference text,paystack_customer_code text,cancelled_at timestamp,updated_at timestamp);
CREATE TABLE paystack_subscription_identities(id int PRIMARY KEY,user_id int,subscription_code text,customer_code text,plan_code text,status text);
CREATE TABLE paystack_cancellation_attempts(id serial,billing_owner_user_id int,subscription_code text,status text);
CREATE TABLE payment_transactions(id serial PRIMARY KEY,user_id int,subscription_id int,amount int,currency text,status text,platform text,payment_method text,platform_transaction_id text,platform_subscription_id text,provider_transaction_id text,provider_verified_at timestamp,recurring_readiness text,description text,metadata jsonb,UNIQUE(platform,platform_transaction_id));
CREATE TABLE billing_events(id serial PRIMARY KEY,user_id int,event_type text,event_data jsonb,processed boolean,created_at timestamp DEFAULT NOW());`);
await client.query("INSERT INTO users VALUES(7,true,true,'monthly',NULL,NULL),($1,false,true,'monthly',$2,NULL)",
  [t.billingOwnerUserId, prior.entitlementExpiresAt]);
await client.query("INSERT INTO workspaces VALUES(224,$1);", [t.billingOwnerUserId]);
await client.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES(224,$1,'owner')", [t.billingOwnerUserId]);
await client.query("INSERT INTO subscription_plans VALUES(2,$1,4900,'ZAR','monthly')", [t.planCode]);
await client.query(`INSERT INTO user_subscriptions VALUES($1,$2,2,'paused','2026-05-16T12:00:00Z',$3,$4,$5,$6,$7,NULL,NULL)`,
  [t.localSubscriptionId,t.billingOwnerUserId,prior.nextBillingDate,prior.lastPaymentDate,prior.totalPaid,prior.paystackReference,t.customerCode]);
await client.query("INSERT INTO paystack_subscription_identities VALUES($1,$2,$3,$4,$5,'active')",
  [t.identityId,t.billingOwnerUserId,t.subscriptionCode,t.customerCode,t.planCode]);
const run = async (...flags: string[]) => {
  try {
    const result = await promisify(execFile)(process.execPath, [
      "--import","tsx","--import","./generated-artifacts/approved-recovery-local-provider.mjs",
      "generated-artifacts/approved-recovery-operator.mts","--authenticated-at",new Date().toISOString(),...flags,
    ], { cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: "UTC",
      RECOVERY_ISOLATED_TEST:"true", NEON_DATABASE_URL:url, PAYSTACK_SECRET_KEY:"sk_live_synthetic_not_a_real_credential" } });
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  } catch (error: any) { return JSON.parse(error.stdout.trim().split("\n").at(-1)!); }
};
const counts = async () => (await client.query(`SELECT (SELECT COUNT(*)::int FROM payment_transactions) AS payments,
 (SELECT COUNT(*)::int FROM billing_events) AS audits`)).rows[0];
try {
  const preview = await run();
  assert.equal(preview.outcome,"ready");
  assert.deepEqual(await counts(),{payments:0,audits:0});
  console.log("PASS read-only assessment uses exact operator and writes nothing");
  assert.equal((await run("--execute","different","--confirmed")).reason,"preview_changed");
  assert.deepEqual(await counts(),{payments:0,audits:0});
  console.log("PASS stale approval cannot write");
  await client.query("ALTER TABLE billing_events ADD CONSTRAINT simulated_audit_failure CHECK(false)");
  assert.equal((await run("--execute",preview.fingerprint,"--confirmed")).outcome,"stopped");
  assert.deepEqual(await counts(),{payments:0,audits:0});
  assert.equal((await client.query("SELECT status FROM user_subscriptions")).rows[0].status,"paused");
  await client.query("ALTER TABLE billing_events DROP CONSTRAINT simulated_audit_failure");
  console.log("PASS real PostgreSQL audit rejection rolls back ledger and entitlement");
  const concurrent = await Promise.all([run("--execute",preview.fingerprint,"--confirmed"),run("--execute",preview.fingerprint,"--confirmed")]);
  assert.deepEqual(concurrent.map(r=>r.outcome).sort(),["already_applied","applied"]);
  assert.deepEqual(await counts(),{payments:1,audits:1});
  console.log("PASS independent processes serialize on billing-owner lock 36");
  assert.equal((await run("--execute",preview.fingerprint,"--confirmed")).outcome,"already_applied");
  assert.deepEqual(await counts(),{payments:1,audits:1});
  console.log("PASS repeated execution adds no duplicate credit or audit");
  const row=(await client.query(`SELECT s.status,s.total_paid,s.next_billing_date,s.last_payment_date,
    s.subscription_start_date,u.subscription_expires_at FROM user_subscriptions s JOIN users u ON u.id=s.user_id`)).rows[0];
  assert.equal(row.status,"active");assert.equal(row.total_paid,24500);
  assert.equal(row.next_billing_date.toISOString(),p.exclusivePaidThrough);
  assert.equal(row.subscription_expires_at.toISOString(),p.exclusivePaidThrough);
  assert.equal(row.last_payment_date.toISOString(),p.paidAt);
  assert.equal(row.subscription_start_date.toISOString(),"2026-05-16T12:00:00.000Z");
  const audit=(await client.query("SELECT event_data FROM billing_events")).rows[0].event_data;
  assert.equal(audit.adminUserId,7);assert.equal(audit.providerMutation,"none");
  assert.equal(audit.verifiedPaymentAndInterval.invoiceCode,p.invoiceCode);
  console.log("PASS exact financial totals, paid interval, unchanged start date and admin audit");
} finally { await client.end(); }
