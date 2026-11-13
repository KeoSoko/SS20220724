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
