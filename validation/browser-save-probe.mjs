// A local Chromium/CDP capability check, independent of Stagehand's missing
// download API. Uses only synthetic auth and the isolated candidate origin.
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile, open } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import WebSocket from "ws";

const origin = process.argv[2];
// The original candidate mapping exposes 3001. A separately configured
// follow-up workflow can map its local 3001 listener to external 4200.
if (!/^https:\/\/[a-z0-9.-]+\.replit\.dev:(?:3001|4200)$/.test(origin || "")) throw new Error("Isolated candidate origin required");
const output = path.resolve(`generated-artifacts/browser-saves/${randomUUID()}`);
await mkdir(output, { recursive: true });
const chromeLog = await open(path.join(output, "chromium.log"), "w");
const browser = spawn("chromium", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--no-first-run", "--no-default-browser-check", "--remote-debugging-address=127.0.0.1",
  "--remote-debugging-port=9227", `--user-data-dir=${path.join(output, "profile")}`, "about:blank",
], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ["ignore", chromeLog.fd, chromeLog.fd] });
let socket;
const until = async (check, timeout = 90000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Browser save probe timed out");
};
const downloads = new Map();
const headers = [];
const pending = new Map();
let sequence = 0, session;
const call = (method, params = {}, page = false) => new Promise((resolve, reject) => {
  const id = ++sequence;
  pending.set(id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params, ...(page ? { sessionId: session } : {}) }));
});
const evaluate = async expression => {
  const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, true);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
};
try {
  const version = await until(async () => {
    try { return await (await fetch("http://127.0.0.1:9227/json/version")).json(); } catch { return null; }
  }, 20000);
  socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.on("message", bytes => {
    const event = JSON.parse(bytes.toString());
    if (event.id) {
      const waiter = pending.get(event.id);
      if (waiter) { pending.delete(event.id); event.error ? waiter.reject(new Error(event.error.message)) : waiter.resolve(event.result); }
    } else if (event.method === "Browser.downloadWillBegin") {
      downloads.set(event.params.guid, { guid: event.params.guid, fileName: event.params.suggestedFilename, state: "started" });
    } else if (event.method === "Browser.downloadProgress") {
      Object.assign(downloads.get(event.params.guid) || {}, {
        state: event.params.state, bytes: event.params.receivedBytes, totalBytes: event.params.totalBytes,
      });
    } else if (event.method === "Network.responseReceived"
      && /\/api\/export\/jobs\/[^/]+\/download$/.test(event.params.response.url)) {
      const response = event.params.response;
      const normalized = Object.fromEntries(Object.entries(response.headers).map(([k, v]) => [k.toLowerCase(), v]));
      headers.push({ status: response.status, contentType: normalized["content-type"],
        disposition: normalized["content-disposition"], contentLength: normalized["content-length"],
        requestId: normalized["x-request-id"] });
    }
  });
  await call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: output, eventsEnabled: true });
  const target = await call("Target.createTarget", { url: "about:blank" });
  session = (await call("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
  await call("Page.enable", {}, true); await call("Runtime.enable", {}, true); await call("Network.enable", {}, true);
  await call("Page.navigate", { url: `${origin}/auth?mode=login` }, true);
  await until(async () => { try { return await evaluate("location.origin === " + JSON.stringify(origin) + " && document.readyState === 'complete'"); } catch { return false; } });
  const authenticated = await evaluate(`(async()=>{
    const response=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({username:'stability-owner',password:'ValidationOnly!234'})});
    const result=await response.json(); if(!response.ok || !result.token)return false;
    localStorage.setItem('auth_token',result.token);
    localStorage.setItem('token_expires_at',String(Date.now()+result.expiresIn*1000));
    return true;
  })()`);
  if (!authenticated) throw new Error("Synthetic browser authentication failed");
  await call("Page.navigate", { url: `${origin}/exports` }, true);
  const expected = [
    "receipts-2026-11-01-to-2026-11-30.csv",
    "receipts-2026-11-01-to-2026-11-30.pdf",
    "tax-report-2026-11-01-to-2026-11-30.pdf",
  ];
  for (const fileName of expected) {
    const rect = await until(async () => {
      try {
        return await evaluate(`(()=>{
          const p=[...document.querySelectorAll('p')].find(p=>p.textContent.trim()===${JSON.stringify(fileName)});
          let row=p?.parentElement;
          while(row && !row.querySelector('button'))row=row.parentElement;
          const button=row && [...row.querySelectorAll('button')].find(b=>b.textContent.trim()==='Download');
          if(!button)return null; button.scrollIntoView({block:'center'});
          const r=button.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
        })()`);
      } catch { return null; }
    });
    await call("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...rect }, true);
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...rect }, true);
    await until(async () => [...downloads.values()].find(d => d.fileName === fileName && ["completed", "canceled"].includes(d.state)));
    const download = [...downloads.values()].find(d => d.fileName === fileName);
    if (download.state !== "completed") throw new Error(`Browser canceled ${fileName}`);
    const file = path.join(output, fileName);
    const bytes = await readFile(file);
    const metadata = await stat(file);
    download.filePath = file; download.savedBytes = metadata.size;
    download.sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== download.bytes || bytes.length !== download.totalBytes) throw new Error("Saved size differs from browser completion");
    if (fileName.endsWith(".pdf") && bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("Saved file is not a PDF");
    if (fileName.endsWith(".csv")) {
      const rows = bytes.toString("utf8").trim().split("\n").slice(1);
      download.receiptCount = rows.length;
      download.total = rows.reduce((sum, row) => sum + Number(row.split(",")[4]), 0);
      if (download.receiptCount !== 10005 || download.total !== 12506.25) throw new Error("Saved CSV contents differ");
    }
  }
  if (headers.length !== 3 || headers.some(h => h.status !== 200 || !h.disposition?.startsWith("attachment"))) {
    throw new Error("Authenticated attachment response evidence incomplete");
  }
  const storage = process.argv[3] === "real" ? "real Azure SDK; corroborate namespace upload/download evidence" : "local filesystem SDK adapter; NOT Azure";
  const evidence = { browser: version.Browser, storage,
    authenticated: true, downloads: [...downloads.values()], headers };
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  if (socket?.readyState === WebSocket.OPEN) { await call("Browser.close").catch(() => {}); socket.close(); }
  browser.kill("SIGTERM"); await chromeLog.close();
}
