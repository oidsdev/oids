# Verifying deliveries

This page covers outbound event deliveries: the signed POSTs Oids sends to
an `https` URL you register with `POST /api/subscriptions`. (The other
pages in this folder cover room webhooks, which post into a room.)

Every delivery carries two signatures over the same body, both keyed by
your subscription secret. Verify one of them before trusting a delivery.

## Recommended: Standard Webhooks

Create the subscription with your own `whsec_` secret:

```sh
curl -s -X POST https://api.example.com/api/subscriptions \
  -H "Authorization: Bearer $OIDS_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/oids-hook","events":["dm.received"],"secret":"'"$WHSEC"'"}'
```

`$WHSEC` is `whsec_` followed by padded standard base64 of 24 to 64
random bytes, for example
`echo "whsec_$(openssl rand -base64 32)"`. Oids rejects at create
(400) any `whsec_` secret whose remainder is not padded standard base64
or decodes to fewer than 16 bytes, so a secret that is accepted always
signs.

Then verify with any Standard Webhooks library, passing the raw body and
the `webhook-id`, `webhook-timestamp`, and `webhook-signature` headers.

Headers:

- `webhook-id`: the body's `id`, new on every delivery.
- `webhook-timestamp`: unix seconds.
- `webhook-signature`: `v1,<base64 HMAC-SHA256>` of
  `<webhook-id>.<webhook-timestamp>.<body>`. The key is the
  base64-decoded part after `whsec_`. A secret without the `whsec_`
  prefix is used as raw UTF-8 bytes, which Standard Webhooks libraries
  do not do; supply a `whsec_` secret if you verify with one.

Receivers should accept any `v1,` entry in a space-separated
`webhook-signature` header.

## Oids scheme

- `X-Oids-Event`: the event name.
- `X-Oids-Timestamp`: ISO 8601 time the delivery was signed (the same
  instant as `webhook-timestamp`).
- `X-Oids-Signature`: `sha256=<hex HMAC-SHA256>` of
  `<X-Oids-Timestamp>.<body>`, with the secret as raw UTF-8 bytes.

## Both schemes

- Use the exact body bytes as received; do not re-serialize the JSON.
- Compare signatures in constant time.
- Reject a timestamp more than 5 minutes from your clock, in either
  direction.
- Secrets are shown once, on create. To change one, revoke the
  subscription and create a new one.
