// Disposable validation harness. Not imported by the application entry point.
import express from "express";
import { Readable } from "node:stream";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { pool } from "../server/db";
import { registerRoutes } from "../server/routes";
import { hashPassword } from "../server/auth";
import { azureStorage } from "../server/azure-storage";
import { startBackgroundExportWorker } from "../server/background-export-service";
import { storage } from "../server/storage";

const target = new URL(process.env.DATABASE_URL!);
if (target.hostname !== "127.0.0.1" || target.port !== "55439"
  || target.pathname !== "/stability_disposable" || process.env.STABILITY_DISPOSABLE_TEST_DB !== "yes") {
  throw new Error("Refusing a non-disposable database");
}
if (process.env.PAYSTACK_SECRET_KEY || process.env.SENDGRID_API_KEY || process.env.AZURE_STORAGE_CONNECTION_STRING
  || process.env.SLIPSSTOR1_STORAGE_ACCOUNT_KEY) throw new Error("Real provider credentials must not be present");

const directory = path.resolve("generated-artifacts/browser-storage");
const outputPath = (name: string) => {
  if (!/^exports\/\d+\/[a-zA-Z0-9._-]+$/.test(name)) throw new Error("Invalid fixture storage path");
  return path.join(directory, name);
};
azureStorage.uploadExportFile = async (bytes, name) => {
  const file = outputPath(name);
  await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes);
  return name;
};
azureStorage.deleteFile = async name => { await rm(outputPath(name), { force: true }); };
azureStorage.downloadExportFile = async name => {
  if (name.endsWith("fault.csv")) throw Object.assign(new Error("Synthetic fixture storage rejection"), {
    name: "RestError", statusCode: 403, code: "AuthorizationFailure", requestId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });
  const bytes = await readFile(outputPath(name));
  return { stream: Readable.from([bytes]), contentLength: bytes.length, contentType: "application/octet-stream" };
};
azureStorage.retrieveReceiptImage = async () => ({ status: "missing" });

const password = await hashPassword("ValidationOnly!234");
const names = ["owner", "editor", "viewer", "outsider"];
for (let i = 0; i < names.length; i++) {
  const id = 800010 + i;
  await pool.query("INSERT INTO workspaces(id,name,owner_id) VALUES($1,$2,$1) ON CONFLICT DO NOTHING", [id, `Validation ${names[i]}`]);
  await pool.query(`INSERT INTO users(id,username,password,email,workspace_id,is_email_verified,subscription_tier)
    VALUES($1,$2,$3,$4,$1,true,'premium') ON CONFLICT (id) DO UPDATE SET password=$3,is_email_verified=true`, [
    id, `stability-${names[i]}`, password, `${names[i]}@validation.invalid`,
  ]);
  // DatabaseStorage.createUser also creates the private workspace owner row.
  // Omitting it makes requireWorkspaceRole correctly reject /api/receipts.
  await pool.query(`INSERT INTO workspace_members(workspace_id,user_id,role,invited_by_user_id)
    SELECT $1,$1,'owner',$1 WHERE NOT EXISTS(
      SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$1)`, [id]);
  const owner = await pool.query(`SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$1`, [id]);
  if (owner.rows.length !== 1 || owner.rows[0].role !== "owner") throw new Error("Synthetic private-owner contract drift");
}
await pool.query(`INSERT INTO workspace_members(workspace_id,user_id,role,invited_by_user_id)
  SELECT 800010,800011,'editor',800010 WHERE NOT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=800010 AND user_id=800011)`);
await pool.query(`INSERT INTO workspace_members(workspace_id,user_id,role,invited_by_user_id)
  SELECT 800010,800012,'viewer',800010 WHERE NOT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=800010 AND user_id=800012)`);
await pool.query(`INSERT INTO subscription_plans(id,name,display_name,price,billing_period,features,is_active,max_seats)
  VALUES(800010,'validation-team','Validation Team',4900,'monthly','[]',true,10) ON CONFLICT DO NOTHING`);
