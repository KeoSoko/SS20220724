import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildStructuredCompensationEvent,
  classifyLegacyRenewalSettlement,
  createLegacyRenewalSettlementService,
  legacyRenewalSettlementFingerprint,
  type LegacyRenewalSettlementInput,
  type LegacyRenewalSettlementRepository,
  type LegacyRenewalSettlementSnapshot,
} from "./legacy-paystack-renewal-settlement";

const input: LegacyRenewalSettlementInput = {
  billingOwnerUserId: 10,
  localSubscriptionId: 9,
  identityId: 17,
  reference: "renewal_august",
  subscriptionCode: "SUB_current",
  customerCode: "CUS_owner",
  planCode: "PLN_monthly",
};

const periodStart = "2026-08-27T17:03:56.679Z";
const periodEnd = "2026-09-27T17:03:56.679Z";
const nextPaymentDate = "2026-09-27T17:03:57.679Z";

function snapshot(): LegacyRenewalSettlementSnapshot {
  return {
    billingOwner: { id: 10, isCanonicalBillingOwner: true },
    localSubscription: {
      id: 9,
      userId: 10,
      planId: 2,
      status: "active",
      planCode: "PLN_monthly",
      planAmount: 4_900,
      planCurrency: "ZAR",
      paystackCustomerCode: "CUS_owner",
      subscriptionStartDate: "2026-07-27T17:03:56.679Z",
      nextBillingDate: periodStart,
      totalPaid: 4_900,
      lastPaymentDate: "2026-07-27T17:03:56.679Z",
      paystackReference: "renewal_july",
    },
    entitlement: {
      subscriptionTier: "monthly",
      expiresAt: periodStart,
    },
    identity: {
      id: 17,
      userId: 10,
      subscriptionCode: "SUB_current",
      customerCode: "CUS_owner",
      planCode: "PLN_monthly",
      status: "active",
    },
    activeIdentityCount: 1,
    providerPayment: {
      valid: true,
      status: "success",
      reference: "renewal_august",
      providerTransactionId: "txn_700",
      customerCode: "CUS_owner",
      subscriptionCode: null,
      planCode: null,
      amount: 4_900,
      currency: "ZAR",
      paidAt: periodStart,
    },
    providerSubscription: {
      valid: true,
      subscriptionCode: "SUB_current",
      customerCode: "CUS_owner",
      planCode: "PLN_monthly",
      status: "active",
      renewalPeriodStart: periodStart,
      renewalPeriodEnd: periodEnd,
      nextPaymentDate,
    },
    providerInvoice: {
      valid: true,
      invoiceCode: "INV_august",
      state: "paid",
      transactionReference: input.reference,
      sourceSubscriptionCode: input.subscriptionCode,
      subscriptionCode: input.subscriptionCode,
      customerCode: input.customerCode,
      planCode: input.planCode,
      amount: 4_900,
      currency: "ZAR",
      periodStart,
      periodEnd,
    },
    structuredCompensationEvents: [],
    legacyActivationEvents: [],
    existingPayment: null,
  };
}

function compensatedSnapshot() {
  const state = snapshot();
  state.localSubscription.nextBillingDate = nextPaymentDate;
  state.entitlement.expiresAt = nextPaymentDate;
  const compensation = buildStructuredCompensationEvent({
    adminUserId: 36,
    input,
    providerTransactionId: "txn_700",
    paidAt: periodStart,
    previousNextBillingDate: periodStart,
    previousEntitlementExpiresAt: periodStart,
    grantedPeriodStart: periodStart,
    grantedPeriodEnd: periodEnd,
    resultingNextBillingDate: nextPaymentDate,
    resultingEntitlementExpiresAt: nextPaymentDate,
    recordedAt: "2026-08-27T17:31:01.341Z",
  });
  compensation.billingEventId = 3001;
  state.structuredCompensationEvents = [compensation];
  return state;
}

