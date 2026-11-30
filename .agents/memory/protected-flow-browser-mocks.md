---
name: Protected-flow browser mocks
description: Reliable non-mutating browser QA for authenticated pages with JWT validation and many background reads.
---

For non-mutating browser QA of authenticated flows, establish one validated authenticated browser context and reuse it across viewport and route checks. Avoid repeatedly creating synthetic-token contexts.

**Why:** Client-side JWT decoding and concurrent background queries can clear synthetic auth or trigger error boundaries before route mocks settle. A working context remained stable across desktop/mobile and route navigation, while fresh synthetic contexts were intermittent.

**How to apply:** In isolated mocked QA only, use a structurally valid, non-expired fixture JWT; intercept every required background read with the exact response shape; abort unrecognized mutations; navigate through the app in the same context; and resize that context for responsive checks.

For real production operations, synthetic authentication and mocked responses are never evidence of administrator access. Use an actual existing administrator session established through secure human takeover.

**Why:** A testing notebook/context reset can lose the signed-in session even after takeover reported success. An earlier successful handback does not prove that a later operation is authenticated.

**How to apply:** Reuse the genuine context and freshly confirm `/api/user` before a sensitive operation. If it returns 401 after a reset, stop and restore secure sign-in; never forge credentials or present a stale session as current. Do not extract, copy or return authentication tokens.