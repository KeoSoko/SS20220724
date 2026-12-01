# Approved exact-release publish handoff

This is source preparation and a future validation checklist, not publication
or a request for approval. The user has already approved controlled publication
of **be4ab51ed71b7e9dcd90a0d4557bbd6c12bc759c**. Codex, not Agent, will invoke
the dedicated publish tool after the final source checks.

## Selected standard publish source

- Project root: `/home/runner/workspace`
- Selected branch: `release/publish-reviewed-be4ab51`
- Exact HEAD: `be4ab51ed71b7e9dcd90a0d4557bbd6c12bc759c`
- Root tracked source: clean, no staged/unstaged/untracked diff from that revision.
- Root production build and type check passed after selection.
- Root `dist/index.js` embeds the exact approved revision.
- Standard `.replit` deployment build remains `npm run build`; run remains
  `NODE_ENV=production node dist/index.js`. Settings and existing Secrets were
  not changed.
- The standard publisher snapshots the **main project root**, which is now the
  approved source; it does not need to infer the source from an isolated
  worktree or from the Git default branch.
- Generated evidence, preserved worktrees, old build outputs and extra backups
  are beneath `/generated-artifacts/`, excluded by the reviewed `.replitignore`.

### Mandatory immediate pre-publish checks

Run this read-only gate from any working directory:

```sh
python /home/runner/workspace/generated-artifacts/publish-readiness/verify-publish-source.py
```

Require `ready: true`, exact selected revision, clean source, preserved branch
references, unchanged configuration fingerprints and correct bundle provenance.
Do not edit, commit, merge, switch branches, run an agent that writes source,
or publish another artifact between this check and the dedicated publish call.
Do not treat a newer metadata/checkpoint commit as the exact approved revision.
If this gate fails, preserve any new work and stop rather than publish it.

Separately recheck deployment metadata/history read-only:

1. `getDeploymentInfo()` must still describe the expected public autoscale app.
2. `listDeploymentBuilds({limit: 3})` must show no intervening newer build.
3. The known latest successful build is
   `a8b5c42b-859e-49dd-b28d-a126d6379008`, with source
   `4dfd5d4f83ebd76c3aaa57bd05776f100ce69eac`.
   The detailed build log's `Git commit:` line is the source evidence.
4. If an intervening source/build conflicts, stop and report it. Do not overwrite
   it merely because publication of this candidate was approved.
5. Any unexpected production migration/schema prompt is a stop condition. This
   source has no migration/shared-schema/dependency-lock diff from the rollback
   baseline. Do not authorize a new migration as part of publishing.

Only after those checks should Codex call its dedicated publish tool. No push or
merge into the card-change branch is needed.

## Preserved work

- Original active card-change branch: `codex/healthy-card-change`
- Preserved exact original HEAD:
  `1e5c4d8d514630118f72c79eb6dde62b6740a5aa`
- Its complete clean checkout is now:
  `/home/runner/workspace/generated-artifacts/preserved-card-change`
- The original `153354fbe18edab851acc6e56a58101c096ccf92` remains in that ancestry.
- Original stability candidate remains at
  `34d732ea7517890487dfa45832af842c43afecb0`.
- Original follow-up worktree still points to the approved exact revision.
- All 18 pre-existing branch references were compared and remained unchanged.
- `preserved-source-state.json` records the original refs and config hashes.
- Previous root `dist` is preserved under `preserved-root-dist/`.
- A pre-existing approximately 516 MB ignored backup and extra test/image
  assets were moved, not deleted, into `preserved-extra-files/`; their paths and
  before/after content fingerprints are in `preserved-extra-files.json`.
  They are not imported by the approved source.
- Development workflows were stopped before source selection so a dev reload
  would not start candidate workers against an ordinary workspace database.
  The deployed app was not stopped. Keep dev workflows stopped during handoff.

## Existing validation, not a new full test run

The final review and real-Azure/native-Chromium evidence are in
`generated-artifacts/incident-final-azure-review.html`.
They cover the approved source and unchanged tested application inputs:
932 passing Vitest cases (including 23 real-PG cases), 3 manual-entry cases,
8 launcher cases, and completed synthetic Azure CSV/receipt-PDF/tax-PDF saves
with matched hashes, counts and totals, followed by exact-object cleanup.

