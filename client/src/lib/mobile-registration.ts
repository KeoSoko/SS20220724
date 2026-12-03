import { z } from "zod";
import { insertUserSchema } from "@shared/schema";

// Screen size and mobile user agents alone also match ordinary web browsers.
export function isInstalledMobileApp(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const nativeWindow = window as Window & {
    __SIMPLESLIPS_IOS_NATIVE__?: boolean;
    __SIMPLESLIPS_ANDROID_NATIVE__?: boolean;
    Capacitor?: { isNativePlatform?: () => boolean };
    cordova?: unknown;
  };
  if (nativeWindow.__SIMPLESLIPS_IOS_NATIVE__ === true
    || nativeWindow.__SIMPLESLIPS_ANDROID_NATIVE__ === true
    || nativeWindow.Capacitor?.isNativePlatform?.() === true
    || !!nativeWindow.cordova) return true;
  if (typeof document !== "undefined" && document.referrer.startsWith("android-app://")) return true;
  const mobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return mobileDevice && !!standalone;
}

export const mobileUsernameSchema = insertUserSchema.shape.username;

const mobileRegistrationSchema = insertUserSchema.pick({
  username: true, email: true, password: true, fullName: true,
}).extend({
  email: z.string().email("Please enter a valid email address"),
  promoCode: z.string().optional(),
  agreedToTerms: z.literal(true, { errorMap: () => ({ message: "Please agree to the terms and conditions." }) }),
  agreedToTaxDisclaimer: z.literal(true, { errorMap: () => ({ message: "Please acknowledge the tax information disclaimer." }) }),
});

export type MobileRegistrationError = Error & {
  field?: string;
  action?: string;
  suggestion?: string;
  status?: number;
};

export function prepareMobileRegistration(credentials: Record<string, unknown>) {
  const result = mobileRegistrationSchema.safeParse({
    ...credentials,
    username: typeof credentials.username === "string" ? credentials.username.trim() : credentials.username,
    email: typeof credentials.email === "string" ? credentials.email.trim().toLowerCase() : credentials.email,
    promoCode: typeof credentials.promoCode === "string" ? credentials.promoCode.trim() : credentials.promoCode,
  });
  if (!result.success) {
    const issue = result.error.issues[0];
    throw Object.assign(new Error(issue.message), { field: String(issue.path[0]) });
  }
  return result.data;
}

export function mobileRegistrationError(text: string, status: number, statusText: string): MobileRegistrationError {
  const fallback = `Registration failed: ${status} ${statusText}`;
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
  } catch {
    // Non-JSON proxy/server errors still have a useful status fallback.
  }
  const error: MobileRegistrationError = new Error(
    typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : fallback,
  );
  error.status = status;
  if (typeof data.field === "string") error.field = data.field;
  if (typeof data.action === "string") error.action = data.action;
  if (typeof data.suggestion === "string") error.suggestion = data.suggestion;
  return error;
}
