import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  sub: {} as any, identity: {} as any, ledger: new Set<string>(), inserts: [] as any[], updates: [] as any[],
}));
vi.mock("./db", () => ({
  databasePoolSnapshot: () => ({}),
  db: { transaction: async (callback: any) => callback({
    execute: vi.fn(),
    select: () => ({ from: (table: any) => ({ where: () => ({
      limit: async () => [table === userSubscriptions ? state.sub : state.identity],
    }) }) }),
    insert: (table: any) => ({ values: (value: any) => {
      if (table === paymentTransactions) return { onConflictDoNothing: () => ({ returning: async () => {
        if (state.ledger.has(value.platformTransactionId)) return [];
        state.ledger.add(value.platformTransactionId); state.inserts.push(value); return [{ id: 1 }];
      } }) };
      state.inserts.push(value); return Promise.resolve();
    } }),
    update: () => ({ set: (value: any) => ({ where: async () => { state.updates.push(value); } }) }),
  }) },
}));
vi.mock("./storage", () => ({ storage: {
  getSubscriptionPlan: async () => ({ price: 4900, currency: "ZAR", name: "monthly" }),
  getUser: async () => ({ email: "fixture@example.invalid", username: "fixture" }),
} }));
vi.mock("./vite", () => ({ log: vi.fn() }));
vi.mock("./email-service", () => ({ emailService: { sendPaymentFailureNotification: vi.fn() } }));
vi.mock("./paystack-billing-schema", () => ({
  requirePaystackBillingSchema: async () => undefined,
  getPaystackBillingSchemaReadiness: async () => ({ ready: true, missing: [] }),
}));
import { userSubscriptions, paymentTransactions } from "@shared/schema";
import { BillingService } from "./billing-service";
import { emailService } from "./email-service";

describe("renewal mutation safeguards", () => {
  let service: BillingService;
  const invoice = { invoice_code: "INV_fixture", paid: false,
    subscription: { subscription_code: "SUB_fixture" }, customer: { customer_code: "CUS_fixture" } };
  beforeEach(() => {
    vi.clearAllMocks();
    state.ledger.clear(); state.inserts = []; state.updates = [];
    state.sub = { id: 1, userId: 1, planId: 2, status: "active", nextBillingDate: new Date("2026-01-01Z") };
    state.identity = { userId: 1, subscriptionCode: "SUB_fixture" };
    service = new BillingService();
    vi.spyOn(service, "getUserSubscription").mockImplementation(async () => state.sub);
    vi.spyOn(service as any, "getActivePaystackSubscriptionIdentity").mockImplementation(async () => state.identity);
  });
  const run = (service: BillingService, data: any) => service.recordPaystackRenewalFailure(1, data, "invoice.payment_failed");
  it("applies one exact-identity due failure, then deduplicates its ledger and customer notification", async () => {
    expect(await run(service, invoice)).toMatchObject({ outcome: "applied" });
    expect(await run(service, invoice)).toMatchObject({ outcome: "duplicate" });
    expect(state.ledger.size).toBe(1);
    expect(state.updates).toEqual([{ status: "paused", updatedAt: expect.any(Date) }]);
    expect(emailService!.sendPaymentFailureNotification).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["paid invoice", { ...invoice, paid: true }, "ignored", "invoice_not_due"],
    ["stale identity", { ...invoice, subscription: { subscription_code: "SUB_stale" } }, "unresolved", "stale_subscription_identity"],
    ["missing invoice", { ...invoice, invoice_code: undefined }, "unresolved", "missing_invoice_code"],
  ])("does not mutate access or notify on %s", async (_name, data, outcome, reason) => {
    vi.spyOn(service as any, "logBillingEvent").mockResolvedValue(undefined);
    expect(await run(service, data)).toMatchObject({ outcome, reason });
    expect(state.updates).toHaveLength(0);
    expect(state.ledger.size).toBe(0);
    expect(emailService!.sendPaymentFailureNotification).not.toHaveBeenCalled();
  });
  it("ignores a late failure after a successful payment advanced the billing boundary", async () => {
    state.sub.nextBillingDate = new Date("2099-01-01Z");
    expect(await run(service, invoice)).toMatchObject({ outcome: "ignored", reason: "invoice_not_due" });
    expect(state.ledger.size).toBe(0);
  });
});
