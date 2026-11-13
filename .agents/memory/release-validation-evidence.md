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
