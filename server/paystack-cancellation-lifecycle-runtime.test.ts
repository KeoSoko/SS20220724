import { describe, expect, it, vi } from "vitest";
import { billingEvents, paystackCancellationAttempts, paystackSubscriptionIdentities, userSubscriptions } from "@shared/schema";
import { BillingService } from "./billing-service";
import { db } from "./db";

vi.mock("./storage", () => ({ storage: {} }));
vi.mock("./vite", () => ({ log: vi.fn() }));
vi.mock("./db", () => ({ db: { transaction: vi.fn() } }));
vi.mock("./paystack-billing-schema", () => ({
  requirePaystackBillingSchema: vi.fn(async () => undefined),
}));

describe("Paystack lifecycle confirmation", () => {
  it.each(["subscription.not_renew", "subscription.disable"] as const)(
    "recovers an unapplied access update on %s replay and audits it once", async (event) => {
      const disabled = event === "subscription.disable";
      const confirmedAt = new Date("2026-10-01T12:00:00Z");
      const attempt = { id: 3, status: disabled ? "provider_disabled" : "provider_non_renewing", providerConfirmedAt: confirmedAt };
      const subscription = {
        id: 2, status: "active", nextBillingDate: new Date("2026-10-01T10:00:00Z"), cancelledAt: null as Date | null,
      };
      const audit = vi.fn(async (_input: unknown) => undefined);
      const writeAccess = vi.fn()
        .mockRejectedValueOnce(new Error("temporary write failure"))
        .mockImplementation(async (values) => Object.assign(subscription, values));
      vi.mocked(db.transaction).mockImplementation(async (callback: any) => callback({
        execute: async () => undefined,
        select: () => ({
          from: (table: unknown) => {
            const rows = table === paystackSubscriptionIdentities ? [{ id: 1 }]
              : table === paystackCancellationAttempts ? [attempt] : [subscription];
            const chain = {
              where: () => chain, orderBy: () => chain, limit: () => chain,
              for: async () => rows, then: (resolve: any) => Promise.resolve(rows).then(resolve),
            };
            return chain;
          },
        }),
        update: (table: unknown) => {
          expect(table).toBe(userSubscriptions);
          return { set: (values: unknown) => ({ where: () => writeAccess(values) }) };
        },
        insert: (table: unknown) => {
          expect(table).toBe(billingEvents);
          return { values: audit };
        },
      }));
      const service = new BillingService();
      vi.spyOn(service, "requestPaystackCancellation").mockResolvedValue({ outcome: "requested", attempt } as any);
      const input = { userId: 7, subscriptionCode: "SUB_current", customerCode: "CUS_owner", event };

      await expect(service.confirmPaystackCancellationLifecycle(input)).rejects.toThrow("temporary write failure");
      expect(subscription.cancelledAt).toBeNull();
      expect(audit).not.toHaveBeenCalled();
      await expect(service.confirmPaystackCancellationLifecycle(input)).resolves.toMatchObject({
        transition: "applied", accessUntil: disabled ? null : subscription.nextBillingDate,
      });
      expect(subscription.cancelledAt).toEqual(confirmedAt);
      expect(subscription.status).toBe(disabled ? "cancelled" : "active");
      await expect(service.confirmPaystackCancellationLifecycle(input)).resolves.toMatchObject({
        transition: "already_applied",
      });
      expect(writeAccess).toHaveBeenCalledTimes(2);
      expect(audit).toHaveBeenCalledTimes(1);
    },
  );
});
