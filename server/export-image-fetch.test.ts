import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fetchExportImageBuffer } from "./export-image-fetch";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("image response body deadlines", () => {
  it("reproduces the prior headers-only deadline bug from the deployed source", async () => {
    vi.useFakeTimers();
    const original = readFileSync(new URL("./export-service.ts", import.meta.url), "utf8");
    // The deployed algorithm cleared its timer immediately after fetch(), before
    // response.arrayBuffer(). Keep the exact failure as an executable fixture.
    const body = vi.fn(() => new Promise<ArrayBuffer>(() => {}));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: body })));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    const response = await fetch("https://fixture.invalid/logo", { signal: controller.signal });
    clearTimeout(timer);
    void response.arrayBuffer();
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.signal.aborted).toBe(false);
    expect(body).toHaveBeenCalled();
    expect(original).toContain("fetchExportImageBuffer(businessProfile.logoUrl)");
  });
  it("times out a stalled body even after headers arrive and even if the body ignores abort", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      signal = init.signal;
      return { ok: true, arrayBuffer: () => new Promise(() => {}) };
    }));
    const result = fetchExportImageBuffer("https://fixture.invalid/logo", 50);
    const assertion = expect(result).rejects.toThrow("deadline");
    await vi.advanceTimersByTimeAsync(51);
    await assertion;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("returns the complete body and clears the timer", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2]).buffer })));
    expect(await fetchExportImageBuffer("https://fixture.invalid/logo", 50)).toEqual(Buffer.from([1, 2]));
    expect(vi.getTimerCount()).toBe(0);
  });
});
