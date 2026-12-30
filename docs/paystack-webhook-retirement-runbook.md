<!-- coderabbit-ai-generated:v1 -->

# Paystack webhook delivery and same-plan replacement

## Webhook delivery

The webhook endpoint verifies the raw signature and commits a queue entry before replying with HTTP 200. If storage fails it returns HTTP 503 so Paystack can retry. The existing replay worker drains both ordinary and schema-deferred deliveries. A failed handler leaves the entry pending and delays the next attempt. Exact copies share one entry; payment settlement still deduplicates by the provider payment reference.

Monitor pending `paystack_webhook_received` and `paystack_event_deferred_schema_unavailable` records, especially entries with `deferred_replay_retry` in `processing_error`. Use the event type, reference and queue age to investigate. A successful replay retains audit metadata and removes the queued payload.

## Same-plan retirement rollout

1. Leave `PAYSTACK_SAME_PLAN_RETIREMENT_ENABLED` unset until a dedicated Paystack test subscription passes checkout verification, delayed `subscription.create`, exact old and new subscription reads, and confirmed `non-renewing` readback. Test replay and an ambiguous response without a second disable. Only use disposable test subscriptions.
2. After deliberate approval, enable `PAYSTACK_SAME_PLAN_RETIREMENT_ENABLED=true` alongside the existing `PAYSTACK_AUTOMATIC_SUPERSEDED_RETIREMENT_ENABLED=true`. The new setting does not change the existing plan-change rollout.
3. Monitor open `paystack_superseded_subscription_review_required` records. If the result is ambiguous, read the exact old subscription by code and reconcile the review. Never repeat a disable on an ambiguous response. The customer's paid access and current subscription cancellation remain independent of the retirement review.

Admin catch-up has its own release gates and remains disabled by default.
