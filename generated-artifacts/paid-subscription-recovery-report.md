# Verified single-invoice production recovery

## Result

Completed on 30 November 2026. Fresh production SQL verified at 13:04 UTC and the authenticated production administrator target-account API at 13:04:36 UTC.

- Existing billing owner 250, subscription 220, plan 2 and trusted provider identity 43.
- Existing subscription changed from paused to active.
- Verified November invoice: R49 / 4900 ZAR cents; masked payment reference ends `4dd916`.
- Paid service interval: 16 November 2026 14:04 SAST through **16 December 2026 14:04 SAST, exclusive**.
- Both next billing date and account entitlement expiry now equal the provider next-payment boundary, not paid-at plus a month.
- Exactly one completed payment ledger record, ID 198.
- Exactly one recovery audit event, ID 27153, attributed to legitimately authenticated administrator 7.
- Total paid changed only by R49: R196 to R245.
- Original subscription start, plan, trusted identity and single existing subscription were preserved.
- A second authorized application returned `already_applied`; subsequent production reads still showed one ledger entry and one audit event.

## Safety and scope

The ordinary renewal classifier correctly rejected the old September entitlement boundary. The operator-only recovery reused all other ordinary classifier checks against the unchanged actual snapshot, with an exact reviewed prior state and separately verified current paid invoice. No prior boundary was invented and no intervening historical period was backfilled.

Before writing, narrowly scoped reads from the existing external writer configuration were matched to production read-only SQL and the authenticated live target-account API. Fresh live Paystack GETs verified transaction, customer, plan, subscription, paid invoice linkage and the current provider service interval. Provider evidence was rechecked for application and duplicate application.

One transaction under the normal billing-owner advisory lock claimed the payment reference, updated only this subscription/account, and recorded the administrator audit. No provider mutation, card charge, checkout, new subscription, customer email, deployment, migration, configuration change or dependency change occurred. The existing payment-success notification method was not edited or called.

## Validation

- 116 focused tests passed across five files: explicit recovery, ordinary legacy renewal settlement, manual legacy accounting, payment-success settlement and Paystack renewal helpers.
- Six real disposable localhost PostgreSQL checks passed using synthetic account rows and mocked provider responses: read-only preview; changed fingerprint rejection; atomic rollback after audit failure; independent-process concurrency; repeated idempotent application; exact totals, interval, original start and administrator audit.
- Type check passed.
- Production build passed, with the existing non-blocking bundle-size warning.
- Actual production SQL verified status, ledger, audit, preserved start/plan/identity and one subscription.
- Actual authenticated production administrator API returned HTTP 200 and Active with the expected dates and R245 aggregate.

The full repository suite was not rerun. Disposable PostgreSQL/provider fixtures are separate evidence from the live provider GETs and production post-write reads. The browser check used the legitimate administrator's target-account API, not the customer's personal login or subscription screen; no impersonation or customer credentials were used.

## Retained implementation

Generic safeguards and synthetic unit tests are in `server/approved-paused-invoice-recovery.ts` and its test file. They are not wired into automated settlement or a public endpoint.

The customer-specific operator, disposable PostgreSQL harness and logs are retained only under ignored `generated-artifacts/`; they are not release assets and must not be committed or published. They contain no secret values or authentication tokens.

This operation restores the verified current paid period. It does not establish or fix the historical cause of the missed renewal, verify a future provider charge, settle other customers or authorize further repairs.
