import type { Express, Request, Response, NextFunction } from "express";
import { storage } from "./storage";
import { db, pool } from "./db";
import { 
  users, 
  receipts, 
  userSubscriptions, 
  subscriptionPlans,
  paystackSubscriptionIdentities,
  billingEvents, 
  paymentTransactions,
  emailEvents,
  inboundEmailLogs
} from "@shared/schema";
import { and, eq, gt, gte, lt, lte, sql, isNull, isNotNull, desc, asc, or, ilike, count, inArray } from "drizzle-orm";
import { log } from "./vite";
import { billingService } from "./billing-service";
import { emailService } from "./email-service";
import { exportService } from "./export-service";
import { classifyReceiptImageHealth } from "./receipt-image-health";
import { azureStorage } from "./azure-storage";
import OpenAI from "openai";
import {
  GROWTH_BASELINE_DATE,
  growthPercent,
  parseGrowthDashboardInput,
} from "./growth-dashboard-metrics";
import { CAMPAIGN_REGISTRY, LIFECYCLE_CAMPAIGNS, buildCopy, verifyUnsubscribeToken } from "./lifecycle-emails";
import { resolvePublicAppOrigin } from "./public-app-origin";
import { CatchupWorkflowConflict } from "./paystack-catchup";
import { catchupRuntime, catchupEnabledFor } from "./paystack-catchup-runtime";
import { grantComplimentaryAccess } from "./complimentary-access";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: "Forbidden - Admin access required" });
  }
  next();
}

function growthMetric(value: number | null, numerator: number | null, denominator: number | null, note?: string, unit?: "percent") {
  return { available: value !== null, value, numerator, denominator, note: note ?? null, ...(unit ? { unit } : {}) };
}
// This endpoint deliberately uses aggregate rows only. It is kept separate
// from operational dashboards so no user identifiers, emails, or URLs escape.
export async function growthDashboard(req: Request, res: Response) {
  const input = parseGrowthDashboardInput(req.query as Record<string, unknown>);
  if ("error" in input) return res.status(400).json({ error: input.error });
  const { from, to, timezone, cohort } = input;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  try {
    const result = await pool.query<{
      signups: string; first7: string; third7: string; verified: string; paid: string; paid_active: string;
      paid_0: string; paid_1_2: string; paid_3plus: string; segment_0: string; segment_1_2: string; segment_3plus: string;
      d1: string; d7: string; d30: string; d1_den: string; d7_den: string; d30_den: string;
      median_first_receipt_hours: string | null;
    }>(`
      WITH cohort AS (
        SELECT u.id, u.created_at, u.email_verified_at, av.visitor_id IS NOT NULL AS attributed
        FROM users u LEFT JOIN attribution_visitors av ON av.user_id = u.id
        WHERE NOT u.is_admin
          AND u.created_at >= ($1::date::timestamp AT TIME ZONE $3)
          AND u.created_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
      ), filtered AS (
        SELECT * FROM cohort WHERE $4 = 'all' OR ($4 = 'attributed' AND attributed) OR ($4 = 'unattributed' AND NOT attributed)
      ), receipt_counts AS (
        SELECT f.id, COUNT(r.id)::int AS total_receipts,
          MIN(r.created_at) AS first_receipt_at,
          (ARRAY_AGG(r.created_at ORDER BY r.created_at))[3] AS third_receipt_at
        FROM filtered f LEFT JOIN receipts r ON r.user_id = f.id GROUP BY f.id
      ), paid AS (
        SELECT DISTINCT pt.user_id FROM payment_transactions pt
        WHERE pt.status = 'completed' AND pt.amount > 0
      )
      SELECT COUNT(*)::text signups,
        COUNT(*) FILTER (WHERE rc.first_receipt_at < f.created_at + INTERVAL '7 days')::text first7,
        COUNT(*) FILTER (WHERE rc.third_receipt_at < f.created_at + INTERVAL '7 days')::text third7,
        COUNT(*) FILTER (WHERE f.email_verified_at IS NOT NULL)::text verified,
        COUNT(*) FILTER (WHERE p.user_id IS NOT NULL)::text paid,
        COUNT(*) FILTER (WHERE p.user_id IS NOT NULL AND rc.first_receipt_at < f.created_at + INTERVAL '7 days')::text paid_active,
        COUNT(*) FILTER (WHERE p.user_id IS NOT NULL AND rc.total_receipts = 0)::text paid_0,
        COUNT(*) FILTER (WHERE p.user_id IS NOT NULL AND rc.total_receipts BETWEEN 1 AND 2)::text paid_1_2,
        COUNT(*) FILTER (WHERE p.user_id IS NOT NULL AND rc.total_receipts >= 3)::text paid_3plus,
        COUNT(*) FILTER (WHERE rc.total_receipts = 0)::text segment_0,
        COUNT(*) FILTER (WHERE rc.total_receipts BETWEEN 1 AND 2)::text segment_1_2,
        COUNT(*) FILTER (WHERE rc.total_receipts >= 3)::text segment_3plus,
        COUNT(*) FILTER (WHERE (f.created_at AT TIME ZONE $3)::date <= LEAST((NOW() AT TIME ZONE $3)::date, $2::date) - 1 AND EXISTS (SELECT 1 FROM receipts r WHERE r.user_id=f.id AND (r.created_at AT TIME ZONE $3)::date = (f.created_at AT TIME ZONE $3)::date + 1))::text d1,
        COUNT(*) FILTER (WHERE (f.created_at AT TIME ZONE $3)::date <= LEAST((NOW() AT TIME ZONE $3)::date, $2::date) - 7 AND EXISTS (SELECT 1 FROM receipts r WHERE r.user_id=f.id AND (r.created_at AT TIME ZONE $3)::date = (f.created_at AT TIME ZONE $3)::date + 7))::text d7,
        COUNT(*) FILTER (WHERE (f.created_at AT TIME ZONE $3)::date <= LEAST((NOW() AT TIME ZONE $3)::date, $2::date) - 30 AND EXISTS (SELECT 1 FROM receipts r WHERE r.user_id=f.id AND (r.created_at AT TIME ZONE $3)::date = (f.created_at AT TIME ZONE $3)::date + 30))::text d30,
        COUNT(*) FILTER (WHERE (f.created_at AT TIME ZONE $3)::date <= LEAST((NOW() AT TIME ZONE $3)::date, $2::date) - 1)::text d1_den,
        COUNT(*) FILTER (WHERE (f.created_at AT TIME ZONE $3)::date <= LEAST((NOW() AT TIME ZONE $3)::date, $2::date) - 7)::text d7_den,
        COUNT(*) FILTER (WHERE (f.created_at AT TIME ZONE $3)::date <= LEAST((NOW() AT TIME ZONE $3)::date, $2::date) - 30)::text d30_den,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (rc.first_receipt_at - f.created_at)) / 3600)
          FILTER (WHERE rc.first_receipt_at IS NOT NULL)::text median_first_receipt_hours
      FROM filtered f JOIN receipt_counts rc ON rc.id=f.id LEFT JOIN paid p ON p.user_id=f.id`,
      [from, to, timezone, cohort],
    );
    const r = result.rows[0];
    const n = (key: keyof typeof r) => Number(r?.[key] ?? 0);
    const signups = n("signups"), first7 = n("first7"), third7 = n("third7"), paid = n("paid");
    const attribution = await pool.query<{ source: string; medium: string; campaign: string; visitors: string; signups: string; activated: string; paid: string }>(
      `SELECT COALESCE(NULLIF(av.first_touch->>'utm_source',''), CASE WHEN av.first_touch->>'channel' = 'direct' THEN 'direct' ELSE 'unknown' END) AS source,
              COALESCE(NULLIF(av.first_touch->>'utm_medium',''), 'unknown') AS medium,
              COALESCE(NULLIF(av.first_touch->>'utm_campaign',''), 'unknown') AS campaign,
              COUNT(*)::text visitors, COUNT(av.user_id)::text signups,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM receipts r WHERE r.user_id=av.user_id AND r.created_at < u.created_at + INTERVAL '7 days'))::text activated,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.user_id=av.user_id AND pt.status='completed' AND pt.amount > 0))::text paid
       FROM attribution_visitors av
       LEFT JOIN users u ON u.id=av.user_id AND NOT u.is_admin
       WHERE av.first_seen_at >= ($1::date::timestamp AT TIME ZONE $3)
         AND av.first_seen_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
         AND av.first_seen_at >= ($4::date::timestamp AT TIME ZONE $3)
       GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 50`, [from, to, timezone, GROWTH_BASELINE_DATE],
    );
    const retentionNote = "Only cohort members mature by the report end/current local day are included.";
    const percent = (numerator: number, denominator: number) =>
      growthMetric(denominator > 0 ? growthPercent(numerator, denominator) : null, numerator, denominator, denominator > 0 ? undefined : "No eligible cohort members.", "percent");
    const visitorPartial = from < GROWTH_BASELINE_DATE;
    const measuredVisitors = attribution.rows.reduce((total, row) => total + Number(row.visitors), 0);
    return res.json({
      meta: { from, to, timezone, baselineDate: GROWTH_BASELINE_DATE, incomplete: visitorPartial, notes: visitorPartial ? ["Attribution collection began 2026-09-08; visitor data is partial before that date."] : [] },
      summary: {
        measuredVisitors: growthMetric(measuredVisitors, null, null, visitorPartial ? "Partial: captured attribution begins on baseline date." : "Unique first-party visitors captured in the selected range."),
        signups: growthMetric(signups, signups, signups),
        firstReceiptWithin7Days: percent(first7, signups),
        thirdReceiptWithin7Days: percent(third7, signups),
        verifiedEmail: percent(n("verified"), signups),
        paidConversionOverall: percent(paid, signups),
        activationToPaid: percent(n("paid_active"), first7),
        medianTimeToFirstReceiptHours: growthMetric(r?.median_first_receipt_hours === null ? null : Number(r?.median_first_receipt_hours), null, null, "Hours from signup to the first persisted receipt."),
      },
      funnel: [
        { key: "visitors", label: "Measured visitors", count: measuredVisitors, available: true, denominator: measuredVisitors },
        { key: "signups", label: "Signups", count: signups, available: true, denominator: visitorPartial || measuredVisitors === 0 ? null : measuredVisitors },
        { key: "firstReceipt7d", label: "First receipt within 7 days", count: first7, available: true, denominator: signups },
        { key: "thirdReceipt7d", label: "Third receipt within 7 days", count: third7, available: true, denominator: signups },
        { key: "paid", label: "Paid", count: paid, available: true, denominator: signups },
      ],
      retention: [["D1", "d1", "d1_den"], ["D7", "d7", "d7_den"], ["D30", "d30", "d30_den"]].map(([day, numerator, denominator]) => ({ day, ...percent(n(numerator as keyof typeof r), n(denominator as keyof typeof r)), note: retentionNote })),
      paidByReceiptSegment: [
        { segment: "0 receipts", ...percent(n("paid_0"), n("segment_0")) },
        { segment: "1–2 receipts (explicitly resolves requested 1 segment)", ...percent(n("paid_1_2"), n("segment_1_2")) },
        { segment: "3+ receipts", ...percent(n("paid_3plus"), n("segment_3plus")) },
      ],
      breakdown: attribution.rows.map((x) => ({ source: x.source, medium: x.medium, campaign: x.campaign, visitors: Number(x.visitors), signups: Number(x.signups), activated: Number(x.activated), paid: Number(x.paid) })),
      definitions: [
        { key: "cohort", label: "Signup cohort", definition: "Non-admin users whose account was created inside the selected local-calendar range.", denominator: "All eligible signups after the selected attribution filter." },
        { key: "activation", label: "First-slip activation", definition: "The first persisted receipt was saved within 7 × 24 hours after signup.", denominator: "Eligible signups in the selected cohort." },
        { key: "coreActivation", label: "Three-slip core activation", definition: "The third persisted receipt was saved within 7 × 24 hours after signup.", denominator: "Eligible signups in the selected cohort." },
        { key: "verified", label: "Verified-email rate", definition: "Email verification has a server-owned completion timestamp.", denominator: "Eligible signups in the selected cohort." },
        { key: "paid", label: "Paid conversion", definition: "At least one completed positive-amount payment transaction; free trials never qualify.", denominator: "Eligible signups, or the displayed receipt segment for segmented rates." },
        { key: "activationPaid", label: "Activation-to-paid", definition: "Paid users among accounts that reached first-slip activation within seven days.", denominator: "Users reaching first-slip activation within seven days." },
        { key: "retention", label: "D1 / D7 / D30 retention", definition: "At least one receipt saved on the exact Johannesburg-local calendar day 1, 7, or 30 after signup. Only cohorts mature enough to reach that day are included.", denominator: "Eligible cohort members mature for the selected retention day." },
        { key: "visitors", label: "Measured visitors", definition: "First-party visitor IDs recorded after the attribution baseline. No cookie, full referrer URL, query string, or PII is stored.", denominator: "Not a percentage." },
      ],
    });
  } catch (error) {
    log(`Growth dashboard failed: ${error}`, "admin");
    return res.status(500).json({ error: "Failed to retrieve growth dashboard" });
  }
}

