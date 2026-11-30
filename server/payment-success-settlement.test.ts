import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  extractPaystackCustomerCode, extractPaystackPlanCode, extractPaystackRenewalEvidence,
  isPaystackInvoicePaid,
} from "./paystack-renewal";

// Synthetic transaction model: drafts become visible only after "commit".
// This tests send gating, not PostgreSQL lock implementation or crash delivery.
const state = vi.hoisted(() => ({
  data: {} as any, tail: Promise.resolve(), commits: 0, failCommit: false, failWrite: false,
  send: vi.fn(), admin: vi.fn(), getUser: vi.fn(), events: [] as any[],
}));
const plan = { id: 2, name: "premium_monthly", displayName: "Premium Monthly",
  price: 14900, currency: "ZAR", billingPeriod: "monthly", paystackPlanCode: "PLN_test" };
const reference = "ss_synthetic_success";
const customer = { id: 10, email: "owner@example.invalid", username: "Synthetic Owner" };
const payment = () => ({
  status: "success", reference, amount: 14900, currency: "ZAR",
  paid_at: "2026-11-20T08:00:00Z",
  plan: { plan_code: "PLN_test" },
  customer: { email: customer.email, customer_code: "CUS_test" },
  metadata: { plan_id: 2, plan_code: "PLN_test", user_id: 10 },
});

vi.mock("./paystack-credential", () => ({ getPaystackSecretKey: () => undefined }));
vi.mock("./vite", () => ({ log: vi.fn() }));
vi.mock("./growth-event-service", () => ({ recordGrowthEventBestEffort: vi.fn() }));
vi.mock("./email-service", () => ({
  emailService: { sendPaymentSuccessnotification: state.send, sendEmail: state.admin },
}));
vi.mock("./paystack-billing-schema", () => ({
  requirePaystackBillingSchema: vi.fn(),
  getPaystackBillingSchemaReadiness: vi.fn(async () => ({ ready: true, missing: [] })),
}));
vi.mock("./storage", () => ({
  storage: {
    getUser: state.getUser,
    getSubscriptionPlan: async () => plan,
    getSubscriptionPlans: async () => [plan],
    getUserSubscription: async () => state.data.subscription,
    createBillingEvent: async (event: any) => { state.events.push(event); },
  },
}));
vi.mock("./db", async () => {
  const { getTableName } = await import("drizzle-orm");
  function repository(data: any) {
    const select = () => {
      let table: string;
      const rows = () => ({
        paystack_checkout_attempts: data.attempt ? [data.attempt] : [],
        subscription_plans: [plan], user_subscriptions: [data.subscription],
        payment_transactions: data.ledger ? [data.ledger] : [],
        paystack_cancellation_attempts: [],
        paystack_subscription_identities: data.identity ? [data.identity] : [],
      }[table] ?? []);
      const query: any = {
        from: (value: any) => { table = getTableName(value); return query; },
        where: () => query, limit: () => query, orderBy: () => query, for: () => query,
        then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
      };
      return query;
    };
    const update = (table: any) => {
      let values: any;
      let done = false;
      const apply = () => {
        if (done) return [data.subscription];
        if (state.failWrite) throw new Error("synthetic write rollback");
        done = true;
        if (getTableName(table) === "user_subscriptions") Object.assign(data.subscription, values);
        if (getTableName(table) === "paystack_checkout_attempts" && data.attempt) Object.assign(data.attempt, values);
        return [data.subscription];
      };
      const query: any = {
        set: (value: any) => { values = value; return query; }, where: () => query,
        returning: async () => apply(),
        then: (resolve: any, reject: any) => Promise.resolve().then(apply).then(resolve, reject),
      };
      return query;
    };
    const insert = (table: any) => {
      let values: any;
      const apply = () => {
        if (state.failWrite) throw new Error("synthetic write rollback");
        if (getTableName(table) === "payment_transactions") data.ledger = { id: 501, ...values };
        if (getTableName(table) === "billing_events") data.events.push(values);
        return [];
      };
      const query: any = {
        values: (value: any) => { values = value; return query; },
        onConflictDoNothing: () => query, onConflictDoUpdate: () => query,
        returning: async () => apply(),
        then: (resolve: any, reject: any) => Promise.resolve().then(apply).then(resolve, reject),
      };
      return query;
    };
    return { select, update, insert, execute: async () => ({ rows: [] }) };
  }
  return { db: {
    select: () => repository(state.data).select(),
    transaction: async (work: any) => {
      const previous = state.tail;
      let unlock!: () => void;
      state.tail = new Promise<void>(resolve => { unlock = resolve; });
      await previous;
      // Shallow clones retain Drizzle SQL values from previous updates.
      const draft = { ...state.data, subscription: { ...state.data.subscription },
        attempt: state.data.attempt ? { ...state.data.attempt } : null, events: [...state.data.events] };
      try {
        const result = await work(repository(draft));
        if (state.failCommit) throw new Error("synthetic commit rollback");
        state.data = draft;
        state.commits++;
        return result;
      } finally { unlock(); }
    },
  } };
});