await pool.query(`INSERT INTO user_subscriptions(user_id,plan_id,status,next_billing_date)
  SELECT id,800010,'active',now()+interval '30 days' FROM users WHERE id BETWEEN 800010 AND 800013
  AND NOT EXISTS(SELECT 1 FROM user_subscriptions s WHERE s.user_id=users.id)`);
await pool.query(`INSERT INTO receipts(user_id,workspace_id,store_name,date,total,items,category,is_tax_deductible,tax_category)
  SELECT 800010,800010,'Safe receipt '||n,'2026-11-12 10:00:00'::timestamp,'1.25','[]','other',true,'General'
  FROM generate_series(1,10005) n
  WHERE NOT EXISTS(SELECT 1 FROM receipts WHERE user_id=800010)`);
for (const id of [800011, 800012, 800013]) {
  await pool.query(`INSERT INTO receipts(user_id,workspace_id,store_name,date,total,items,category)
    SELECT $1,$1,'Personal member fixture','2026-11-12 10:00:00','9.50','[]','other'
    WHERE NOT EXISTS(SELECT 1 FROM receipts WHERE user_id=$1)`, [id]);
}
const failedId = "10000000-0000-4000-8000-000000000001";
const expiredId = "10000000-0000-4000-8000-000000000002";
const faultId = "10000000-0000-4000-8000-000000000003";
await pool.query(`INSERT INTO export_jobs(id,user_id,type,status,parameters,attempt_count,error_message)
  VALUES($1,800010,'csv','failed','{"type":"csv","startDate":"2026-11-01","endDate":"2026-11-30","category":"other"}',3,'attempt_limit_exhausted')
  ON CONFLICT DO NOTHING`, [failedId]);
for (const [id, file, expires] of [[expiredId, "expired.csv", "2000-01-01"], [faultId, "fault.csv", "2099-01-01"]]) {
  await pool.query(`INSERT INTO export_jobs(id,user_id,type,status,parameters,attempt_count,file_name,blob_name,expires_at)
    VALUES($1,800010,'csv','completed','{"type":"csv"}',1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [id, file, `exports/800010/${file}`, expires]);
}
// Wait for the application's normal asynchronous database-storage selection.
for (let tries = 0; tries < 100 && !(await storage.getUser(800010)); tries++) {
  await new Promise(resolve => setTimeout(resolve, 20));
}
if (process.argv.includes("--seed-only")) {
  await pool.end();
  process.exit(0);
}
const app = express();
app.use(express.json());
// The earlier minimal fixture omitted the production entry point's public and
// attached-asset mounts, causing HTML fallbacks for the worker and login logo.
app.get("/sw.js", (_req, res) => {
  res.type("application/javascript").set("Cache-Control", "no-cache, no-store, must-revalidate")
    .sendFile(path.resolve("public/sw.js"));
});
app.use("/attached_assets", express.static(path.resolve("attached_assets")));
app.use(express.static(path.resolve("public")));
app.use("/api", (req, res, next) => {
  if (req.method === "GET" || ["/login", "/logout", "/token"].includes(req.path)
    || /^\/export\/jobs(?:\/[^/]+\/retry)?$/.test(req.path)) return next();
  return res.status(403).json({ error: "Not allowed in isolated validation" });
});
app.get("/__validation/manifest", (_req, res) => res.json({
  disposable: true, accounts: names.map(role => ({ username: `stability-${role}`, role })),
  failedId, expiredId, faultId, expectedOwnerReceipts: 10005, expectedOwnerTotal: 12506.25,
}));
const server = await registerRoutes(app);
app.use(express.static(path.resolve("dist/public")));
app.get("*", (_req, res) => res.sendFile(path.resolve("dist/public/index.html")));
startBackgroundExportWorker();
server.listen(8083, "0.0.0.0", () => console.log("Isolated stability fixture ready on 8083"));
