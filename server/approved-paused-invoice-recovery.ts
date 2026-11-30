import { createHash } from "node:crypto";
import {
  classifyLegacyRenewalSettlement,
  type LegacyRenewalSettlementInput,
  type LegacyRenewalSettlementSnapshot,
} from "./legacy-paystack-renewal-settlement";

/** Operator-only recovery, deliberately not wired into automatic settlement or a public route.
 * The caller must have observed an actual authenticated production administrator session.
 * An administrator ID supplied by a customer/request body is not authentication.
 */
export interface ApprovedPausedInvoiceRecovery {
  target: LegacyRenewalSettlementInput;
  approvedPayment: {
    transactionId: string;
    invoiceCode: string;
    amount: number;
    currency: string;
    paidAt: string;
    periodStart: string;
    inclusivePeriodEnd: string;
    exclusivePaidThrough: string;
  };
  reviewedPrior: {
    nextBillingDate: string | null;
    entitlementExpiresAt: string | null;
    lastPaymentDate: string | null;
    paystackReference: string | null;
    totalPaid: number;
    subscriptionTier: string;
  };
}

export interface RecoveryAdministrator {
  id: number;
  authenticatedAt: string;
}

export interface PausedInvoiceRecoverySnapshot extends LegacyRenewalSettlementSnapshot {
  administrator: { id: number; isAdmin: boolean; isActive: boolean } | null;
  accountActive: boolean;
  cancellationPending: boolean;
  existingPaymentMatchesEvidence: boolean;
}

type Proposed = ApprovedPausedInvoiceRecovery["reviewedPrior"] & { status: "active" };
export type PausedInvoiceRecoveryAssessment =
  | { outcome: "blocked"; reason: string }
  | { outcome: "already_applied" }
  | { outcome: "ready"; prior: ApprovedPausedInvoiceRecovery["reviewedPrior"]; proposed: Proposed };

export function assessApprovedPausedInvoiceRecovery(
  approval: ApprovedPausedInvoiceRecovery,
  snapshot: PausedInvoiceRecoverySnapshot,
  administrator: RecoveryAdministrator,
  now: Date,
): PausedInvoiceRecoveryAssessment {
  const blocked = (reason: string): PausedInvoiceRecoveryAssessment => ({ outcome: "blocked", reason });
  const age = now.getTime() - Date.parse(administrator.authenticatedAt);
  if (!Number.isInteger(administrator.id) || administrator.id <= 0
    || !Number.isFinite(age) || age < 0 || age > 120_000
    || snapshot.administrator?.id !== administrator.id
    || !snapshot.administrator.isAdmin || !snapshot.administrator.isActive) {
    return blocked("fresh_authenticated_administrator_required");
  }
  // Reuse every existing relationship, paid-invoice and financial safety check
  // against the REAL snapshot. Never synthesize a preceding boundary or payment.
  if (approval.target.reviewedBoundary) return blocked("drift_override_not_supported");
  const ordinary = classifyLegacyRenewalSettlement(approval.target, snapshot);
  if (ordinary.outcome === "already_applied") {
    return snapshot.existingPaymentMatchesEvidence
      ? { outcome: "already_applied" } : blocked("existing_payment_evidence_conflict");
  }
  if (ordinary.outcome !== "manual_review_required") return blocked("use_existing_settlement_path");
  if (ordinary.reason !== "entitlement_boundary_mismatch") return blocked(ordinary.reason);

  const subscription = snapshot.localSubscription!;
  const payment = snapshot.providerPayment!;
  const provider = snapshot.providerSubscription!;
  const invoice = snapshot.providerInvoice!;
  const expected = approval.approvedPayment;
  if (!snapshot.accountActive || subscription.status !== "paused" || snapshot.cancellationPending) {
    return blocked("paused_uncancelled_account_required");
  }
  const prior = {
    nextBillingDate: subscription.nextBillingDate,
    entitlementExpiresAt: snapshot.entitlement.expiresAt,
    lastPaymentDate: subscription.lastPaymentDate,
    paystackReference: subscription.paystackReference,
    totalPaid: subscription.totalPaid,
    subscriptionTier: snapshot.entitlement.subscriptionTier,
  };
  if (JSON.stringify(prior) !== JSON.stringify(approval.reviewedPrior)) return blocked("reviewed_state_changed");
  if (payment.providerTransactionId !== expected.transactionId || invoice.invoiceCode !== expected.invoiceCode
    || payment.amount !== expected.amount || payment.currency !== expected.currency
    || payment.paidAt !== expected.paidAt
    || provider.renewalPeriodStart !== expected.periodStart
    || provider.renewalPeriodEnd !== expected.inclusivePeriodEnd
    || provider.nextPaymentDate !== expected.exclusivePaidThrough) {
    return blocked("approved_provider_evidence_changed");
  }
  const start = Date.parse(expected.periodStart);
  const end = Date.parse(expected.exclusivePaidThrough);
  const paidAt = Date.parse(expected.paidAt);
  if (!(start <= now.getTime() && now.getTime() < end && start <= paidAt && paidAt < end)) {
    return blocked("approved_paid_period_not_current");
  }
  if ([prior.nextBillingDate, prior.entitlementExpiresAt].some(
    boundary => boundary !== null && (!Number.isFinite(Date.parse(boundary)) || Date.parse(boundary) > start),
  )) return blocked("existing_entitlement_must_not_be_shortened");
  if (prior.lastPaymentDate !== null && Date.parse(prior.lastPaymentDate) >= paidAt) {
    return blocked("newer_payment_requires_review");
  }
  if (!Number.isSafeInteger(prior.totalPaid) || prior.totalPaid < 0
    || !Number.isSafeInteger(prior.totalPaid + expected.amount)) return blocked("invalid_accounting_total");
  return {
    outcome: "ready", prior: approval.reviewedPrior,
    proposed: {
      nextBillingDate: expected.exclusivePaidThrough,
      entitlementExpiresAt: expected.exclusivePaidThrough,
      lastPaymentDate: expected.paidAt,
      paystackReference: approval.target.reference,
      totalPaid: prior.totalPaid + expected.amount,
      subscriptionTier: approval.reviewedPrior.subscriptionTier,
      status: "active",
    },
  };
}

