# simple-slips

## API hardening env vars

`server/index.ts` now uses production-safe defaults and allows overrides via environment variables:

- `DEFAULT_BODY_LIMIT` (default: `1mb`) - body parser limit for non-upload endpoints.
- `UPLOAD_BODY_LIMIT` (default: `25mb`) - larger body parser limit used only on upload endpoints.
- `REQUEST_TIMEOUT_MS` (default: `30000` in production, `120000` otherwise) - request timeout; timed out requests are aborted and return HTTP `408`.
- `RATE_LIMIT_WINDOW_MS` (default: `900000`) - shared rate limit window in ms.
- `RATE_LIMIT_AUTH_MAX` (default: `20` in production, `200` otherwise) - auth endpoint budget.
- `RATE_LIMIT_UPLOAD_MAX` (default: `60` in production, `300` otherwise) - upload endpoint budget.
- `RATE_LIMIT_SEARCH_MAX` (default: `120` in production, `500` otherwise) - search endpoint budget.
- `RATE_LIMIT_GENERAL_MAX` (default: `400` in production, `2000` otherwise) - all other API endpoint budget.


### Endpoint categories

The category routing in `server/index.ts` is explicit to avoid accidental matcher misses:

- Auth rate limit category: `/api/login`, `/api/register`, `/api/logout`, `/api/reset-password`, `/api/verify-email`, `/api/resend-verification`, `/api/token`, `/api/invalidate-tokens`.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:4ed3fa024212486e7938d84d45487c7db56883ab38c8a9a9734d47fd8f54daee -->

- Upload rate limit category: all routes listed under the large body parser category, plus `/api/webhooks/inbound-email`. Both use the same upload route matching, regardless of path casing or a trailing slash. Rate limiting runs before body parsing.

<!-- /coderabbit-ai-generated:v1 -->
- Search rate limit category: paths prefixed with `/api/search`, `/api/smart-search`, `/api/receipts/search`, `/api/receipts/smart-search`, `/api/tax/ask`, `/api/tax-assistant`.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:112eb00463efc22a475f0f67f1a0b6ca967ad51b0250306a770619297d824841 -->

- Large body parser category: `/api/profile/picture`, `/api/receipts`, `/api/receipts/scan`, `/api/business-profile/logo`, and POST `/api/receipts/:id/attach-image`.

<!-- /coderabbit-ai-generated:v1 -->
