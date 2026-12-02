import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ pool: { query: vi.fn() } }));

import { attachAttributionVisitor, isAttributionVisitorId, recordAttributionVisit, sanitizeAttributionTouch, shouldIgnoreAttributionRequest } from "./attribution";
import { pool } from "./db";

describe("attribution input boundary", () => {
  it("persists only the exact allowlist and strips URL components", () => {
    expect(sanitizeAttributionTouch({
      utm_source: " newsletter ",
      referrerHost: "https://Example.COM/private?token=nope",
      landingPath: "/pricing?coupon=nope#section",
      unexpected: "must not be stored",
    })).toEqual({
      utm_source: "newsletter",
      referrerHost: "example.com",
      landingPath: "/pricing",
      channel: "attributed",
    });
  });

  it("classifies direct and unknown consistently and validates UUIDs", () => {
    expect(sanitizeAttributionTouch({})).toEqual({ channel: "direct" });
    expect(sanitizeAttributionTouch({ referrerHost: "partner.example" }).channel).toBe("unknown");
    expect(isAttributionVisitorId("8b9c0d1e-1234-4abc-8def-123456789abc")).toBe(true);
    expect(isAttributionVisitorId("not-a-uuid")).toBe(false);
  });

  it("reliably excludes authenticated admins and known crawlers", () => {
    expect(shouldIgnoreAttributionRequest({ user: { isAdmin: true } as any, headers: {} })).toBe(true);
    expect(shouldIgnoreAttributionRequest({ user: undefined, headers: { "user-agent": "Googlebot/2.1" } })).toBe(true);
    expect(shouldIgnoreAttributionRequest({ user: undefined, headers: { "user-agent": "Mozilla/5.0" } })).toBe(false);
  });

  it("only permits latest-touch mutation for a new qualifying session", async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({ rowCount: 1 } as any);
    await recordAttributionVisit("8b9c0d1e-1234-4abc-8def-123456789abc", { channel: "direct" });
    expect(vi.mocked(pool.query).mock.calls[0][0]).toContain("$4 AND attribution_visitors.latest_seen_at");
    expect(vi.mocked(pool.query).mock.calls[0][0]).toContain("$3::timestamptz - INTERVAL '30 minutes'");
    expect(vi.mocked(pool.query).mock.calls[0][0]).not.toContain("$3 - INTERVAL");
    expect(vi.mocked(pool.query).mock.calls[0][1]?.[3]).toBe(false);
    vi.mocked(pool.query).mockClear();
    vi.mocked(pool.query).mockResolvedValueOnce({ rowCount: 1 } as any);
    await recordAttributionVisit("8b9c0d1e-1234-4abc-8def-123456789abc", { channel: "attributed", utm_source: "x" });
    expect(vi.mocked(pool.query).mock.calls[0][1]?.[3]).toBe(true);
  });

  it("uses an expiry-guarded, idempotent attachment update", async () => {
    vi.mocked(pool.query).mockClear();
    vi.mocked(pool.query).mockResolvedValueOnce({ rowCount: 0 } as any);
    expect(await attachAttributionVisitor("8b9c0d1e-1234-4abc-8def-123456789abc", 7)).toBe(false);
    const sql = String(vi.mocked(pool.query).mock.calls[0][0]);
    expect(sql).toContain("user_id IS NULL");
    expect(sql).toContain("INTERVAL '90 days'");
    expect(sql).toContain("first_seen_at >= $3::timestamptz - INTERVAL '90 days'");
    expect(sql).not.toContain("$3 - INTERVAL");
  });
});
it.skipIf(!process.env.ATTRIBUTION_TEST_DATABASE_URL)("executes session and attachment boundaries in PostgreSQL", async () => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.ATTRIBUTION_TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(`CREATE TEMP TABLE attribution_visitors (
      visitor_id uuid PRIMARY KEY, first_touch jsonb, latest_touch jsonb, first_seen_at timestamptz,
      latest_seen_at timestamptz, session_started_at timestamptz, user_id integer)`);
    vi.mocked(pool.query).mockImplementation(client.query.bind(client));
    const visitor = "8b9c0d1e-1234-4abc-8def-123456789abc";
    const touch = { channel: "attributed" as const };
    const start = Date.UTC(2026, 0, 1);
    await recordAttributionVisit(visitor, touch, new Date(start));
    for (const elapsed of [1799999, 1800000]) {
      await recordAttributionVisit(visitor, { ...touch, utm_source: "second" }, new Date(start + elapsed));
      const { rows: [row] } = await client.query("SELECT * FROM attribution_visitors");
      expect(row.session_started_at.getTime()).toBe(elapsed < 1800000 ? start : start + elapsed);
      expect(row.latest_touch.utm_source).toBe(elapsed < 1800000 ? undefined : "second");
    }
    const expires = start + 90 * 86400000;
    expect(await attachAttributionVisitor(visitor, 7, new Date(expires + 1))).toBe(false);
    expect(await attachAttributionVisitor(visitor, 7, new Date(expires))).toBe(true);
  } finally {
    vi.mocked(pool.query).mockReset();
    await client.end();
  }
});
