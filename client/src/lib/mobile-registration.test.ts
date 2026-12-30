import { afterEach, describe, expect, it, vi } from "vitest";
import { isInstalledMobileApp, mobileRegistrationError, prepareMobileRegistration } from "./mobile-registration";

afterEach(() => vi.unstubAllGlobals());

function environment({ ua = "Android", standalone = false, iosStandalone = false, platform = "", touch = 0, referrer = "", native = {} } = {}) {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: standalone }), innerWidth: 375, ...native });
  vi.stubGlobal("navigator", { userAgent: ua, platform, maxTouchPoints: touch, standalone: iosStandalone });
  vi.stubGlobal("document", { referrer });
}

describe("installed mobile signup boundary", () => {
  it.each(["Android", "iPhone", "iPad", "Desktop Chrome"])("leaves ordinary %s browsers unchanged, even at phone width", (ua) => {
    environment({ ua });
    expect(isInstalledMobileApp()).toBe(false);
  });
  it.each(["Android", "iPhone", "iPad"])("detects an installed %s PWA", (ua) => {
    environment({ ua, standalone: true });
    expect(isInstalledMobileApp()).toBe(true);
  });
  it("detects iOS home-screen and iPad desktop-agent PWAs", () => {
    environment({ ua: "iPhone", iosStandalone: true });
    expect(isInstalledMobileApp()).toBe(true);
    environment({ ua: "Macintosh", platform: "MacIntel", touch: 5, standalone: true });
    expect(isInstalledMobileApp()).toBe(true);
  });
  it("leaves desktop installed PWAs unchanged", () => {
    environment({ ua: "Desktop Chrome", standalone: true });
    expect(isInstalledMobileApp()).toBe(false);
  });
  it.each([
    { __SIMPLESLIPS_IOS_NATIVE__: true },
    { __SIMPLESLIPS_ANDROID_NATIVE__: true },
    { Capacitor: { isNativePlatform: () => true } },
    { cordova: {} },
  ])("detects native wrappers: %j", (native) => {
    environment({ native });
    expect(isInstalledMobileApp()).toBe(true);
  });
  it("does not mistake Capacitor's web runtime for an installed app", () => {
    environment({ native: { Capacitor: { isNativePlatform: () => false } } });
    expect(isInstalledMobileApp()).toBe(false);
  });
  it("detects Android trusted-web-activity referrers", () => {
    environment({ referrer: "android-app://za.example.app" });
    expect(isInstalledMobileApp()).toBe(true);
    environment({ referrer: "https://example.test/?next=android-app://fake" });
    expect(isInstalledMobileApp()).toBe(false);
  });
  it("works without a browser environment", () => {
    vi.stubGlobal("window", undefined);
    expect(isInstalledMobileApp()).toBe(false);
  });
});

describe("mobile registration safeguards", () => {
  const valid = { username: "Jane_Doe", email: "jane@example.test", password: "Valid1!a", agreedToTerms: true, agreedToTaxDisclaimer: true };
  it("never trims or changes the password", () => {
    expect(prepareMobileRegistration({ ...valid, password: " Valid1!a " }).password).toBe(" Valid1!a ");
  });
  it.each(["agreedToTerms", "agreedToTaxDisclaimer"])("does not invent consent for %s", (field) => {
    for (const value of [undefined, false, "true", "on", 1]) {
      expect(() => prepareMobileRegistration({ ...valid, [field]: value })).toThrow();
    }
  });
  it.each(["<html>Bad gateway</html>", "null", "[]", "42"])("handles nonstandard error bodies: %s", (body) => {
    expect(mobileRegistrationError(body, 502, "Bad Gateway")).toMatchObject({ message: "Registration failed: 502 Bad Gateway", status: 502 });
  });
  it("retains the field and reason for a server-side 400", () => {
    expect(mobileRegistrationError(JSON.stringify({ message: "Please choose a stronger password.", field: "password" }), 400, "Bad Request"))
      .toMatchObject({ message: "Please choose a stronger password.", field: "password", status: 400 });
  });
});
