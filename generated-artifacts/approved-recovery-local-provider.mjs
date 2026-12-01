import { readFileSync } from "node:fs";
const db = new URL(process.env.NEON_DATABASE_URL);
if (process.env.RECOVERY_ISOLATED_TEST !== "true" || db.hostname !== "127.0.0.1" || db.port !== "55439") {
  throw new Error("isolated_local_fixture_required");
}
const fixture = JSON.parse(readFileSync(new URL("./approved-recovery-pg-fixture.json", import.meta.url), "utf8"));
globalThis.fetch = async input => {
  const url = new URL(String(input));
  if (url.hostname !== "api.paystack.co") throw new Error("network_not_permitted");
  const data = url.pathname.startsWith("/transaction/verify/") ? fixture.payment
    : url.pathname.startsWith("/subscription/") ? fixture.subscription : null;
  if (!data) throw new Error("network_not_permitted");
  return new Response(JSON.stringify({ status: true, data }), { status: 200 });
};
