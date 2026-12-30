import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createLocalReceiptImageHandler } from "./local-receipt-image";

let root: string;
let server: Server;
let origin: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "receipt-image-"));
  await writeFile(join(root, "receipt_synthetic.jpg"), "synthetic image");
  const app = express();
  app.post("/api/receipts/:id/local-image", createLocalReceiptImageHandler(
    req => req.get("x-test-owner") ? Number(req.get("x-test-owner")) : undefined,
    async id => ({
      userId: 7,
      blobUrl: id === 1 ? "/uploads/receipts/receipt_synthetic.jpg"
        : id === 2 ? "/uploads/receipts/../receipt_synthetic.jpg"
        : id === 3 ? "/uploads/receipts/receipt_missing.jpg" : null,
    }),
    root,
  ));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test server address");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

const read = (id: number, owner?: number) => fetch(`${origin}/api/receipts/${id}/local-image`, {
  method: "POST",
  headers: owner === undefined ? {} : { "x-test-owner": String(owner) },
});

it("serves only to the receipt owner and prevents caching", async () => {
  expect((await read(1)).status).toBe(401);
  expect((await read(1, 8)).status).toBe(404);
  const response = await read(1, 7);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.text()).toBe("synthetic image");
});

it("rejects invalid references and handles missing local files", async () => {
  expect((await read(2, 7)).status).toBe(404);
  expect((await read(3, 7)).status).toBe(404);
  expect((await read(4, 7)).status).toBe(404);
});