Source preparation did not rerun that suite or start the app. It freshly ran
the ordinary production build, server syntax check and type check at the
selected root. No application changes were added.

## Immediate post-publish checks

Record actual results; the following checks have **not** run against a newly
published build because nothing has been published by this preparation.

### 1. Prove which build is serving

- Obtain the actual new build ID and publish start/completion timestamps from
  the dedicated publish result and deployment history. Do not invent an ID or
  reuse the old rollback build ID as evidence of a new release.
- Inspect `getDeploymentBuild({buildId: NEW_BUILD_ID, skipLogs: false})`.
  Require successful status and a `Git commit:` line matching exactly
  `be4ab51ed71b7e9dcd90a0d4557bbd6c12bc759c`.
- Confirm current deployment metadata is successful for the intended app.
- The app's `/api/version` is a process-time cache version, **not** a Git SHA.
  Do not use it as source proof.
- Confirm new `incident.v1` runtime records show the approved revision. A
  dirty/Git-less build can deliberately report `unavailable`; if that happens,
  record the source-provenance limitation and do not claim runtime attestation
  passed just because the workspace bundle had a SHA.

### 2. Public readiness and static checks

Use the production origin obtained freshly from `getDeploymentInfo()`, not a
development domain. The last verified primary origin was `https://simpleslips.app`.

Perform a small bounded series of requests, allowing ordinary cold startup:

- `GET /api/health`: 200 JSON containing `status: "healthy"`; record its opaque
  `X-Request-ID` and correlate that request with a new-revision runtime record.
- `GET /`: actual application HTML after readiness, not merely the startup
  liveness page. A 200 root response alone is insufficient.
- Read only the JS/CSS asset paths referenced by that served HTML; require 200
  and appropriate MIME, with no HTML fallback for JS/CSS.
- `GET /sw.js`: 200 JavaScript, appropriate non-stale cache handling.
- `GET /logo.png` and `/logo.svg`: appropriate image MIME and 200.
- Unauthenticated `GET /api/export/jobs`: 401.
- The `/home` SPA shell loading is not proof of an authenticated dashboard;
  require the dedicated safe identity below before claiming dashboard success.
- Do not stress-test the live service or flood health/log endpoints.

Recommended readiness ceiling: five minutes after the platform reports the new
build serving. Failed initialization or repeated 503/5xx after this window is
a stop/escalation condition, not a reason to raise timeouts or pool limits.

### 3. Observe worker startup and redacted diagnostics

Read logs scoped to the actual new build ID and publication window:

```text
getDeploymentLogs({
  revisionId: NEW_BUILD_ID,
  startTime: PUBLISH_START_ISO,
  endTime: CURRENT_ISO,
  messageQuery: "incident.v1",
  pageSize: 100
})
```

Use separate narrow substring queries for startup/error lines when needed.
Respect pagination/truncation and redact before sharing; do not dump legacy
production logs or raw error payloads.

- Confirm application initialization completes and the background export
  worker starts. Observe at least two ordinary 15-second export cycles.
- Confirm new worker/request records carry the expected revision, instance,
  safe route/stage, timestamps, outcomes and opaque correlation ID.
- Look for acquisition/connect failures, long holding times, repeated
  transaction disposal and Azure/stream errors.
- Keep `acquire_including_connect`, `connection_held` and client-query elapsed
  time distinct. Pool counts are snapshots, not proof of historical saturation.
- Check omitted-event and suppressed-summary counts. Missing capped logs are
  not proof that no errors occurred.
- If queue metadata access is already authorized, inspect counts, oldest age,
  expired leases and exhausted jobs read-only. Do not update jobs, force a
  worker tick, retry existing jobs or run repairs/replays.
- Existing automatic startup/background behavior is unchanged. Do not manually
  invoke migration, reconciliation, deferred-event, billing or retry routines.

### 4. Conditional safe authenticated dashboard/Azure smoke