function parseManualPaystackIdentityRepairInput(req: Request) {
  const billingOwnerUserId = Number.parseInt(req.params.userId, 10);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const allowedFields = new Set([
    "billingOwnerUserId",
    "subscriptionCode",
    "customerCode",
    "planCode",
    "previouslyDisabledDuplicateSubscriptionCode",
    "confirmed",
  ]);
  if (
    !Number.isInteger(billingOwnerUserId)
    || billingOwnerUserId <= 0
    || Object.keys(body).some((key) => !allowedFields.has(key))
    || (body.billingOwnerUserId !== undefined && body.billingOwnerUserId !== billingOwnerUserId)
    || typeof body.subscriptionCode !== "string"
    || typeof body.customerCode !== "string"
    || typeof body.planCode !== "string"
  ) {
    return null;
  }

  return {
    billingOwnerUserId,
    subscriptionCode: body.subscriptionCode.trim(),
    customerCode: body.customerCode.trim(),
    planCode: body.planCode.trim(),
    previouslyDisabledDuplicateSubscriptionCode: typeof body.previouslyDisabledDuplicateSubscriptionCode === "string"
      ? body.previouslyDisabledDuplicateSubscriptionCode.trim()
      : undefined,
  };
}

function parseMissingPaystackCustomerIdentityRepairInput(req: Request) {
  const billingOwnerUserId = Number.parseInt(req.params.userId, 10);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const allowedFields = new Set([
    "billingOwnerUserId", "subscriptionCode", "customerCode", "planCode", "confirmed", "previewFingerprint",
  ]);
  if (!Number.isInteger(billingOwnerUserId) || billingOwnerUserId <= 0
    || Object.keys(body).some((key) => !allowedFields.has(key))
    || (body.billingOwnerUserId !== undefined && body.billingOwnerUserId !== billingOwnerUserId)
    || typeof body.subscriptionCode !== "string"
    || typeof body.customerCode !== "string"
    || typeof body.planCode !== "string") return null;
  return {
    billingOwnerUserId,
    subscriptionCode: body.subscriptionCode.trim(),
    customerCode: body.customerCode.trim(),
    planCode: body.planCode.trim(),
  };
}

function parseManualLegacyPaystackAccountingInput(req: Request) {
  const billingOwnerUserId = Number.parseInt(req.params.userId, 10);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const allowedFields = new Set([
    "billingOwnerUserId",
    "localSubscriptionId",
    "identityId",
    "reference",
    "subscriptionCode",
    "customerCode",
    "planCode",
    "confirmed",
    "previewFingerprint",
  ]);
  if (!Number.isInteger(billingOwnerUserId)
    || billingOwnerUserId <= 0
    || Object.keys(body).some((key) => !allowedFields.has(key))
    || (body.billingOwnerUserId !== undefined && body.billingOwnerUserId !== billingOwnerUserId)
    || !Number.isInteger(body.localSubscriptionId)
    || !Number.isInteger(body.identityId)
    || typeof body.reference !== "string"
    || typeof body.subscriptionCode !== "string"
    || typeof body.customerCode !== "string"
    || typeof body.planCode !== "string") {
    return null;
  }
  return {
    billingOwnerUserId,
    localSubscriptionId: body.localSubscriptionId,
    identityId: body.identityId,
    reference: body.reference.trim(),
    subscriptionCode: body.subscriptionCode.trim(),
    customerCode: body.customerCode.trim(),
    planCode: body.planCode.trim(),
  };
}

function parseLegacyPaystackRenewalSettlementInput(req: Request) {
  const billingOwnerUserId = Number.parseInt(req.params.userId, 10);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const allowedFields = new Set([
    "billingOwnerUserId", "localSubscriptionId", "identityId", "reference",
    "subscriptionCode", "customerCode", "planCode", "reviewedBoundary",
    "confirmed", "previewFingerprint",
  ]);
  if (!Number.isInteger(billingOwnerUserId)
    || billingOwnerUserId <= 0
    || Object.keys(body).some((key) => !allowedFields.has(key))
    || (body.billingOwnerUserId !== undefined && body.billingOwnerUserId !== billingOwnerUserId)
    || !Number.isInteger(body.localSubscriptionId)
    || !Number.isInteger(body.identityId)
    || typeof body.reference !== "string"
    || typeof body.subscriptionCode !== "string"
    || typeof body.customerCode !== "string"
    || typeof body.planCode !== "string") return null;
  const base = {
    billingOwnerUserId,
    localSubscriptionId: body.localSubscriptionId,
    identityId: body.identityId,
    reference: body.reference.trim(),
    subscriptionCode: body.subscriptionCode.trim(),
    customerCode: body.customerCode.trim(),
    planCode: body.planCode.trim(),
  };
  if (body.reviewedBoundary === undefined) return base;
  if (!body.reviewedBoundary || typeof body.reviewedBoundary !== "object") return null;
  const review = body.reviewedBoundary as Record<string, unknown>;
  const allowedReviewFields = new Set([
    "reason", "invoiceCode", "expectedLocalBoundary",
    "expectedProviderPeriodStart", "expectedProviderPeriodEnd",
  ]);
  if (Object.keys(review).some((key) => !allowedReviewFields.has(key))
    || review.reason !== "legacy_paid_at_boundary_drift"
    || typeof review.invoiceCode !== "string"
    || typeof review.expectedLocalBoundary !== "string"
    || typeof review.expectedProviderPeriodStart !== "string"
    || typeof review.expectedProviderPeriodEnd !== "string") return null;
  return {
    ...base,
    reviewedBoundary: {
      reason: "legacy_paid_at_boundary_drift" as const,
      invoiceCode: review.invoiceCode.trim(),
      expectedLocalBoundary: review.expectedLocalBoundary,
      expectedProviderPeriodStart: review.expectedProviderPeriodStart,
      expectedProviderPeriodEnd: review.expectedProviderPeriodEnd,
    },
  };
}

