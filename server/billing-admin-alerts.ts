import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { emailService } from "./email-service";
import { createServerLogger } from "./logger";
import type { PaystackRenewalFailureResult } from "./billing-service";

const logger = createServerLogger("billing-admin-alert");
const DAY_MS = 86_400_000;
export const alertFingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Alert {
  scope: string;
  fingerprint: string;
  subject: string;
  body: string;
  userId?: number | null;
  reminderMs?: number;
  details?: Record<string, unknown>;
  silent?: boolean;
}
export interface AlertStore {
  claim(alert: Alert): Promise<number | null>;
  finish(id: number, state: "sent" | "delivery_unconfirmed" | "cleared"): Promise<void>;
}

// One durable claim per logical incident, shared across processes. A crash or an
// uncertain send is deliberately quarantined, not automatically sent twice.
const store: AlertStore = {
  claim: alert => db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('billing_admin_alert'), hashtext(${alert.scope}))`);
    const previous = await tx.execute(sql`
      SELECT event_data, created_at FROM billing_events
      WHERE event_type = 'billing_admin_notification'
        AND event_data->>'scope' = ${alert.scope}
      ORDER BY id DESC LIMIT 1
    `);
    const last = (previous as any).rows?.[0];
    if (last?.event_data?.fingerprint === alert.fingerprint) {
      if (last.event_data.state !== "sent" || !alert.reminderMs
        || Date.now() - new Date(last.created_at).getTime() < alert.reminderMs) return null;
    }
    const result = await tx.execute(sql`
      INSERT INTO billing_events (user_id, event_type, event_data, processed)
      VALUES (${alert.userId ?? null}, 'billing_admin_notification',
        ${JSON.stringify({ scope: alert.scope, fingerprint: alert.fingerprint, state: "sending",
          subject: alert.subject, details: alert.details ?? {} })}::jsonb, false)
      RETURNING id
    `);
    return (result as any).rows[0].id;
  }),
  finish: async (id, state) => {
    await db.execute(sql`
      UPDATE billing_events
      SET event_data = event_data || ${JSON.stringify({ state })}::jsonb, processed = ${state !== "delivery_unconfirmed"}
      WHERE id = ${id} AND event_type = 'billing_admin_notification'
    `);
  },
};

export async function deliverBillingAdmin(
  alert: Alert,
  repository: AlertStore = store,
  send: (subject: string, body: string) => Promise<boolean> = async (subject, body) =>
    emailService ? emailService.sendEmail(process.env.ADMIN_EMAIL || "support@simpleslips.co.za", subject, body) : false,
): Promise<"sent" | "suppressed" | "delivery_unconfirmed" | "cleared"> {
  const id = await repository.claim(alert);
  if (id === null) return "suppressed";
  if (alert.silent) {
    await repository.finish(id, "cleared");
    return "cleared";
  }
  let sent = false;
  try {
    sent = await send(alert.subject, alert.body);
  } catch {
    // Keep only a safe outcome; provider errors can include addresses/credentials.
  }
  await repository.finish(id, sent ? "sent" : "delivery_unconfirmed");
  logger.info("Billing admin notification finished", { alertId: id, state: sent ? "sent" : "delivery_unconfirmed" });
  return sent ? "sent" : "delivery_unconfirmed";
}

// Notification failure must never turn an already-applied payment into a failed
// webhook. An unpersisted claim never sends; a persisted uncertain claim stays.
export async function notifyBillingAdmin(alert: Alert) {
  try { return await deliverBillingAdmin(alert); }
  catch { logger.error("Billing admin notification persistence unavailable"); return "unavailable"; }
}

export function renewalFailureAlert(
  userId: number | null, data: any, result: PaystackRenewalFailureResult,
): Alert | null {
  if (result.outcome === "ignored" || result.outcome === "duplicate") return null;
  const applied = result.outcome === "applied";
  const invoice = result.invoiceCode || data?.invoice_code;
  // No reference/identity guess; account + reason still gives a stable review
  // incident when the provider omitted invoice identity.
  const identity = alertFingerprint([
    userId, result.reason, invoice ?? null,
    data?.subscription?.subscription_code ?? data?.subscription_code ?? null,
    data?.reference ?? null,
  ]);
  return {
    userId,
    scope: `${applied ? "renewal_failure" : "renewal_review"}:${userId}:${identity}`,
    fingerprint: identity,
    details: { outcome: result.outcome, reason: result.reason, invoiceCode: invoice ?? null },
    subject: applied ? "Simple Slips: Payment Failed — confirmed renewal failure"
      : "Simple Slips: Renewal processing needs review",
    body: `Account ID: ${userId ?? "unresolved"}\nOutcome: ${result.outcome}\nReason: ${result.reason}\n` +
      `Invoice: ${invoice || "not supplied"}\n` +
      (applied ? "A due, exact-identity renewal failure was applied locally."
        : "This is an unresolved processing/identity issue, not a confirmed payment decline."),
  };
}

export async function notifyRenewalFailureAdmin(userId: number | null, data: any, result: PaystackRenewalFailureResult) {
  const alert = renewalFailureAlert(userId, data, result);
  if (alert) await notifyBillingAdmin(alert);
}

export function overdueSummaryFingerprint(users: Array<{
  userId: number; nextBillingDate: Date | null; lastPaymentDate: Date | null;
  reconciliationOutcome: string; reconciliationReason: string;
}>) {
  return alertFingerprint([...users].sort((a, b) => a.userId - b.userId).map(u => [
    u.userId, u.nextBillingDate, u.lastPaymentDate, u.reconciliationOutcome,
    // Ignore unstable timeout messages and elapsed-day counters.
    u.reconciliationReason.split(":")[0],
  ]));
}

export const OVERDUE_REMINDER_MS = DAY_MS;
