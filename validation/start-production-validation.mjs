import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Transform } from "node:stream";
import { azureValidationEnvironment, azureLogRedactor } from "./azure-validation-config.mjs";
const [rootArgument = ".", mode = "local", accountName] = process.argv.slice(2);
const root = path.resolve(rootArgument);
const baseline = root.endsWith("/deployed-validation");
const followup = root.endsWith("/incident-followup");
if (!baseline && !followup && !root.endsWith("/release-candidate")) throw new Error("Unexpected candidate root");
if (!["local", "real"].includes(mode)) throw new Error("Explicit storage mode required");
if (baseline && mode !== "local") throw new Error("Baseline runs cannot use real Azure");
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
  PORT: baseline ? "8084" : followup ? "3001" : "8083",
  DATABASE_URL: `postgresql://stability_test@127.0.0.1:55439/${baseline ? "stability_baseline_disposable" : "stability_disposable"}`,
  STABILITY_DISPOSABLE_TEST_DB: "yes", STABILITY_AZURE_MODE: mode,
  STABILITY_STORAGE_NAMESPACE: `stability-validation/${randomUUID()}`,
  SESSION_SECRET: "isolated-validation-only", JWT_SECRET: "isolated-validation-only",
  OPENAI_API_KEY: "fixture-not-a-live-key",
  AZURE_FORM_RECOGNIZER_ENDPOINT: "https://fixture.invalid",
  AZURE_FORM_RECOGNIZER_KEY: "fixture-not-a-live-key",
  ...azureValidationEnvironment(mode, process.env, accountName),
};
const redact = azureLogRedactor(process.env);
const sanitizedOutput = () => {
  let buffer = "";
  return new Transform({
    transform(chunk, encoding, callback) {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop();
      callback(null, lines.map(line => redact(line)).join("\n") + (lines.length ? "\n" : ""));
    },
    flush(callback) { callback(null, redact(buffer)); },
  });
};
const child = spawn(process.execPath, [
  "--import", path.resolve("validation/production-guard.mjs"), path.join(root, "dist/index.js"),
], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(sanitizedOutput()).pipe(process.stdout, { end: false });
child.stderr.pipe(sanitizedOutput()).pipe(process.stderr, { end: false });
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.on("close", code => process.exit(code ?? 1));
