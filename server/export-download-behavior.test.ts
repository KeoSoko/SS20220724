import express from "express";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exportRequestDiagnostics, exportFailureEvidence } from "./export-request-diagnostics";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const source = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
const start = source.indexOf('app.get("/api/export/jobs/:jobId/download"');
const end = source.indexOf('app.get("/api/export/csv"', start);
const handler = source.slice(start, end);
const bodyStart = handler.indexOf("=> {") + 4;
const body = ts.transpileModule(handler.slice(bodyStart, handler.lastIndexOf("});")), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const jobs = new Map<string, any>([
  ["own", { id: "own", userId: 1, status: "completed", blobName: "safe", fileName: "fixture.csv", contentType: "text/csv" }],
  ["other", { id: "other", userId: 2, status: "completed", blobName: "safe", fileName: "fixture.csv" }],
  ["expired", { id: "expired", userId: 1, status: "completed", blobName: "safe", fileName: "fixture.csv", expiresAt: new Date("2000-01-01Z") }],
  ["waiting", { id: "waiting", userId: 1, status: "processing" }],
]);
const verificationSource = source.slice(source.indexOf("const requireVerifiedEmail ="),
  source.indexOf("const requireWorkspaceRole ="));
const verifiedEmail = new Function("isAuthenticated", "getUser", "log",
  ts.transpileModule(verificationSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  + "\nreturn requireVerifiedEmail;")((req: any) => !!req.user, (req: any) => req.user, () => {});

describe("authenticated export downloads with isolated safe fixtures", () => {
  let base: string;
  const server = createServer();
  const download = vi.fn(async () => ({
    stream: Readable.from(["Date,Total\n2026-11-01,1.25"]), contentType: "text/csv",
  }));
  const logFailure = vi.fn();
  beforeAll(async () => {
    const app = express();
    // Safe fixture identity, never a production cookie/token.
    app.use((req, _res, next) => {
      const auth = req.headers.authorization;
      if (auth?.startsWith("Bearer fixture")) (req as any).user = {
        id: 1, isEmailVerified: auth !== "Bearer fixture-unverified", username: "fixture",
      };
      next();
    });
    const listStart = source.indexOf('app.get("/api/export/jobs",');
    const listEnd = source.indexOf('app.post("/api/export/jobs/:jobId/retry"', listStart);
    const list = source.slice(listStart, listEnd);
    const listBody = ts.transpileModule(list.slice(list.indexOf("=> {") + 4, list.lastIndexOf("});")), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    app.get("/api/export/jobs", verifiedEmail, (req, res) =>
      new AsyncFunction("req", "res", "getUserId", "listBackgroundExportJobs", "log", listBody)(
        req, res, () => 1, async (id: number) => [...jobs.values()].filter(j => j.userId === id), () => {},
      ));
    app.get("/api/export/jobs/:jobId/download", exportRequestDiagnostics, verifiedEmail,
      (req, res) => new AsyncFunction("req", "res", "getUserId", "getBackgroundExportJob",
      "azureStorage", "logExportDownloadFailure", body)(
      req, res, () => 1, async (userId: number, id: string) => {
        const job = jobs.get(id); return job?.userId === userId ? job : null;
      }, { downloadExportFile: download }, logFailure,
    ));
    server.on("request", app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
  const request = (id: string, auth = true) => fetch(`${base}/api/export/jobs/${id}/download`, {
    headers: auth ? { Authorization: "Bearer fixture" } : {},
  });
  it("requires authentication and correlates rejected requests too", async () => {
    const response = await request("own", false);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-request-id")).toBeTruthy();
  });
  it("enforces the deployed email-verification gate", async () => {
    const response = await fetch(`${base}/api/export/jobs/own/download`, {
      headers: { Authorization: "Bearer fixture-unverified" },
    });
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("email_verification_required");
  });
  it("lists only the authenticated user's jobs", async () => {
    expect((await fetch(`${base}/api/export/jobs`)).status).toBe(401);
    const response = await fetch(`${base}/api/export/jobs`, { headers: { Authorization: "Bearer fixture" } });
    const data = await response.json();
    expect(data.jobs.map((j: any) => j.id)).not.toContain("other");
    expect(data.jobs.map((j: any) => j.id)).toContain("own");
  });
  it.each(["owner", "editor", "viewer"])("keeps %s exports personal, not a cross-member/team export", async role => {
    const response = await fetch(`${base}/api/export/jobs/other/download`, {
      headers: { Authorization: `Bearer fixture-${role}` },
    });
    expect(response.status).toBe(404);
  });
  it("streams the actual file with attachment headers", async () => {
    const response = await request("own");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("fixture.csv");
    expect(await response.text()).toContain("1.25");
  });
  it.each([["other", 404], ["expired", 410], ["waiting", 409]])("handles %s without accessing storage", async (id, status) => {
    const previousCalls = download.mock.calls.length;
    expect((await request(String(id))).status).toBe(status);
    expect(download.mock.calls).toHaveLength(previousCalls);
  });
  it("captures redacted correlated storage exceptions and returns explicit failure", async () => {
    download.mockRejectedValueOnce({ statusCode: 403, code: "AuthorizationFailure",
      message: "secret https://fixture.invalid?sig=do-not-log", stack: "secret\n at downloadBlob (/private/path.ts:12:1)" });
    const response = await request("own");
    expect(response.status).toBe(500);
    expect(logFailure).toHaveBeenCalledWith(expect.anything(), "storage_download", expect.anything());
    const evidence = exportFailureEvidence(logFailure.mock.calls.at(-1)![2]);
    expect(evidence).toMatchObject({ azureStatus: 403, code: "AuthorizationFailure", frames: ["downloadBlob"] });
    expect(JSON.stringify(evidence)).not.toMatch(/do-not-log|private\/path|https/);
  });
});
