import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword, setupAuth } from "./auth";

const { accounts, activeTokens } = vi.hoisted(() => {
  process.env.JWT_SECRET ??= "test-only-auth-signing-key";
  return {
    accounts: new Map<number, { id: number; username: string; password: string }>(),
    activeTokens: new Map<string, { id: string; userId: number }>(),
  };
});

vi.mock("./db", () => ({ db: {} }));
vi.mock("./email-service.js", () => ({ EmailService: vi.fn() }));
vi.mock("./growth-event-service", () => ({ recordGrowthEventBestEffort: vi.fn() }));
vi.mock("./storage", () => ({
  storage: {
    sessionStore: new session.MemoryStore(),
    getUser: async (id: number) => accounts.get(id),
    getUserByUsername: async (username: string) =>
      [...accounts.values()].find((account) => account.username === username),
    createAuthToken: vi.fn(async (userId: number, _days: number, id: string) => {
      const token = { id, userId };
      activeTokens.set(id, token);
      return token;
    }),
    getAuthTokenByToken: async (id: string) => activeTokens.get(id),
    renewAuthToken: vi.fn(async (userId: number, id: string) => activeTokens.get(id)?.userId === userId),
    revokeAuthToken: async (id: string) => activeTokens.delete(id),
    updateUser: vi.fn().mockResolvedValue(undefined),
    enforceSessionLimit: vi.fn().mockResolvedValue(undefined),
    updateLastLogin: vi.fn().mockResolvedValue(undefined),
  },
}));

import { storage } from "./storage";

