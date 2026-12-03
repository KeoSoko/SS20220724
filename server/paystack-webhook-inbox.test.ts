import { createHmac, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as any, getUser: vi.fn() }));
vi.mock("./db", () => ({
  db: new Proxy({}, {
    get(_, key) {
      return state.db[key].bind(state.db);
    },
  }),
  pool: {},
}));
vi.mock("./auth", () => ({ setupAuth: vi.fn(), comparePasswords: vi.fn() }));
vi.mock("./admin-routes", () => ({ registerAdminRoutes: vi.fn() }));
vi.mock("./vite", () => ({ log: vi.fn(), setupVite: vi.fn(), serveStatic: vi.fn() }));
vi.mock("./storage", () => ({ storage: { getUser: state.getUser } }));
vi.mock("./azure-storage", () => ({ azureStorage: {} }));
vi.mock("./azure-form-recognizer", () => ({ azureFormRecognizer: {} }));
vi.mock("./ai-categorization", () => ({ aiCategorizationService: {} }));
vi.mock("./smart-search-service", () => ({ smartSearchService: {} }));
vi.mock("./tax-ai-assistant", () => ({ taxAIAssistant: {} }));
vi.mock("./ai-email-assistant", () => ({ aiEmailAssistant: {} }));
vi.mock("./email-service", () => ({ emailService: null }));

import { billingService } from "./billing-service";
import { registerRoutes, replayDeferredPaystackWebhooks } from "./routes";

const secret = "sk_test_synthetic_signature_key";
const payload = {
  event: "invoice.create",
  data: { invoice_code: "INV_fixture", reference: "fixture-reference", metadata: { user_id: 7 }, email_token: "sensitive" },
};
function request(validSignature = true) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return {
    body: payload, rawBody,
    headers: { "x-paystack-signature": createHmac("sha512", validSignature ? secret : "wrong").update(rawBody).digest("hex") },
  } as unknown as Request;
}
function response() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
}

let handle: (req: Request, res: Response) => Promise<void>;

beforeAll(async () => {
  let route: typeof handle | undefined;
  const app: any = new Proxy(() => undefined, {
    get(_, name) {
      if (name === "locals") return {};
      return (path: string, handler: typeof handle) => {
        if (name === "post" && path === "/api/billing/paystack/webhook") route = handler;
        return app;
      };
    },
  });
  await registerRoutes(app);
  if (!route) throw new Error("Paystack webhook route was not registered");
  handle = route;
});
beforeEach(() => {
  vi.stubEnv("PAYSTACK_SECRET_KEY", secret);
  state.getUser.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Paystack webhook acknowledgement", () => {
  it("awaits durable storage before returning 200 and keeps the schema fallback", async () => {
    vi.spyOn(billingService, "getPaystackBillingSchemaReadiness")
      .mockResolvedValue({ ready: false, missing: ["schema"], checkedAt: new Date() });
    let release!: () => void;
    const commit = new Promise<void>(resolve => { release = resolve; });
    const enqueue = vi.spyOn(billingService, "enqueuePaystackWebhook").mockReturnValue(commit);
    const res = response();
    const pending = handle(request(), res);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      event: payload.event,
      data: expect.not.objectContaining({ email_token: expect.any(String) }),
      retryAction: "replay_after_billing_schema_ready",
    }), true));
    expect(res.status).not.toHaveBeenCalled();
    release();
    await pending;
    expect(res.status).toHaveBeenCalledExactlyOnceWith(200);
    expect(res.json).toHaveBeenCalledExactlyOnceWith({ status: "deferred" });
  });

  it("returns a retryable failure when a valid delivery cannot be saved", async () => {
    vi.spyOn(billingService, "getPaystackBillingSchemaReadiness")
      .mockResolvedValue({ ready: true, missing: [], checkedAt: new Date() });
    vi.spyOn(billingService, "enqueuePaystackWebhook").mockRejectedValue(new Error("db down"));
    const res = response();
    await handle(request(), res);
    expect(res.status).toHaveBeenCalledExactlyOnceWith(503);
  });

  it("rejects an invalid signature before storing anything", async () => {
    const enqueue = vi.spyOn(billingService, "enqueuePaystackWebhook");
    const res = response();
    await handle(request(false), res);
    expect(res.status).toHaveBeenCalledExactlyOnceWith(400);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

it.skipIf(!process.env.PAYSTACK_INBOX_TEST_DATABASE_URL)(
  "deduplicates concurrent deliveries in PostgreSQL and replays after a handler failure",
  async () => {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const schema = "paystack_inbox_" + randomUUID().replaceAll("-", "");
    const connectionString = process.env.PAYSTACK_INBOX_TEST_DATABASE_URL;
    const admin = new Pool({ connectionString });
    const worker = new Pool({ connectionString, options: `-c search_path=${schema}` });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await worker.query(`CREATE TABLE billing_events (
        id serial PRIMARY KEY, user_id integer, event_type text NOT NULL, event_data jsonb,
        processed boolean DEFAULT false, processing_error text, created_at timestamp NOT NULL DEFAULT now()
      )`);
      state.db = drizzle(worker);
      const readiness = vi.spyOn(billingService, "getPaystackBillingSchemaReadiness");
      const ready = { ready: true, missing: [], checkedAt: new Date() };
      readiness.mockResolvedValue({ ...ready, ready: false })
        .mockResolvedValueOnce(ready).mockResolvedValueOnce(ready);
      const replies = [response(), response()];
      await Promise.all(replies.map(res => handle(request(), res)));
      for (const res of replies) expect(res.status).toHaveBeenCalledExactlyOnceWith(200);

      const { rows } = await worker.query("SELECT * FROM billing_events");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ event_type: "paystack_webhook_received", processed: false });
      expect(rows[0].event_data.data).not.toHaveProperty("email_token");
      expect(state.getUser).not.toHaveBeenCalled();

      readiness.mockResolvedValue(ready);
      state.getUser.mockRejectedValueOnce(new Error("transient lookup failure"))
        .mockResolvedValue({ id: 7 });
      await replayDeferredPaystackWebhooks();
      const afterFailure = await worker.query("SELECT * FROM billing_events");
      expect(afterFailure.rows[0]).toMatchObject({ processed: false, processing_error: expect.stringMatching(/^deferred_replay_retry:1:/) });
      await replayDeferredPaystackWebhooks();
      expect(state.getUser).toHaveBeenCalledTimes(1);
      await worker.query("UPDATE billing_events SET processing_error = 'deferred_replay_retry:1:0'");
      await replayDeferredPaystackWebhooks();

      const afterSuccess = await worker.query("SELECT * FROM billing_events ORDER BY id");
      expect(afterSuccess.rows[0]).toMatchObject({ processed: true, processing_error: null });
      expect(afterSuccess.rows[0].event_data).not.toHaveProperty("data");
      expect(afterSuccess.rows[0].event_data).toHaveProperty("deliveryFingerprint");
      expect(afterSuccess.rows.filter(row => row.event_type === "paystack_invoice_created")).toHaveLength(1);
    } finally {
      state.db = null;
      await worker.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
