---
name: Explicit paid-invoice recovery
description: Approval boundaries for restoring a current verified paid period when older local entitlement dates are stale.
---

An explicitly approved one-invoice recovery must not become a broad exception to automatic renewal continuity. Check the unchanged real account snapshot against ordinary settlement protections first; only a separately reviewed stale-boundary case may proceed through an operator-only recovery. Ownership, invoice/payment linkage, plan, amount, currency, compensation conflicts and duplicate protections must still pass.

**Why:** A verified current paid invoice can establish today's entitlement without proving that intervening historical periods were paid. Inventing preceding boundaries or crediting missing months would misstate financial history.

**How to apply:** Require new explicit authorization for each account-specific operation, legitimate administrator attribution, fresh provider evidence and the exact provider next-payment boundary. Record one payment and its entitlement/audit atomically; leave missing historical periods, normal notification methods and provider state untouched. Confirm current live account access and repeat safety after committing.

Do not infer database environment from a secret's name or matching customer IDs.

**Why:** A development copy can contain the same account/subscription identifiers as production but different financial state.

**How to apply:** Before an approved external-writer repair, compare narrowly scoped fresh writer reads with production read-only records and an authenticated production target-account API. The read-only production query feature is not itself a write channel. Do not copy credentials or forge an administrator session to bridge an access limitation.
