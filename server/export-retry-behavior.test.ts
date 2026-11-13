import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const state = vi.hoisted(() => ({ jobs: [] as any[] }));
const find = (query: any) => {
  const p = new PgDialect().sqlToQuery(query).params;
  return state.jobs.filter(j => j.userId === p[0] && j.id === p[1]);
};
vi.mock("./db", () => {
  const transaction = {
    select: () => ({ from: () => ({ where: (query: any) => {
      const rows = find(query);
      return { for: async () => rows, then: (resolve: any) => Promise.resolve(rows).then(resolve) };
    } }) }),
    insert: () => ({ values: (value: any) => ({ returning: async () => {
      const job = { ...value, status: "queued", attemptCount: 0 };
      state.jobs.push(job); return [job];
    } }) }),
    update: () => ({ set: (value: any) => ({ where: async (query: any) => {
      const [id] = new PgDialect().sqlToQuery(query).params;
      Object.assign(state.jobs.find(j => j.id === id), value);
    } }) }),
  };
  return { db: { execute: vi.fn(async () => ({ rows: [] })), transaction: async (callback: any) => callback(transaction) } };
});
vi.mock("./azure-storage", () => ({ azureStorage: {} }));
vi.mock("./export-service", () => ({ exportService: {} }));
vi.mock("./growth-event-service", () => ({ recordGrowthEventBestEffort: vi.fn() }));
import { retryBackgroundExportJob, ExportRetryConflictError, validateBackgroundExportRequest } from "./background-export-service";

describe("explicit export retry authorization and identity", () => {
  beforeEach(() => {
    state.jobs = [{ id: "original", userId: 1, type: "csv", status: "failed",
      parameters: { type: "csv", category: "other", startDate: "2026-11-01" }, attemptCount: 3 }];
  });
  it("creates a separate job preserving original attempt fences and filters", async () => {
    const next = await retryBackgroundExportJob(1, "original");
    expect(next).toMatchObject({ status: "queued", parameters: state.jobs[0].parameters });
    expect(next!.id).not.toBe("original");
    expect(state.jobs[0]).toMatchObject({ status: "failed", attemptCount: 3 });
    expect(state.jobs[0].resultSummary.retryJobId).toBe(next!.id);
  });
  it("reuses the same retry after a duplicate click instead of creating another job", async () => {
    const first = await retryBackgroundExportJob(1, "original");
    const second = await retryBackgroundExportJob(1, "original");
    expect(second!.id).toBe(first!.id);
    expect(state.jobs).toHaveLength(2);
  });
  it("does not expose or retry another user's job", async () => {
    expect(await retryBackgroundExportJob(2, "original")).toBeNull();
    expect(state.jobs).toHaveLength(1);
  });
  it.each(["queued", "processing", "completed"])("refuses a %s job", async status => {
    state.jobs[0].status = status;
    await expect(retryBackgroundExportJob(1, "original")).rejects.toBeInstanceOf(ExportRetryConflictError);
    expect(state.jobs).toHaveLength(1);
  });
  it("rejects user/workspace scope injection instead of exporting another account", () => {
    expect(() => validateBackgroundExportRequest({ type: "csv", userId: 2 })).toThrow();
    expect(() => validateBackgroundExportRequest({ type: "csv", workspaceId: 2 })).toThrow();
  });
});