import { BillingService } from "./billing-service";

function serviceFor(data = payment()) {
  const service = new BillingService();
  vi.spyOn(service, "verifyPaystackTransaction").mockResolvedValue({ valid: true, subscription: data });
  vi.spyOn(service as any, "cancelOtherPendingCheckoutAttempts").mockResolvedValue(undefined);
  vi.spyOn(service as any, "recordPaystackSubscriptionIdentityInTransaction").mockResolvedValue(undefined);
  vi.spyOn(service, "retireVerifiedSupersededSubscription").mockResolvedValue(undefined as any);
  vi.spyOn(service, "completePendingPaystackUpgradeIdentity").mockResolvedValue(undefined as any);
  return service;
}
function renewal() {
  state.data.attempt = null;
  state.data.subscription = { ...state.data.subscription, status: "active", planId: 2,
    nextBillingDate: new Date("2026-11-20T08:00:00Z"), paystackCustomerCode: "CUS_test" };
  return { ...payment(), subscription: { subscription_code: "SUB_test" } };
}
beforeEach(() => {
  state.data = {
    subscription: { id: 9, userId: 10, status: "trial", planId: 1, totalPaid: 0 },
    attempt: { id: 1, billingOwnerUserId: 10, requestedByUserId: 10, planId: 2,
      amount: 14900, currency: "ZAR", paystackPlanCode: "PLN_test", customerEmail: customer.email,
      paystackReference: reference, status: "pending" },
    identity: { userId: 10, subscriptionCode: "SUB_test", customerCode: "CUS_test",
      planCode: "PLN_test", status: "active" }, ledger: null, events: [],
  };
  state.tail = Promise.resolve(); state.commits = 0; state.failCommit = false; state.failWrite = false;
  state.events = [];
  state.getUser.mockReset().mockResolvedValue(customer);
  state.admin.mockReset().mockResolvedValue(true);
  state.send.mockReset().mockImplementation(async () => {
    expect(state.commits).toBeGreaterThan(0);
    expect(state.data.ledger.platformTransactionId).toBe(reference);
    return true;
  });
});