export function registerAdminRoutes(app: Express) {
  app.post("/api/admin/users/:userId/complimentary-access", requireAdmin, async (req, res) => {
    const userId = Number(req.params.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) return res.status(400).json({ error: "invalid_user" });
    try { return res.json(await grantComplimentaryAccess(userId, req.body, req.user!.id)); }
    catch { return res.status(409).json({ error: "complimentary_access_not_applied", message: "Grant stopped. Check account status, date, reason and production write permissions." }); }
  });
  // Feature and owner allowlist are disabled by default. Preview never charges.
  for (const operation of ["preview", "execute"] as const) {
    app.post(`/api/admin/users/:userId/paystack-catchup/${operation}`, requireAdmin, async (req, res) => {
      const userId = Number(req.params.userId);
      const subscriptionId = req.body?.subscriptionId;
      const invoiceCode = req.body?.invoiceCode;
      if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(subscriptionId) || subscriptionId <= 0
        || typeof invoiceCode !== "string" || !/^INV_[A-Za-z0-9]+$/.test(invoiceCode)) {
        return res.status(400).json({ error: "Invalid catch-up payment target" });
      }
      if (!catchupEnabledFor(userId)) return res.status(503).json({ error: "Catch-up payments are disabled for this account" });
      if (operation === "execute" && (req.body?.confirmed !== true || typeof req.body?.confirmationToken !== "string")) {
        return res.status(400).json({ error: "Explicit confirmation and a current preview token are required" });
      }
      try {
        const input = { userId, subscriptionId, invoiceCode };
        const service = await catchupRuntime(input);
        const result = operation === "preview" ? await service.preview(input)
          : await service.execute(input, req.body.confirmationToken, req.body.confirmed, req.user!.id);
        return res.json(result);
      } catch (error) {
        // Never echo provider responses, authorization codes, secrets, or raw
        // database errors. Only our controlled reason codes may leave here.
        const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "catchup_preflight_or_verification_failed";
        return res.status(409).json({ outcome: "manual_review_required", reason,
          message: "No automatic retry will be made. Verify the stable reference before any further collection." });
      }
    });
  }
  app.get("/api/admin/growth-dashboard", requireAdmin, growthDashboard);
  app.get("/api/admin/lifecycle-email/status", requireAdmin, async (_req, res) => {
    try {
      const rows = await pool.query<{ campaign_key: string; status: string; count: string }>(
        "SELECT campaign_key,status,COUNT(*)::text count FROM lifecycle_deliveries GROUP BY campaign_key,status");
      const latest = await pool.query<{ started_at: Date; completed_at: Date | null }>(
        "SELECT started_at,completed_at FROM lifecycle_scheduler_runs ORDER BY started_at DESC LIMIT 1");
      const next = await pool.query<{ due_at: Date | null }>(
        "SELECT MIN(due_at) due_at FROM lifecycle_deliveries WHERE status IN ('eligible','retry')");
      const countFor = (key: string, status: string) => Number(rows.rows.find(r => r.campaign_key === key && r.status === status)?.count || 0);
      return res.json({
        meta: { masterEnabled: process.env.LIFECYCLE_EMAILS_ENABLED === "true", rolloutBaseline: "2026-09-09T00:00:00.000Z", timezone: "Africa/Johannesburg", quietHours: "20:00–08:00", marketingCap: "Maximum 2 lifecycle marketing emails per rolling 7 days", lastRunAt: latest.rows[0]?.started_at ?? null, nextRunAt: next.rows[0]?.due_at ?? null },
        campaigns: LIFECYCLE_CAMPAIGNS.map(key => {
          const campaign = CAMPAIGN_REGISTRY[key];
          return { key, name: campaign.name, version: campaign.version, classification: campaign.kind, enabled: process.env.LIFECYCLE_EMAILS_ENABLED === "true" && process.env[campaign.envFlag] === "true", managedExternally: !!campaign.managedExternally, trigger: campaign.trigger, delay: campaign.delay, eligible: countFor(key, "eligible"), sent: countFor(key, "sent"), suppressed: countFor(key, "suppressed"), failed: countFor(key, "failed") + countFor(key, "uncertain"), lastRunAt: latest.rows[0]?.started_at ?? null, nextRunAt: next.rows[0]?.due_at ?? null, definition: campaign.definition };
        }),
        definitions: [
          { label: "Transactional", definition: "Account-access mail such as verification is not blocked by lifecycle marketing opt-out. Existing password-reset, security, receipt, billing and legal mail remains unchanged." },
          { label: "Marketing suppression", definition: "Lifecycle marketing honours opt-out, unsubscribe, complaint, hard-bounce, quiet-hour and frequency-cap rules." },
          { label: "Uncertain delivery", definition: "If a worker loses certainty after an external send begins, the row is never automatically retried, preventing duplicate mail." },
          { label: "Rollout cohort", definition: "Only accounts created on or after 9 September 2026 are eligible unless a deliberate future backfill is designed." },
        ],
      });
    } catch { return res.status(503).json({ error: "Lifecycle status unavailable" }); }
  });
  app.post("/api/admin/lifecycle-email/preview", requireAdmin, (req, res) => {
    const campaign = req.body?.campaignKey as typeof LIFECYCLE_CAMPAIGNS[number];
    if (!LIFECYCLE_CAMPAIGNS.includes(campaign)) return res.status(400).json({ error: "Invalid campaign" });
    const copy = buildCopy(campaign, "Thandi", resolvePublicAppOrigin());
    return res.json({ subject: copy.subject, preheader: copy.preheader, text: copy.text, html: copy.html, templateMode: process.env[CAMPAIGN_REGISTRY[campaign].templateEnv] ? "Configured dynamic template" : "Safe inline fallback", syntheticDataNotice: "Synthetic preview only. No customer data was loaded and no email was sent." });
  });
  // Public one-click endpoint only changes lifecycle marketing preference.
  const unsubscribeLifecycleMarketing = async (req: Request, res: Response) => {
    const userId = verifyUnsubscribeToken(String(req.query.token || ""));
    if (!userId) return res.status(400).send("Invalid unsubscribe link");
    await pool.query("INSERT INTO lifecycle_preferences (user_id,marketing_opted_out,updated_at) VALUES ($1,true,now()) ON CONFLICT (user_id) DO UPDATE SET marketing_opted_out=true,updated_at=now()", [userId]);
    return res.status(200).send("You have been unsubscribed from marketing emails.");
  };
  app.get("/api/lifecycle-email/unsubscribe", unsubscribeLifecycleMarketing);
  app.post("/api/lifecycle-email/unsubscribe", unsubscribeLifecycleMarketing);

  
  // ========================================
  // SYSTEM HEALTH METRICS
  // ========================================
  app.get("/api/admin/command-center/health", requireAdmin, async (req, res) => {
    try {
      const now = new Date();
      const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      const fortyEightHoursAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);

      const [
        totalUsersResult,
        unverifiedUsersResult,
        stuckTrialUsersResult,
        failedSubscriptions24hResult,
        failedSubscriptions7dResult,
        failedWebhooks24hResult,
        azureFailuresResult,
        emailFailuresResult,
        overdueRenewalsResult,
        webhookCountResult
      ] = await Promise.all([
        db.select({ count: count() }).from(users),
        db.select({ count: count() }).from(users).where(eq(users.isEmailVerified, false)),
        db.select({ count: count() })
          .from(userSubscriptions)
          .where(
            and(
              eq(userSubscriptions.status, 'trial'),
              isNotNull(userSubscriptions.trialEndDate),
              gte(userSubscriptions.trialEndDate, thirtyDaysAgo),
              lt(userSubscriptions.trialEndDate, now)
            )
          ),
        db.select({ count: count() })
          .from(billingEvents)
          .where(
            and(
              eq(billingEvents.eventType, 'payment_failed'),
              gte(billingEvents.createdAt, twentyFourHoursAgo)
            )
          ),
        db.select({ count: count() })
          .from(billingEvents)
          .where(
            and(
              eq(billingEvents.eventType, 'payment_failed'),
              gte(billingEvents.createdAt, sevenDaysAgo)
            )
          ),
        db.select({ count: count() })
          .from(billingEvents)
          .where(
            and(
              or(
                eq(billingEvents.eventType, 'paystack_webhook_failed'),
                eq(billingEvents.eventType, 'paystack_webhook_failed_user_resolution')
              ),
              gte(billingEvents.createdAt, twentyFourHoursAgo)
            )
          ),
        db.select({ count: count() })
          .from(receipts)
          .where(
            and(
              sql`blob_url LIKE '/uploads/%'`,
              gte(receipts.createdAt, sevenDaysAgo)
            )
          ),
        db.select({ count: count() })
          .from(emailEvents)
          .where(
            and(
              or(
                eq(emailEvents.eventType, 'bounce'),
                eq(emailEvents.eventType, 'dropped'),
                eq(emailEvents.eventType, 'deferred')
              ),
              gte(emailEvents.createdAt, sevenDaysAgo)
            )
          ),
        db.select({ count: count() })
          .from(userSubscriptions)
          .where(
            and(
              eq(userSubscriptions.status, 'active'),
              lt(userSubscriptions.nextBillingDate, now)
            )
          ),
        db.select({ count: count() })
          .from(billingEvents)
          .where(
            and(
              eq(billingEvents.eventType, 'paystack_webhook_received'),
              gte(billingEvents.createdAt, fortyEightHoursAgo)
            )
          )
      ]);

      const overdueCount = overdueRenewalsResult[0]?.count || 0;
      const webhookCount = webhookCountResult[0]?.count || 0;

      res.json({
        totalUsers: totalUsersResult[0]?.count || 0,
        unverifiedUsers: unverifiedUsersResult[0]?.count || 0,
        stuckTrialUsers: stuckTrialUsersResult[0]?.count || 0,
        failedSubscriptions24h: failedSubscriptions24hResult[0]?.count || 0,
        failedSubscriptions7d: failedSubscriptions7dResult[0]?.count || 0,
        failedWebhooks24h: failedWebhooks24hResult[0]?.count || 0,
        azureFailures7d: azureFailuresResult[0]?.count || 0,
        emailFailures7d: emailFailuresResult[0]?.count || 0,
        overdueRenewals: overdueCount,
        webhookStale: webhookCount === 0
      });
    } catch (error: any) {
      log(`Error in /api/admin/command-center/health: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to get system health" });
    }
  });

  // ========================================
  // USER SEARCH WITH METRICS (supports text search OR filter)
  // ========================================
  app.get("/api/admin/users/search", requireAdmin, async (req, res) => {
    try {
      const query = (req.query.query as string)?.trim();
      const filter = (req.query.filter as string)?.trim();
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 50));
      const offset = (page - 1) * limit;
      
      // Must have either query or filter
      if (!query && !filter) {
        return res.status(400).json({ error: "Search query or filter required" });
      }

      const now = new Date();
      const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      let searchResults: Array<{
        id: number;
        email: string | null;
        username: string;
        createdAt: Date;
        lastLogin: Date | null;
        isEmailVerified: boolean | null;
        trialEndDate: Date | null;
      }>;
      let totalCount = 0;

      // Filter mode - predefined filters by health card type
      if (filter) {
        const validFilters = ['all', 'unverified', 'stuck_trials', 'failed_24h', 'failed_7d', 'webhooks_24h', 'azure_failures', 'email_failures', 'overdue_renewals', 'webhook_stale'];
        if (!validFilters.includes(filter)) {
          return res.status(400).json({ error: `Invalid filter. Must be one of: ${validFilters.join(', ')}` });
        }

        switch (filter) {
          case 'all':
            // Get total count
            const allCountResult = await db.select({ count: count() }).from(users);
            totalCount = allCountResult[0]?.count || 0;
            
            searchResults = await db.select({
              id: users.id,
              email: users.email,
              username: users.username,
              createdAt: users.createdAt,
              lastLogin: users.lastLogin,
              isEmailVerified: users.isEmailVerified,
              trialEndDate: users.trialEndDate
            })
            .from(users)
            .orderBy(desc(users.createdAt))
            .limit(limit)
            .offset(offset);
            break;

          case 'unverified':
            // Get total count
            const unverifiedCountResult = await db.select({ count: count() }).from(users).where(eq(users.isEmailVerified, false));
            totalCount = unverifiedCountResult[0]?.count || 0;
            
            searchResults = await db.select({
              id: users.id,
              email: users.email,
              username: users.username,
              createdAt: users.createdAt,
              lastLogin: users.lastLogin,
              isEmailVerified: users.isEmailVerified,
              trialEndDate: users.trialEndDate
            })
            .from(users)
            .where(eq(users.isEmailVerified, false))
            .orderBy(desc(users.createdAt))
            .limit(limit)
            .offset(offset);
            break;

          case 'stuck_trials':
            // Recent, genuinely expired trials only. Historical user-level trial
            // dates are retained after conversion and must not classify paying
            // customers or long-abandoned accounts as urgent churn.
            const stuckTrialsCountResult = await db.select({ count: count() }).from(userSubscriptions).where(
              and(
                eq(userSubscriptions.status, 'trial'),
                isNotNull(userSubscriptions.trialEndDate),
                gte(userSubscriptions.trialEndDate, thirtyDaysAgo),
                lt(userSubscriptions.trialEndDate, now)
              )
            );
            totalCount = stuckTrialsCountResult[0]?.count || 0;
            
            searchResults = await db.select({
              id: users.id,
              email: users.email,
              username: users.username,
              createdAt: users.createdAt,
              lastLogin: users.lastLogin,
              isEmailVerified: users.isEmailVerified,
              trialEndDate: userSubscriptions.trialEndDate
            })
            .from(users)
            .innerJoin(userSubscriptions, eq(userSubscriptions.userId, users.id))
            .where(
              and(
                eq(userSubscriptions.status, 'trial'),
                isNotNull(userSubscriptions.trialEndDate),
                gte(userSubscriptions.trialEndDate, thirtyDaysAgo),
                lt(userSubscriptions.trialEndDate, now)
              )
            )
            .orderBy(desc(userSubscriptions.trialEndDate))
            .limit(limit)
            .offset(offset);
            break;

          case 'failed_24h':
            // Get all distinct user IDs with payment failures in last 24h
            const failed24hUserIds = await db.selectDistinct({ userId: billingEvents.userId })
              .from(billingEvents)
              .where(
                and(
                  eq(billingEvents.eventType, 'payment_failed'),
                  gte(billingEvents.createdAt, twentyFourHoursAgo)
                )
              );
            
            totalCount = failed24hUserIds.length;
            
            if (failed24hUserIds.length === 0) {
              searchResults = [];
            } else {
              searchResults = await db.select({
                id: users.id,
                email: users.email,
                username: users.username,
                createdAt: users.createdAt,
                lastLogin: users.lastLogin,
                isEmailVerified: users.isEmailVerified,
                trialEndDate: users.trialEndDate
              })
              .from(users)
              .where(sql`${users.id} IN (${sql.join(failed24hUserIds.map(u => sql`${u.userId}`), sql`, `)})`)
              .orderBy(desc(users.createdAt))
              .limit(limit)
              .offset(offset);
            }
            break;

          case 'failed_7d':
            // Get all distinct user IDs with payment failures in last 7 days
            const failed7dUserIds = await db.selectDistinct({ userId: billingEvents.userId })
              .from(billingEvents)
              .where(
                and(
                  eq(billingEvents.eventType, 'payment_failed'),
                  gte(billingEvents.createdAt, sevenDaysAgo)
                )
              );
            
            totalCount = failed7dUserIds.length;
            
            if (failed7dUserIds.length === 0) {
              searchResults = [];
            } else {
              searchResults = await db.select({
                id: users.id,
                email: users.email,
                username: users.username,
                createdAt: users.createdAt,
                lastLogin: users.lastLogin,
                isEmailVerified: users.isEmailVerified,
                trialEndDate: users.trialEndDate
              })
              .from(users)
              .where(sql`${users.id} IN (${sql.join(failed7dUserIds.map(u => sql`${u.userId}`), sql`, `)})`)
              .orderBy(desc(users.createdAt))
              .limit(limit)
              .offset(offset);
            }
            break;

          case 'webhooks_24h':
            // Get all distinct user IDs with webhook failures in last 24h
            const webhook24hUserIds = await db.selectDistinct({ userId: billingEvents.userId })
              .from(billingEvents)
              .where(
                and(
                  or(
                    eq(billingEvents.eventType, 'paystack_webhook_failed'),
                    eq(billingEvents.eventType, 'paystack_webhook_failed_user_resolution')
                  ),
                  gte(billingEvents.createdAt, twentyFourHoursAgo)
                )
              );
            
            totalCount = webhook24hUserIds.length;
            
            if (webhook24hUserIds.length === 0) {
              searchResults = [];
            } else {
              searchResults = await db.select({
                id: users.id,
                email: users.email,
                username: users.username,
                createdAt: users.createdAt,
                lastLogin: users.lastLogin,
                isEmailVerified: users.isEmailVerified,
                trialEndDate: users.trialEndDate
              })
              .from(users)
              .where(sql`${users.id} IN (${sql.join(webhook24hUserIds.map(u => sql`${u.userId}`), sql`, `)})`)
              .orderBy(desc(users.createdAt))
              .limit(limit)
              .offset(offset);
            }
            break;

          case 'azure_failures':
            // Get all distinct user IDs with Azure upload failures
            const azureFailUserIds = await db.selectDistinct({ userId: receipts.userId })
              .from(receipts)
              .where(sql`blob_url LIKE '/uploads/%'`);
            
            totalCount = azureFailUserIds.length;
            
            if (azureFailUserIds.length === 0) {
              searchResults = [];
            } else {
              searchResults = await db.select({
                id: users.id,
                email: users.email,
                username: users.username,
                createdAt: users.createdAt,
                lastLogin: users.lastLogin,
                isEmailVerified: users.isEmailVerified,
                trialEndDate: users.trialEndDate
              })
              .from(users)
              .where(sql`${users.id} IN (${sql.join(azureFailUserIds.map(u => sql`${u.userId}`), sql`, `)})`)
              .orderBy(desc(users.createdAt))
              .limit(limit)
              .offset(offset);
            }
            break;

          case 'email_failures':
            // Get all distinct user IDs with email delivery failures in last 7 days
            const emailFailUserIds = await db.selectDistinct({ userId: emailEvents.userId })
              .from(emailEvents)
              .where(
                and(
                  or(
                    eq(emailEvents.eventType, 'bounce'),
                    eq(emailEvents.eventType, 'dropped'),
                    eq(emailEvents.eventType, 'deferred')
                  ),
                  gte(emailEvents.createdAt, sevenDaysAgo)
                )
              );
            
            totalCount = emailFailUserIds.length;
            
            if (emailFailUserIds.length === 0) {
              searchResults = [];
            } else {
              searchResults = await db.select({
                id: users.id,
                email: users.email,
                username: users.username,
                createdAt: users.createdAt,
                lastLogin: users.lastLogin,
                isEmailVerified: users.isEmailVerified,
                trialEndDate: users.trialEndDate
              })
              .from(users)
              .where(sql`${users.id} IN (${sql.join(emailFailUserIds.map(u => sql`${u.userId}`), sql`, `)})`)
              .orderBy(desc(users.createdAt))
              .limit(limit)
              .offset(offset);
            }
            break;

          case 'overdue_renewals': {
            const overdueUserIds = await db.select({ userId: userSubscriptions.userId })
              .from(userSubscriptions)
              .where(
                and(
                  eq(userSubscriptions.status, 'active'),
                  lt(userSubscriptions.nextBillingDate, now)
                )
              );
            
            totalCount = overdueUserIds.length;
            
            if (overdueUserIds.length === 0) {
              searchResults = [];
            } else {
              searchResults = await db.select({
                id: users.id,
                email: users.email,
                username: users.username,
                createdAt: users.createdAt,
                lastLogin: users.lastLogin,
                isEmailVerified: users.isEmailVerified,
                trialEndDate: users.trialEndDate
              })
              .from(users)
              .where(sql`${users.id} IN (${sql.join(overdueUserIds.map(u => sql`${u.userId}`), sql`, `)})`)
              .orderBy(desc(users.createdAt))
              .limit(limit)
              .offset(offset);
            }
            break;
          }

          case 'webhook_stale': {
            searchResults = [];
            totalCount = 0;
            break;
          }

          default:
            searchResults = [];
        }
      } else {
        // Text search mode - get count first
        const searchCountResult = await db.select({ count: count() })
          .from(users)
          .where(
            or(
              ilike(users.email, `%${query}%`),
              ilike(users.username, `%${query}%`),
              sql`CAST(${users.id} AS TEXT) = ${query}`
            )
          );
        totalCount = searchCountResult[0]?.count || 0;
        
        searchResults = await db.select({
          id: users.id,
          email: users.email,
          username: users.username,
          createdAt: users.createdAt,
          lastLogin: users.lastLogin,
          isEmailVerified: users.isEmailVerified,
          trialEndDate: users.trialEndDate
        })
        .from(users)
        .where(
          or(
            ilike(users.email, `%${query}%`),
            ilike(users.username, `%${query}%`),
            sql`CAST(${users.id} AS TEXT) = ${query}`
          )
        )
        .orderBy(desc(users.createdAt))
        .limit(limit)
        .offset(offset);
      }

      // Enrich results with subscription and usage data
      const results = await Promise.all(searchResults.map(async (user) => {
        const [subscription, totalReceipts, recentReceipts] = await Promise.all([
          db.select().from(userSubscriptions).where(eq(userSubscriptions.userId, user.id)).limit(1),
          db.select({ count: count() }).from(receipts).where(eq(receipts.userId, user.id)),
          db.select({ count: count() }).from(receipts).where(
            and(
              eq(receipts.userId, user.id),
              gte(receipts.createdAt, thirtyDaysAgo)
            )
          )
        ]);

        const sub = subscription[0];
        
        const lastReceipt = await db.select({ createdAt: receipts.createdAt })
          .from(receipts)
          .where(eq(receipts.userId, user.id))
          .orderBy(desc(receipts.createdAt))
          .limit(1);

        return {
          id: user.id,
          email: user.email,
          username: user.username,
          createdAt: user.createdAt,
          lastLogin: user.lastLogin,
          isEmailVerified: user.isEmailVerified,
          subscription: sub ? {
            status: sub.status,
            trialEndDate: sub.trialEndDate,
            nextBillingDate: sub.nextBillingDate
          } : {
            status: user.trialEndDate ? 'trial' : 'none',
            trialEndDate: user.trialEndDate,
            nextBillingDate: null
          },
          usage: {
            totalReceipts: totalReceipts[0]?.count || 0,
            receiptsLast30Days: recentReceipts[0]?.count || 0,
            lastReceiptAt: lastReceipt[0]?.createdAt || null,
            loginCount: 0
          }
        };
      }));

      res.json({
        users: results,
        total: totalCount,
        page,
        limit,
        totalPages: Math.ceil(totalCount / limit)
      });
    } catch (error: any) {
      log(`Error in /api/admin/users/search: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to search users" });
    }
  });

  // ========================================
  // USER DETAIL (DEEP DIVE)
  // ========================================
  app.get("/api/admin/users/:userId", requireAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (isNaN(userId)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      const [
        subscription,
        totalReceiptsResult,
        recentReceipts7dResult,
        recentReceipts30dResult,
        azureFailuresResult,
        recentBillingEvents,
        recentPayments,
        lastReceipt,
        recentEmailEvents
      ] = await Promise.all([
        db.select().from(userSubscriptions).where(eq(userSubscriptions.userId, userId)).limit(1),
        db.select({ count: count() }).from(receipts).where(eq(receipts.userId, userId)),
        db.select({ count: count() }).from(receipts).where(
          and(eq(receipts.userId, userId), gte(receipts.createdAt, sevenDaysAgo))
        ),
        db.select({ count: count() }).from(receipts).where(
          and(eq(receipts.userId, userId), gte(receipts.createdAt, thirtyDaysAgo))
        ),
        db.select({ count: count() }).from(receipts).where(
          and(eq(receipts.userId, userId), sql`blob_url LIKE '/uploads/%'`)
        ),
        db.select().from(billingEvents).where(eq(billingEvents.userId, userId)).orderBy(desc(billingEvents.createdAt)).limit(20),
        db.select().from(paymentTransactions).where(eq(paymentTransactions.userId, userId)).orderBy(desc(paymentTransactions.createdAt)).limit(10),
        db.select({ createdAt: receipts.createdAt }).from(receipts).where(eq(receipts.userId, userId)).orderBy(desc(receipts.createdAt)).limit(1),
        db.select().from(emailEvents).where(eq(emailEvents.userId, userId)).orderBy(desc(emailEvents.createdAt)).limit(20)
      ]);

      const sub = subscription[0];

      const lastDeliveredEmail = recentEmailEvents.find(e => e.eventType === 'delivered');
      const lastFailedEmail = recentEmailEvents.find(e => 
        e.eventType === 'bounce' || e.eventType === 'dropped' || e.eventType === 'deferred'
      );
      const lastEmailEvent = recentEmailEvents[0];

      let emailHealthStatus: 'healthy' | 'warning' | 'failed' = 'healthy';
      if (lastFailedEmail && lastDeliveredEmail) {
        const failedTime = new Date(lastFailedEmail.createdAt).getTime();
        const deliveredTime = new Date(lastDeliveredEmail.createdAt).getTime();
        emailHealthStatus = failedTime > deliveredTime ? 'failed' : 'warning';
      } else if (lastFailedEmail && !lastDeliveredEmail) {
        emailHealthStatus = 'failed';
      }

      res.json({
        user: {
          id: user.id,
          email: user.email,
          username: user.username,
          fullName: user.fullName,
          createdAt: user.createdAt,
          lastLogin: user.lastLogin,
          isEmailVerified: user.isEmailVerified,
          trialEndDate: user.trialEndDate
        },
        subscription: sub ? {
          id: sub.id,
          status: sub.status,
          planId: sub.planId,
          trialStartDate: sub.trialStartDate,
          trialEndDate: sub.trialEndDate,
          trialRestartedAt: sub.trialRestartedAt,
          subscriptionStartDate: sub.subscriptionStartDate,
          nextBillingDate: sub.nextBillingDate,
          cancelledAt: sub.cancelledAt,
          paystackReference: sub.paystackReference,
          totalPaid: sub.totalPaid,
          lastPaymentDate: sub.lastPaymentDate
        } : null,
        usage: {
          totalReceipts: totalReceiptsResult[0]?.count || 0,
          receiptsLast7Days: recentReceipts7dResult[0]?.count || 0,
          receiptsLast30Days: recentReceipts30dResult[0]?.count || 0,
          azureUploadFailures: azureFailuresResult[0]?.count || 0,
          lastReceiptAt: lastReceipt[0]?.createdAt || null
        },
        emailHealth: {
          status: emailHealthStatus,
          lastEmailSent: lastEmailEvent ? {
            type: lastEmailEvent.emailType,
            status: lastEmailEvent.eventType,
            at: lastEmailEvent.createdAt
          } : null,
          lastDelivered: lastDeliveredEmail ? {
            at: lastDeliveredEmail.createdAt
          } : null,
          lastFailed: lastFailedEmail ? {
            type: lastFailedEmail.eventType,
            reason: lastFailedEmail.bounceReason || lastFailedEmail.smtpResponse,
            at: lastFailedEmail.createdAt
          } : null,
          recentEvents: recentEmailEvents.slice(0, 5).map(e => ({
            id: e.id,
            eventType: e.eventType,
            emailType: e.emailType,
            bounceReason: e.bounceReason,
            createdAt: e.createdAt
          }))
        },
        billingEvents: recentBillingEvents.map(e => ({
          id: e.id,
          eventType: e.eventType,
          eventData: e.eventData,
          processed: e.processed,
          processingError: e.processingError,
          createdAt: e.createdAt
        })),
        paymentTransactions: recentPayments.map(p => ({
          id: p.id,
          amount: p.amount,
          currency: p.currency,
          status: p.status,
          platform: p.platform,
          description: p.description,
          failureReason: p.failureReason,
          createdAt: p.createdAt
        }))
      });
    } catch (error: any) {
      log(`Error in /api/admin/users/:userId: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to get user details" });
    }
  });

  // ========================================
  // PAYSTACK DUPLICATE SUBSCRIPTION RESOLUTION
  // ========================================
  app.get("/api/admin/users/:userId/paystack-subscription-candidates", requireAdmin, async (req, res) => {
    try {
      const userId = Number.parseInt(req.params.userId, 10);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "Invalid user ID" });
      }
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const inspection = await billingService.inspectPaystackSubscriptionCandidates(userId);
      if (!inspection.available) {
        return res.status(409).json({
          error: "Paystack subscription candidates are not available",
          reason: inspection.reason,
        });
      }

      res.json({
        userId,
        customerCode: inspection.customerCode,
        expectedPlanCode: inspection.expectedPlanCode,
        activeSubscriptionCode: inspection.activeSubscriptionCode,
        candidates: inspection.candidates,
      });
    } catch (error: any) {
      log(`Error loading Paystack subscription candidates: ${error.message}`, "admin");
      res.status(500).json({ error: "Failed to load Paystack subscription candidates" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-subscription-resolution", requireAdmin, async (req, res) => {
    try {
      const userId = Number.parseInt(req.params.userId, 10);
      const selectedSubscriptionCode = typeof req.body?.subscriptionCode === "string"
        ? req.body.subscriptionCode.trim()
        : "";
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: "Invalid user ID" });
      }
      if (!/^SUB_[A-Za-z0-9_-]+$/.test(selectedSubscriptionCode)) {
        return res.status(400).json({ error: "A valid Paystack SUB_* code is required" });
      }
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const resolution = await billingService.resolvePaystackSubscriptionIdentity(
        userId,
        selectedSubscriptionCode,
        {
          confirmed: req.body?.confirmed === true,
          adminUserId: req.user!.id,
        },
      );
      if (resolution.outcome === "confirmation_required") {
        return res.status(400).json({
          error: "Explicit confirmation is required before changing the active subscription identity",
          reason: resolution.reason,
        });
      }
      if (resolution.outcome === "unresolved") {
        return res.status(409).json({
          error: "The selected subscription could not be resolved safely",
          reason: resolution.reason,
        });
      }

      log(
        `[ADMIN_ACTION] User ${req.user!.id} selected Paystack subscription ${selectedSubscriptionCode} for user ${userId}`,
        "admin",
      );
      res.json({
        success: true,
        ...resolution,
        providerMutation: "none",
      });
    } catch (error: any) {
      log(`Error resolving Paystack subscription identity: ${error.message}`, "admin");
      res.status(500).json({ error: "Failed to resolve Paystack subscription identity" });
    }
  });

  // ========================================
  // MANUALLY VERIFIED PAYSTACK IDENTITY REPAIR
  // This records a support-verified local identity only. It never calls Paystack.
  // ========================================
  app.post("/api/admin/users/:userId/paystack-manual-identity-repair/preview", requireAdmin, async (req, res) => {
    const input = parseManualPaystackIdentityRepairInput(req);
    if (!input) {
      return res.status(400).json({ error: "Invalid manual identity repair input" });
    }

    try {
      const result = await billingService.previewManualPaystackIdentityRepair(input);
      return res.json({
        ...result,
        providerMutation: "none",
        paystackRequest: "none",
      });
    } catch (error: any) {
      log(`Error previewing manual Paystack identity repair: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to preview manual identity repair" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-manual-identity-repair/execute", requireAdmin, async (req, res) => {
    const input = parseManualPaystackIdentityRepairInput(req);
    if (!input) {
      return res.status(400).json({ error: "Invalid manual identity repair input" });
    }
    if (req.body?.confirmed !== true) {
      return res.status(400).json({
        error: "Explicit confirmation is required before recording a manual Paystack identity",
      });
    }

    try {
      const result = await billingService.executeManualPaystackIdentityRepair(input, req.user!.id);
      if (result.outcome === "manual_review_required") {
        return res.status(409).json({
          error: "The manual identity repair could not be applied safely",
          ...result,
          providerMutation: "none",
          paystackRequest: "none",
        });
      }

      return res.json({
        ...result,
        providerMutation: "none",
        paystackRequest: "none",
      });
    } catch (error: any) {
      log(`Error executing manual Paystack identity repair: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to record manual identity repair" });
    }
  });

  // Repairs only the narrow case where a locally active subscription is
  // missing its customer code. Both provider objects are read and verified;
  // this endpoint never charges, disables, or otherwise mutates Paystack.
  app.post("/api/admin/users/:userId/paystack-missing-customer-identity-repair/preview", requireAdmin, async (req, res) => {
    const input = parseMissingPaystackCustomerIdentityRepairInput(req);
    if (!input) return res.status(400).json({ error: "Invalid missing-customer repair input" });
    try {
      const result = await billingService.previewMissingPaystackCustomerIdentityRepair(input);
      return res.status(result.outcome === "verified" ? 200 : 409).json(result);
    } catch (error: any) {
      log(`Error previewing missing Paystack customer repair: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to preview missing-customer repair" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-missing-customer-identity-repair/execute", requireAdmin, async (req, res) => {
    const input = parseMissingPaystackCustomerIdentityRepairInput(req);
    if (!input || req.body?.confirmed !== true || typeof req.body?.previewFingerprint !== "string") {
      return res.status(400).json({ error: "Explicit confirmation of the exact preview is required" });
    }
    try {
      const result = await billingService.executeMissingPaystackCustomerIdentityRepair(
        input, req.user!.id, req.body.previewFingerprint,
      );
      return res.status(result.outcome === "repaired" ? 200 : 409).json(result);
    } catch (error: any) {
      log(`Error executing missing Paystack customer repair: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to execute missing-customer repair" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-manual-accounting-settlement/preview", requireAdmin, async (req, res) => {
    const input = parseManualLegacyPaystackAccountingInput(req);
    if (!input) return res.status(400).json({ error: "Invalid manual accounting settlement input" });
    try {
      return res.json(await billingService.previewManualLegacyPaystackAccountingSettlement(input));
    } catch (error: any) {
      if (error instanceof CatchupWorkflowConflict) return res.status(409).json({ code: "catchup_workflow_required", error: error.message, path: "/command-center/billing" });
      log(`Error previewing manual Paystack accounting settlement: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to preview manual accounting settlement" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-manual-accounting-settlement/execute", requireAdmin, async (req, res) => {
    const input = parseManualLegacyPaystackAccountingInput(req);
    if (!input) return res.status(400).json({ error: "Invalid manual accounting settlement input" });
    if (req.body?.confirmed !== true || typeof req.body?.previewFingerprint !== "string") {
      return res.status(400).json({ error: "Explicit confirmation of the exact preview is required" });
    }
    try {
      const result = await billingService.executeManualLegacyPaystackAccountingSettlement(
        input,
        req.user!.id,
        { confirmed: true, previewFingerprint: req.body.previewFingerprint },
      );
      if (result.outcome === "manual_review_required" || result.outcome === "preview_changed") {
        return res.status(409).json(result);
      }
      if (result.outcome === "confirmation_required") return res.status(400).json(result);
      return res.json(result);
    } catch (error: any) {
      if (error instanceof CatchupWorkflowConflict) return res.status(409).json({ code: "catchup_workflow_required", error: error.message, path: "/command-center/billing" });
      log(`Error executing manual Paystack accounting settlement: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to execute manual accounting settlement" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-legacy-renewal-settlement/preview", requireAdmin, async (req, res) => {
    const input = parseLegacyPaystackRenewalSettlementInput(req);
    if (!input) return res.status(400).json({ error: "Invalid legacy renewal settlement input" });
    try {
      return res.json(await billingService.previewLegacyPaystackRenewalSettlement(input));
    } catch (error: any) {
      if (error instanceof CatchupWorkflowConflict) return res.status(409).json({ code: "catchup_workflow_required", error: error.message, path: "/command-center/billing" });
      log(`Error previewing legacy Paystack renewal settlement: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to preview legacy renewal settlement" });
    }
  });

  app.post("/api/admin/users/:userId/paystack-legacy-renewal-settlement/execute", requireAdmin, async (req, res) => {
    const input = parseLegacyPaystackRenewalSettlementInput(req);
    if (!input) return res.status(400).json({ error: "Invalid legacy renewal settlement input" });
    if (req.body?.confirmed !== true || typeof req.body?.previewFingerprint !== "string") {
      return res.status(400).json({ error: "Explicit confirmation of the exact preview is required" });
    }
    try {
      const result = await billingService.executeLegacyPaystackRenewalSettlement(
        input,
        req.user!.id,
        req.body.previewFingerprint,
      );
      if (result.outcome === "manual_review_required" || result.outcome === "preview_changed") {
        return res.status(409).json(result);
      }
      return res.json(result);
    } catch (error: any) {
      if (error instanceof CatchupWorkflowConflict) return res.status(409).json({ code: "catchup_workflow_required", error: error.message, path: "/command-center/billing" });
      log(`Error executing legacy Paystack renewal settlement: ${error.message}`, "admin");
      return res.status(500).json({ error: "Failed to execute legacy renewal settlement" });
    }
  });

  // ========================================
  // ADMIN RECOVERY ACTIONS
  // ========================================
  app.post("/api/admin/users/:userId/actions", requireAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const { action, reason } = req.body;
      const adminUserId = req.user!.id;

      if (isNaN(userId)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }

      const validActions = ['verify_email', 'resend_verification_email', 'restart_trial', 'activate_subscription', 'cancel_subscription', 'reconcile_payment'];
      if (!validActions.includes(action)) {
        return res.status(400).json({ error: `Invalid action. Must be one of: ${validActions.join(', ')}` });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      let result: { success: boolean; message: string } = { success: false, message: "" };

      switch (action) {
        case 'verify_email':
          await db.update(users)
            .set({ 
              isEmailVerified: true, 
              emailVerifiedAt: new Date(),
              emailVerificationToken: null
            })
            .where(eq(users.id, userId));
          result = { success: true, message: "Email verified successfully" };
          break;

        case 'resend_verification_email':
          if (!user.email) {
            return res.status(400).json({ error: "User has no email address" });
          }
          if (user.isEmailVerified) {
            return res.status(400).json({ error: "User email is already verified" });
          }
          const token = user.emailVerificationToken || require('crypto').randomBytes(32).toString('hex');
          if (!user.emailVerificationToken) {
            await db.update(users)
              .set({ emailVerificationToken: token })
              .where(eq(users.id, userId));
          }
          await emailService.sendEmailVerification(user.email, user.username, token);
          await db.update(users)
            .set({ verificationEmailResentAt: new Date() })
            .where(eq(users.id, userId));
          result = { success: true, message: "Verification email resent" };
          break;

        case 'restart_trial':
          const newTrialEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          const existingSub = await db.select().from(userSubscriptions).where(eq(userSubscriptions.userId, userId)).limit(1);
          
          if (existingSub.length > 0) {
            await db.update(userSubscriptions)
              .set({ 
                status: 'trial',
                trialEndDate: newTrialEnd,
                trialRestartedAt: new Date()
              })
              .where(eq(userSubscriptions.userId, userId));
          } else {
            await db.insert(userSubscriptions).values({
              userId,
              planId: 1,
              status: 'trial',
              trialStartDate: new Date(),
              trialEndDate: newTrialEnd
            });
          }
          await db.update(users)
            .set({ trialEndDate: newTrialEnd })
            .where(eq(users.id, userId));
          result = { success: true, message: `Trial restarted, ends ${newTrialEnd.toDateString()}` };
          break;

        case 'activate_subscription':
          const nextBilling = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          const existingSubAct = await db.select().from(userSubscriptions).where(eq(userSubscriptions.userId, userId)).limit(1);
          
          if (existingSubAct.length > 0) {
            await db.update(userSubscriptions)
              .set({ 
                status: 'active',
                subscriptionStartDate: new Date(),
                nextBillingDate: nextBilling
              })
              .where(eq(userSubscriptions.userId, userId));
          } else {
            await db.insert(userSubscriptions).values({
              userId,
              planId: 2,
              status: 'active',
              subscriptionStartDate: new Date(),
              nextBillingDate: nextBilling
            });
          }
          // Also update the users table so access is restored immediately
          await db.update(users)
            .set({
              subscriptionTier: 'monthly',
              subscriptionExpiresAt: nextBilling,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId));
          result = { success: true, message: "Subscription activated" };
          break;

        case 'cancel_subscription':
          await db.update(userSubscriptions)
            .set({ 
              status: 'cancelled',
              cancelledAt: new Date()
            })
            .where(eq(userSubscriptions.userId, userId));
          result = { success: true, message: "Subscription cancelled" };
          break;

        case 'reconcile_payment':
          const { reference } = req.body;
          if (!reference) {
            return res.status(400).json({ error: "Payment reference required for reconciliation" });
          }
          const verification = await billingService.verifyPaystackTransaction(reference);
          if (!verification.valid) {
            return res.status(400).json({ error: `Payment verification failed: ${verification.error}` });
          }
          await billingService.processPaystackSubscription(userId, reference);
          result = { success: true, message: "Payment reconciled and subscription activated" };
          break;
      }

      await billingService.recordBillingEvent(userId, `admin_action_${action}`, {
        adminUserId,
        reason: reason || 'No reason provided',
        timestamp: new Date().toISOString()
      });

      log(`[ADMIN_ACTION] User ${adminUserId} performed ${action} on user ${userId}: ${result.message}`, 'admin');
      res.json(result);
    } catch (error: any) {
      log(`Error in /api/admin/users/:userId/actions: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to perform action" });
    }
  });

  // ========================================
  // SEND RECOVERY EMAIL
  // ========================================
  app.post("/api/admin/users/:userId/send-recovery-email", requireAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const adminUserId = req.user!.id;

      if (isNaN(userId)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (!user.email) {
        return res.status(400).json({ error: "User has no email address" });
      }

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const recentRecoveryEmails = await db.select()
        .from(billingEvents)
        .where(
          and(
            eq(billingEvents.userId, userId),
            eq(billingEvents.eventType, 'admin_recovery_email_sent'),
            gte(billingEvents.createdAt, sevenDaysAgo)
          )
        )
        .limit(1);

      if (recentRecoveryEmails.length > 0) {
        const lastSent = recentRecoveryEmails[0].createdAt;
        return res.status(400).json({ 
          error: "Recovery email already sent within the last 7 days",
          lastSentAt: lastSent
        });
      }

      const success = await emailService.sendTrialRecoveryEmail(user.email, user.username);

      if (!success) {
        return res.status(500).json({ error: "Failed to send recovery email" });
      }

      await db.insert(billingEvents).values({
        userId,
        eventType: 'admin_recovery_email_sent',
        eventData: {
          adminUserId,
          reason: 'trial_recovery',
          timestamp: new Date().toISOString(),
          recipientEmail: user.email
        }
      });

      log(`[ADMIN_ACTION] User ${adminUserId} sent recovery email to user ${userId} (${user.email})`, 'admin');
      res.json({ 
        success: true, 
        message: `Recovery email sent to ${user.email}` 
      });
    } catch (error: any) {
      log(`Error in /api/admin/users/:userId/send-recovery-email: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to send recovery email" });
    }
  });

  // ========================================
  // EMAIL PREVIEW (READ-ONLY - NO SENDING)
  // ========================================
  app.post("/api/admin/email/preview", requireAdmin, async (req, res) => {
    try {
      const { template, userId } = req.body;
      
      const validTemplates = ['trial_recovery', 'verification', 'payment_failed'];
      if (!validTemplates.includes(template)) {
        return res.status(400).json({ error: `Invalid template. Must be one of: ${validTemplates.join(', ')}` });
      }

      if (!userId) {
        return res.status(400).json({ error: "User ID required" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const preview = emailService.getEmailPreview(template, {
        email: user.email,
        username: user.username,
        trialEndDate: user.trialEndDate
      });

      res.json(preview);
    } catch (error: any) {
      log(`Error in /api/admin/email/preview: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to generate email preview" });
    }
  });

  // ========================================
  // AI USER DIAGNOSIS
  // ========================================
  app.post("/api/admin/ai/analyze-user", requireAdmin, async (req, res) => {
    try {
      const { userId } = req.body;
      
      if (!userId) {
        return res.status(400).json({ error: "User ID required" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      const [
        subscription,
        totalReceiptsResult,
        recentReceipts,
        azureFailures,
        recentBillingEvents,
        recentPayments
      ] = await Promise.all([
        db.select().from(userSubscriptions).where(eq(userSubscriptions.userId, userId)).limit(1),
        db.select({ count: count() }).from(receipts).where(eq(receipts.userId, userId)),
        db.select({ count: count() }).from(receipts).where(
          and(eq(receipts.userId, userId), gte(receipts.createdAt, sevenDaysAgo))
        ),
        db.select({ count: count() }).from(receipts).where(
          and(eq(receipts.userId, userId), sql`blob_url LIKE '/uploads/%'`)
        ),
        db.select().from(billingEvents).where(eq(billingEvents.userId, userId)).orderBy(desc(billingEvents.createdAt)).limit(20),
        db.select().from(paymentTransactions).where(eq(paymentTransactions.userId, userId)).orderBy(desc(paymentTransactions.createdAt)).limit(10)
      ]);

      const sub = subscription[0];

      const userContext = {
        user: {
          id: user.id,
          email: user.email,
          createdAt: user.createdAt,
          lastLogin: user.lastLogin,
          isEmailVerified: user.isEmailVerified,
          daysInactive: user.lastLogin 
            ? Math.floor((Date.now() - new Date(user.lastLogin).getTime()) / (1000 * 60 * 60 * 24))
            : null
        },
        subscription: sub ? {
          status: sub.status,
          trialEndDate: sub.trialEndDate,
          nextBillingDate: sub.nextBillingDate,
          totalPaid: sub.totalPaid,
          lastPaymentDate: sub.lastPaymentDate
        } : null,
        usage: {
          totalReceipts: totalReceiptsResult[0]?.count || 0,
          recentReceipts: recentReceipts[0]?.count || 0,
          azureUploadFailures: azureFailures[0]?.count || 0
        },
        billingEvents: recentBillingEvents.slice(0, 10).map(e => ({
          type: e.eventType,
          data: e.eventData,
          error: e.processingError,
          createdAt: e.createdAt
        })),
        paymentTransactions: recentPayments.slice(0, 5).map(p => ({
          amount: p.amount,
          status: p.status,
          failureReason: p.failureReason,
          createdAt: p.createdAt
        }))
      };

      const prompt = `You are an admin support AI for Simple Slips, a receipt management app. Analyze this user's data and provide a diagnosis.

USER DATA:
${JSON.stringify(userContext, null, 2)}

Provide a JSON response with:
1. diagnosis: A brief summary of the user's situation
2. rootCause: What is the main issue affecting this user (if any)
3. riskLevel: "low", "medium", or "high" based on churn risk
4. recommendedActions: Array of actions to take, each with:
   - action: One of "verify_email", "resend_verification_email", "restart_trial", "activate_subscription", "cancel_subscription", "reconcile_payment", or "no_action"
   - reason: Why this action is recommended
5. confidence: "high", "medium", or "low"

Focus on:
- Is the user stuck in onboarding (unverified email)?
- Have they used the product (uploaded receipts)?
- Are there Azure upload failures indicating technical issues?
- Is their subscription/trial in a problematic state?
- Are there failed payments that need reconciliation?

Respond ONLY with valid JSON.`;

      const completion = await openai.chat.completions.create({
        model: "gpt-4.1",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" }
      });

      const analysis = JSON.parse(completion.choices[0].message.content || '{}');
      res.json(analysis);
    } catch (error: any) {
      log(`Error in /api/admin/ai/analyze-user: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to analyze user" });
    }
  });

  // ========================================
  // AI EVENT TIMELINE SUMMARY
  // ========================================
  app.post("/api/admin/ai/summarize-events", requireAdmin, async (req, res) => {
    try {
      const { userId } = req.body;
      
      if (!userId) {
        return res.status(400).json({ error: "User ID required" });
      }

      const [billingEventsData, paymentsData] = await Promise.all([
        db.select().from(billingEvents).where(eq(billingEvents.userId, userId)).orderBy(desc(billingEvents.createdAt)).limit(30),
        db.select().from(paymentTransactions).where(eq(paymentTransactions.userId, userId)).orderBy(desc(paymentTransactions.createdAt)).limit(20)
      ]);

      const timelineData = {
        billingEvents: billingEventsData.map(e => ({
          type: e.eventType,
          data: e.eventData,
          error: e.processingError,
          createdAt: e.createdAt
        })),
        payments: paymentsData.map(p => ({
          amount: p.amount,
          status: p.status,
          platform: p.platform,
          failureReason: p.failureReason,
          createdAt: p.createdAt
        }))
      };

      const prompt = `Summarize this user's billing and payment timeline for an admin operator.

TIMELINE DATA:
${JSON.stringify(timelineData, null, 2)}

Provide a JSON response with:
1. summary: A chronological narrative of what happened (2-4 sentences)
2. failures: List of any failures or errors that occurred
3. currentState: The user's current billing/subscription state
4. needsAttention: Boolean - does this need admin intervention?

Respond ONLY with valid JSON.`;

      const completion = await openai.chat.completions.create({
        model: "gpt-4.1",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" }
      });

      const summary = JSON.parse(completion.choices[0].message.content || '{}');
      res.json(summary);
    } catch (error: any) {
      log(`Error in /api/admin/ai/summarize-events: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to summarize events" });
    }
  });

  // ========================================
  // INBOUND EMAIL LOGS
  // ========================================
  app.get("/api/admin/inbound-email-logs", requireAdmin, async (req, res) => {
    try {
      const { userId, status, limit: limitStr } = req.query;
      const rowLimit = Math.min(parseInt(limitStr as string) || 50, 200);

      const conditions = [];
      if (userId) {
        conditions.push(eq(inboundEmailLogs.userId, parseInt(userId as string)));
      }
      if (status) {
        conditions.push(eq(inboundEmailLogs.status, status as string));
      }

      const logs = await db
        .select()
        .from(inboundEmailLogs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(inboundEmailLogs.createdAt))
        .limit(rowLimit);

      res.json({ logs, count: logs.length });
    } catch (error: any) {
      log(`Error fetching inbound email logs: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to fetch inbound email logs" });
    }
  });

  app.post("/api/admin/inbound-email-logs/:id/reprocess", requireAdmin, async (req, res) => {
    try {
      const logId = parseInt(req.params.id);
      const { inboundEmailService } = await import('./inbound-email-service');

      const [logEntry] = await db
        .select()
        .from(inboundEmailLogs)
        .where(eq(inboundEmailLogs.id, logId))
        .limit(1);

      if (!logEntry) {
        return res.status(404).json({ error: "Log entry not found" });
      }

      if (!logEntry.htmlBody && !logEntry.textBody) {
        return res.status(400).json({ error: "No email body stored for this log entry. Only emails received after the body storage update can be reprocessed." });
      }

      if (!logEntry.userId) {
        return res.status(400).json({ error: "No user associated with this email log." });
      }

      const user = await db.query.users.findFirst({
        where: eq(users.id, logEntry.userId),
      });

      if (!user) {
        return res.status(400).json({ error: "User not found." });
      }

      if (!user.workspaceId) {
        return res.status(400).json({ error: "User has no workspace." });
      }

      log(`Admin reprocessing inbound email log #${logId} for user ${user.id} (${user.username})`, 'admin');

      const hasReceiptContent = inboundEmailService.isEmailBodyReceiptLike(
        logEntry.subject || '',
        logEntry.htmlBody || undefined,
        logEntry.textBody || undefined,
      );

      if (!hasReceiptContent) {
        const bodyLen = (logEntry.htmlBody?.length || 0) + (logEntry.textBody?.length || 0);
        log(`Reprocess log #${logId}: email body does not contain receipt-like content (${bodyLen} chars). Original had ${logEntry.attachmentCount} attachment(s).`, 'admin');
        return res.status(400).json({ 
          error: `Email body does not contain receipt data (${bodyLen} chars). The receipt was likely in a PDF/image attachment which cannot be reprocessed from stored data. Ask the user to forward the email again.`
        });
      }

      const result = await inboundEmailService.extractReceiptFromEmailBody(
        user.id,
        user.workspaceId,
        logEntry.subject || '(No subject)',
        logEntry.htmlBody || undefined,
        logEntry.textBody || undefined,
      );

      if (result.success && result.receiptId) {
        await db
          .update(inboundEmailLogs)
          .set({
            status: 'success_email_body',
            receiptsCreated: (logEntry.receiptsCreated || 0) + 1,
            errorMessage: null,
          })
          .where(eq(inboundEmailLogs.id, logId));

        log(`Successfully reprocessed log #${logId} -> receipt #${result.receiptId}`, 'admin');
        res.json({ success: true, receiptId: result.receiptId });
      } else {
        log(`Failed to reprocess log #${logId}: ${result.error}`, 'admin');
        res.status(400).json({ error: result.error || 'Failed to extract receipt data from email body' });
      }
    } catch (error: any) {
      log(`Error reprocessing inbound email: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to reprocess email" });
    }
  });

  // ========================================
  // PAYMENT HEALTH (Command Center)
  // ========================================
  app.get("/api/admin/command-center/payment-health", requireAdmin, async (req, res) => {
    try {
      const now = new Date();
      const fortyEightHoursAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

      const overdueSubscriptions = await db.select({
        userId: userSubscriptions.userId,
        username: users.username,
        email: users.email,
        nextBillingDate: userSubscriptions.nextBillingDate,
        lastPaymentDate: userSubscriptions.lastPaymentDate,
        paystackCustomerCode: userSubscriptions.paystackCustomerCode,
      })
      .from(userSubscriptions)
      .innerJoin(users, eq(userSubscriptions.userId, users.id))
      .where(
        sql`${userSubscriptions.status} = 'active' AND ${userSubscriptions.nextBillingDate} < NOW()`
      );

      const overdueRenewals = overdueSubscriptions.map(sub => {
        const daysSinceExpiry = sub.nextBillingDate
          ? Math.floor((now.getTime() - new Date(sub.nextBillingDate).getTime()) / (24 * 60 * 60 * 1000))
          : 0;
        return {
          userId: sub.userId,
          username: sub.username,
          email: sub.email,
          nextBillingDate: sub.nextBillingDate,
          daysSinceExpiry,
          lastPaymentDate: sub.lastPaymentDate,
          paystackCustomerCode: sub.paystackCustomerCode,
        };
      });

      const [webhookCountResult] = await db.select({ count: sql<number>`count(*)` })
        .from(billingEvents)
        .where(
          and(
            eq(billingEvents.eventType, 'paystack_webhook_received'),
            gte(billingEvents.createdAt, fortyEightHoursAgo)
          )
        );

      const [lastWebhookResult] = await db.select({ lastAt: sql<Date | null>`MAX(${billingEvents.createdAt})` })
        .from(billingEvents)
        .where(eq(billingEvents.eventType, 'paystack_webhook_received'));

      const [activeSubsResult] = await db.select({ count: sql<number>`count(*)` })
        .from(userSubscriptions)
        .where(eq(userSubscriptions.status, 'active'));

      const last48hCount = Number(webhookCountResult?.count || 0);
      const activeSubscribers = Number(activeSubsResult?.count || 0);

      const webhookHealth = {
        last48hCount,
        lastWebhookAt: lastWebhookResult?.lastAt || null,
        isHealthy: last48hCount > 0 || activeSubscribers === 0,
      };

      const failedResolutionEvents = await db.select()
        .from(billingEvents)
        .where(
          and(
            eq(billingEvents.eventType, 'paystack_webhook_failed_user_resolution'),
            gte(billingEvents.createdAt, sevenDaysAgo)
          )
        )
        .orderBy(desc(billingEvents.createdAt));

      const failedResolutions = failedResolutionEvents.map(event => {
        const data = event.eventData as any;
        return {
          reference: data?.reference || 'unknown',
          email: data?.email || data?.customer_email || 'unknown',
          reason: data?.reason || data?.error || 'unknown',
          createdAt: event.createdAt,
        };
      });

      res.json({ overdueRenewals, webhookHealth, failedResolutions });
    } catch (error: any) {
      log(`Error in /api/admin/command-center/payment-health: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to get payment health data" });
    }
  });

  // Read-only operational queue. No action or mutation is exposed here.
  app.get("/api/admin/command-center/receipt-image-health", requireAdmin, async (_req, res) => {
    try {
      const candidateScanLimit = 50000;
      const resultLimit = 500;
      const attachmentEvidencePredicate = or(
        isNotNull(receipts.blobName),
        isNotNull(receipts.blobUrl),
        isNotNull(receipts.imageData),
      );
      const noDurableBlobNamePredicate = or(isNull(receipts.blobName), eq(receipts.blobName, ""));
      const invalidEmbeddedDataPredicate = sql<boolean>`
        ${receipts.imageData} is not null
        and lower(left(${receipts.imageData}, 32)) not like 'data:image/%'
        and lower(left(${receipts.imageData}, 32)) not like 'data:application/pdf%'
      `;
      const riskyImageMetadataPredicate = and(
        noDurableBlobNamePredicate,
        or(isNotNull(receipts.blobUrl), invalidEmbeddedDataPredicate),
      );

      const [totalAttachmentsResult, rows] = await Promise.all([
        db.select({ count: count() })
          .from(receipts)
          .where(attachmentEvidencePredicate),
        db.select({
          receiptId: receipts.id,
          userId: receipts.userId,
          username: users.username,
          email: users.email,
          storeName: receipts.storeName,
          receiptDate: receipts.date,
          createdAt: receipts.createdAt,
          blobName: receipts.blobName,
          blobUrl: receipts.blobUrl,
          imageDataPresent: sql<boolean>`${receipts.imageData} is not null`,
          imageDataPrefix: sql<string | null>`case when ${receipts.imageData} is null then null else left(${receipts.imageData}, 32) end`,
        })
          .from(receipts)
          .innerJoin(users, eq(receipts.userId, users.id))
          .where(riskyImageMetadataPredicate)
          .orderBy(desc(receipts.createdAt))
          .limit(candidateScanLimit + 1),
      ]);

      const scanTruncated = rows.length > candidateScanLimit;
      const scannedRows = rows.slice(0, candidateScanLimit);
      const findings = scannedRows.flatMap((row) => {
        const finding = classifyReceiptImageHealth({
          blobName: row.blobName,
          blobUrl: row.blobUrl,
          imageDataPresent: row.imageDataPresent,
          imageDataPrefix: row.imageDataPrefix,
        });
        return finding ? [{
          receiptId: row.receiptId,
          userId: row.userId,
          username: row.username,
          email: row.email,
          storeName: row.storeName,
          receiptDate: row.receiptDate,
          createdAt: row.createdAt,
          ...finding,
        }] : [];
      });

      const severityRank = { critical: 0, high: 1, medium: 2 } as const;
      findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
      const affectedUsers = new Set(findings.map((finding) => finding.userId)).size;

      res.json({
        generatedAt: new Date().toISOString(),
        summary: {
          attachmentsScanned: Number(totalAttachmentsResult[0]?.count ?? 0),
          findings: findings.length,
          affectedUsers,
          critical: findings.filter((finding) => finding.severity === "critical").length,
          high: findings.filter((finding) => finding.severity === "high").length,
          medium: findings.filter((finding) => finding.severity === "medium").length,
        },
        items: findings.slice(0, resultLimit),
        scan: {
          readOnly: true,
          metadataOnly: true,
          providerObjectExistenceChecked: false,
          historyScope: "entire_database",
          candidateScanLimit,
          resultLimit,
          scanTruncated,
          resultsTruncated: findings.length > resultLimit,
        },
      });
    } catch (error: any) {
      log(`Error in /api/admin/command-center/receipt-image-health: ${error.message}`, "admin");
      res.status(500).json({ error: "Failed to inspect receipt image health" });
    }
  });

  // Explicitly triggered, bounded provider metadata scan. This performs Azure
  // HEAD/getProperties requests only and never calls generateSasUrl or setAccessTier.
  app.get("/api/admin/command-center/receipt-image-health/provider-scan", requireAdmin, async (req, res) => {
    try {
      const requestedLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
      const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 50) : 50;
      const requestedCursor = Number.parseInt(String(req.query.afterReceiptId ?? "0"), 10);
      const afterReceiptId = Number.isInteger(requestedCursor) && requestedCursor > 0 ? requestedCursor : 0;
      const durableReferencePredicate = and(
        isNotNull(receipts.blobName),
        sql<boolean>`length(trim(${receipts.blobName})) > 0`,
      );

      const [totalResult, rows] = await Promise.all([
        db.select({ count: count() }).from(receipts).where(durableReferencePredicate),
        db.select({
          receiptId: receipts.id,
          userId: receipts.userId,
          username: users.username,
          email: users.email,
          storeName: receipts.storeName,
          receiptDate: receipts.date,
          blobName: receipts.blobName,
        })
          .from(receipts)
          .innerJoin(users, eq(receipts.userId, users.id))
          .where(and(durableReferencePredicate, gt(receipts.id, afterReceiptId)))
          .orderBy(asc(receipts.id))
          .limit(limit + 1),
      ]);

      const hasMore = rows.length > limit;
      const batch = rows.slice(0, limit);
      const inspected: Array<Record<string, unknown>> = [];
      const concurrency = 10;
      for (let index = 0; index < batch.length; index += concurrency) {
        const chunk = batch.slice(index, index + concurrency);
        inspected.push(...await Promise.all(chunk.map(async (row) => ({
          receiptId: row.receiptId,
          userId: row.userId,
          username: row.username,
          email: row.email,
          storeName: row.storeName,
          receiptDate: row.receiptDate,
          blobName: row.blobName,
          ...await azureStorage.inspectFileMetadata(row.blobName!, 5000),
        }))));
      }

      const nextCursor = batch.length > 0 ? batch[batch.length - 1].receiptId : afterReceiptId;
      res.json({
        generatedAt: new Date().toISOString(),
        totalProviderReferences: Number(totalResult[0]?.count ?? 0),
        inspectedCount: inspected.length,
        nextCursor,
        done: !hasMore,
        results: inspected,
        capabilities: {
          readOnly: true,
          metadataOnly: true,
          downloadsContent: false,
          generatesSasUrl: false,
          changesAccessTier: false,
          initiatesRehydration: false,
          writesDatabase: false,
        },
      });
    } catch (error: any) {
      log(`Error in receipt image provider scan: ${error.message}`, "admin");
      res.status(500).json({ error: "Failed to inspect provider image metadata" });
    }
  });

  // Read-only operational queue. No action or mutation is exposed here.
  app.get("/api/admin/command-center/billing-operations", requireAdmin, async (_req, res) => {
    try {
      const activeAccounts = await db.select({
        userId: users.id,
        isAdmin: users.isAdmin,
        username: users.username,
        email: users.email,
        subscriptionId: userSubscriptions.id,
        status: userSubscriptions.status,
        nextBillingDate: userSubscriptions.nextBillingDate,
        entitlementExpiresAt: users.subscriptionExpiresAt,
        planName: subscriptionPlans.displayName,
        identityId: paystackSubscriptionIdentities.id,
        subscriptionCode: paystackSubscriptionIdentities.subscriptionCode,
        customerCode: paystackSubscriptionIdentities.customerCode,
        planCode: paystackSubscriptionIdentities.planCode,
      }).from(userSubscriptions)
        .innerJoin(users, eq(userSubscriptions.userId, users.id))
        .leftJoin(subscriptionPlans, eq(userSubscriptions.planId, subscriptionPlans.id))
        .leftJoin(paystackSubscriptionIdentities, and(
          eq(paystackSubscriptionIdentities.userId, userSubscriptions.userId),
          eq(paystackSubscriptionIdentities.status, "active"),
        ))
        .where(inArray(userSubscriptions.status, ["active", "paused"]));

      const operationalEventTypes = [
        "legacy_renewal_shadow_observed",
        "paystack_superseded_subscription_review_required",
        "payment_failed",
        "renewal_reconciliation_unresolved",
        "paystack_successful_payment_requires_review",
        "paystack_manual_identity_reconciled",
        "paystack_missing_customer_identity_reconciled",
        "admin_legacy_renewal_settled",
        "manual_accounting_settlement_entitlement_not_adjudicated",
      ];
      const events = await db.select({
        id: billingEvents.id,
        userId: billingEvents.userId,
        eventType: billingEvents.eventType,
        eventData: billingEvents.eventData,
        processed: billingEvents.processed,
        createdAt: billingEvents.createdAt,
        username: users.username,
        email: users.email,
        userIsAdmin: users.isAdmin,
      }).from(billingEvents)
        .leftJoin(users, eq(billingEvents.userId, users.id))
        .where(and(
          inArray(billingEvents.eventType, operationalEventTypes),
          gte(billingEvents.createdAt, new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)),
        ))
        .orderBy(desc(billingEvents.createdAt))
        .limit(250);

      const items: any[] = [];
      const keys = new Set<string>();
      const add = (item: any, key: string) => {
        if (!keys.has(key)) { keys.add(key); items.push(item); }
      };
      const now = Date.now();
      for (const account of activeAccounts) {
        if (account.isAdmin) continue;
        const base = {
          userId: account.userId,
          username: account.username,
          email: account.email,
          planName: account.planName,
          nextBillingDate: account.nextBillingDate,
          entitlementExpiresAt: account.entitlementExpiresAt,
          subscriptionId: account.subscriptionId,
          identityId: account.identityId,
          subscriptionCode: account.subscriptionCode,
          customerCode: account.customerCode,
          planCode: account.planCode,
        };
        if (!account.identityId) {
          add({ ...base, queue: "identity", severity: "high", title: "Trusted Paystack identity missing", recommendedAction: "Run verified identity preview" }, `identity:${account.userId}`);
        }
        if (account.nextBillingDate && new Date(account.nextBillingDate).getTime() < now) {
          add({ ...base, queue: "review", severity: "medium", title: "Billing date overdue; payment status is not yet verified", recommendedAction: "Inspect provider evidence before changing access" }, `overdue:${account.userId}`);
        }
      }

      const repaired: any[] = [];
      const repairEventTypes = [
        "paystack_manual_identity_reconciled",
        "paystack_missing_customer_identity_reconciled",
        "admin_legacy_renewal_settled",
        "manual_accounting_settlement_entitlement_not_adjudicated",
      ];
      const settlementEventTypes = [
        "admin_legacy_renewal_settled",
        "manual_accounting_settlement_entitlement_not_adjudicated",
      ];
      const resolvedReferences = new Set(events
        .filter(event => settlementEventTypes.includes(event.eventType))
        .map(event => {
          const data = (event.eventData ?? {}) as any;
          const reference = data.paymentReference ?? data.transactionReference ?? data.reference ?? null;
          return reference && event.userId ? `${event.userId}:${reference}` : null;
        })
        .filter((key): key is string => !!key));
      const resolvedSubscriptionAt = new Map<string, number>();
      for (const event of events) {
        if (!repairEventTypes.includes(event.eventType) || !event.userId) continue;
        const data = (event.eventData ?? {}) as any;
        const subscriptionCode = data.subscriptionCode ?? data.authoritativeSubscriptionCode ?? null;
        if (!subscriptionCode) continue;
        const key = `${event.userId}:${subscriptionCode}`;
        const repairedAt = new Date(event.createdAt).getTime();
        resolvedSubscriptionAt.set(key, Math.max(resolvedSubscriptionAt.get(key) ?? 0, repairedAt));
      }
      const activeAccountByUserId = new Map(activeAccounts.map(account => [account.userId, account]));
      for (const event of events) {
        if (event.userIsAdmin) continue;
        const data = (event.eventData ?? {}) as any;
        const currentAccount = event.userId ? activeAccountByUserId.get(event.userId) : null;
        const base = {
          eventId: event.id,
          userId: event.userId,
          username: event.username ?? "Unknown user",
          email: event.email,
          planName: currentAccount?.planName ?? null,
          createdAt: event.createdAt,
          reference: data.paymentReference ?? data.transactionReference ?? data.reference ?? null,
          subscriptionCode: data.subscriptionCode ?? data.authoritativeSubscriptionCode
            ?? currentAccount?.subscriptionCode ?? null,
          customerCode: data.customerCode ?? currentAccount?.customerCode ?? null,
          planCode: data.planCode ?? data.authoritativePlanCode ?? currentAccount?.planCode ?? null,
          nextBillingDate: currentAccount?.nextBillingDate ?? null,
          entitlementExpiresAt: currentAccount?.entitlementExpiresAt ?? null,
        };
        if (repairEventTypes.includes(event.eventType)) {
          repaired.push({ ...base, eventType: event.eventType });
          continue;
        }
        if (base.reference && event.userId && resolvedReferences.has(`${event.userId}:${base.reference}`)) {
          continue;
        }
        const resolvedAt = event.userId && base.subscriptionCode
          ? resolvedSubscriptionAt.get(`${event.userId}:${base.subscriptionCode}`)
          : null;
        if (
          resolvedAt
          && new Date(event.createdAt).getTime() <= resolvedAt
          && [
            "renewal_reconciliation_unresolved",
            "paystack_successful_payment_requires_review",
            "legacy_renewal_shadow_observed",
          ].includes(event.eventType)
        ) {
          continue;
        }
        if (event.eventType === "paystack_superseded_subscription_review_required") {
          add({ ...base, queue: "superseded", severity: "high", title: "Old subscription may still charge", recommendedAction: "Verify and retire only the superseded subscription", details: data }, `superseded:${data.supersededSubscriptionCode}:${data.authoritativeSubscriptionCode}`);
        } else if (event.eventType === "legacy_renewal_shadow_observed") {
          const ready = data.classification === "payment_and_entitlement_applied";
          add({ ...base, queue: ready ? "urgent" : "review", severity: ready ? "critical" : "high", title: ready ? "Successful renewal detected; access not yet applied" : "Renewal requires manual review", recommendedAction: ready ? "Review strict settlement preview" : "Inspect conflicting evidence", details: data }, `shadow:${event.userId}:${base.reference}`);
        } else if (event.eventType === "payment_failed") {
          add({ ...base, queue: "failed", severity: "medium", title: "Paystack payment failed", recommendedAction: "Customer payment action required", details: data }, `failed:${event.userId}`);
        } else {
          const reason = data.reason ?? data.error ?? "unspecified";
          add({ ...base, queue: "review", severity: "high", title: "Billing evidence needs review", recommendedAction: "Inspect billing timeline", details: data }, `review:${event.userId}:${event.eventType}:${reason}`);
        }
      }

      const counts = items.reduce((result: Record<string, number>, item) => {
        result[item.queue] = (result[item.queue] ?? 0) + 1;
        return result;
      }, {});
      res.json({
        generatedAt: new Date().toISOString(),
        summary: {
          urgent: counts.urgent ?? 0,
          identity: counts.identity ?? 0,
          superseded: counts.superseded ?? 0,
          failed: counts.failed ?? 0,
          review: counts.review ?? 0,
          activeAccounts: activeAccounts.length,
        },
        items,
        recentlyRepaired: repaired.slice(0, 25),
        capabilities: { readOnly: true, settlement: false, cancellation: false, providerMutation: "none" },
      });
    } catch (error: any) {
      log(`Error in billing operations dashboard: ${error.message}`, "admin");
      res.status(500).json({ error: "Failed to load billing operations" });
    }
  });

  // ========================================
  // MANUAL SUBSCRIPTION SYNC (Command Center)
  // ========================================
  app.post("/api/admin/command-center/manual-sync/:userId", requireAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (isNaN(userId)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const now = new Date();
      const nextBillingDate = new Date(now);
      nextBillingDate.setMonth(nextBillingDate.getMonth() + 1);

      const reason = req.body?.reason || 'Manual sync from admin command center';
      const adminUserId = req.user?.id;

      const existingSub = await db.select()
        .from(userSubscriptions)
        .where(eq(userSubscriptions.userId, userId))
        .limit(1);

      let updatedSubscription;

      if (existingSub.length > 0) {
        const [updated] = await db.update(userSubscriptions)
          .set({
            nextBillingDate,
            lastPaymentDate: now,
            totalPaid: sql`${userSubscriptions.totalPaid} + 4900`,
            status: 'active',
            updatedAt: now,
          })
          .where(eq(userSubscriptions.userId, userId))
          .returning();
        updatedSubscription = updated;
      } else {
        return res.status(404).json({ error: "No subscription found for this user" });
      }

      await db.update(users)
        .set({
          subscriptionExpiresAt: nextBillingDate,
          subscriptionTier: 'monthly',
          updatedAt: now,
        })
        .where(eq(users.id, userId));

      await billingService.recordBillingEvent(userId, 'admin_manual_sync', {
        adminUserId,
        reason,
        nextBillingDate: nextBillingDate.toISOString(),
        amountAdded: 4900,
        syncedAt: now.toISOString(),
      });

      log(`Admin manual sync: user ${userId} subscription extended by 1 month (by admin ${adminUserId})`, 'admin');

      res.json({
        success: true,
        subscription: updatedSubscription,
        message: `Subscription for ${user.username} extended by 1 month`,
      });
    } catch (error: any) {
      log(`Error in /api/admin/command-center/manual-sync: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to manually sync subscription" });
    }
  });

  app.get("/api/admin/command-center/payment-warnings", requireAdmin, async (req, res) => {
    try {
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

      const recentWarnings = await db.select({
        id: billingEvents.id,
        userId: billingEvents.userId,
        eventType: billingEvents.eventType,
        eventData: billingEvents.eventData,
        createdAt: billingEvents.createdAt,
      })
        .from(billingEvents)
        .where(
          sql`${billingEvents.eventType} IN ('trial_expiry_warning_3d', 'trial_expiry_warning_1d', 'renewal_warning_3d', 'renewal_warning_1d') AND ${billingEvents.createdAt} > ${sevenDaysAgo}`
        )
        .orderBy(desc(billingEvents.createdAt))
        .limit(50);

      const trialWarnings3d = recentWarnings.filter(w => w.eventType === 'trial_expiry_warning_3d').length;
      const trialWarnings1d = recentWarnings.filter(w => w.eventType === 'trial_expiry_warning_1d').length;
      const renewalWarnings3d = recentWarnings.filter(w => w.eventType === 'renewal_warning_3d').length;
      const renewalWarnings1d = recentWarnings.filter(w => w.eventType === 'renewal_warning_1d').length;

      res.json({
        summary: {
          trialWarnings3d,
          trialWarnings1d,
          renewalWarnings3d,
          renewalWarnings1d,
          total: recentWarnings.length,
        },
        recentWarnings: recentWarnings.map(w => ({
          id: w.id,
          userId: w.userId,
          eventType: w.eventType,
          username: (w.eventData as any)?.username || 'Unknown',
          email: (w.eventData as any)?.email || 'Unknown',
          daysLeft: (w.eventData as any)?.daysLeft,
          warningType: (w.eventData as any)?.warningType,
          sentAt: w.createdAt,
        })),
      });
    } catch (error: any) {
      log(`Error in /api/admin/command-center/payment-warnings: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to fetch payment warnings" });
    }
  });

  // ========================================
  // ADMIN EXPORT ROUTES
  // ========================================

  app.get("/api/admin/users/:userId/export/receipts-csv", requireAdmin, async (req, res) => {
    try {
      const targetUserId = parseInt(req.params.userId);
      if (isNaN(targetUserId)) return res.status(400).json({ error: "Invalid user ID" });
      const user = await storage.getUser(targetUserId);
      if (!user) return res.status(404).json({ error: "User not found" });
      const csv = await exportService.exportReceiptsToCSV(targetUserId, { includeTaxInfo: true });
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="receipts-${user.username}-${Date.now()}.csv"`);
      res.send(csv);
    } catch (error: any) {
      log(`Error in admin export receipts CSV: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to export receipts" });
    }
  });

  app.get("/api/admin/users/:userId/export/receipts-pdf", requireAdmin, async (req, res) => {
    try {
      const targetUserId = parseInt(req.params.userId);
      if (isNaN(targetUserId)) return res.status(400).json({ error: "Invalid user ID" });
      const user = await storage.getUser(targetUserId);
      if (!user) return res.status(404).json({ error: "User not found" });
      const result = await exportService.exportReceiptsToPDF(targetUserId, { includeSummary: true, groupBy: 'category' });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="receipts-${user.username}-${Date.now()}.pdf"`);
      res.send(result.pdf);
    } catch (error: any) {
      log(`Error in admin export receipts PDF: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to export receipts PDF" });
    }
  });

  app.get("/api/admin/users/:userId/export/tax-report/:year", requireAdmin, async (req, res) => {
    try {
      const targetUserId = parseInt(req.params.userId);
      const year = parseInt(req.params.year);
      if (isNaN(targetUserId) || isNaN(year)) return res.status(400).json({ error: "Invalid parameters" });
      const user = await storage.getUser(targetUserId);
      if (!user) return res.status(404).json({ error: "User not found" });
      const report = await exportService.generateTaxReport(targetUserId, year);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="tax-report-${user.username}-${year}.pdf"`);
      res.send(report.pdf);
    } catch (error: any) {
      log(`Error in admin export tax report: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to generate tax report" });
    }
  });

  // ========================================
  // SEND CUSTOM SUPPORT EMAIL TO USER
  // ========================================
  app.post("/api/admin/users/:userId/send-custom-email", requireAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (isNaN(userId)) return res.status(400).json({ error: "Invalid user ID" });

      const { subject, body } = req.body;
      if (!subject?.trim()) return res.status(400).json({ error: "Subject is required" });
      if (!body?.trim()) return res.status(400).json({ error: "Body is required" });

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ error: "User not found" });
      if (!user.email) return res.status(400).json({ error: "User has no email address" });

      const success = await emailService.sendCustomSupportEmail(user.email, user.username, subject.trim(), body.trim());
      if (!success) return res.status(500).json({ error: "Failed to send email — check SENDGRID_API_KEY" });

      await db.insert(billingEvents).values({
        userId,
        eventType: 'admin_custom_email_sent',
        eventData: {
          adminUserId: req.user!.id,
          subject: subject.trim(),
          timestamp: new Date().toISOString(),
          recipientEmail: user.email,
        }
      });

      log(`[ADMIN_ACTION] User ${req.user!.id} sent custom email to user ${userId} (${user.email}): "${subject}"`, 'admin');
      res.json({ success: true, email: user.email });
    } catch (error: any) {
      log(`Error in send-custom-email: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to send email" });
    }
  });

  // ========================================
  // SMART CATEGORIZATION ANALYTICS
  // ========================================
  app.get("/api/admin/analytics/smart-categorization", requireAdmin, async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE category_source = 'rule') AS auto_categorized,
          COUNT(*) AS total
        FROM receipts
        WHERE created_at > NOW() - INTERVAL '7 days'
      `);
      const row = result.rows[0];
      const autoCategorized = parseInt(row.auto_categorized, 10) || 0;
      const total = parseInt(row.total, 10) || 0;
      const rate = total > 0 ? Math.round((autoCategorized / total) * 100) / 100 : 0;
      res.json({ autoCategorized, total, rate });
    } catch (error: any) {
      log(`Error in smart-categorization analytics: ${error.message}`, 'admin');
      res.status(500).json({ error: "Failed to retrieve smart categorization stats" });
    }
  });
}
