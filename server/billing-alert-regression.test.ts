import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
// An explicit read-only source target permits the same behavioral reproduction
// against the deployed baseline without copying or altering its handlers.
const sourceBase = process.env.STABILITY_BASELINE_ROOT
  ? pathToFileURL(resolve(process.env.STABILITY_BASELINE_ROOT) + "/")
  : new URL("./", import.meta.url);
const routes = readFileSync(new URL("./routes.ts", sourceBase), "utf8");
const billing = readFileSync(new URL("./billing-service.ts", sourceBase), "utf8");

describe("production billing alert reproductions", () => {
  it.each(["ignored", "duplicate"])("does not label a %s renewal Payment Failed", async outcome => {
    const start = routes.indexOf("async function handlePaystackPaymentFailed");
    const end = routes.indexOf("async function handlePaystackInvoiceCreate", start);
    const source = routes.slice(start, end);
    const body = source.slice(source.indexOf("{") + 1, source.lastIndexOf("}"));
    const sendEmail = vi.fn(async () => true);
    const notify = vi.fn(async () => undefined);
    await new AsyncFunction("data", "resolvePaystackUser", "billingService", "log", "emailService",
      "notifyRenewalFailureAdmin", body)(
      { invoice_code: "INV_fixture" },
      async () => ({ user: { id: 1, username: "fixture", email: "fixture@example.invalid" }, usedLegacyFallback: true }),
      { recordPaystackRenewalFailure: async () => ({ outcome, reason: "invoice_not_due" }) },
      () => {}, { sendEmail }, notify,
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("suppresses repeated unchanged overdue summaries through a durable notification claim", async () => {
    const start = billing.indexOf("if (overdueUsers.length > 0)", billing.indexOf("async runSubscriptionReconciliation"));
    const end = billing.indexOf("return overdueUsers;", start);
    const block = billing.slice(start, end);
    const sendEmail = vi.fn(async () => true);
    const seen = new Set<string>();
    const notify = vi.fn(async (input: any) => {
      if (seen.has(input.fingerprint)) return;
      seen.add(input.fingerprint);
      await sendEmail();
    });
    const run = new AsyncFunction("overdueUsers", "now", "emailService", "log", "notifyBillingAdmin", "OVERDUE_REMINDER_MS",
      "overdueSummaryFingerprint", block);
    const user = { userId: 1, username: "fixture", email: null, daysSinceExpiry: 5,
      reconciliationOutcome: "unresolved", reconciliationReason: "provider_reconciliation_error: timeout" };
    const context = { recordBillingEvent: vi.fn() };
    for (let i = 0; i < 2; i++) {
      await run.call(context, [user], new Date(), { sendEmail }, () => {}, notify, 86400000, () => "same-fingerprint");
    }
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