describe("retiring emergency sign-in", () => {
  let server: Server;
  let origin: string;
  const password = "Synthetic-test-password!";

  beforeAll(async () => {
    const hashedPassword = await hashPassword(password);
    accounts.set(1, { id: 1, username: "KeoSoko", password: hashedPassword });
    accounts.set(2, { id: 2, username: "another-user", password: hashedPassword });
    const app = express();
    app.use(express.json());
    setupAuth(app);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  const post = (path: string, body: object) => fetch(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  async function login(username: string) {
    const response = await post("/api/login", { username, password });
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const { token } = await response.json();
    return { cookie, token };
  }

  async function removeSessionMarker(cookie: string) {
    const sid = decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1)).slice(2).split(".")[0];
    const store = storage.sessionStore;
    const data = await new Promise<session.SessionData>((resolve, reject) => {
      store.get(sid, (error, value) => error || !value ? reject(error ?? new Error("Missing session")) : resolve(value));
    });
    delete (data as session.SessionData & { authTokenId?: string }).authTokenId;
    await new Promise<void>((resolve, reject) => {
      store.set(sid, data, (error) => error ? reject(error) : resolve());
    });
  }

  it("does not expose the retired route and still requires the real password", async () => {
    expect((await post("/api/emergency-login", {})).status).toBe(404);
    expect((await post("/api/login", { username: "KeoSoko", password: "incorrect" })).status).toBe(401);
  });

  it("clears only affected legacy cookies and preserves normal cookie and bearer sign-in", async () => {
    const affected = await login("KeoSoko");
    const other = await login("another-user");
    const whoAmI = (headers: Record<string, string>) => fetch(origin + "/api/user", { headers });

    await removeSessionMarker(other.cookie);
    expect((await whoAmI({ cookie: other.cookie })).status).toBe(200);
    expect((await whoAmI({ cookie: affected.cookie })).status).toBe(200);

    await removeSessionMarker(affected.cookie);
    expect((await whoAmI({ cookie: affected.cookie })).status).toBe(401);
    expect((await whoAmI({ cookie: affected.cookie })).status).toBe(401);
    expect((await whoAmI({ authorization: `Bearer ${affected.token}` })).status).toBe(200);

    const fresh = await login("KeoSoko");
    expect((await whoAmI({ cookie: fresh.cookie })).status).toBe(200);
  });

  it("rejects an emergency bearer without a persisted jti even with a valid cookie", async () => {
    const other = await login("another-user");
    const emergencyToken = jwt.sign({ sub: 1, username: "KeoSoko", jti: "unpersisted-emergency-session", remember: true }, process.env.JWT_SECRET!, { expiresIn: "30d" });
    for (const headers of [
      { authorization: `Bearer ${emergencyToken}` },
      { authorization: `Bearer ${emergencyToken}`, cookie: other.cookie },
    ]) {
      expect((await fetch(origin + "/api/user", { headers })).status).toBe(401);
    }
    expect((await fetch(origin + "/api/user", { headers: { cookie: other.cookie } })).status).toBe(200);
  });

  it("uses a valid bearer after clearing an affected legacy cookie", async () => {
    const affected = await login("KeoSoko");
    const other = await login("another-user");
    await removeSessionMarker(affected.cookie);
    const response = await fetch(origin + "/api/user", { headers: { cookie: affected.cookie, authorization: `Bearer ${other.token}` } });
    expect(response.status).toBe(200);
    expect((await response.json()).username).toBe("another-user");
    expect((await fetch(origin + "/api/user", { headers: { cookie: affected.cookie } })).status).toBe(401);
  });

  it("does not exchange an untracked legacy token for a fresh credential", async () => {
    const cookie = await login("another-user");
    const legacy = jwt.sign({ sub: 1, username: "KeoSoko", remember: true }, process.env.JWT_SECRET!, { expiresIn: "30d" });
    const headers = { cookie: cookie.cookie, authorization: `Bearer ${legacy}` };
    expect((await fetch(origin + "/api/user", { headers })).status).toBe(200);
    const count = activeTokens.size;
    const response = await fetch(origin + "/api/token", { method: "POST", headers });
    expect(response.status).toBe(403);
    expect(await response.json()).not.toHaveProperty("token");
    expect(activeTokens.size).toBe(count);
    expect((await fetch(origin + "/api/user", { headers })).status).toBe(200);
  });

  it("persists a refresh credential before returning it and keeps the current session usable", async () => {
    const current = await login("another-user");
    const currentJti = (jwt.decode(current.token) as jwt.JwtPayload).jti;
    const sessionCount = activeTokens.size;
    const response = await fetch(origin + "/api/token", { method: "POST", headers: { cookie: current.cookie, authorization: `Bearer ${current.token}` } });
    expect(response.status).toBe(200);
    const refreshed = await response.json();
    const decoded = jwt.decode(refreshed.token) as jwt.JwtPayload;
    expect(decoded.jti).toBe(currentJti);
    expect(activeTokens.size).toBe(sessionCount);
    expect(activeTokens.get(decoded.jti!)).toMatchObject({ userId: 2 });
    expect((await fetch(origin + "/api/user", { headers: { authorization: `Bearer ${refreshed.token}` } })).status).toBe(200);
    expect((await fetch(origin + "/api/user", { headers: { cookie: current.cookie } })).status).toBe(200);
    activeTokens.delete(decoded.jti!);
    expect((await fetch(origin + "/api/user", { headers: { authorization: `Bearer ${refreshed.token}` } })).status).toBe(401);
  });

  it("does not return a refreshed token when persistence fails", async () => {
    const current = await login("another-user");
    vi.mocked(storage.renewAuthToken!).mockRejectedValueOnce(new Error("synthetic persistence failure"));
    const response = await fetch(origin + "/api/token", { method: "POST", headers: { authorization: `Bearer ${current.token}` } });
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("token");
    expect((await fetch(origin + "/api/user", { headers: { authorization: `Bearer ${current.token}` } })).status).toBe(200);
  });

  it("refreshes a cookie-only session without creating a new device", async () => {
    const current = await login("another-user");
    const sessionCount = activeTokens.size;
    const response = await fetch(origin + "/api/token", { method: "POST", headers: { cookie: current.cookie } });
    expect(response.status).toBe(200);
    const refreshed = await response.json();
    expect((jwt.decode(refreshed.token) as jwt.JwtPayload).jti).toBe((jwt.decode(current.token) as jwt.JwtPayload).jti);
    expect(activeTokens.size).toBe(sessionCount);
    expect((await fetch(origin + "/api/user", { headers: { authorization: `Bearer ${refreshed.token}` } })).status).toBe(200);
  });

  it("refreshes a legacy bearer for the bearer user, even with a different user's cookie", async () => {
    const otherCookie = await login("KeoSoko");
    const legacy = jwt.sign({ sub: 2, username: "another-user" }, process.env.JWT_SECRET!, { expiresIn: "1d" });
    const response = await fetch(origin + "/api/token", { method: "POST", headers: { cookie: otherCookie.cookie, authorization: `Bearer ${legacy}` } });
    expect(response.status).toBe(200);
    const refreshed = await response.json();
    const decoded = jwt.decode(refreshed.token) as jwt.JwtPayload;
    expect(decoded.sub).toBe(2);
    expect(activeTokens.get(decoded.jti!)).toMatchObject({ userId: 2 });
    const bearerResponse = await fetch(origin + "/api/user", { headers: { authorization: `Bearer ${refreshed.token}` } });
    expect((await bearerResponse.json()).username).toBe("another-user");
    expect((await fetch(origin + "/api/user", { headers: { cookie: otherCookie.cookie } })).status).toBe(200);
  });

  it("rejects refresh when the session is revoked during renewal", async () => {
    const current = await login("another-user");
    vi.mocked(storage.renewAuthToken!).mockResolvedValueOnce(false);
    const response = await fetch(origin + "/api/token", { method: "POST", headers: { authorization: `Bearer ${current.token}` } });
    expect(response.status).toBe(401);
    expect(await response.json()).not.toHaveProperty("token");
  });
});
