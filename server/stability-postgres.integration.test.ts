import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const state = vi.hoisted(() => ({
  pool: null as any, generate: null as any, upload: null as any,
  directory: "", workers: [] as any[],
}));
vi.mock("./db", async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (url.hostname !== "127.0.0.1" || url.port !== "55439" || url.pathname !== "/stability_disposable"
    || process.env.STABILITY_DISPOSABLE_TEST_DB !== "yes") throw new Error("Disposable database guard rejected target");
  const { Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const schema = await import("@shared/schema");
  state.pool ??= new Pool({ connectionString: url.toString(), max: 12 });
  return { pool: state.pool, db: drizzle(state.pool, { schema }) };
});
vi.mock("./growth-event-service", () => ({ recordGrowthEventBestEffort: vi.fn() }));
vi.mock("./export-service", () => ({ exportService: {
  exportReceiptsToCSV: async (userId: number) => state.generate ? state.generate(userId) : "Date,Total\nfixture,1.25",
} }));
vi.mock("./email-service", () => ({ emailService: null }));
vi.mock("./azure-storage", () => ({ azureStorage: {
  uploadExportFile: async (bytes: Buffer, name: string) => {
    await state.upload?.(name);
    const file = path.join(state.directory, name);
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes);
  },
  deleteFile: async (name: string) => { await rm(path.join(state.directory, name), { force: true }); },
} }));
const suite = process.env.STABILITY_DISPOSABLE_TEST_DB === "yes" ? describe : describe.skip;
const barrier = () => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
};
const until = async (condition: () => Promise<boolean>) => {
  for (let i = 0; i < 150; i++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Fixture condition timed out");
};
suite("real PostgreSQL disposable concurrency gates", () => {
  let first: any, second: any;
  const query = (sql: string, parameters: any[] = []) => state.pool.query(sql, parameters);
  const job = async (values: { status?: string; attempt?: number; expired?: boolean } = {}) => {
    const id = randomUUID();
    await query(`INSERT INTO export_jobs(id,user_id,type,parameters,status,attempt_count,lease_expires_at)
      VALUES($1,800001,'csv','{"type":"csv"}',$2,$3,$4)`, [
      id, values.status ?? "queued", values.attempt ?? 0,
      values.expired ? new Date(Date.now() - 60000) : values.status === "processing" ? new Date(Date.now() + 60000) : null,
    ]);
    return id;
  };
  const row = async (id: string) => (await query("SELECT * FROM export_jobs WHERE id=$1", [id])).rows[0];
  beforeAll(async () => {
    state.directory = path.resolve("generated-artifacts/postgres-files");
    first = await import("./background-export-service");
    vi.resetModules();
    second = await import("./background-export-service");
    const identity = (await query("SELECT current_database() AS database, inet_server_addr()::text AS host")).rows[0];
    expect(identity).toEqual({ database: "stability_disposable", host: "127.0.0.1/32" });
    await query("INSERT INTO workspaces(id,name,owner_id) VALUES(800001,'Disposable validation',800001) ON CONFLICT DO NOTHING");
    await query(`INSERT INTO users(id,username,password,email,workspace_id,is_email_verified)
      VALUES(800001,'disposable-concurrency','not-a-login-hash','concurrency@example.invalid',800001,true)
      ON CONFLICT DO NOTHING`);
    // Reproduce simultaneous first-start index creation, not just warm claims.
    // Both indexes belong exclusively to this guarded disposable database.
    await query("DROP INDEX IF EXISTS export_jobs_queue_idx");
    await query("DROP INDEX IF EXISTS export_jobs_user_created_idx");
  });
  beforeEach(async () => {
    state.generate = null; state.upload = null;
    await query("TRUNCATE export_jobs");
  });
  afterAll(async () => { await state.pool?.end(); });
  it("claims different jobs concurrently without duplicate attempts", async () => {
    const ids = [await job(), await job()];
    const hold = barrier();
    let started = 0;
    state.generate = async () => { started++; await hold.promise; return "fixture"; };
    const runs = [first.processBackgroundExportQueue(), second.processBackgroundExportQueue()];
    await until(async () => started === 2);
    const rows = await Promise.all(ids.map(row));
    expect(rows.every(r => r.status === "processing" && r.attempt_count === 1)).toBe(true);
    hold.release(); await Promise.all(runs);
    expect((await Promise.all(ids.map(row))).every(r => r.status === "completed")).toBe(true);
  });
  it("terminalizes an interrupted exhausted third attempt but preserves a live third attempt", async () => {
    const expired = await job({ status: "processing", attempt: 3, expired: true });
    const live = await job({ status: "processing", attempt: 3 });
    await first.processBackgroundExportQueue();
    expect(await row(expired)).toMatchObject({ status: "failed", error_message: "attempt_limit_exhausted", attempt_count: 3 });
    expect(await row(live)).toMatchObject({ status: "processing", attempt_count: 3 });
  });
  it("prevents a stale generator from renewing or publishing a reclaimed attempt", async () => {
    const id = await job(); const hold = barrier(); let started = false; let calls = 0;
    state.generate = async () => { if (++calls === 1) { started = true; await hold.promise; } return `attempt-${calls}`; };
    const old = first.processBackgroundExportQueue();
    await until(async () => started);
    await query("UPDATE export_jobs SET lease_expires_at=now()-interval '1 minute' WHERE id=$1", [id]);
    await second.processBackgroundExportQueue();
    const newer = await row(id);
    expect(newer).toMatchObject({ status: "completed", attempt_count: 2 });
    hold.release(); await old;
    expect(await row(id)).toMatchObject({ status: "completed", attempt_count: 2, blob_name: newer.blob_name });
    await expect(readFile(path.join(state.directory, `exports/800001/${id}-1.csv`))).rejects.toThrow();
  });
  it("isolates stale upload bytes from the newer file and state", async () => {
    const id = await job(); const hold = barrier(); let uploading = false;
    state.upload = async (name: string) => { if (name.endsWith("-1.csv")) { uploading = true; await hold.promise; } };
    const old = first.processBackgroundExportQueue();
    await until(async () => uploading);
    await query("UPDATE export_jobs SET lease_expires_at=now()-interval '1 minute' WHERE id=$1", [id]);
    await second.processBackgroundExportQueue();
    const newer = await row(id);
    const bytes = await readFile(path.join(state.directory, newer.blob_name));
    hold.release(); await old;
    expect((await row(id)).blob_name).toBe(newer.blob_name);
    expect(await readFile(path.join(state.directory, newer.blob_name))).toEqual(bytes);
    await expect(readFile(path.join(state.directory, `exports/800001/${id}-1.csv`))).rejects.toThrow();
  });
  it("serializes concurrent controlled retries into one new UUID with the original fence intact", async () => {
    const id = await job({ status: "failed", attempt: 3 });
    const result = await Promise.all([first.retryBackgroundExportJob(800001, id), second.retryBackgroundExportJob(800001, id)]);
    expect(result[0].id).toBe(result[1].id); expect(result[0].id).not.toBe(id);
    await until(async () => (await row(result[0].id)).status === "completed");
    expect((await query("SELECT count(*)::int AS count FROM export_jobs")).rows[0].count).toBe(2);
    expect(await row(id)).toMatchObject({ status: "failed", attempt_count: 3 });
    expect(await second.retryBackgroundExportJob(800002, id)).toBeNull();
  });
  it("uses real advisory locks to persist and send just one of 12 simultaneous alerts", async () => {
    const { deliverBillingAdmin } = await import("./billing-admin-alerts");
    let sends = 0;
    const alert = { scope: `validation:${randomUUID()}`, fingerprint: "fixture", subject: "fixture", body: "" };
    const results = await Promise.all(Array.from({ length: 12 }, () => deliverBillingAdmin(alert, undefined, async () => {
      sends++; await new Promise(resolve => setTimeout(resolve, 25)); return true;
    })));
    expect(sends).toBe(1); expect(results.filter(r => r === "sent")).toHaveLength(1);
    expect((await query("SELECT count(*)::int AS count FROM billing_events WHERE event_data->>'scope'=$1", [alert.scope])).rows[0].count).toBe(1);
  });
});
