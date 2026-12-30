import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { z } from "zod";
import { insertUserSchema, strongPasswordSchema } from "../shared/schema";
import { mobileUsernameSchema, prepareMobileRegistration, mobileRegistrationError } from "../client/src/lib/mobile-registration";

// Execute the actual validation/payload fragments without starting the app,
// contacting providers, or creating accounts in a database.
const auth = readFileSync(new URL("./auth.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../client/src/pages/auth-page.tsx", import.meta.url), "utf8");
const hook = readFileSync(new URL("../client/src/hooks/use-auth.tsx", import.meta.url), "utf8");
const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
function compile(source: string, names: string[], values: unknown[]) {
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return new Function(...names, js)(...values);
}
const schemaStart = page.indexOf("const registerSchema = z.object(");
const schemaEnd = page.indexOf("// Forms", schemaStart);
function getFormSchema(mobileSignup: boolean) {
  return compile(`${page.slice(schemaStart, schemaEnd)}; return registerSchema;`,
    ["z", "strongPasswordSchema", "mobileSignup", "mobileUsernameSchema"], [z, strongPasswordSchema, mobileSignup, mobileUsernameSchema]);
}
const formSchema = getFormSchema(false);
const routeStart = auth.indexOf('app.post("/api/register"');
const validationStart = auth.indexOf("const username =", routeStart);
const validationEnd = auth.indexOf("// Check if user already exists", validationStart);
const validate = compile(`return async (body) => {
  const req = { body };
  const res = { code: 200, status(code) { this.code = code; return this; },
    json(body) { return { status: this.code, body }; } };
  ${auth.slice(validationStart, validationEnd)}
  return res.json(validatedRegistration.data);
};`, ["strongPasswordSchema", "insertUserSchema", "isAttributionVisitorId"],
  [strongPasswordSchema, insertUserSchema, (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)]);
const valid = {
  username: "Jane_Doe", email: "jane@example.test", password: "Valid1!a",
  agreedToTerms: true, agreedToTaxDisclaimer: true,
};

