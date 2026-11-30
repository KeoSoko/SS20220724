import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("./billing-service.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("billing-service.ts", source, ts.ScriptTarget.Latest, true);
const billingClass = file.statements.find((node): node is ts.ClassDeclaration =>
  ts.isClassDeclaration(node) && node.name?.text === "BillingService");
const alertMethod = billingClass?.members.find((node): node is ts.MethodDeclaration =>
  ts.isMethodDeclaration(node) && node.name.getText(file) === "sendOrphanedPaymentAlert");
if (!alertMethod?.body) throw new Error("Payment matching alert method not found");

const sends = vi.fn(async () => true);
const logs = vi.fn();
const eventWrites = vi.fn(async () => {});
const extracted = alertMethod.getText(file).replace(/^async sendOrphanedPaymentAlert/, "async function sendOrphanedPaymentAlert");
const js = ts.transpileModule(extracted, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const buildAlert = new Function("emailService", "log", "extractPaystackSubscriptionCode",
  `${js}\nreturn sendOrphanedPaymentAlert;`)(
  { sendEmail: sends },
  logs,
  (data: any) => data?.subscription?.subscription_code ?? null,
) as (this: any, payment: any) => Promise<void>;

async function alert(verification: any, userId: number | null = null) {
  sends.mockClear();
  logs.mockClear();
  eventWrites.mockClear();
  const verifyPaystackTransaction = vi.fn(async () => {
    if (verification === undefined) throw new Error("synthetic provider lookup unavailable");
    return verification;
  });
  const context = { verifyPaystackTransaction, recordBillingEvent: eventWrites };
  await buildAlert.call(context, {
    userId, reference: "ref_synthetic", amount: 0,
    paymentTime: "2026-11-20T08:00:00Z", minutesSincePayment: 12,
  });
  expect(verifyPaystackTransaction).toHaveBeenCalledExactlyOnceWith("ref_synthetic");
  expect(eventWrites).toHaveBeenCalledOnce();
  expect(sends).toHaveBeenCalledOnce();
  const [recipient, subject, body] = sends.mock.calls[0] as unknown as string[];
  expect(recipient).toBeTruthy();
  expect(subject).toBe("Simple Slips: Payment record needs review");
  expect(body).toContain("ref_synthetic");
  expect(body).toContain("Time since payment notification: 12 minutes");
  expect(body).toContain(userId === null ? "Not yet linked to this payment" : `App user link: ${userId}`);
  expect(body).not.toMatch(/no subscription was created|will safely verify|create the subscription if valid/i);
  expect(body).not.toContain("POST /api/admin/payments/reconcile");
  return { body, event: eventWrites.mock.calls[0] as unknown as any[] };
}

describe("admin unmatched-payment reference alert copy", () => {
  it("does not equate an unmatched reference with an absent customer subscription", async () => {
    const { body, event } = await alert({
      valid: true, subscription: { amount: 100, customer: { email: "synthetic@example.invalid" } },
    });
    expect(body).toContain("This does not mean the customer has no subscription");
    expect(body).toContain("subscription status");
    expect(body).toContain("Customer email: synthetic@example.invalid");
    expect(body).toContain("Amount: R1.00");
    expect(body).toContain("card-verification charge");
    expect(body).not.toMatch(/is a card.verification charge/i);
    expect(body).toContain("Use the existing admin reconciliation process only after");
    expect(event[0]).toBeNull();
    expect(event[1]).toBe("orphaned_payment_alert");
    expect(event[2]).toMatchObject({ alert_classification: "payment_without_provider_subscription_identity" });
  });

  it("keeps a verified provider code and asks for identity review, not a second charge", async () => {
    const { body, event } = await alert({
      valid: true, subscription: {
        amount: 14900, customer: { email: "synthetic@example.invalid" },
        subscription: { subscription_code: "SUB_synthetic" },
      },
    }, 23);
    expect(body).toContain("PAYMENT NEEDS IDENTITY RECONCILIATION");
    expect(body).toContain("App user link: 23");
    expect(body).toContain("Provider subscription code: SUB_synthetic");
    expect(body).toContain("Amount: R149.00");
    expect(body).toContain("local payment");
    expect(body).toContain("subscription link");
    expect(body).toMatch(/does\s+not establish the customer's local subscription status/);
    expect(body).toContain("only after confirming");
    expect(body).toContain("Do not create a checkout");
    expect(event[0]).toBe(23);
    expect(event[2]).toMatchObject({
      provider_subscription_code: "SUB_synthetic",
      alert_classification: "existing_provider_subscription_identity_missing",
    });
  });

  it("does not infer provider-subscription absence when verification returns no evidence", async () => {
    const { body } = await alert({ valid: false });
    expect(body).toContain("Customer email: unknown");
    expect(body).toContain("Amount: Not confirmed");
    expect(body).not.toContain("R0.00");
    expect(body).toContain("another type of");
    expect(body).not.toMatch(/no Paystack subscription|customer has no account/i);
  });

  it("keeps unknown amounts unconfirmed when the provider lookup fails", async () => {
    const { body } = await alert(undefined);
    expect(body).toContain("Amount: Not confirmed");
    expect(body).toContain("Not yet linked to this payment");
    expect(body).toContain("not yet been matched to a payment record");
  });
});