describe("committed verified payment success email gating", () => {
  it.each(["checkout", "renewal"])("sends one %s receipt using committed verified details", async kind => {
    const data = kind === "renewal" ? { ...renewal(), amount: 4900 } : payment();
    const service = serviceFor(data);
    await expect(service.processPaystackSubscription(10, reference)).resolves.toMatchObject({ status: "active" });
    expect(state.send).toHaveBeenCalledExactlyOnceWith({
      email: customer.email, customerName: customer.username, planName: plan.displayName,
      amountMinor: data.amount, currency: data.currency, reference, paidAt: new Date(data.paid_at),
    });
    await service.processPaystackSubscription(10, reference);
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.data.events.filter((e: any) => e.eventType === "subscription_activated")).toHaveLength(1);
  });

  it("lets two service instances race while only the committed winner sends", async () => {
    const data = renewal();
    await Promise.all([serviceFor(data).processPaystackSubscription(10, reference),
      serviceFor(data).processPaystackSubscription(10, reference)]);
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.data.events.filter((e: any) => e.eventType === "subscription_activated")).toHaveLength(1);
  });

  it.each(["write", "commit"])("does not send after a %s rollback", async failure => {
    state.failWrite = failure === "write"; state.failCommit = failure === "commit";
    await expect(serviceFor().processPaystackSubscription(10, reference)).rejects.toThrow("rollback");
    expect(state.send).not.toHaveBeenCalled();
    expect(state.data.ledger).toBeNull();
    expect(state.data.subscription.status).toBe("trial");
  });

  it.each(["verification", "ownership", "financial_review"])("does not send for %s rejection", async reason => {
    const data = reason === "financial_review" ? renewal() : payment();
    if (reason === "ownership") data.customer.email = "not-owner@example.invalid";
    if (reason === "financial_review") state.data.identity.subscriptionCode = "SUB_stale";
    const service = serviceFor(data);
    if (reason === "verification") vi.mocked(service.verifyPaystackTransaction).mockResolvedValue({ valid: false });
    await expect(service.processPaystackSubscription(10, reference)).rejects.toThrow();
    expect(state.send).not.toHaveBeenCalled();
    expect(state.data.ledger).toBeNull();
  });

  it.each(["false", "throw", "recipient_lookup"])("preserves payment/access when notification fails: %s", async failure => {
    if (failure === "false") state.send.mockResolvedValue(false);
    if (failure === "throw") state.send.mockRejectedValue(new Error("synthetic mail failure"));
    if (failure === "recipient_lookup") state.getUser.mockImplementation(async () => {
      if (state.data.ledger) throw new Error("synthetic lookup failure");
      return customer;
    });
    const service = serviceFor();
    await expect(service.processPaystackSubscription(10, reference)).resolves.toMatchObject({ status: "active" });
    expect(state.data.ledger).toMatchObject({ platformTransactionId: reference, status: "completed" });
    expect(state.events.some(e => e.eventType === "subscription_failed")).toBe(false);
    expect(state.admin).not.toHaveBeenCalled();
    state.getUser.mockResolvedValue(customer);
    await expect(service.processPaystackSubscription(10, reference)).resolves.toMatchObject({ status: "active" });
    expect(state.send).toHaveBeenCalledTimes(failure === "recipient_lookup" ? 0 : 1);
  });

  it.each(["recipient", "date"])("skips incomplete email details without failing the payment: %s", async missing => {
    const data = payment();
    if (missing === "date") delete (data as any).paid_at;
    if (missing === "recipient") state.getUser.mockImplementation(async () => state.data.ledger ? null : customer);
    await expect(serviceFor(data).processPaystackSubscription(10, reference)).resolves.toMatchObject({ status: "active" });
    expect(state.data.ledger).not.toBeNull();
    expect(state.send).not.toHaveBeenCalled();
    expect(state.admin).not.toHaveBeenCalled();
  });
});

