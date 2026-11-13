import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./db", () => ({ db: {} }));
vi.mock("./email-service", () => ({ emailService: null }));
import {
  deliverBillingAdmin, renewalFailureAlert, overdueSummaryFingerprint, type AlertStore,
} from "./billing-admin-alerts";

describe("billing admin notification rules", () => {
  it.each(["ignored", "duplicate"] as const)("suppresses %s", outcome => {
    expect(renewalFailureAlert(1, {}, { outcome, reason: "invoice_not_due" })).toBeNull();
  });
  it("labels only an applied failure Payment Failed; unresolved/stale is review", () => {
    expect(renewalFailureAlert(1, { invoice_code: "INV_a" }, {
      outcome: "applied", reason: "overdue_invoice_unpaid",
    })?.subject).toContain("Payment Failed");
    for (const reason of ["missing_invoice_code", "stale_subscription_identity", "subscription_identity_unknown"]) {
      const alert = renewalFailureAlert(1, {}, { outcome: "unresolved", reason })!;
      expect(alert.subject).toContain("needs review");
      expect(alert.subject).not.toContain("Payment Failed");
      expect(alert.fingerprint).toBe(renewalFailureAlert(1, {}, { outcome: "unresolved", reason })?.fingerprint);
    }
  });
  it("fingerprints actionable changes, not ordering, elapsed days or changing timeout text", () => {
    const users = [{ userId: 1, nextBillingDate: new Date("2026-11-01Z"), lastPaymentDate: null,
      reconciliationOutcome: "unresolved", reconciliationReason: "provider_reconciliation_error: timeout A" }];
    const key = overdueSummaryFingerprint(users);
    expect(overdueSummaryFingerprint([{ ...users[0], reconciliationReason: "provider_reconciliation_error: timeout B" }])).toBe(key);
    expect(overdueSummaryFingerprint([{ ...users[0], reconciliationReason: "stale_subscription_identity" }])).not.toBe(key);
    expect(overdueSummaryFingerprint([{ ...users[0], nextBillingDate: new Date("2026-12-01Z") }])).not.toBe(key);
  });

  it("persists a claim before send and quarantines ambiguous delivery instead of resending", async () => {
    const claims = new Set<string>();
    const finish = vi.fn();
    const repository: AlertStore = {
      claim: async alert => {
        if (claims.has(alert.scope)) return null;
        claims.add(alert.scope); return 1;
      }, finish,
    };
    const send = vi.fn(async () => { throw new Error("provider accepted, connection lost"); });
    const alert = renewalFailureAlert(1, { invoice_code: "INV_a" }, { outcome: "applied", reason: "overdue_invoice_unpaid" })!;
    expect(await deliverBillingAdmin(alert, repository, send)).toBe("delivery_unconfirmed");
    expect(await deliverBillingAdmin(alert, repository, send)).toBe("suppressed");
    expect(send).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(1, "delivery_unconfirmed");
  });
  it("never sends when persistence fails", async () => {
    const send = vi.fn();
    await expect(deliverBillingAdmin(renewalFailureAlert(1, {}, {
      outcome: "unresolved", reason: "missing_invoice_code",
    })!, { claim: async () => { throw new Error("db unavailable"); }, finish: vi.fn() }, send)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
