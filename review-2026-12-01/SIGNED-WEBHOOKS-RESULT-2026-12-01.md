# Signed webhooks build: result (Claude, 2026-12-01)

Input: oids-packaging-tree-2026-12-01.tar.gz (md5 82a63836a1a8032fbf6686ae410e0963), brief md5 9de079b23cdb6f61013c0abf15c73514. Built in a scratch copy with a fresh git baseline; nothing deployed, nothing installed (Node 24.22 built-ins only: node:sqlite, node:crypto).

Files: signed-webhooks.diff (apply with `git apply` at the packaging root), test-run.log.

## What changed

- worker/index.js
  - `subscriptionSecretError`: create-time validation. Every secret: `/^[\x21-\x7E]{16,128}$/`. A `whsec_` secret also needs a padded, standard-alphabet, canonical base64 remainder decoding to at least 16 bytes. Failures are 400 `bad_request`; nothing is stored.
  - `handleCreateSubscription`: optional `secret`; absent means today's server-generated 64-hex secret. Returned once, as today.
  - `standardWebhookKey` / `standardWebhookSignature`: key is the decoded remainder for `whsec_`, otherwise raw UTF-8 bytes. Never throws; no usable key returns null.
  - `deliverToSubscription`: one `nowMs` read; adds `webhook-id` (the payload id generated in the function), `webhook-timestamp` (unix seconds), `webhook-signature` (`v1,<base64>` over `id.ts.body`). X-Oids headers and their signing are unchanged. A stored secret with no usable key omits `webhook-signature` only.
  - `export verifyStandardWebhook(secret, webhookId, webhookTimestamp, body, signatureHeader)`: digits-only timestamp, symmetric |now - ts| <= 300 s, splits on spaces, considers every `v1,` entry, constant-time compare, no early exit.
- tests/standard_webhooks.mjs (new): spec test vector (msg_p5jXN8AQM9LWM0D4loKWxJek / 1614265330) reproduced by an independent node:crypto signer and accepted by the verifier; multi-entry headers; window edges at 300/301 s both directions; six malformed timestamps; 15 rejected secrets (short, long, whitespace, tab, newline, non-ASCII, non-string, null, empty, the brief's `whsec_my_custom_secret_123`, unpadded, url-safe, non-canonical, 15-byte, padding-only); 16/128-char and 16-byte boundaries accepted; round trip with a supplied `whsec_` secret (webhook-id equals payload id, same-instant timestamps, signature matches the independent signer, both verifiers accept); raw-secret UTF-8 keying; bad legacy row still delivered with valid X-Oids signature and no webhook-signature.
- API_CONTRACT.md: optional `secret` documented; new "Verifying deliveries" section covering both schemes, recommending Standard Webhooks with a caller-supplied `whsec_` secret.
- docs/webhooks/verifying-deliveries.md (new) plus a link from docs/webhooks/README.md.

## Tests

All suites pass except tests/exchange.mjs, which fails 1 to 3 of 40 sections intermittently on the unmodified baseline too (same sections: E5, R3 X5, R3 X5 follow-up). Not caused by this change, but it means "full suite green" is not literally met; see test-run.log. Mutation check: breaking whsec_ key decoding, the single clock read, whsec_ validation, or the symmetric window each makes the new test fail.

## Brief claims re-checked against the final code

| Claim | Status |
|---|---|
| webhook-id is the payload id | holds (one `id` variable used for body and header; asserted) |
| webhook-timestamp unix seconds, same instant as X-Oids-Timestamp | holds (single `nowMs`; asserted) |
| signed content `${id}.${ts}.${body}`, `v1,<base64>` | holds (spec vector) |
| key: whsec_ remainder decoded, else raw UTF-8 | holds |
| secret 16 to 128, printable ASCII, no whitespace | holds |
| whsec_ remainder valid base64 decoding to >= 16 bytes, reject at create | holds |
| delivery never throws on a stored secret | holds for the Standard Webhooks path. Pre-existing: an empty stored secret already makes the X-Oids HMAC throw (WebCrypto rejects zero-length keys); unchanged, and caught by emitEvent as before |
| verifier: space split, any v1, digits-only ts, symmetric 300 s | holds |
| X-Oids scheme unchanged | holds (existing tests unchanged and passing) |

## Decisions and flags (not improvised silently)

1. Unpadded base64 after `whsec_` is rejected; padded canonical only (the form reference libraries accept). Url-safe alphabet and non-canonical trailing bits are rejected too.
2. `"secret": null` is rejected (400). Only an absent field means server-generated. Easy to flip if Muse prefers null-as-absent.
3. Minimum decoded key is 16 bytes per the brief; docs recommend 24 to 64.
4. Doc surfaces outside the brief's list still describe only the X-Oids scheme and no `secret` field: openapi.yaml (create schema and delivery description), frontend/llms.txt, the inline API text in worker/index.js (~line 5191), and frontend/app.js. Left unchanged as out of the named scope; recommend a follow-up, or say the word and I add them.
5. Pre-existing doc error fixed in passing: API_CONTRACT.md said X-Oids-Signature covers "the exact body string"; the code signs `<X-Oids-Timestamp>.<body>`, and X-Oids-Timestamp was undocumented there. The new section states the real behavior.
6. `webhook-id` values are 32 hex characters (the existing payload id), not `msg_`-prefixed; the spec allows any unique string.

Approval points: diff review and merge, Muse; production deploy and live verification against a Standard Webhooks library, separate approval by the operator.