// Execute actual route/handler bodies with the real BillingService, replacing
// infrastructure only. No source-string assertions stand in for route behavior.
const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
const parsedRoutes = ts.createSourceFile("routes.ts", routes, ts.ScriptTarget.Latest, true);
function handler(source: string, dependencies: Record<string, unknown>) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  return new AsyncFunction(...Object.keys(dependencies),
    ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  ).bind(null, ...Object.values(dependencies));
}
function namedBody(name: string) {
  const declaration = parsedRoutes.statements.find(node =>
    ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration || !ts.isFunctionDeclaration(declaration) || !declaration.body) {
    throw new Error(`Actual handler ${name} not found`);
  }
  return declaration.body.getText(parsedRoutes).slice(1, -1);
}
function routeBody(marker: string) {
  const start = routes.indexOf(marker);
  const source = routes.slice(start, routes.indexOf("\n  });", start));
  return source.slice(source.indexOf("=> {") + 4);
}
function routeHarness(service: BillingService) {
  vi.spyOn(service, "getPaystackRenewalStatus").mockResolvedValue({ state: "subscription_active" } as any);
  const dependencies = {
    billingService: service, storage: { getUser: state.getUser }, log: vi.fn(),
    isCatchupReference: () => false, extractPaystackRenewalEvidence,
    extractPaystackCustomerCode, extractPaystackPlanCode, isPaystackInvoicePaid,
    resolvePaystackRenewalIdentity: async () => ({ outcome: "resolved", userId: 10, recovered: false }),
    resolvePaystackUser: async () => ({ user: customer, usedLegacyFallback: false }),
    requirePaystackBillingSchemaForRequest: async () => true,
    getUserId: (req: any) => req.user.id,
    isAuthenticated: (req: any) => !!req.user,
    resolveBillingOwner: async () => ({ state: "resolved", canManageBilling: true, billingOwnerUserId: 10 }),
    isDefinitivePaystackNonPaymentStatus: () => false,
  };
  vi.spyOn(service, "recordBillingEvent").mockResolvedValue(undefined as any);
  return {
    runNamed: (name: string, data: any) => handler(
      `const data = payload; ${namedBody(name)}`, { ...dependencies, payload: data })(),
    verify: async () => {
      const response: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; },
        json: vi.fn() };
      await handler(`const req = request, res = response; ${routeBody('app.post("/api/billing/paystack/subscription"')}`,
        { ...dependencies, request: { user: { id: 10 }, body: { reference } }, response })();
      return response;
    },
    verifyOnly: async () => {
      const response: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; },
        json: vi.fn(), sendStatus: vi.fn() };
      await handler(`const req = request, res = response; ${routeBody('app.post("/api/billing/paystack/verify"')}`,
        { ...dependencies, request: { user: { id: 10 }, body: { reference } }, response })();
      return response;
    },
  };
}

describe("actual payment routes share post-commit notification gating", () => {
  it("does not send for raw provider verification without committed settlement", async () => {
    const response = await routeHarness(serviceFor()).verifyOnly();
    expect(response.statusCode).toBe(200);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ valid: true }));
    expect(state.send).not.toHaveBeenCalled();
    expect(state.data.ledger).toBeNull();
  });

  it.each(["verify_first", "webhook_first"])("checkout verification/webhook overlap: %s", async order => {
    const service = serviceFor();
    const routes = routeHarness(service);
    const charge = () => routes.runNamed("handlePaystackChargeSuccess", payment());
    const results = order === "verify_first"
      ? await Promise.all([routes.verify(), charge()])
      : await Promise.all([charge(), routes.verify()]);
    const response = results.find(r => r?.json);
    expect(response.statusCode).toBe(200);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ verified: true }));
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it.each(["charge_first", "invoice_first"])("charge.success and paid invoice fallback share a reference: %s", async order => {
    const data = renewal();
    const service = serviceFor(data);
    const routes = routeHarness(service);
    const process = vi.spyOn(service, "processPaystackSubscription");
    const invoice = {
      ...data, paid: true, invoice_code: "INV_synthetic", transaction: { reference, status: "success" },
    };
    if (order === "charge_first") {
      await routes.runNamed("handlePaystackChargeSuccess", data);
      await routes.runNamed("handlePaystackInvoiceUpdate", invoice);
    } else {
      await routes.runNamed("handlePaystackInvoiceUpdate", invoice);
      await routes.runNamed("handlePaystackChargeSuccess", data);
    }
    expect(process).toHaveBeenCalledTimes(2);
    expect(process).toHaveBeenCalledWith(10, reference, expect.objectContaining({ source: "invoice.update" }));
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("verification response stays successful when only email delivery fails", async () => {
    state.send.mockRejectedValue(new Error("synthetic email outage"));
    const response = await routeHarness(serviceFor()).verify();
    expect(response.statusCode).toBe(200);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ verified: true, activated: true }));
    expect(state.admin).not.toHaveBeenCalled();
  });
});
