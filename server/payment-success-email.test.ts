import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn(), error: vi.fn() }));
vi.mock("@sendgrid/mail", () => ({
  MailService: class {
    setApiKey() {}
    send = mocks.send;
  },
}));
vi.mock("./ai-email-assistant.js", () => ({ aiEmailAssistant: {} }));
vi.mock("./logger", () => ({
  createServerLogger: () => ({ error: mocks.error, warn: vi.fn(), info: vi.fn() }),
}));

const payment = {
  email: "billing@example.invalid",
  customerName: "Test Owner",
  planName: "Team Monthly",
  amountMinor: 14901,
  currency: "ZAR",
  reference: "synthetic_reference",
  paidAt: new Date("2026-11-20T08:15:00Z"),
};

let service: import("./email-service").EmailService;
beforeEach(async () => {
  vi.stubEnv("SENDGRID_API_KEY", "SG.synthetic-not-a-real-key");
  vi.stubEnv("NODE_ENV", "production");
  mocks.send.mockReset().mockResolvedValue([{ statusCode: 202 }]);
  mocks.error.mockClear();
  const { EmailService } = await import("./email-service");
  service = new EmailService();
});
afterEach(() => vi.unstubAllEnvs());

describe("payment success notification", () => {
  it("sends branded HTML and text with verified payment details and a public management link", async () => {
    expect(await service.sendPaymentSuccessnotification(payment)).toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const message = mocks.send.mock.calls[0][0];
    expect(message).toMatchObject({
      to: payment.email,
      from: { email: "notifications@simpleslips.co.za", name: "Simple Slips Billing" },
      replyTo: { email: "admin@simpleslips.co.za", name: "Simple Slips Support Team" },
    });
    for (const body of [message.html, message.text]) {
      for (const value of ["Simple Slips Billing", payment.customerName, payment.planName,
        "ZAR", "149,01", payment.reference, "20 November 2026", "10:15",
        "https://simpleslips.app/subscription", "admin@simpleslips.co.za"]) {
        expect(body).toContain(value);
      }
      expect(body).not.toMatch(/automatic renewal (is |has been )?(ready|active|enabled)|will renew/i);
    }
    expect(message).not.toHaveProperty("templateId");
    expect(message).not.toHaveProperty("attachments");
  });

  it("escapes every dynamic HTML field while preserving readable plain text", async () => {
    await service.sendPaymentSuccessnotification({
      ...payment, customerName: `<Owner & "Partner">`, planName: "Team <Gold>",
      reference: `ref<'">&`,
    });
    const { html, text } = mocks.send.mock.calls[0][0];
    expect(html).toContain("&lt;Owner &amp; &quot;Partner&quot;&gt;");
    expect(html).toContain("Team &lt;Gold&gt;");
    expect(html).toContain("ref&lt;&#39;&quot;&gt;&amp;");
    expect(html).not.toContain("<Owner");
    expect(text).toContain(`<Owner & "Partner">`);
    expect(text).toContain(`ref<'">&`);
  });

  it.each([["USD", 12005, "120,05"], ["NGN", 4900, "49,00"], ["ZAR", 0, "0,00"]] as const)(
    "formats verified %s minor units without substituting the plan price",
    async (currency, amountMinor, expected) => {
      await service.sendPaymentSuccessnotification({ ...payment, currency, amountMinor });
      expect(mocks.send.mock.calls[0][0].text).toContain(`${currency}`);
      expect(mocks.send.mock.calls[0][0].text).toContain(expected);
    },
  );

  it("uses configured development origin rather than a customer-controlled link", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("REPLIT_DEV_DOMAIN", "billing-fixture.replit.dev");
    await service.sendPaymentSuccessnotification(payment);
    expect(mocks.send.mock.calls[0][0].text).toContain("https://billing-fixture.replit.dev/subscription");
  });

  it("returns false without attempting delivery when SendGrid is missing", async () => {
    vi.stubEnv("SENDGRID_API_KEY", "");
    expect(await service.sendPaymentSuccessnotification(payment)).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("returns false on rejection, without retries or logging recipient/reference/provider payloads", async () => {
    mocks.send.mockRejectedValue(new Error("sensitive-provider-payload"));
    expect(await service.sendPaymentSuccessnotification(payment)).toBe(false);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.error.mock.calls)).not.toMatch(/sensitive-provider-payload|billing@example|synthetic_reference/);
  });

  it.each([
    { amountMinor: -1 }, { amountMinor: 1.1 }, { amountMinor: NaN },
    { paidAt: new Date("invalid") }, { currency: "<x>" }, { reference: "" },
  ])("fails safely for invalid notification details %j", async (override) => {
    expect(await service.sendPaymentSuccessnotification({ ...payment, ...override })).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
