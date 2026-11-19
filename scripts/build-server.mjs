import { execFileSync } from "node:child_process";
import { build } from "esbuild";

// Embed the exact source checkout, never arbitrary runtime environment values.
// A source archive without Git is explicitly unknown rather than misattributed.
let revision = "unavailable";
const gitEnvironment = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
try {
  const value = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvironment,
  }).trim();
  const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvironment,
  }).trim();
  if (!dirty && /^[a-f0-9]{40}$/.test(value)) revision = value;
} catch { /* source archives may have no Git metadata */ }
await build({
  entryPoints: ["server/index.ts"], platform: "node", packages: "external",
  bundle: true, format: "esm", outdir: "dist",
  define: { __SOURCE_REVISION__: JSON.stringify(revision) },
  banner: { js: "import{createRequire as __cjsRequire}from'module';const require=__cjsRequire(import.meta.url);" },
});