function setup(initial = snapshot()) {
  const state = structuredClone(initial);
  const calls = {
    locks: 0,
    paymentInserts: 0,
    entitlementWrites: 0,
    financialWrites: 0,
    audits: [] as any[],
  };
  let tail = Promise.resolve();
  const withLock = async <T>(callback: () => Promise<T>): Promise<T> => {
    calls.locks += 1;
    const prior = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    try {
      return await callback();
    } finally {
      release();
    }
  };

  const repository: LegacyRenewalSettlementRepository = {
    loadSnapshot: async () => structuredClone(state),
    runAtomicallyWithBillingOwnerLock: async (_ownerId, callback) => withLock(callback),
    claimPaymentReference: async (settlementInput, classification) => {
      if (state.existingPayment) {
        return state.existingPayment.userId === settlementInput.billingOwnerUserId
          && state.existingPayment.subscriptionId === settlementInput.localSubscriptionId
          && state.existingPayment.reference === settlementInput.reference
          ? "already_applied"
          : "conflict";
      }
      calls.paymentInserts += 1;
      state.existingPayment = {
        userId: settlementInput.billingOwnerUserId,
        subscriptionId: settlementInput.localSubscriptionId,
        reference: settlementInput.reference,
        outcome: classification,
      };
      return "claimed";
    },
    applyPaymentAndEntitlement: async (_settlementInput, assessment) => {
      calls.financialWrites += 1;
      calls.entitlementWrites += 1;
      state.localSubscription!.totalPaid += state.providerPayment!.amount;
      state.localSubscription!.lastPaymentDate = state.providerPayment!.paidAt;
      state.localSubscription!.paystackReference = state.providerPayment!.reference;
      state.localSubscription!.nextBillingDate = assessment.preview.proposed.nextBillingDate;
      state.entitlement.expiresAt = assessment.preview.proposed.entitlementExpiresAt;
    },
    applyPaymentForPreviouslyGrantedEntitlement: async () => {
      calls.financialWrites += 1;
      state.localSubscription!.totalPaid += state.providerPayment!.amount;
      if (!state.localSubscription!.lastPaymentDate
        || state.localSubscription!.lastPaymentDate < state.providerPayment!.paidAt) {
        state.localSubscription!.lastPaymentDate = state.providerPayment!.paidAt;
        state.localSubscription!.paystackReference = state.providerPayment!.reference;
      }
    },
    recordAuditEvent: async (event) => {
      calls.audits.push(event);
    },
  };

  return {
    calls,
    state,
    service: createLegacyRenewalSettlementService(repository),
    runNormalSettlement: () => withLock(async () => {
      if (state.existingPayment) return "already_applied" as const;
      state.existingPayment = {
        userId: input.billingOwnerUserId,
        subscriptionId: input.localSubscriptionId,
        reference: input.reference,
        outcome: "payment_and_entitlement_applied",
      };
      calls.paymentInserts += 1;
      calls.financialWrites += 1;
      calls.entitlementWrites += 1;
      state.localSubscription!.totalPaid += state.providerPayment!.amount;
      state.localSubscription!.lastPaymentDate = state.providerPayment!.paidAt;
      state.localSubscription!.paystackReference = state.providerPayment!.reference;
      state.localSubscription!.nextBillingDate = nextPaymentDate;
      state.entitlement.expiresAt = nextPaymentDate;
      return "applied" as const;
    }),
  };
}

