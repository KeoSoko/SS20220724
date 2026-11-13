import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const state = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock("./db", () => {
  const execute = async (query: any) => {
    const { sql, params } = new PgDialect().sqlToQuery(query);
    if (sql.includes("SELECT event_data")) {
      return { rows: state.rows.filter(r => r.event_data.scope === params[0]).slice(-1) };
    }
    if (sql.includes("INSERT INTO billing_events")) {
      const id = state.rows.length + 1;
      state.rows.push({ id, event_data: JSON.parse(String(params[1])), created_at: new Date() });
      return { rows: [{ id }] };
    }
    if (sql.includes("UPDATE billing_events")) {
      Object.assign(state.rows.find(r => r.id === params[2]).event_data, JSON.parse(String(params[0])));
    }
    return { rows: [] };
  };
  return { db: { execute, transaction: async (callback: any) => callback({ execute }) } };
});
vi.mock("./email-service", () => ({ emailService: null }));
import { deliverBillingAdmin } from "./billing-admin-alerts";

describe("persisted billing notification lifecycle", () => {
  beforeEach(() => { state.rows = []; vi.useRealTimers(); });
  it("suppresses unchanged summaries, immediately sends actionable changes and reminds after 24h", async () => {
    const send = vi.fn(async () => true);
    const alert = { scope: "overdue_summary", fingerprint: "one", subject: "fixture", body: "", reminderMs: 86400000 };
    expect(await deliverBillingAdmin(alert, undefined, send)).toBe("sent");
    expect(await deliverBillingAdmin(alert, undefined, send)).toBe("suppressed");
    expect(await deliverBillingAdmin({ ...alert, fingerprint: "changed" }, undefined, send)).toBe("sent");
    state.rows.at(-1).created_at = new Date(Date.now() - 86400001);
    expect(await deliverBillingAdmin({ ...alert, fingerprint: "changed" }, undefined, send)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("does not label a failed send as sent or automatically repeat an uncertain claim", async () => {
    const send = vi.fn(async () => false);
    const alert = { scope: "review:fixture", fingerprint: "one", subject: "fixture", body: "" };
    expect(await deliverBillingAdmin(alert, undefined, send)).toBe("delivery_unconfirmed");
    expect(state.rows[0].event_data.state).toBe("delivery_unconfirmed");
    expect(await deliverBillingAdmin(alert, undefined, send)).toBe("suppressed");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("records clearance without email and alerts on a subsequent recurrence", async () => {
    const send = vi.fn(async () => true);
    const alert = { scope: "overdue_summary", fingerprint: "cohort", subject: "fixture", body: "", reminderMs: 86400000 };
    await deliverBillingAdmin(alert, undefined, send);
    expect(await deliverBillingAdmin({ ...alert, fingerprint: "empty", silent: true }, undefined, send)).toBe("cleared");
    expect(await deliverBillingAdmin(alert, undefined, send)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(2);
  });
});
