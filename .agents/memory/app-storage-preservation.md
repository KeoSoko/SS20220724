---
name: Private App Storage preservation
description: Safe release-file preservation and storage-client compatibility pitfalls.
---

Before removing release-excluded originals, preserve them in a private bucket, download the exact stored object generation, and compare its full hash and length. Keep a restoration inventory and recheck that local originals have not changed before removing them.

**Why:** Local ignored folders are not proven deployment exclusions, and a successful upload alone does not establish that a restorable copy exists.

**How to apply:** Treat storage verification as a prerequisite to local cleanup. Do not expose archive contents or issue public links; preserve unrelated branches and working changes.

Do not exclude checked-in receipt images merely because they are uploads. Check exact filenames against production references first, and retain referenced files in the deployed source until a separately authorized storage/reference migration is verified.

**Why:** Production receipts still referenced some checked-in local images. A private preservation archive protects their bytes but is not a replacement for the application's existing image URLs.

**How to apply:** Separate unreferenced packaging artifacts from runtime-required images. Do not treat successful archive verification as proof that removing files preserves customer access. Check application and HTML asset references as well as database references before excluding an asset directory: brand images can be required at runtime even inside an attachments folder.

For operator storage operations, prefer the official Replit storage SDK over adapting the application's existing Google API authentication client. Verify the actual download return shape, not only its declared type.

**Why:** The existing Google authentication transport failed parsing the local credential/token responses. The official storage SDK worked, but its bytes-download method returned a buffer tuple despite its documented buffer return type.

**How to apply:** Use isolated tooling without changing application dependencies. Normalize a returned tuple or use a verified stream/file download; do not interpret a failed ad-hoc authentication adapter as evidence that the bucket is inaccessible.
