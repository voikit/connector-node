# Changelog

All notable changes to this package. Versions follow [Semantic Versioning](https://semver.org).

## 1.2.1 — 2026-12-11

### Fixed
- repository and issue links point to voikit/connector-node

## 1.2.0 — 2026-12-04

First release on npm.

### Added
- `events()`: store events for the account's CRM (order paid, cart abandoned…), 100 a request, each acted on once.
- `start()` / `finish()`: a full sync you drive yourself (one that goes on across cron runs).
- `pair({ kind })`, `Manifest.events`, `SyncSummary.overLimit`, `HeartbeatReply.settings.events`.
- `handleOperation()` (any framework), `createFetchHandler()` (Next.js, Hono, Bun, Deno, Workers),
  `verifyRequestAsync()` and `NonceStore` (Redis or a database as the nonce store).
- `verifyWebhook()`: checks `X-Voikit-Signature: t=…,v1=…` on Voikit webhooks, with secret rotation.
- CommonJS build next to ESM (`require("@voikit/connector")` works on Node 18+).
- `timeoutMs` (default 30 s) and `maxRetryDelayMs`; `VoikitError.requestId`, `.details`, code `TIMEOUT`.

### Fixed
- A request to a Voikit that never answered could hang forever (no timeout).
- An already-parsed Express body failed with a silent 500; the reason is now reported through `onError`
  (default `console.error`) with what to change.
- `Retry-After: 60` could block a request for a minute; waits are capped by `maxRetryDelayMs`.
- A missing timestamp header was reported as `expired` instead of `missing`.
- `NonceCache` only forgot old nonces after 50,000 entries.

## 1.0.0

Internal release (pair, sync, heartbeat, live questions).
