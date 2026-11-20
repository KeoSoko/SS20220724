---
name: Release validation evidence
description: Avoid attributing incomplete fixture behavior or HTTP success to production app health.
---

For release gates, compare the known baseline and candidate through the complete
built application entry point with legitimate synthetic account relationships.
Describe every external-service adapter explicitly.

**Why:** A minimal route harness falsely suggested broken static resources, and
incomplete synthetic membership caused a shared dashboard authorization failure.
Neither demonstrated an application regression. Passing generated-file and HTTP
checks also did not prove a browser actually saved a file.

**How to apply:** Reproduce on the baseline before changing application logic.
Correct fixtures instead of relaxing permissions. Require actual completed
browser-download evidence for saving; keep cloud, device and historical-incident
claims separate from local fixture results.

An interface limitation is not necessarily an environment limitation: the remote
testing interface lacked download retrieval while local Chromium could provide
native completion events and actual saved files. Check safe local capabilities
before declaring the desktop save gate unavailable; do not substitute HTTP body
inspection for that evidence.

Configuration-inventory omissions do not establish runtime absence. Inspect
names/presence in the actual process as well, keeping values in memory and
following the application's exact precedence.

**Why:** The configuration inventory omitted runtime-provided Azure settings.
A validation launcher separately required an account-name argument and discarded
the already-working connection-string configuration, creating a false blocker.
The original application accepted that configuration without a runtime fix.

**How to apply:** Distinguish inventory, launcher propagation and deployed-runtime
evidence. Do not guess identities, change secrets or add application aliases
solely to compensate for a validation harness. Use scoped synthetic objects and
correlate real cloud operations with completed saved-file hashes; redact values,
URLs and credentials from logs and reports.

Keep controlled transaction-fault reproduction separate from production incident
attribution, and verify the database observer is the application writer before
interpreting connection limits or locks.

**Why:** A reproduced library release gap does not establish a live BEGIN failure.
Post-error idle counts and read-replica activity cannot establish writer saturation.
The owner requires historical download and live-leak causes to remain unproven
without correlated production evidence.

**How to apply:** Do not raise pool limits or claim incident resolution from those
observations. Preserve the reviewed stability candidate and prepare additional
repairs separately; production observation and publication need their own approval.

Build-provenance probes must be explicitly non-writing Git operations.

**Why:** Even a status read can refresh the index. The workspace's Git protection
rejected that optional write from a minimal-environment build child process.

**How to apply:** Disable optional Git locks for provenance reads; never bypass
repository protection merely to obtain build metadata.

Keep the first transaction failure when rollback cleanup also fails, including
nested savepoints; do not turn an uncertain commit into an automatic retry.

**Why:** Real disposable PostgreSQL demonstrated that the pinned driver's failed
rollback can replace either a callback exception or an actual deferred-constraint
commit rejection. The release requirement is to preserve primary error identity
while disposing the unsafe connection, not merely forward that driver behavior.

**How to apply:** Use supported connection/transaction boundaries, preserve
schema and isolation semantics, restore any per-checkout wrapper before release,
and test both the primary failure and failed cleanup. Successful commits should
continue to reuse healthy connections.
