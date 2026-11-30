---
name: Payment success mail boundary
description: Subscription payment receipts are best-effort, post-commit and never inferred from provider success alone.
---

Send a subscription payment-success receipt only after the shared verified settlement reports a newly applied, committed payment. A provider verification response alone, a duplicate ledger reference, or a financial-review outcome must not produce a receipt. Email and recipient-lookup failures must not turn a successful activation into a billing failure.

**Why:** Webhook, callback and paid-invoice deliveries can overlap for the same reference; sending in routes or within a transaction can produce duplicate or false receipts. The email provider cannot atomically commit with PostgreSQL, so a crash after settlement but before delivery can lose a receipt and a timeout may be ambiguous. Automatic replay of a settled reference risks a second send.

**How to apply:** Keep best-effort sending centralized after committed settlement and gate it on the first applied result; use verified amount/date and resolved billing owner, never a guessed plan price. Do not backfill or retry ambiguous sends without a separately approved, durable delivery design.
