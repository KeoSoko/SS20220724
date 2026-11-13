// Preload for the UNMODIFIED built production entry point, never deployed.
import { createRequire } from "node:module";
import { readFile, writeFile, mkdir, rm, appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import path from "node:path";
import { ContainerClient, BlobServiceClient } from "@azure/storage-blob";

const target = new URL(process.env.DATABASE_URL || "");
if (target.hostname !== "127.0.0.1" || target.port !== "55439"
  || !["/stability_disposable", "/stability_baseline_disposable"].includes(target.pathname)
  || process.env.STABILITY_DISPOSABLE_TEST_DB !== "yes") throw new Error("Disposable production guard rejected database");
if (process.env.SENDGRID_API_KEY || process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_TEST_SECRET_KEY
  || process.env.NEON_DATABASE_URL) throw new Error("Unrelated provider credentials must not enter validation");
const mode = process.env.STABILITY_AZURE_MODE;
if (!["local", "real"].includes(mode)) throw new Error("Choose an explicit storage validation mode");
const namespace = process.env.STABILITY_STORAGE_NAMESPACE;
if (!/^stability-validation\/[a-f0-9-]{36}$/.test(namespace || "")) throw new Error("Unique test namespace required");
const prefix = name => {
  if (!/^exports\/80001[0-3]\/[a-f0-9-]{36}(?:-[1-3])?\.(?:csv|pdf)$/.test(name)) {
    throw new Error("Blocked non-synthetic blob path");
  }
  return `${namespace}/${name}`;
};
const originals = {
  block: ContainerClient.prototype.getBlockBlobClient,
  blob: ContainerClient.prototype.getBlobClient,
  exists: ContainerClient.prototype.exists,
};
const directory = path.resolve("generated-artifacts/production-storage");
const evidencePath = path.resolve("generated-artifacts", `${namespace.replace("/", "-")}-azure.jsonl`);
const realClient = (container, name, factory) => {
  const scoped = prefix(name);
  const client = factory.call(container, scoped);
  for (const operation of ["upload", "download", "delete"]) {
    if (typeof client[operation] !== "function") continue;
    const original = client[operation].bind(client);
    client[operation] = async (...args) => {
      const response = await original(...args);
      const evidence = { operation, blob: scoped, status: response._response?.status,
        requestId: response.requestId, contentLength: response.contentLength, contentType: response.contentType };
      if (operation === "upload") {
        evidence.bytes = args[1];
        evidence.sha256 = createHash("sha256").update(args[0]).digest("hex");
      }
      await mkdir(path.dirname(evidencePath), { recursive: true });
      await appendFile(evidencePath, JSON.stringify(evidence) + "\n");
      return response;
    };
  }
  return client;
};
const localClient = name => {
  const safeName = prefix(name);
  const file = path.join(directory, safeName);
  return {
    url: `https://fixture.invalid/${safeName}`,
    upload: async (bytes, length, options) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      await writeFile(`${file}.json`, JSON.stringify({ contentType: options.blobHTTPHeaders.blobContentType, contentLength: length }));
      return {};
    },
    download: async () => {
      const bytes = await readFile(file);
      const metadata = JSON.parse(await readFile(`${file}.json`, "utf8"));
      return { readableStreamBody: Readable.from([bytes]), ...metadata };
    },
    delete: async () => { await rm(file, { force: true }); await rm(`${file}.json`, { force: true }); return {}; },
  };
};
ContainerClient.prototype.getBlockBlobClient = function(name) {
  return mode === "local" ? localClient(name) : realClient(this, name, originals.block);
};
ContainerClient.prototype.getBlobClient = function(name) {
  return mode === "local" ? localClient(name) : realClient(this, name, originals.blob);
};
ContainerClient.prototype.exists = mode === "local" ? async () => true : originals.exists;
// No account/container enumeration, mutation, or lifecycle changes can escape.
for (const name of ["create", "createIfNotExists", "delete", "deleteIfExists", "listBlobsFlat",
  "listBlobsByHierarchy", "setAccessPolicy", "setMetadata"]) {
  ContainerClient.prototype[name] = () => { throw new Error("Container-wide operation blocked in validation"); };
}
for (const name of ["listContainers", "deleteAccountInfo", "setProperties"]) {
  BlobServiceClient.prototype[name] = () => { throw new Error("Account-wide operation blocked in validation"); };
}
// Keep the actual entry point, middleware, auth, static routes, initialization
// and workers. Restrict HTTP writes to the synthetic export/login journey.
const require = createRequire(import.meta.url);
const expressPath = require.resolve("express");
const express = require(expressPath);
require.cache[expressPath].exports = new Proxy(express, { apply(factory, that, args) {
  const app = Reflect.apply(factory, that, args);
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api") || ["GET", "HEAD", "OPTIONS"].includes(req.method)
      || ["/api/login", "/api/logout", "/api/token", "/api/log-error", "/api/log-performance"].includes(req.path)
      || /^\/api\/export\/jobs(?:\/[^/]+\/retry)?$/.test(req.path)) return next();
    return res.status(403).json({ error: "Write blocked in disposable production validation" });
  });
  return app;
} });
console.log(`Disposable full-bootstrap guard active; storage mode=${mode}; namespace=${namespace}`);
