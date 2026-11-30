import { describe, expect, it } from "vitest";
import {
  assessApprovedPausedInvoiceRecovery as assess,
  executeApprovedPausedInvoiceRecovery as execute,
  pausedInvoiceRecoveryFingerprint as fingerprint,
  type ApprovedPausedInvoiceRecovery,
  type PausedInvoiceRecoverySnapshot,
  type PausedInvoiceRecoveryTransaction,
} from "./approved-paused-invoice-recovery";
import { classifyLegacyRenewalSettlement } from "./legacy-paystack-renewal-settlement";

const now = new Date("2026-11-15T12:00:00.000Z");
const actor = { id: 7, authenticatedAt: now.toISOString() };
const start = "2026-11-01T10:00:00.000Z";
const end = "2026-12-01T09:59:59.000Z";
const boundary = "2026-12-01T10:00:00.000Z";
const old = "2026-09-01T10:10:00.000Z";
const approval: ApprovedPausedInvoiceRecovery = {
  target: { billingOwnerUserId: 10, localSubscriptionId: 9, identityId: 17,
    reference: "synthetic_november", subscriptionCode: "SUB_current", customerCode: "CUS_owner", planCode: "PLN_monthly" },
  approvedPayment: { transactionId: "700", invoiceCode: "INV_november", amount: 4900,
    currency: "ZAR", paidAt: "2026-11-01T10:15:00.000Z", periodStart: start,
    inclusivePeriodEnd: end, exclusivePaidThrough: boundary },
  reviewedPrior: { nextBillingDate: old, entitlementExpiresAt: old,
    lastPaymentDate: "2026-08-01T10:10:00.000Z", paystackReference: "synthetic_old",
    totalPaid: 19600, subscriptionTier: "monthly" },
};

function snapshot(): PausedInvoiceRecoverySnapshot {
  return {
    administrator: { id: 7, isAdmin: true, isActive: true }, accountActive: true,
    cancellationPending: false, existingPaymentMatchesEvidence: false,
    billingOwner: { id: 10, isCanonicalBillingOwner: true },
    localSubscription: { id: 9, userId: 10, planId: 2, status: "paused",
      planCode: "PLN_monthly", planAmount: 4900, planCurrency: "ZAR",
      paystackCustomerCode: "CUS_owner", subscriptionStartDate: "2026-05-01T10:10:00.000Z",
      nextBillingDate: old, totalPaid: 19600, lastPaymentDate: approval.reviewedPrior.lastPaymentDate,
      paystackReference: "synthetic_old" },
    entitlement: { subscriptionTier: "monthly", expiresAt: old },
    identity: { id: 17, userId: 10, subscriptionCode: "SUB_current",
      customerCode: "CUS_owner", planCode: "PLN_monthly", status: "active" },
    activeIdentityCount: 1,
    providerPayment: { valid: true, status: "success", reference: approval.target.reference,
      providerTransactionId: "700", customerCode: "CUS_owner", subscriptionCode: null,
      planCode: "PLN_monthly", amount: 4900, currency: "ZAR", paidAt: approval.approvedPayment.paidAt },
    providerSubscription: { valid: true, subscriptionCode: "SUB_current", customerCode: "CUS_owner",
      planCode: "PLN_monthly", status: "active", renewalPeriodStart: start,
      renewalPeriodEnd: end, nextPaymentDate: boundary },
    providerInvoice: { valid: true, invoiceCode: "INV_november", state: "paid",
      transactionReference: approval.target.reference, sourceSubscriptionCode: "SUB_current",
      subscriptionCode: "SUB_current", customerCode: "CUS_owner", planCode: "PLN_monthly",
      amount: 4900, currency: null, periodStart: start, periodEnd: end },
    structuredCompensationEvents: [], legacyActivationEvents: [], existingPayment: null,
  };
}