**No existing dedicated production smoke account or production credentials
were verified in source preparation.** The `stability-*` identities used in the
earlier browser run exist in a disposable local database; they are not evidence
of production accounts and must not be assumed usable there.

Proceed only if an already authorized, dedicated noncustomer production test
account and supported authentication access are available. Otherwise mark this
gate unavailable and report the precise identity/access limitation. Do not
create, repair, repurpose or access a real customer account to make it pass.

For an approved safe identity:

1. Sign in normally; keep credentials/session tokens in the supported secure
   flow, never in chat, logs, scripts or evidence files.
2. Verify authenticated `/home` dashboard initialization and its expected
   synthetic personal/workspace scope.
3. Use a small existing synthetic dataset/date/category range with known
   expected count and total. Do not seed, copy or change customer receipts.
   The isolated 10,005-receipt test already passed; do not repeat a huge,
   image-enabled PDF on live production merely to reproduce that load.
4. Create one new CSV, receipt PDF and tax export belonging only to this test
   run. Record their test-owned job/object IDs, status and result summaries.
5. Download through authenticated routes and complete actual browser saves.
   Verify status, attachment headers, MIME, Content-Length, file hashes and
   actual file contents/counts/totals. Correlate opaque request IDs with the
   approved revision and Azure operation/stream outcomes.
6. In an empty context, require 401 for list/download. If a second already
   approved test identity exists, require 404 for access to the first test
   identity's jobs and no leakage in list results. Do not use a customer as
   the second identity.
7. Do not retry any pre-existing customer job. Do not probe an expired customer
   file; use an existing specifically approved expired synthetic fixture only.
8. Cleanup is limited to objects/records proved to belong to this test run
   through an already approved mechanism. Never enumerate/delete customer
   blobs or assume direct storage administration is authorized. If no approved
   export-cleanup mechanism exists, record those synthetic IDs and normal
   expiry instead of improvising deletes.

The earlier local preloaded namespace was a test harness, not a production
feature; never load that harness into the published application.

### 5. Errors, observation window and rollback criteria

During the first hour, compare scoped new-revision errors and endpoint outcomes
with the baseline. Distinguish genuine provider failures, unresolved processing
and ignored events; do not call every admin email a payment decline. An app
“sent” state is not email delivery/bounce proof.

Stop further testing/expansion and recommend the explicit known-source rollback
if any of these is demonstrated:

- Wrong/unverifiable build source or a conflict with intervening deployment.
- Failed startup/readiness beyond the bounded startup window.
- Repeated new-revision 5xx on the safe smoke or unusable export worker.
- Any authorization/data-scope leak, wrong contents/totals, corrupted/truncated
  downloads or a reproducible regression introduced by this release.
- Sustained acquisition/reconnect failures or disposal churn materially worse
  than baseline, using correlated evidence rather than a single pool snapshot.

Known previously successful rollback build:
`a8b5c42b-859e-49dd-b28d-a126d6379008`, source
`4dfd5d4f83ebd76c3aaa57bd05776f100ce69eac`.
Use the dedicated publishing mechanism under the applicable rollback authority;
source preparation does not execute a rollback. No database reset, migration,
refund, charge, reconciliation or replay is part of source rollback.
Rolling back to that source also restores its old alert/export defects.

## Limitations to retain in the release result

- Historical production download cause and production BEGIN-leak trigger remain
  unproven; a successful deployment cannot establish either.
- Safari, installed PWA and physical-device behavior remain unverified.
- Diagnostics are buffered/bounded: abrupt process death and rate limits can
  lose evidence. Logging is not an audit log.
- Failed transactions intentionally discard connections; extra handshakes
  under failure load remain an operational tradeoff. No pool tuning is approved.
- Production writer-side metadata access was not established; the prior SQL
  observer was a read replica.
- Existing nonblocking observations (transient service-worker update warning,
  expired-row UI label and large PDF/device resource limits) are not newly fixed.
- The provider reconciliation remains a dry run. No customer recovery, event
  replay, customer-job retry, charge or customer message is authorized here.
- Report “published and initial checks passed/failed/unavailable,” not
  “incident resolved,” unless subsequent evidence actually establishes that.
