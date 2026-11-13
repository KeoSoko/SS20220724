---
name: Concurrent PostgreSQL readiness
description: A cold-start catalog race that mocked queries and warm databases conceal.
---

Do not treat PostgreSQL `CREATE ... IF NOT EXISTS` as mutual exclusion between independently starting workers. Serialize shared readiness DDL for its entire transaction.

**Why:** A disposable PostgreSQL concurrency test reproduced a catalog uniqueness error when two workers simultaneously created missing indexes. Warm databases and mocked query tests concealed the race. This is not evidence for the historical production download failures.

**How to apply:** Include a cold-start case with absent indexes and independent workers when validating readiness. A transaction-scoped advisory lock must remain held through all readiness statements; a lock in a separate already-finished transaction offers no protection.
