# Isolated stability release validation

These helpers are not imported by the deployed application. The release branch
must remain separate from the primary checkout until explicitly approved.

## Required safety boundaries

- Use only the loopback PostgreSQL cluster on port 55439 and the explicitly named
  disposable databases. The guards reject other database targets.
- Run the PostgreSQL integration suite **before** seeding browser fixtures. It
  resets export jobs only in its guarded disposable database.
- Seed fixtures with `stability-fixture-server.ts --seed-only`. It reproduces
  normal account creation's private-owner membership, in addition to editor/
  viewer coverage of the synthetic team. Never repair customer membership to
  make these tests pass.
- Build the candidate and baseline, then run their actual `dist/index.js`
  entry points via `start-production-validation.mjs`. The preload retains real
  startup, auth, routes, static serving and worker initialization.
- Never inherit the normal application environment wholesale. The launcher
  allows only disposable database settings, synthetic auth/AI settings and,
  optionally, the single Azure credential needed for the isolated storage check.
  Email, payments and unrelated database credentials are excluded.

## Full production-like startup

From the candidate directory:

```sh
node validation/start-production-validation.mjs . local
node validation/start-production-validation.mjs ../deployed-validation local
```

The candidate uses local port 8083; baseline uses 8084 and a separate cloned
disposable database so their workers cannot claim each other's jobs.

The separately reviewed `incident-followup` worktree is also explicitly
allowlisted. Run its own launcher from that worktree; it uses port 3001 and the
same guarded disposable fixture target, never the normal workspace database.
Do not run it concurrently with another candidate against that fixture database.
The actual unmodified production bundle remains the runtime under test.
Use the workflow's actual external port mapping for browser checks. The native
save probe accepts the existing candidate mapping on 3001 and the isolated
follow-up mapping on 4200; neither is the public production domain.

The `local` mode uses the actual application Azure adapter with SDK operations
backed by a filesystem fixture. It is **not evidence of real Azure access**.
The minimal route harness remains useful for controlled faults but is not a
substitute for this complete startup validation.

## Optional real Azure gate

```sh
node validation/start-production-validation.mjs . real
```

The launcher mirrors the application's existing configuration precedence:
AZURE_STORAGE_CONNECTION_STRING first (including SDK-supported BlobEndpoint
within the string), otherwise SLIPSSTOR1_STORAGE_ACCOUNT_NAME /
AZURE_STORAGE_ACCOUNT_NAME and SLIPSSTOR1_STORAGE_ACCOUNT_KEY /
AZURE_STORAGE_ACCOUNT_KEY. No separate service-endpoint variable is supported
by the application. Values remain in memory/child environment and are never
written to evidence. Console output is redacted, including partial credential
fields and URLs. Never guess account names or inspect customer blobs to discover
configuration. An optional explicitly confirmed CLI account name remains only
a fallback when neither configured name exists; do not pass secret values as
arguments.

Configuration inventory and actual process presence must both be checked.
The inventory omitted runtime-provided Azure settings in this environment;
absence from that inventory alone was not proof of missing runtime credentials.
Run `node --test validation/azure-validation-config.test.mjs` for the isolated
launcher regression. This does not alter application configuration semantics.

The preload refuses account/container listing, creation, deletion or lifecycle
changes. Only exact synthetic-user export names are translated under a new
random `stability-validation/<UUID>/` namespace. An existing receipt-images
container must already be accessible; the guard does not create it. Record
actual upload/download results and clean up only exact objects created by the
test, never existing customer objects.

Real mode records only synthetic blob paths, status/request IDs, sizes and
upload hashes under generated-artifacts/stability-validation-UUID-azure.jsonl.
Use `browser-save-probe.mjs ISOLATED_CANDIDATE_HTTPS_ORIGIN real` to label the
corroborated actual saved-file evidence; the label alone is not cloud proof.

## Evidence standards

- A 200 response, generated buffer or success toast does not demonstrate browser
  saving. Require the browser download event, completed save and actual saved
  file contents, sizes and hashes. Report retrieval/environment limitations.
- Inspect CSV receipt counts/totals and open both PDFs. Record role authorization,
  content type, content disposition and response/request correlation separately.
- A desktop Chromium result does not verify Safari, an installed PWA or a
  physical mobile device.
- If the remote testing interface cannot retrieve downloads, check for a local
  Chromium runner before declaring desktop saving unavailable.
  `browser-save-probe.mjs ISOLATED_CANDIDATE_HTTPS_ORIGIN` uses native CDP
  completion events, real UI Download clicks and files saved on disk. It records
  byte counts, hashes and authenticated response headers without printing auth
  tokens. Open the saved PDFs independently to verify row counts and totals.
- Successful fixtures and prospective diagnostics do not establish the cause
  or resolution of the sixteen historical production download errors.
