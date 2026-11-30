# Completed production paid-invoice recovery: execution evidence

This is an **already executed production account operation**, not an unconnected
algorithm proposed for future deployment. The reusable algorithm is intentionally
not attached to automatic settlement or a public route. A separately authorized,
customer-specific operator invoked it against the existing external writer.
That private operator and its generated artifacts remain ignored, not committed.

## Verifiable production receipt

Verified on 30 November 2026:

| Evidence | Recorded result |
| --- | --- |
| Existing owner / subscription / plan | 250 / 220 / 2 |
| Preserved active provider identity | 43 |
| Completed R49 ledger record | **198**, `completed`, 4900 ZAR cents |
| Persisted recovery audit event | **27153**, `admin_verified_paused_invoice_recovered`, processed |
| Genuine administrator attribution | Actor **7**, independently observed authenticated administrator session |
| Previous / resulting subscription state | Paused / **Active** |
| Previous / resulting total paid | 19600 / **24500** cents: one R49 increment only |
| Provider paid-at | 16 November 2026 12:15:31 UTC |
| Verified paid interval | 16 November 12:04 UTC to **16 December 2026 12:04 UTC exclusive** |
| Resulting local billing boundary and account expiry | Both **16 December 2026 12:04 UTC / 14:04 SAST** |
| Original subscription start / plan / identity | Preserved; one existing subscription, no replacement |
| Deliberate duplicate invocation | `already_applied`; production still contained one ledger record and one audit |

No raw provider reference, customer name/email, credential, authentication token
or provider payload is included here. The masked payment reference ends `4dd916`.

### Independent live checks

1. The configured external writer's **read-only** account/subscription/identity
   snapshot was matched to production read-only SQL and the authenticated live
   administrator target-account API before writing. The development copy had
   different financial state and was not repaired.
2. An actual administrator signed in personally through secure browser takeover.
   A fresh live `GET /api/user` at **13:02:53 UTC** returned HTTP 200 and confirmed
   administrator actor 7. No credentials were copied or invented.
3. A fresh provider GET verification and exact subscription GET independently
   matched the transaction, trusted customer/plan/subscription, paid invoice's
   numeric transaction linkage and exclusive next-payment boundary.
4. The real, read-only operator preview returned `ready` and fingerprint
   `69d0d0ba450d98d1937c88a57d038faab11d9cebd697bd0aac8052d90cb35230`.
5. The authorized real operator execution returned:

   ```json
   {"mode":"execute","outcome":"applied","paymentId":198,"paidThrough":"2026-12-16T12:04:00.000Z","providerMutation":"none","emailSent":false}
   ```

6. A second invocation, with fresh provider reads and the same reviewed
   fingerprint, returned:

   ```json
   {"mode":"execute","outcome":"already_applied","paidThrough":"2026-12-16T12:04:00.000Z","providerMutation":"none","emailSent":false}
   ```

7. Production read-only SQL at **13:04 UTC** confirmed Active, both new expiry
   dates, last payment, 24500 cents aggregate, ledger 198 and exactly one audit.
   An additional read verified that the original start, plan and identity were
   preserved and the account still had exactly one subscription.
8. The **actual authenticated production administrator API**
   `GET /api/admin/users/250` returned HTTP 200 at **13:04:36 UTC**, showing
   subscription 220 Active, plan 2, the expected dates and 24500 cents aggregate.
   This was not a mock or a login/impersonation as the customer.

## Concrete adapter that executed

The retained private operator is
`generated-artifacts/approved-recovery-operator.mts`; it is excluded from Git
because its approval contains customer-specific identifiers. It uses `pg.Client`
with the existing external writer configuration, not in-memory repository doubles.
Its invocation of `executeApprovedPausedInvoiceRecovery` supplied these concrete
operations on the **same database connection and transaction**:

- `BEGIN`; `SELECT pg_advisory_xact_lock(owner,36)`.
- Reload the real subscription/account under `FOR UPDATE`, reload the current
  administrator under `FOR SHARE`, and read exact identity, competing ledger,
  cancellation and compensation evidence.
- `INSERT payment_transactions ... ON CONFLICT DO NOTHING RETURNING id` with
  the verified reference, numeric provider transaction, amount/currency and
  service interval. Any unsuccessful claim aborts, never grants access.
- Update this existing subscription from paused to active, set the exact paid
  boundary, paid-at/reference and increment total paid by exactly 4900 cents.
- Update this owner's entitlement expiry only if it still equals the reviewed
  prior value; require one updated account and one updated subscription.
- Insert the processed audit including actor, authentication observation,
  verified invoice/transaction/service interval, prior/new state and preserved
  original start.
- `COMMIT` only after all writes; `ROLLBACK` on any failure, preserving the
  original error. No provider POST/PUT, mail sender or customer checkout exists.

Ordinary settlement was evaluated on the actual snapshot and still returned
`entitlement_boundary_mismatch`: September was stale relative to the verified
November invoice. No fake preceding boundary, broad tolerance, missing-month
ledger backfill or ordinary-settlement policy change was used.

## Read-only reproduction of receipt verification

The committed verifier performs **only SELECTs within `BEGIN READ ONLY`**:

```sh
npx tsx scripts/verify-paid-invoice-recovery.ts \
  --owner-id 250 --ledger-id 198 --audit-id 27153
```

It uses the existing external connection privately and emits only redacted
receipt fields. It checks real ledger/audit/entitlement linkage, exact single
credit, exclusive boundary, preserved start and provider identity, administrator
attribution and duplicate counts. Environment identity must be independently
matched as above; a configuration name alone is not production proof.

The committed verifier was actually run at **13:11:18 UTC** and returned:

```json
{"verified":true,"connection":"configured_external_writer","ownerId":250,"subscriptionId":220,"planId":2,"ledgerId":198,"auditId":27153,"status":"active","paidThrough":"2026-12-16T12:04:00.000Z","amount":4900,"currency":"ZAR","ledgerCount":1,"auditCount":1,"subscriptionCount":1,"administratorId":7,"originalStartPreserved":true,"providerMutation":"none","databaseMutation":"none"}
```

An independent production read-only SQL check in the same verification pass
again returned subscription 220 Active, both December boundaries, 24500 cents,
completed receipt 198 and processed audit 27153. No recovery was reapplied in
this verification pass.

## Regression and operational limits

- **116 focused tests passed**, five files.
- **Six real disposable PostgreSQL checks passed**, invoking the exact operator
  with synthetic local rows and a provider fixture that forbids real networking:
  read-only preview; stale fingerprint rejection; audit-error rollback;
  independent-process owner-lock concurrency; duplicate application; exact
  totals/boundaries/start/audit.
- Type check and production build passed. The build emitted the existing,
  non-blocking chunk-size warning.
- No production schema, dependency or deployment change was needed or performed.
- Existing payment-success notification code was not edited; this dedicated
  operator sent no email and made no provider mutation.
- The customer's own login/subscription screen was not exercised; the genuine
  administrator's target-account API and independent production SQL were.
- The full repository suite and the customer's next future renewal were not
  exercised. This recovery does not establish the historical root cause or
  authorize any further account changes.