describe("explicitly approved paused paid-invoice recovery", () => {
  it("keeps ordinary settlement blocked and grants only the approved current invoice", () => {
    const state = snapshot();
    expect(classifyLegacyRenewalSettlement(approval.target, state)).toMatchObject({
      outcome: "manual_review_required", reason: "entitlement_boundary_mismatch",
    });
    expect(assess(approval, state, actor, now)).toMatchObject({
      outcome: "ready", proposed: {
        status: "active", totalPaid: 24500,
        nextBillingDate: boundary, entitlementExpiresAt: boundary,
        lastPaymentDate: approval.approvedPayment.paidAt,
      },
    });
    expect(state.localSubscription!.nextBillingDate).toBe(old);
    expect(state.localSubscription!.subscriptionStartDate).toBe("2026-05-01T10:10:00.000Z");
  });

  it("requires an explicit review of null boundaries instead of inventing prior payments", () => {
    const state = snapshot();
    state.localSubscription!.nextBillingDate = null;
    state.entitlement.expiresAt = null;
    expect(assess(approval, state, actor, now)).toMatchObject({ outcome: "blocked", reason: "reviewed_state_changed" });
    const reviewed = { ...approval, reviewedPrior: {
      ...approval.reviewedPrior, nextBillingDate: null, entitlementExpiresAt: null,
    } };
    expect(assess(reviewed, state, actor, now)).toMatchObject({ outcome: "ready",
      proposed: { totalPaid: 24500, nextBillingDate: boundary } });
  });

  it.each([
    ["owner", (s: PausedInvoiceRecoverySnapshot) => { s.billingOwner!.isCanonicalBillingOwner = false; }],
    ["subscription", (s: PausedInvoiceRecoverySnapshot) => { s.localSubscription!.id = 999; }],
    ["identity", (s: PausedInvoiceRecoverySnapshot) => { s.identity!.customerCode = "CUS_other"; }],
    ["multiple identities", (s: PausedInvoiceRecoverySnapshot) => { s.activeIdentityCount = 2; }],
    ["decline", (s: PausedInvoiceRecoverySnapshot) => { s.providerPayment!.status = "failed"; }],
    ["R1 charge", (s: PausedInvoiceRecoverySnapshot) => { s.providerPayment!.amount = 100; }],
    ["currency", (s: PausedInvoiceRecoverySnapshot) => { s.providerPayment!.currency = "USD"; }],
    ["invoice link", (s: PausedInvoiceRecoverySnapshot) => { s.providerInvoice!.transactionReference = "other"; }],
    ["invoice amount", (s: PausedInvoiceRecoverySnapshot) => { s.providerInvoice!.amount = 100; }],
    ["exclusive boundary", (s: PausedInvoiceRecoverySnapshot) => { s.providerSubscription!.nextPaymentDate = end; }],
    ["transaction id", (s: PausedInvoiceRecoverySnapshot) => { s.providerPayment!.providerTransactionId = "other"; }],
    ["invoice code", (s: PausedInvoiceRecoverySnapshot) => { s.providerInvoice!.invoiceCode = "INV_other"; }],
    ["changed total", (s: PausedInvoiceRecoverySnapshot) => { s.localSubscription!.totalPaid += 4900; }],
    ["account disabled", (s: PausedInvoiceRecoverySnapshot) => { s.accountActive = false; }],
    ["cancellation", (s: PausedInvoiceRecoverySnapshot) => { s.cancellationPending = true; }],
    ["administrator role", (s: PausedInvoiceRecoverySnapshot) => { s.administrator!.isAdmin = false; }],
  ])("fails closed for %s", (_label, change) => {
    const state = snapshot();
    change(state);
    expect(assess(approval, state, actor, now).outcome).toBe("blocked");
  });

  it("blocks ended or future service periods and expired administrator authentication", () => {
    for (const clock of [new Date(boundary), new Date("2026-10-31T12:00:00Z")]) {
      expect(assess(approval, snapshot(), { ...actor, authenticatedAt: clock.toISOString() }, clock))
        .toMatchObject({ outcome: "blocked", reason: "approved_paid_period_not_current" });
    }
    expect(assess(approval, snapshot(), { ...actor, authenticatedAt: "2026-11-15T11:57:59Z" }, now))
      .toMatchObject({ outcome: "blocked", reason: "fresh_authenticated_administrator_required" });
  });

  it("requires literal confirmation and a fingerprint of the exact reviewed state", async () => {
    let claims = 0;
    const atomic = async <T>(work: (tx: PausedInvoiceRecoveryTransaction) => Promise<T>) => work({
      loadSnapshot: async () => snapshot(),
      claimPayment: async () => { claims++; return true; },
      apply: async () => { throw new Error("unexpected_write"); },
      audit: async () => { throw new Error("unexpected_audit"); },
    });
    expect(await execute(approval, actor, { confirmed: false, fingerprint: "" }, atomic, () => now))
      .toMatchObject({ outcome: "blocked", reason: "explicit_confirmation_required" });
    expect(await execute(approval, actor, { confirmed: true, fingerprint: "different" }, atomic, () => now))
      .toMatchObject({ outcome: "blocked", reason: "preview_changed" });
    expect(claims).toBe(0);
  });

  it.each(["success", "audit_failure", "claim_conflict"] as const)("atomic recovery: %s", async mode => {
    let state = snapshot();
    let ledger = 0, writes = 0, audits = 0;
    let tail = Promise.resolve();
    const originalIdentity = structuredClone(state.identity);
    const initial = structuredClone(state);
    const atomic = async <T>(work: (tx: PausedInvoiceRecoveryTransaction) => Promise<T>): Promise<T> => {
      const before = tail;
      let release!: () => void;
      tail = new Promise<void>(resolve => { release = resolve; });
      await before;
      const backup = structuredClone(state);
      const counts = [ledger, writes, audits];
      try {
        return await work({
          loadSnapshot: async () => structuredClone(state),
          claimPayment: async () => {
            if (mode === "claim_conflict") return false;
            ledger++;
            state.existingPayment = { userId: 10, subscriptionId: 9, reference: approval.target.reference,
              outcome: "payment_and_entitlement_applied" };
            state.existingPaymentMatchesEvidence = true;
            return true;
          },
          apply: async proposed => {
            writes++;
            Object.assign(state.localSubscription!, {
              status: proposed.status, totalPaid: proposed.totalPaid,
              nextBillingDate: proposed.nextBillingDate, lastPaymentDate: proposed.lastPaymentDate,
              paystackReference: proposed.paystackReference,
            });
            state.entitlement.expiresAt = proposed.entitlementExpiresAt;
          },
          audit: async assessment => {
            expect(assessment.prior).toEqual(approval.reviewedPrior);
            if (mode === "audit_failure") throw new Error("audit_unavailable");
            audits++;
          },
        });
      } catch (error) {
        state = backup;
        [ledger, writes, audits] = counts;
        throw error;
      } finally { release(); }
    };
    const confirmation = { confirmed: true, fingerprint: fingerprint(approval, assess(approval, state, actor, now)) };
    if (mode !== "success") {
      await expect(execute(approval, actor, confirmation, atomic, () => now)).rejects.toThrow();
      expect(state).toEqual(initial);
      expect([ledger, writes, audits]).toEqual([0, 0, 0]);
    } else {
      const results = await Promise.all([
        execute(approval, actor, confirmation, atomic, () => now),
        execute(approval, actor, confirmation, atomic, () => now),
      ]);
      expect(results.map(r => r.outcome).sort()).toEqual(["already_applied", "applied"]);
      expect([ledger, writes, audits]).toEqual([1, 1, 1]);
      expect(state.identity).toEqual(originalIdentity);
      expect(state.localSubscription!.subscriptionStartDate).toBe(initial.localSubscription!.subscriptionStartDate);
    }
  });
});