describe("signup 400 diagnosis against current source", () => {
  it("accepts valid input and normalizes username/email", async () => {
    const result = await validate({ ...valid, username: " Jane_Doe ", email: " JANE@EXAMPLE.TEST " });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ username: "Jane_Doe", email: "jane@example.test" });
  });
  it.each(["Jane Doe", "jane.doe", "jane-doe", "a".repeat(31)])(
    "preserves web validation for %s and blocks it in the installed app", async (username) => {
      expect(formSchema.safeParse({ ...valid, username, confirmPassword: valid.password }).success).toBe(true);
      expect(getFormSchema(true).safeParse({ ...valid, username, confirmPassword: valid.password }).success).toBe(false);
      expect(await validate({ ...valid, username })).toMatchObject({ status: 400, body: { field: "username" } });
    });
  it.each(["agreedToTerms", "agreedToTaxDisclaimer"])("requires a boolean true for %s", async (field) => {
    for (const value of [undefined, false, "true", "on", 1]) {
      expect(await validate({ ...valid, [field]: value })).toMatchObject({
        status: 400, body: { error: "Legal acknowledgements required", field },
      });
    }
  });
  it.each(["short1!", "NOLOWERCASE1!", "nouppercase1!", "NoNumber!", "NoSpecial1", `A1!${"a".repeat(62)}`])(
    "rejects invalid password %# on both sides", async (password) => {
      expect(formSchema.safeParse({ ...valid, password, confirmPassword: password }).success).toBe(false);
      expect(await validate({ ...valid, password })).toMatchObject({ status: 400, body: { field: "password" } });
    });
  it("rejects malformed email and attribution ID", async () => {
    expect(await validate({ ...valid, email: "invalid" })).toMatchObject({ status: 400, body: { field: "email" } });
    expect(await validate({ ...valid, attributionVisitorId: "invalid" })).toMatchObject({ status: 400, body: { field: "attributionVisitorId" } });
    expect((await validate({ ...valid, attributionVisitorId: "8b9c0d1e-1234-4abc-8def-123456789abc" })).status).toBe(200);
  });

  function mutation(fetch: unknown, installedApp = false) {
    const start = hook.indexOf("mutationFn: async (credentials: RegistrationData)", hook.indexOf("const registerMutation"));
    const end = hook.indexOf("onSuccess:", start);
    const fn = hook.slice(start + "mutationFn: ".length, end).trim().replace(/,$/, "");
    return compile(`return (${fn});`, ["fetch", "getAttributionVisitorIdForRegistration", "console", "isInstalledMobileApp", "prepareMobileRegistration", "mobileRegistrationError"],
      [fetch, async () => "8b9c0d1e-1234-4abc-8def-123456789abc", { error: vi.fn(), log: vi.fn() }, () => installedApp, prepareMobileRegistration, mobileRegistrationError]);
  }
  it("sends credentials and attribution as JSON to signup, with boolean consents", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    await mutation(fetch)(valid);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("/api/register");
    expect(options).toMatchObject({ method: "POST", credentials: "include", headers: { "Content-Type": "application/json" } });
    expect(JSON.parse(options.body)).toEqual({ ...valid, attributionVisitorId: "8b9c0d1e-1234-4abc-8def-123456789abc" });
  });
  it("reproduces loss of the server's detailed 400 error", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 400, statusText: "Bad Request",
      text: async () => JSON.stringify({ error: "Invalid registration details", message: "Username can only contain letters, numbers, and underscores", field: "username" }) });
    const error = await mutation(fetch)(valid).catch((error: Error) => error);
    expect(error.message).toBe("Registration failed: 400 Bad Request");
    expect(error.field).toBeUndefined();
  });
  it("preserves server error fields and message in the installed app", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 409, statusText: "Conflict",
      text: async () => JSON.stringify({ error: "Email already registered", message: "Please sign in to your existing account.", field: "email", action: "redirect_to_login" }) });
    const error = await mutation(fetch, true)(valid).catch((error: Error) => error);
    expect(error).toMatchObject({ status: 409, field: "email", action: "redirect_to_login", message: "Please sign in to your existing account." });
  });
  it("normalizes the app payload and passes the server's validation", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    await mutation(fetch, true)({ ...valid, username: " Jane_Doe ", email: " JANE@EXAMPLE.TEST ", promoCode: " OFFER " });
    const payload = JSON.parse(fetch.mock.calls[0][1].body);
    expect(payload).toMatchObject({ ...valid, promoCode: "OFFER" });
    expect((await validate(payload)).status).toBe(200);
  });
  it.each([
    { username: "Jane Doe" }, { agreedToTerms: "true" },
    { agreedToTerms: undefined }, { agreedToTaxDisclaimer: false },
  ])("blocks invalid app payload before making an HTTP request: %j", async (patch) => {
    const fetch = vi.fn();
    await expect(mutation(fetch, true)({ ...valid, ...patch })).rejects.toBeInstanceOf(Error);
    expect(fetch).not.toHaveBeenCalled();
  });

  const webhookStart = routes.indexOf('app.post("/api/billing/paystack/webhook"');
  const signatureStart = routes.indexOf("const webhookReceivedAt", webhookStart);
  const signatureEnd = routes.indexOf("const readiness =", signatureStart);
  const secret = "diagnostic-test-key-not-a-real-provider-key";
  const rawBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "diagnostic-only", metadata: { user_id: 123 } } }));
  const signature = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
  function verifyWebhook(body: Buffer | undefined, receivedSignature: string | undefined, key = secret) {
    return compile(`const req = request;
      const res = { code: 200, status(code) { this.code = code; return this; },
        json(body) { return { status: this.code, body }; } };
      ${routes.slice(signatureStart, signatureEnd)}
      return res.json({ signatureVerified: true });`,
    ["request", "process", "crypto", "log"], [
      { body: JSON.parse(rawBody.toString()), rawBody: body, headers: { "x-paystack-signature": receivedSignature } },
      { env: { PAYSTACK_SECRET_KEY: key } }, crypto, () => {},
    ]);
  }
  it("accepts an exact raw-body webhook signature", () => {
    expect(verifyWebhook(rawBody, signature)).toMatchObject({ status: 200, body: { signatureVerified: true } });
  });
  it("rejects missing signature prerequisites with 400", () => {
    for (const result of [verifyWebhook(rawBody, undefined), verifyWebhook(undefined, signature), verifyWebhook(rawBody, signature, "")]) {
      expect(result).toEqual({ status: 400, body: { error: "Invalid signature" } });
    }
  });
  it("rejects the wrong key or modified raw bytes with 400", () => {
    const wrongSignature = crypto.createHmac("sha512", "wrong-key").update(rawBody).digest("hex");
    for (const result of [verifyWebhook(rawBody, wrongSignature), verifyWebhook(Buffer.from(`${rawBody.toString()} `), signature)]) {
      expect(result).toEqual({ status: 400, body: { error: "Invalid signature" } });
    }
  });
});
