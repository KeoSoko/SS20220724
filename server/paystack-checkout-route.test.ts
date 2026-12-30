import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const bodyParser = readFileSync(new URL("./request-body-parser.ts", import.meta.url), "utf8");
const paystackClient = readFileSync(
  new URL("../client/src/components/paystack-billing.tsx", import.meta.url),
  "utf8",
);

function routeSource(startMarker: string, nextMarker: string): string {
  const start = routes.indexOf(startMarker);
  const end = routes.indexOf(nextMarker, start + startMarker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return routes.slice(start, end);
}

describe("Paystack route safety invariants", () => {
  it("forces browser activation through a matching server-owned attempt", () => {
    const source = routeSource(
      'app.post("/api/billing/paystack/subscription"',
      'app.post("/api/billing/paystack/verify"',
    );
    expect(source).toContain("resolveBillingOwner(userId)");
    expect(source).toContain("workspace_member_billing_restricted");
    expect(source).toContain("getPaystackCheckoutAttempt(reference)");
    expect(source).toContain("untracked_checkout_reference");
    expect(source).toContain("checkout_reference_cancelled");
    expect(source).not.toContain("checkoutAttempt?.billingOwnerUserId ?? userId");
    expect(routes).toContain("untracked_paystack_charge_rejected");
  });

  it("shares the renewal entitlement lock and fails closed on recovery overlap", () => {
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    const checkoutStart = billingService.indexOf("async createOrReusePaystackCheckoutAttempt");
    const checkoutEnd = billingService.indexOf("async getPaystackCheckoutAttempt", checkoutStart);
    const checkoutSource = billingService.slice(checkoutStart, checkoutEnd);
    expect(checkoutSource).toContain("pg_advisory_xact_lock(${input.billingOwnerUserId}, 36)");
    expect(checkoutSource).toContain('"paused", "payment_failed", "past_due"');
    expect(billingService).toContain("cancelOtherPendingCheckoutAttempts");
    expect(billingService).toContain("validateTrackedCheckoutTerms");
    expect(billingService).toContain("validateCurrentTrackedCheckoutAttempt");
    expect(billingService).toContain('source: "server_checkout_attempt"');
    expect(billingService).toContain('currentAttempt.status !== "pending"');
    expect(billingService).toContain('.for("update")');
    expect(billingService).toContain("paystack_successful_payment_requires_review");
    expect(routes).toContain("refreshPaystackCheckoutAttemptAfterVerification");
    expect(routes).not.toContain("expirePaystackCheckoutAttemptAfterVerification");
  });

  it("opens a recovery checkout only after a deliberate, provider-checked request", () => {
    const checkout = routeSource(
      'app.post("/api/billing/paystack/checkout"',
      'app.post("/api/billing/paystack/subscription"',
    );
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );

    expect(checkout).toContain("renewalRecoveryRequested");
    expect(checkout).toContain("recoverPaystackRenewalRelationship");
    expect(checkout).toContain("allowRenewalSetupRecovery: renewalRecoveryRequested");
    expect(checkout).toContain("renewal_recovery_manual_review");
    expect(billingService).toContain('outcome: "no_verified_relationship"');
    expect(billingService).toContain("multiple_plausible_paystack_subscriptions");
    expect(billingService).toContain("provider_subscription_customer_or_plan_mismatch");
    expect(billingService).toContain("renewal_setup_recovery_required");
  });

  it("allows plan choice only after recovery proves there is no provider relationship", () => {
    const checkout = routeSource(
      'app.post("/api/billing/paystack/checkout"',
      'app.post("/api/billing/paystack/subscription"',
    );
    const recoveryStart = checkout.indexOf("if (renewalRecoveryRequested)");
    const recoveryEnd = checkout.indexOf("let attemptResult", recoveryStart);
    expect(checkout.slice(recoveryStart, recoveryEnd)).not.toContain("renewal_recovery_plan_mismatch");
    expect(checkout).toContain("recoverPaystackRenewalRelationship");
    expect(checkout).toContain("allowRenewalSetupRecovery: renewalRecoveryRequested");
  });

  it("keeps hosted payment management owner-scoped and separate from checkout", () => {
    const management = routeSource(
      'app.post("/api/billing/paystack/subscription/manage-link"',
      'app.post("/api/billing/paystack/verify"',
    );
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    expect(management).toContain("resolveBillingOwner(requestedByUserId)");
    expect(management).toContain("workspace_member_billing_restricted");
    expect(management).toContain("isPaystackSubscriptionManagementLinkEnabled()");
    expect(management).toContain("paystack_management_link_disabled");
    expect(management).toContain("createPaystackSubscriptionManagementLink");
    expect(management).not.toContain("createOrReusePaystackCheckoutAttempt");
    const methodStart = billingService.indexOf("async createPaystackSubscriptionManagementLink");
    const methodEnd = billingService.indexOf("async resolvePaystackSubscriptionIdentity", methodStart);
    const method = billingService.slice(methodStart, methodEnd);
    expect(method).toContain("pg_advisory_xact_lock(${userId}, 36)");
    expect(method).toContain("/manage/link");
    expect(method).not.toContain("subscription.create");
    expect(method).not.toContain("transaction.charge");
  });

  it("keeps reconciliation observational and unable to create a historical collection", () => {
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    const reconciliationStart = billingService.indexOf("async reconcilePaystackSubscriptionForUser");
    const reconciliationEnd = billingService.indexOf("async hasActiveSubscription", reconciliationStart);
    const reconciliation = billingService.slice(reconciliationStart, reconciliationEnd);

    expect(reconciliation).toContain("previewLegacyPaystackRenewalSettlement(shadowInput)");
    expect(reconciliation).toContain("recordLegacyRenewalShadowObservationOnce");
    expect(reconciliation).not.toContain("processPaystackSubscription(");
    expect(reconciliation).not.toContain("transaction.charge");
    expect(reconciliation).not.toContain("subscription.create");
    expect(reconciliation).not.toContain("createOrReusePaystackCheckoutAttempt");
    expect(reconciliation).not.toContain("missedMonths");
    expect(reconciliation).not.toContain("* 3");
  });

  it("never trusts recurring-looking metadata for an untracked charge", () => {
    const renewal = readFileSync(
      new URL("./paystack-renewal.ts", import.meta.url),
      "utf8",
    );
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    expect(renewal).not.toContain("metadata?.invoice_action");
    expect(routes).toContain("extractPaystackRenewalEvidence(data)");
    expect(routes).toContain("getPaystackSubscriptionIdentityByCode");
    expect(routes).toContain("validateActivePaystackRenewalRelationship");
    expect(billingService).not.toContain("isPaystackRecurringInvoiceTransaction");
  });

  it("uses one guarded identity resolver for charge and paid-invoice webhook orderings", () => {
    const resolver = routeSource(
      "async function resolvePaystackRenewalIdentity",
      "async function handlePaystackChargeSuccess",
    );
    const charge = routeSource(
      "async function handlePaystackChargeSuccess",
      "async function handlePaystackSubscriptionCreate",
    );
    const invoice = routeSource(
      "async function handlePaystackInvoiceUpdate",
      "async function dispatchPaystackWebhookEvent",
    );

    expect(resolver).toContain("attemptSafeLegacyWebhookIdentityRecovery");
    expect(resolver).toContain("validateActivePaystackRenewalRelationship");
    expect(resolver).toContain("validatePaystackWebhookOwner");
    expect(resolver).toContain("subscription_owner_mismatch");
    expect(charge).toContain("resolvePaystackRenewalIdentity");
    expect(invoice).toContain("resolvePaystackRenewalIdentity");
    expect(invoice.indexOf("resolvePaystackRenewalIdentity")).toBeLessThan(
      invoice.indexOf("processPaystackSubscription"),
    );
    expect(invoice).toContain('source: "invoice.update"');
    expect(invoice).toContain("expectedPlanCode: extractPaystackPlanCode(data)");
    expect(invoice).not.toContain("createOrReusePaystackCheckoutAttempt");
    expect(invoice).not.toContain("createPaystackSubscription(");
  });

  it("rejects a verified renewal when its provider plan disagrees with the signed event", () => {
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    const settlementStart = billingService.indexOf("async processPaystackSubscription");
    const settlementEnd = billingService.indexOf("async recordPaystackRenewalFailure", settlementStart);
    const settlement = billingService.slice(settlementStart, settlementEnd);

    expect(settlement).toContain("const expectedPlanCode = context.expectedPlanCode ?? null");
    expect(settlement).toContain("verified_and_event_plan_identity_disagree");
    expect(settlement).toContain("verified_transaction_missing_plan_identity");
    expect(settlement.indexOf("verified_and_event_plan_identity_disagree")).toBeLessThan(
      settlement.indexOf("const plans = await this.getSubscriptionPlans"),
    );
    expect(settlement).toContain("|| verifiedPlanCode !== plan.paystackPlanCode");
    expect(settlement.indexOf('requireFinancialReview("renewal_provider_plan_mismatch"')).toBeLessThan(
      settlement.indexOf("const billingBase"),
    );
  });

  it("rejects invalid signatures before queuing payment events", () => {
    const webhook = routeSource(
      'app.post("/api/billing/paystack/webhook"',
      'app.post("/api/billing/verify-subscription"',
    );
    expect(webhook.indexOf("if (!signatureIsValid)")).toBeLessThan(
      webhook.indexOf("await billingService.enqueuePaystackWebhook"),
    );
    expect(webhook).toContain("return res.status(400).json({ error: 'Invalid signature' })");
  });

  it("classifies existing provider subscriptions as identity recovery, not subscription creation", () => {
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    const alertStart = billingService.indexOf("async sendOrphanedPaymentAlert");
    const alertEnd = billingService.indexOf("startOrphanedPaymentMonitoring", alertStart);
    const alert = billingService.slice(alertStart, alertEnd);

    expect(alert).toContain("existing_provider_subscription_identity_missing");
    expect(alert).toContain("PAYMENT NEEDS IDENTITY RECONCILIATION");
    expect(alert).toContain("Do not create a checkout");
    expect(alert).toContain("extractPaystackSubscriptionCode(verification.subscription)");
  });

  it("rejects stale lifecycle events before they can cancel a newer subscription", () => {
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    expect(routes).toContain("resolveActivePaystackLifecycleUser");
    const disableSource = routeSource(
      "async function handlePaystackSubscriptionDisable",
      "async function handlePaystackSubscriptionNotRenew",
    );
    const notRenewSource = routeSource(
      "async function handlePaystackSubscriptionNotRenew",
      "async function handlePaystackPaymentFailed",
    );
    expect(disableSource).toContain("resolveActivePaystackLifecycleUser");
    expect(notRenewSource).toContain("resolveActivePaystackLifecycleUser");
    expect(disableSource).not.toContain("resolvePaystackUser");
    expect(notRenewSource).not.toContain("resolvePaystackUser");
    const cancelStart = billingService.indexOf("async cancelSubscription(");
    const cancelEnd = billingService.indexOf("async markSubscriptionNotRenewing(", cancelStart);
    const notRenewEnd = billingService.indexOf("/**", cancelEnd);
    const lifecycleMutationSource = billingService.slice(cancelStart, notRenewEnd);
    expect(lifecycleMutationSource).toContain("pg_advisory_xact_lock(${userId}, 36)");
    expect(lifecycleMutationSource).toContain("validatePaystackLifecycleIdentityInTransaction");
    expect(billingService).toContain("paystack_lifecycle_event_rejected");
  });

  it("does not let an unsolicited subscription.create establish active trust", () => {
    const billingService = readFileSync(
      new URL("./billing-service.ts", import.meta.url),
      "utf8",
    );
    const createHandler = routeSource(
      "async function handlePaystackSubscriptionCreate",
      "async function resolvePaystackUser",
    );
    expect(createHandler).toContain("recordPaystackSubscriptionIdentity(");
    expect(createHandler).not.toContain("allowNewActive");
    expect(billingService).toContain('(options.allowNewActive ? "active" : "unresolved")');
  });

  it("passes every browser session the one server-issued Paystack access_code", () => {
    // Server calls POST /transaction/initialize and returns only the access_code.
    // The client resumes it as-is — no reference, amount, plan, or channels from the browser.
    expect(paystackClient).toContain("resumeTransaction(checkout.accessCode, {");
    expect(paystackClient).not.toContain("paystackPop.checkout({");
    expect(paystackClient).not.toContain("ref: checkout.reference");
    expect(paystackClient).not.toContain("Date.now()");
    expect(paystackClient).not.toContain("randomUUID");
    // Billing-critical fields are not in the checkout response shape
    expect(paystackClient).not.toContain("checkout.amount");
    expect(paystackClient).not.toContain("checkout.planCode");
    expect(paystackClient).not.toContain("checkout.email");
    expect(paystackClient).not.toContain("checkout.channels");
  });

  it("returns a controlled temporary-unavailable result before checkout, settlement, or provider verification", () => {
    const checkout = routeSource(
      'app.post("/api/billing/paystack/checkout"',
      'app.post("/api/billing/paystack/subscription"',
    );
    const settlement = routeSource(
      'app.post("/api/billing/paystack/subscription"',
      'app.post("/api/billing/paystack/verify"',
    );
    const verification = routeSource(
      'app.post("/api/billing/paystack/verify"',
      'app.post("/api/billing/paystack/webhook"',
    );

    expect(routes).toContain('code: "billing_temporarily_unavailable"');
    expect(checkout.indexOf('requirePaystackBillingSchemaForRequest')).toBeLessThan(
      checkout.indexOf("createOrReusePaystackCheckoutAttempt"),
    );
    expect(settlement.indexOf('requirePaystackBillingSchemaForRequest')).toBeLessThan(
      settlement.indexOf("verifyPaystackTransaction(reference)"),
    );
    expect(verification.indexOf('requirePaystackBillingSchemaForRequest')).toBeLessThan(
      verification.indexOf("verifyPaystackTransaction(reference)"),
    );
  });

  it("durably defers signed provider events while the required schema is unavailable", () => {
    const webhook = routeSource(
      'app.post("/api/billing/paystack/webhook"',
      'app.post("/api/billing/verify-subscription"',
    );

    expect(webhook).toContain("enqueuePaystackWebhook");
    expect(webhook).toContain('retryAction: "replay_after_billing_schema_ready"');
    expect(webhook.indexOf("await billingService.enqueuePaystackWebhook")).toBeLessThan(
      webhook.indexOf("res.status(200)"),
    );
    expect(webhook).toContain("res.status(503)");
  });

  it("replays deferred signed events only after readiness recovers and marks them complete afterward", () => {
    const replay = routeSource(
      "async function replayDeferredPaystackWebhooks",
      "function startDeferredPaystackWebhookReplay",
    );

    expect(replay).toContain('["paystack_event_deferred_schema_unavailable", "paystack_webhook_received"]');
    expect(replay).toContain('.for("update", { skipLocked: true })');
    expect(replay.indexOf("await dispatchPaystackWebhookEvent")).toBeLessThan(
      replay.indexOf("processingError: null", replay.indexOf("await dispatchPaystackWebhookEvent")),
    );
    expect(routes).toContain("startDeferredPaystackWebhookReplay();");
  });

  it("does not let a poison deferred event starve later events", () => {
    const replay = routeSource(
      "async function replayDeferredPaystackWebhooks",
      "function scheduleDeferredPaystackWebhookReplay",
    );

    expect(routes).toContain('const deferredReplayRetryPrefix = "deferred_replay_retry"');
    expect(replay).toContain("deferredReplayRetryPrefix");
    expect(replay).toContain("deferred_replay_invalid_envelope_manual_review");
    expect(replay).toContain('if (outcome === "empty") break;');
    expect(replay).toContain("split_part");
  });

  it("captures and verifies the exact raw webhook body", () => {
    expect(index).toContain("app.use(createRequestBodyParser(DEFAULT_BODY_LIMIT, UPLOAD_BODY_LIMIT))");
    expect(bodyParser).toContain("rawBody = Buffer.from(body)");
    const source = routeSource(
      'app.post("/api/billing/paystack/webhook"',
      'app.post("/api/billing/verify-subscription"',
    );
    expect(source).toContain(".update(rawBody)");
    expect(source).toContain("crypto.timingSafeEqual");
  });

  it("uses canonical ownership for subscription-page workspace context", () => {
    const source = routeSource(
      'app.get("/api/subscription/status"',
      "// ===== RECEIPT ENDPOINTS =====",
    );
    expect(source).toContain("resolveBillingOwner(userId)");
    expect(source).toContain('billingOwner.relationship === "workspace_member"');
    expect(source).toContain('billingOwner.state === "resolved" && billingOwner.canManageBilling');
    expect(source).toContain('getPaystackCardManagementStatus(billingOwner.billingOwnerUserId)');
  });
});