describe("legacy renewal settlement classifier", () => {
  it("requires the verified exclusive next-payment instant exactly one second after inclusive period_end", () => {
    const state = snapshot();
    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "payment_and_entitlement_applied",
      preview: {
        proposed: { nextBillingDate: nextPaymentDate, entitlementExpiresAt: nextPaymentDate },
      },
    });
    expect(Date.parse(nextPaymentDate) - Date.parse(periodEnd)).toBe(1000);
    state.providerSubscription!.nextPaymentDate = "2026-10-27T17:03:57.679Z";
    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "payment_and_entitlement_applied",
      preview: { invoicePeriodEnd: periodEnd, nextPaymentDate, proposed: { nextBillingDate: nextPaymentDate } },
    });
    for (const invalid of [null, periodEnd]) {
      state.providerSubscription!.nextPaymentDate = invalid;
      expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
        outcome: "manual_review_required",
        reason: "provider_period_invalid",
        preview: { executionPermitted: false },
      });
    }
  });

  it("keeps user 142's August and September invoices adjacent and distinct", () => {
    const august = {
      reference: "d8f1581133cf638d7aff2c7d39547fa5fae08af613d284df",
      invoice: "INV_px27immarj5wnkw",
      transactionId: "6495478356",
      end: "2026-09-26T16:31:59.000Z",
    };
    const september = {
      reference: "0ed0760e2282ff31e2c255b243e77bc75a7ebb0e25b5bfc8",
      invoice: "INV_u1dembqgs17ut47",
      transactionId: "6597890101",
      start: "2026-09-26T16:32:00.000Z",
      end: "2026-10-26T16:31:59.000Z",
      next: "2026-10-26T16:32:00.000Z",
    };
    expect(new Set([august.reference, september.reference]).size).toBe(2);
    expect(new Set([august.invoice, september.invoice]).size).toBe(2);
    expect(new Set([august.transactionId, september.transactionId]).size).toBe(2);
    expect(Date.parse(september.start) - Date.parse(august.end)).toBe(1000);
    const state = snapshot();
    state.localSubscription!.nextBillingDate = september.start;
    state.entitlement.expiresAt = september.start;
    state.providerSubscription!.renewalPeriodStart = september.start;
    state.providerSubscription!.renewalPeriodEnd = september.end;
    state.providerSubscription!.nextPaymentDate = september.next;
    state.providerInvoice!.periodStart = september.start;
    state.providerInvoice!.periodEnd = september.end;
    state.providerInvoice!.invoiceCode = september.invoice;
    state.providerPayment!.reference = september.reference;
    state.providerPayment!.providerTransactionId = september.transactionId;
    state.providerInvoice!.transactionReference = september.reference;
    expect(classifyLegacyRenewalSettlement({ ...input, reference: september.reference }, state))
      .toMatchObject({
        outcome: "payment_and_entitlement_applied",
        preview: { proposed: { nextBillingDate: september.next, entitlementExpiresAt: september.next } },
      });
  });

  it("blocks each short drift without the exact reviewed invoice and boundary", () => {
    const drifts = [
      { local: "2026-09-11T11:00:39.678Z", start: "2026-09-11T10:58:00.000Z", end: "2026-10-11T10:57:59.000Z", next: "2026-10-11T10:58:00.000Z", invoice: "INV_iia0ax3ggbxbuq6" },
      { local: "2026-09-18T13:12:47.681Z", start: "2026-09-18T13:12:00.000Z", end: "2026-10-18T13:11:59.000Z", next: "2026-10-18T13:12:00.000Z", invoice: "INV_h76v0mqeordridx" },
      { local: "2026-09-20T10:30:50.628Z", start: "2026-09-20T10:29:00.000Z", end: "2026-10-20T10:28:59.000Z", next: "2026-10-20T10:29:00.000Z", invoice: "INV_wf1o1y73edrl3i1" },
    ];
    for (const evidence of drifts) {
      const state = snapshot();
      state.localSubscription!.nextBillingDate = evidence.local;
      state.entitlement.expiresAt = evidence.local;
      Object.assign(state.providerSubscription!, {
        renewalPeriodStart: evidence.start, renewalPeriodEnd: evidence.end, nextPaymentDate: evidence.next,
      });
      Object.assign(state.providerInvoice!, {
        invoiceCode: evidence.invoice, periodStart: evidence.start, periodEnd: evidence.end,
      });
      expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
        outcome: "manual_review_required", reason: "entitlement_boundary_mismatch",
        preview: { executionPermitted: false },
      });
      const reviewed = {
        ...input,
        reviewedBoundary: {
          reason: "legacy_paid_at_boundary_drift" as const,
          invoiceCode: evidence.invoice,
          expectedLocalBoundary: evidence.local,
          expectedProviderPeriodStart: evidence.start,
          expectedProviderPeriodEnd: evidence.end,
        },
      };
      expect(classifyLegacyRenewalSettlement({
        ...reviewed, reviewedBoundary: { ...reviewed.reviewedBoundary, invoiceCode: "INV_wrong" },
      }, state)).toMatchObject({ outcome: "manual_review_required", preview: { executionPermitted: false } });
      expect(classifyLegacyRenewalSettlement(reviewed, state)).toMatchObject({
        outcome: "payment_and_entitlement_applied",
        preview: { executionPermitted: true, proposed: { nextBillingDate: evidence.next } },
      });
    }
  });
  it("keeps an unreviewed boundary mismatch blocked", () => {
    const state = snapshot();
    state.localSubscription!.nextBillingDate = "2026-08-27T17:04:44.360Z";
    state.entitlement.expiresAt = "2026-08-27T17:04:44.360Z";

    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "entitlement_boundary_mismatch",
      preview: { executionPermitted: false },
    });
  });

  it("allows the explicitly reviewed 47.681-second paid-at drift with exact invoice linkage", () => {
    const localBoundary = "2026-08-27T17:04:44.360Z";
    const reviewedInput: LegacyRenewalSettlementInput = {
      ...input,
      reviewedBoundary: {
        reason: "legacy_paid_at_boundary_drift",
        invoiceCode: "INV_august",
        expectedLocalBoundary: localBoundary,
        expectedProviderPeriodStart: periodStart,
        expectedProviderPeriodEnd: periodEnd,
      },
    };
    const state = snapshot();
    state.localSubscription!.nextBillingDate = localBoundary;
    state.entitlement.expiresAt = localBoundary;

    expect(classifyLegacyRenewalSettlement(reviewedInput, state)).toMatchObject({
      outcome: "payment_and_entitlement_applied",
      preview: {
        executionPermitted: true,
        proposed: {
          nextBillingDate: nextPaymentDate,
          entitlementExpiresAt: nextPaymentDate,
        },
        reviewedBoundaryRepair: {
          invoiceCode: "INV_august",
          boundaryDeltaMilliseconds: 47_681,
        },
      },
    });
  });

  it("accepts the real Paystack invoice shape without invoice-level currency", async () => {
    const localBoundary = "2026-08-27T17:04:44.360Z";
    const reviewedInput: LegacyRenewalSettlementInput = {
      ...input,
      reviewedBoundary: {
        reason: "legacy_paid_at_boundary_drift",
        invoiceCode: "INV_august",
        expectedLocalBoundary: localBoundary,
        expectedProviderPeriodStart: periodStart,
        expectedProviderPeriodEnd: periodEnd,
      },
    };
    const state = snapshot();
    state.localSubscription!.nextBillingDate = localBoundary;
    state.entitlement.expiresAt = localBoundary;
    state.providerInvoice!.currency = null;
    const preview = classifyLegacyRenewalSettlement(reviewedInput, state);
    expect(preview).toMatchObject({
      outcome: "payment_and_entitlement_applied",
      preview: { executionPermitted: true },
    });

    const applied: string[] = [];
    const service = createLegacyRenewalSettlementService({
      loadSnapshot: async () => state,
      runAtomicallyWithBillingOwnerLock: async (_userId, callback) => callback(),
      claimPaymentReference: async () => "claimed",
      applyPaymentAndEntitlement: async () => { applied.push("payment_and_entitlement"); },
      applyPaymentForPreviouslyGrantedEntitlement: async () => { applied.push("payment_only"); },
      recordAuditEvent: async () => { applied.push("audit"); },
    });
    const result = await service.execute(
      reviewedInput,
      1,
      legacyRenewalSettlementFingerprint(reviewedInput, preview),
    );
    expect(result.outcome).toBe("payment_and_entitlement_applied");
    expect(applied).toEqual(["payment_and_entitlement", "audit"]);
  });

  it("rejects an invoice-level currency when it conflicts with verified payment and plan", () => {
    const state = snapshot();
    state.providerInvoice!.currency = "USD";
    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "provider_invoice_mismatch",
    });
  });

  it("rejects reviewed drift unless the paid invoice links the exact transaction", () => {
    const localBoundary = "2026-08-27T17:04:44.360Z";
    const reviewedInput: LegacyRenewalSettlementInput = {
      ...input,
      reviewedBoundary: {
        reason: "legacy_paid_at_boundary_drift",
        invoiceCode: "INV_august",
        expectedLocalBoundary: localBoundary,
        expectedProviderPeriodStart: periodStart,
        expectedProviderPeriodEnd: periodEnd,
      },
    };
    const state = snapshot();
    state.localSubscription!.nextBillingDate = localBoundary;
    state.entitlement.expiresAt = localBoundary;
    state.providerInvoice!.transactionReference = "different_transaction";

    expect(classifyLegacyRenewalSettlement(reviewedInput, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "provider_invoice_mismatch",
      preview: { executionPermitted: false },
    });
  });

  it("rejects an unrelated invoice even on the ordinary exact-boundary path", () => {
    const state = snapshot();
    state.providerInvoice!.transactionReference = "unrelated_reference";

    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "provider_invoice_mismatch",
      preview: { executionPermitted: false },
    });
  });

  it("rejects reviewed drift outside the narrow five-minute legacy window", () => {
    const localBoundary = "2026-08-27T17:09:56.680Z";
    const reviewedInput: LegacyRenewalSettlementInput = {
      ...input,
      reviewedBoundary: {
        reason: "legacy_paid_at_boundary_drift",
        invoiceCode: "INV_august",
        expectedLocalBoundary: localBoundary,
        expectedProviderPeriodStart: periodStart,
        expectedProviderPeriodEnd: periodEnd,
      },
    };
    const state = snapshot();
    state.localSubscription!.nextBillingDate = localBoundary;
    state.entitlement.expiresAt = localBoundary;

    expect(classifyLegacyRenewalSettlement(reviewedInput, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "reviewed_boundary_drift_out_of_range",
    });
  });

  it("never bypasses stale reviewed evidence through the ordinary exact-boundary branch", () => {
    const reviewedInput: LegacyRenewalSettlementInput = {
      ...input,
      reviewedBoundary: {
        reason: "legacy_paid_at_boundary_drift",
        invoiceCode: "INV_stale",
        expectedLocalBoundary: periodStart,
        expectedProviderPeriodStart: periodStart,
        expectedProviderPeriodEnd: periodEnd,
      },
    };

    expect(classifyLegacyRenewalSettlement(reviewedInput, snapshot())).toMatchObject({
      outcome: "manual_review_required",
      reason: "reviewed_boundary_invoice_mismatch",
      preview: { executionPermitted: false },
    });
  });

  it("records an unpaid payment and grants exactly one missing entitlement period", async () => {
    const { service, state, calls } = setup();

    await expect(service.execute(input, 36)).resolves.toMatchObject({
      outcome: "payment_and_entitlement_applied",
    });
    expect(calls.paymentInserts).toBe(1);
    expect(calls.financialWrites).toBe(1);
    expect(calls.entitlementWrites).toBe(1);
    expect(state.localSubscription).toMatchObject({
      totalPaid: 9_800,
      nextBillingDate: nextPaymentDate,
      lastPaymentDate: periodStart,
      paystackReference: input.reference,
    });
    expect(state.entitlement.expiresAt).toBe(nextPaymentDate);
    const afterFirst = structuredClone(state);
    await expect(service.execute(input, 36)).resolves.toMatchObject({
      outcome: "already_applied",
      preview: { executionPermitted: false },
    });
    expect(state).toEqual(afterFirst);
    expect(calls.paymentInserts).toBe(1);
    expect(calls.financialWrites).toBe(1);
    expect(calls.audits).toHaveLength(1);
  });

  it("records payment but grants zero extra entitlement for exact structured compensation", async () => {
    const { service, state, calls } = setup(compensatedSnapshot());

    await expect(service.execute(input, 36)).resolves.toMatchObject({
      outcome: "payment_applied_entitlement_already_granted",
    });
    expect(calls.paymentInserts).toBe(1);
    expect(calls.financialWrites).toBe(1);
    expect(calls.entitlementWrites).toBe(0);
    expect(state.localSubscription!.nextBillingDate).toBe(nextPaymentDate);
    expect(state.entitlement.expiresAt).toBe(nextPaymentDate);
  });

  it("uses a server-owned structured compensation contract with no entitlement override", () => {
    const event = compensatedSnapshot().structuredCompensationEvents[0];

    expect(event).toMatchObject({
      billingEventId: 3001,
      schemaVersion: 1,
      eventType: "admin_verified_renewal_entitlement_compensation",
      source: "server_verified_admin_recovery",
      reason: "verified_renewal_entitlement_compensation",
      paymentReference: input.reference,
      billingOwnerUserId: input.billingOwnerUserId,
      localSubscriptionId: input.localSubscriptionId,
      identityId: input.identityId,
      providerMutation: "none",
    });
    expect(event).not.toHaveProperty("skipEntitlement");
    expect(event).not.toHaveProperty("entitlementOverride");
  });

  it("rejects provider amount and currency that differ from server-owned plan terms", () => {
    const wrongAmount = snapshot();
    wrongAmount.providerPayment!.amount = 1;
    expect(classifyLegacyRenewalSettlement(input, wrongAmount)).toMatchObject({
      outcome: "manual_review_required",
      reason: "provider_amount_mismatch",
    });

    const wrongCurrency = snapshot();
    wrongCurrency.providerPayment!.currency = "USD";
    expect(classifyLegacyRenewalSettlement(input, wrongCurrency)).toMatchObject({
      outcome: "manual_review_required",
      reason: "provider_currency_mismatch",
    });
  });

  it("blocks a legacy activation without exact payment linkage", () => {
    const state = compensatedSnapshot();
    state.structuredCompensationEvents = [];
    state.legacyActivationEvents = [{
      eventId: 2571,
      createdAt: "2026-08-27T17:31:01.341Z",
      adminUserId: 36,
      reason: "No reason provided",
    }];

    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "compensation_activation_not_explicitly_linked_to_payment",
    });
  });

  it("blocks structured compensation for the wrong interval", () => {
    const state = compensatedSnapshot();
    state.structuredCompensationEvents[0].grantedPeriodEnd = "2026-09-26T17:31:01.196Z";

    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "compensation_interval_mismatch",
    });
  });

  it("rejects the inclusive invoice end as a previously stored next boundary", () => {
    const state = compensatedSnapshot();
    state.localSubscription!.nextBillingDate = periodEnd;
    state.entitlement.expiresAt = periodEnd;
    state.structuredCompensationEvents[0].resultingNextBillingDate = periodEnd;
    state.structuredCompensationEvents[0].resultingEntitlementExpiresAt = periodEnd;
    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "compensation_interval_mismatch",
      preview: { executionPermitted: false },
    });
  });

  it("blocks multiple plausible structured recovery events", () => {
    const state = compensatedSnapshot();
    state.structuredCompensationEvents.push({
      ...state.structuredCompensationEvents[0],
      recordedAt: "2026-08-27T17:32:01.341Z",
    });

    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "multiple_compensation_events",
    });
  });

  it("does not trust an unpersisted compensation object as durable evidence", () => {
    const state = compensatedSnapshot();
    state.structuredCompensationEvents[0].billingEventId = null;

    expect(classifyLegacyRenewalSettlement(input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "compensation_interval_mismatch",
      preview: { executionPermitted: false },
    });
  });

  it("makes a compensated repair duplicate a complete no-op", async () => {
    const { service, state, calls } = setup(compensatedSnapshot());

    await service.execute(input, 36);
    const afterFirst = structuredClone(state);
    await expect(service.execute(input, 36)).resolves.toMatchObject({
      outcome: "already_applied",
      preview: {
        proposed: {
          totalPaid: 9_800,
          nextBillingDate: nextPaymentDate,
        },
      },
    });

    expect(state).toEqual(afterFirst);
    expect(calls.paymentInserts).toBe(1);
    expect(calls.financialWrites).toBe(1);
    expect(calls.entitlementWrites).toBe(0);
  });

  it("gives concurrent repairs one payment and entitlement winner", async () => {
    const { service, state, calls } = setup();

    const outcomes = await Promise.all([
      service.execute(input, 36),
      service.execute(input, 36),
    ]);

    expect(outcomes.map((result) => result.outcome).sort()).toEqual([
      "already_applied",
      "payment_and_entitlement_applied",
    ]);
    expect(calls.paymentInserts).toBe(1);
    expect(calls.entitlementWrites).toBe(1);
    expect(state.localSubscription!.totalPaid).toBe(9_800);
  });

  it("rejects execution when the locked assessment no longer matches the confirmed preview", async () => {
    const { service, state, calls } = setup();
    const preview = await service.preview(input);
    state.localSubscription!.nextBillingDate = "2026-08-28T17:03:56.679Z";

    await expect(service.execute(
      input,
      36,
      legacyRenewalSettlementFingerprint(input, preview),
    )).resolves.toMatchObject({ outcome: "preview_changed" });
    expect(calls.paymentInserts).toBe(0);
    expect(calls.entitlementWrites).toBe(0);
  });

  it("cannot double entitlement when normal settlement races the repair", async () => {
    const { service, runNormalSettlement, state, calls } = setup();

    await Promise.all([
      service.execute(input, 36),
      runNormalSettlement(),
    ]);

    expect(calls.paymentInserts).toBe(1);
    expect(calls.entitlementWrites).toBe(1);
    expect(state.localSubscription!.totalPaid).toBe(9_800);
    expect(state.localSubscription!.nextBillingDate).toBe(nextPaymentDate);
  });

  it("does not let an older repaired payment replace newer last-payment fields", async () => {
    const state = compensatedSnapshot();
    state.localSubscription!.lastPaymentDate = "2026-10-27T17:03:56.679Z";
    state.localSubscription!.paystackReference = "renewal_october";
    const { service, state: applied, calls } = setup(state);

    await service.execute(input, 36);

    expect(calls.financialWrites).toBe(1);
    expect(applied.localSubscription).toMatchObject({
      totalPaid: 9_800,
      lastPaymentDate: "2026-10-27T17:03:56.679Z",
      paystackReference: "renewal_october",
    });
  });

  it("keeps the user-376 evidence fixture blocked", () => {
    const user376Input: LegacyRenewalSettlementInput = {
      billingOwnerUserId: 376,
      localSubscriptionId: 346,
      identityId: 17,
      reference: "d7b327c7d7d3920a06593438abc3eadbee2bb22e2ca36373",
      subscriptionCode: "SUB_wx803wxf3avxgwt",
      customerCode: "CUS_yz5y4pl270165i0",
      planCode: "PLN_8l8p7v1mergg804",
    };
    const state = snapshot();
    state.billingOwner = { id: 376, isCanonicalBillingOwner: true };
    state.localSubscription = {
      ...state.localSubscription!,
      id: 346,
      userId: 376,
      nextBillingDate: "2026-09-26T17:31:01.196Z",
      totalPaid: 4_900,
      lastPaymentDate: "2026-07-27T17:03:56.679Z",
      paystackReference: "ss_1785171767984_owuq9aba9",
      paystackCustomerCode: user376Input.customerCode,
      planCode: user376Input.planCode,
    };
    state.entitlement.expiresAt = "2026-09-26T17:31:01.196Z";
    state.identity = {
      ...state.identity!,
      id: 17,
      userId: 376,
      subscriptionCode: user376Input.subscriptionCode,
      customerCode: user376Input.customerCode,
      planCode: user376Input.planCode,
    };
    state.providerPayment = {
      ...state.providerPayment!,
      reference: user376Input.reference,
      customerCode: user376Input.customerCode,
    };
    state.providerSubscription = {
      ...state.providerSubscription!,
      subscriptionCode: user376Input.subscriptionCode,
      customerCode: user376Input.customerCode,
      planCode: user376Input.planCode,
    };
    state.providerInvoice = {
      ...state.providerInvoice!,
      transactionReference: user376Input.reference,
      sourceSubscriptionCode: user376Input.subscriptionCode,
      subscriptionCode: user376Input.subscriptionCode,
      customerCode: user376Input.customerCode,
      planCode: user376Input.planCode,
    };
    state.legacyActivationEvents = [{
      eventId: 2571,
      createdAt: "2026-08-27T17:31:01.341Z",
      adminUserId: 36,
      reason: "No reason provided",
    }];

    expect(classifyLegacyRenewalSettlement(user376Input, state)).toMatchObject({
      outcome: "manual_review_required",
      reason: "compensation_activation_not_explicitly_linked_to_payment",
      preview: {
        current: {
          nextBillingDate: "2026-09-26T17:31:01.196Z",
          entitlementExpiresAt: "2026-09-26T17:31:01.196Z",
          totalPaid: 4_900,
          lastPaymentDate: "2026-07-27T17:03:56.679Z",
          paystackReference: "ss_1785171767984_owuq9aba9",
        },
        executionPermitted: false,
      },
    });
  });

  it("wires an admin-only preview and confirmed execute route for the classifier", () => {
    const source = readFileSync(new URL("./admin-routes.ts", import.meta.url), "utf8");
    expect(source).toMatch(/paystack-legacy-renewal-settlement\/preview", requireAdmin/);
    expect(source).toMatch(/paystack-legacy-renewal-settlement\/execute", requireAdmin/);
    expect(source).toContain("Explicit confirmation of the exact preview is required");
  });

  it("keeps the executable adapter on lock 36 with unique-reference claiming and no provider mutation", () => {
    const source = readFileSync(new URL("./billing-service.ts", import.meta.url), "utf8");
    const start = source.indexOf("private legacyRenewalSettlementService");
    const end = source.indexOf("\n  /**", source.indexOf("async executeLegacyPaystackRenewalSettlement", start));
    const adapter = source.slice(start, end);
    expect(adapter).toContain("pg_advisory_xact_lock(${billingOwnerUserId}, 36)");
    expect(adapter).toContain("onConflictDoNothing");
    expect(adapter).toContain("subscriptionExpiresAt: nextBillingDate");
    expect(adapter).not.toMatch(/subscription\.(disable|create|enable)|transaction\.charge/);
  });

  it("uses provider invoice periods and transactionReference orphan correlation", () => {
    const source = readFileSync(new URL("./billing-service.ts", import.meta.url), "utf8");
    expect(source).toContain("candidate?.recentInvoice?.periodStart");
    expect(source).toContain("candidate?.recentInvoice?.periodEnd");
    expect(source).toContain("candidate?.nextPaymentDate");
    expect(source).toContain("event_data->>'transactionReference'");
  });

  it("guards monitor overlap and logs database pool pressure", () => {
    const source = readFileSync(new URL("./billing-service.ts", import.meta.url), "utf8");
    expect(source).toContain("orphanMonitorInFlight");
    expect(source).toContain("reconciliationMonitorInFlight");
    expect(source).toContain("databasePoolSnapshot()");
    expect(source).toContain("timer.unref?.()");
  });
});
