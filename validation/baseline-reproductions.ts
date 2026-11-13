import ts from "typescript";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { formatReportingCategory, getReportingCategory } from "../server/reporting-utils";
import { isReceiptWithinExportDateRange } from "../server/export-date-range";

const url = new URL(process.env.DATABASE_URL!);
if (url.hostname !== "127.0.0.1" || url.port !== "55439" || url.pathname !== "/stability_disposable"
  || process.env.STABILITY_DISPOSABLE_TEST_DB !== "yes") throw new Error("Disposable database guard rejected target");
const pool = new pg.Pool({ connectionString: url.toString(), options: "-c search_path=baseline_comparison,public" });
const db = drizzle(pool);
const directory = path.resolve("generated-artifacts/baseline-comparison");
await mkdir(directory, { recursive: true });
await pool.query("CREATE SCHEMA IF NOT EXISTS baseline_comparison");
await pool.query("CREATE TABLE IF NOT EXISTS baseline_comparison.export_jobs (LIKE public.export_jobs INCLUDING ALL)");
const compile = (text: string) => ts.transpileModule(text, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const result: any[] = [];
try {
  for (const [phase, root] of [["before", "../deployed-validation/server"], ["after", "./server"]]) {
    const exportSource = await readFile(path.resolve(root, "export-service.ts"), "utf8");
    const ast = ts.createSourceFile("export-service.ts", exportSource, ts.ScriptTarget.Latest, true);
    const cls = ast.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === "ExportService") as ts.ClassDeclaration;
    const methods = cls.members.filter(n => ts.isMethodDeclaration(n) && [
      "selectReceiptExportDataset", "matchesCategoryFilter", "getReceiptCategoryLabel", "exportReceiptsToCSV",
    ].includes(n.name.getText(ast))).map(n => n.getText(ast));
    const storage = { getReceiptsByUser: async (userId: number, limit?: number) => (await pool.query(
      `SELECT id,user_id AS "userId",workspace_id AS "workspaceId",store_name AS "storeName",date,total,items,
        category,report_label AS "reportLabel",subcategory,payment_method AS "paymentMethod",notes,
        is_tax_deductible AS "isTaxDeductible",tax_category AS "taxCategory"
        FROM public.receipts WHERE user_id=$1 ORDER BY id` + (limit ? " LIMIT $2" : ""),
      limit ? [userId, limit] : [userId],
    )).rows };
    const Subject = new Function("storage", "formatReportingCategory", "getReportingCategory",
      "isReceiptWithinExportDateRange", "logger", compile(`class Subject {${methods.join("\n")}}; return Subject;`))(
      storage, formatReportingCategory, getReportingCategory, isReceiptWithinExportDateRange, console,
    );
    const csv = await new Subject().exportReceiptsToCSV(800010);
    await writeFile(path.join(directory, `${phase}.csv`), csv);
    const rows = csv.split("\n").slice(1);
    const workerSource = await readFile(path.resolve(root, "background-export-service.ts"), "utf8");
    const workerAst = ts.createSourceFile("worker.ts", workerSource, ts.ScriptTarget.Latest, true);
    const claim = workerAst.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "claimNextJob")!;
    const claimNext = new Function("db", "sql", "MAX_ATTEMPTS", "LEASE_MINUTES",
      compile(claim.getText(workerAst) + "; return claimNextJob;"))(db, sql, 3, 20);
    await pool.query("TRUNCATE baseline_comparison.export_jobs");
    await pool.query(`INSERT INTO baseline_comparison.export_jobs(id,user_id,type,status,attempt_count,lease_expires_at)
      VALUES('20000000-0000-4000-8000-000000000001',800010,'csv','processing',3,now()-interval '1 hour')`);
    await claimNext();
    const abandoned = (await pool.query("SELECT status,error_message FROM baseline_comparison.export_jobs")).rows[0];
    result.push({ phase, receiptCount: rows.length, total: rows.reduce((sum, line) => sum + Number(line.split(",")[4]), 0), abandoned });
  }
  console.log(JSON.stringify(result));
  if (result[0].receiptCount !== 10000 || result[1].receiptCount !== 10005
    || result[0].abandoned.status !== "processing" || result[1].abandoned.status !== "failed") {
    throw new Error("Before/after reproduction did not match its required outcomes");
  }
} finally {
  await pool.query("DROP SCHEMA baseline_comparison CASCADE");
  await pool.end();
}
