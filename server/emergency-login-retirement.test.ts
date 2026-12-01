import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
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
    createAuthToken: async (userId: number, _days: number, id: string) => {
      const token = { id, userId };
      activeTokens.set(id, token);
      return token;
    },
    getAuthTokenByToken: async (id: string) => activeTokens.get(id),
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
});
