import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const state = vi.hoisted(() => ({
  job: null as any, statements: [] as string[],
  generate: null as null | (() => Promise<string>),
  upload: null as null | (() => Promise<void>),
}));
vi.mock("./db", () => ({ db: {
  execute: vi.fn(async (query: any) => {
    const text = new PgDialect().sqlToQuery(query).sql;
    state.statements.push(text);
    if (text.includes("attempt_limit_exhausted")) {
      if (state.job?.status === "processing" && state.job.attempt_count >= 3 && state.job.expired) {
        state.job.status = "failed";
      }
      return { rows: [] };
    }
    if (text.includes("attempt_count = attempt_count + 1")) {
      if (state.job?.status === "queued" && state.job.attempt_count < 3) {
        state.job = { ...state.job, status: "processing", attempt_count: state.job.attempt_count + 1, expired: false };
        return { rows: [{ ...state.job }] };
      }
      return { rows: [] };
    }
    if (text.includes("WHERE id =") && text.includes("attempt_count =")) {
      const params = new PgDialect().sqlToQuery(query).params;
      const matches = state.job?.status === "processing" && !state.job.expired
        && state.job.attempt_count === params.at(-1) && state.job.id === params.at(-2);
      if (!matches) return { rows: [] };
      if (text.includes("status = 'completed'")) state.job.status = "completed";
      if (text.includes("error_message =")) state.job.status = params[0];
      return { rows: [{ id: state.job.id }] };
    }
    return { rows: [] };
  }),
} }));
vi.mock("./azure-storage", () => ({ azureStorage: {
  uploadExportFile: vi.fn(async () => { await state.upload?.(); }),
  deleteFile: vi.fn(async () => undefined),
} }));
vi.mock("./export-service", () => ({ exportService: {
  exportReceiptsToCSV: vi.fn(async () => state.generate ? state.generate() : "Date,Total"),
} }));
vi.mock("./growth-event-service", () => ({ recordGrowthEventBestEffort: vi.fn() }));
import { processBackgroundExportQueue } from "./background-export-service";
import { azureStorage } from "./azure-storage";

describe("abandoned export attempts", () => {
  beforeEach(() => { state.statements = []; state.generate = null; state.upload = null; vi.clearAllMocks(); });
  it("makes an interrupted exhausted third attempt explicitly terminal", async () => {
    state.job = { status: "processing", attempt_count: 3, expired: true };
    await processBackgroundExportQueue();
    expect(state.job.status).toBe("failed");
  });
  it("does not terminate an unexpired third attempt", async () => {
    state.job = { status: "processing", attempt_count: 3, expired: false };
    await processBackgroundExportQueue();
    expect(state.job.status).toBe("processing");
  });
  it("does not let a stale generator renew or upload over a reclaimed attempt", async () => {
    state.job = { id: "fixture", user_id: 1, status: "queued", attempt_count: 0, parameters: { type: "csv" } };
    state.generate = async () => {
      state.job.attempt_count = 2;
      state.job.status = "processing";
      return "old";
    };
    await processBackgroundExportQueue();
    expect(state.job).toMatchObject({ status: "processing", attempt_count: 2 });
    expect(azureStorage.uploadExportFile).not.toHaveBeenCalled();
  });
  it("keeps stale uploads attempt-specific and deletes only the stale file on failed publication", async () => {
    state.job = { id: "fixture", user_id: 1, status: "queued", attempt_count: 0, parameters: { type: "csv" } };
    state.upload = async () => { state.job.attempt_count = 2; };
    await processBackgroundExportQueue();
    expect(azureStorage.uploadExportFile).toHaveBeenCalledWith(expect.any(Buffer), "exports/1/fixture-1.csv", "text/csv");
    expect(azureStorage.deleteFile).toHaveBeenCalledWith("exports/1/fixture-1.csv");
    expect(state.job).toMatchObject({ status: "processing", attempt_count: 2 });
  });
  it("contains storage errors and leaves a retryable attempt without consuming all attempts in one pass", async () => {
    state.job = { id: "fixture", user_id: 1, status: "queued", attempt_count: 0, parameters: { type: "csv" } };
    state.upload = async () => { throw new Error("fixture storage failure"); };
    await processBackgroundExportQueue();
    expect(state.job).toMatchObject({ status: "queued", attempt_count: 1 });
    expect(azureStorage.uploadExportFile).toHaveBeenCalledTimes(1);
  });
});
