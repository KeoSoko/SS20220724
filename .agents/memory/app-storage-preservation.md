---
name: Private App Storage preservation
description: Safe release-file preservation and storage-client compatibility pitfalls.
---

Before removing release-excluded originals, preserve them in a private bucket, download the exact stored object generation, and compare its full hash and length. Keep a restoration inventory and recheck that local originals have not changed before removing them.

**Why:** Local ignored folders are not proven deployment exclusions, and a successful upload alone does not establish that a restorable copy exists.

**How to apply:** Treat storage verification as a prerequisite to local cleanup. Do not expose archive contents or issue public links; preserve unrelated branches and working changes.

For operator storage operations, prefer the official Replit storage SDK over adapting the application's existing Google API authentication client. Verify the actual download return shape, not only its declared type.

**Why:** The existing Google authentication transport failed parsing the local credential/token responses. The official storage SDK worked, but its bytes-download method returned a buffer tuple despite its documented buffer return type.

**How to apply:** Use isolated tooling without changing application dependencies. Normalize a returned tuple or use a verified stream/file download; do not interpret a failed ad-hoc authentication adapter as evidence that the bucket is inaccessible.
