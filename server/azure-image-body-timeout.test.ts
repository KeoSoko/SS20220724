import { createServer } from "node:http";
import { AnonymousCredential, ContainerClient } from "@azure/storage-blob";
import { describe, expect, it, vi } from "vitest";
vi.mock("./vite", () => ({ log: vi.fn() }));
import { AzureBlobStorage } from "./azure-storage";

describe("Azure image body deadline against an actual stalled HTTP body", () => {
  it("aborts after headers when the body never finishes", async () => {
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Content-Length", "1000");
      res.setHeader("x-ms-access-tier", "Hot");
      res.setHeader("ETag", '"fixture"');
      res.setHeader("Last-Modified", "Thu, 12 Nov 2026 00:00:00 GMT");
      res.writeHead(200);
      if (req.method === "HEAD") res.end();
      else { res.write(Buffer.from([1, 2])); /* deliberately never end */ }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    // Bypass the configured singleton/credentials. This client only talks to a
    // local fixture server and cannot reach customer storage.
    const service = Object.create(AzureBlobStorage.prototype) as AzureBlobStorage;
    (service as any).containerClient = new ContainerClient(`http://127.0.0.1:${port}/account/fixture`, new AnonymousCredential(), {
      allowInsecureConnection: true, retryOptions: { maxTries: 1 },
    });
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        service.retrieveReceiptImage("stall.jpg", 100),
        new Promise(resolve => { limit = setTimeout(() => resolve({ status: "deadline_not_enforced" }), 1500); }),
      ]);
      expect(result).toEqual({ status: "timeout" });
    } finally {
      clearTimeout(limit);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
