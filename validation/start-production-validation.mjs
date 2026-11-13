import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
const [rootArgument = ".", mode = "local", accountName] = process.argv.slice(2);
const root = path.resolve(rootArgument);
const baseline = root.endsWith("/deployed-validation");
if (!baseline && !root.endsWith("/release-candidate")) throw new Error("Unexpected candidate root");
if (!["local", "real"].includes(mode) || (mode === "real" && !/^[a-z0-9]{3,24}$/.test(accountName || ""))) {
  throw new Error("Real Azure mode requires a confirmed account name");
}
if (baseline && mode !== "local") throw new Error("Baseline runs cannot use real Azure");
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
  PORT: baseline ? "8084" : "8083",
  DATABASE_URL: `postgresql://stability_test@127.0.0.1:55439/${baseline ? "stability_baseline_disposable" : "stability_disposable"}`,
  STABILITY_DISPOSABLE_TEST_DB: "yes", STABILITY_AZURE_MODE: mode,
  STABILITY_STORAGE_NAMESPACE: `stability-validation/${randomUUID()}`,
  SESSION_SECRET: "isolated-validation-only", JWT_SECRET: "isolated-validation-only",
  OPENAI_API_KEY: "fixture-not-a-live-key",
  AZURE_FORM_RECOGNIZER_ENDPOINT: "https://fixture.invalid",
  AZURE_FORM_RECOGNIZER_KEY: "fixture-not-a-live-key",
  SLIPSSTOR1_STORAGE_ACCOUNT_NAME: mode === "real" ? accountName : "stabilityfixture",
  SLIPSSTOR1_STORAGE_ACCOUNT_KEY: mode === "real" ? process.env.SLIPSSTOR1_STORAGE_ACCOUNT_KEY : "Zml4dHVyZS1vbmx5",
};
if (mode === "real" && !env.SLIPSSTOR1_STORAGE_ACCOUNT_KEY) throw new Error("Azure key unavailable");
const child = spawn(process.execPath, [
  "--import", path.resolve("validation/production-guard.mjs"), path.join(root, "dist/index.js"),
], { cwd: root, env, stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.on("exit", code => process.exit(code ?? 1));