export function pausedInvoiceRecoveryFingerprint(
  approval: ApprovedPausedInvoiceRecovery,
  assessment: PausedInvoiceRecoveryAssessment,
): string {
  return createHash("sha256").update(JSON.stringify({ approval, assessment })).digest("hex");
}

export interface PausedInvoiceRecoveryTransaction {
  loadSnapshot(): Promise<PausedInvoiceRecoverySnapshot>;
  claimPayment(): Promise<boolean>;
  apply(proposed: Proposed): Promise<void>;
  audit(assessment: Extract<PausedInvoiceRecoveryAssessment, { outcome: "ready" }>): Promise<void>;
}

/** Repository must roll back claim, entitlement and audit together on ANY error,
 * and use billing-owner advisory lock 36 shared with normal settlement.
 * There is intentionally no provider-mutation or email-sending capability.
 */
export async function executeApprovedPausedInvoiceRecovery(
  approval: ApprovedPausedInvoiceRecovery,
  administrator: RecoveryAdministrator,
  confirmation: { confirmed: boolean; fingerprint: string },
  runAtomicallyWithOwnerLock36: <T>(work: (tx: PausedInvoiceRecoveryTransaction) => Promise<T>) => Promise<T>,
  clock: () => Date = () => new Date(),
): Promise<PausedInvoiceRecoveryAssessment | { outcome: "applied" }> {
  if (confirmation.confirmed !== true) return { outcome: "blocked", reason: "explicit_confirmation_required" };
  return runAtomicallyWithOwnerLock36(async tx => {
    const assessment = assessApprovedPausedInvoiceRecovery(approval, await tx.loadSnapshot(), administrator, clock());
    if (assessment.outcome !== "ready") return assessment;
    if (pausedInvoiceRecoveryFingerprint(approval, assessment) !== confirmation.fingerprint) {
      return { outcome: "blocked", reason: "preview_changed" };
    }
    if (!await tx.claimPayment()) throw new Error("payment_reference_conflict");
    await tx.apply(assessment.proposed);
    await tx.audit(assessment);
    return { outcome: "applied" };
  });
}
