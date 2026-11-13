// Used only with the isolated restart_probe schema in stability_disposable.
import { pool } from "../server/db";
import { exportService } from "../server/export-service";
import { processBackgroundExportQueue } from "../server/background-export-service";

const target = new URL(process.env.DATABASE_URL!);
if (target.hostname !== "127.0.0.1" || target.port !== "55439" || target.pathname !== "/stability_disposable"
  || target.searchParams.get("options") !== "-c search_path=restart_probe,public"
  || process.env.STABILITY_DISPOSABLE_TEST_DB !== "yes") throw new Error("Disposable restart schema guard rejected target");
const id = "30000000-0000-4000-8000-000000000001";
if (process.argv[2] === "hold") {
  exportService.exportReceiptsToCSV = async () => {
    console.log("Third-attempt generation reached; awaiting deliberate fixture process interruption");
    return new Promise<string>(() => {});
  };
  await processBackgroundExportQueue();
} else if (process.argv[2] === "recover") {
  await processBackgroundExportQueue();
  const row = (await pool.query("SELECT status,attempt_count,error_message FROM export_jobs WHERE id=$1", [id])).rows[0];
  console.log(JSON.stringify(row));
  if (row.status !== "failed" || row.attempt_count !== 3 || row.error_message !== "attempt_limit_exhausted") {
    throw new Error("Restart did not terminalize the interrupted third attempt");
  }
  await pool.end();
  process.exit(0);
} else throw new Error("Choose hold or recover");
