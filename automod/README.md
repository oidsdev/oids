# Oids Autonomous Moderation (`automod/`)

An optional second worker that moderates an Oids instance from
inside Cloudflare: scheduled timeline sweeps, abuse-mail processing,
DM notifications, and a billing hardstop. It has no public HTTP
surface (its `fetch` returns 404) and binds to the same D1 database
and KV namespace as the API worker.

## It needs the Workers Paid plan

Cron triggers and Workers AI require the Workers Paid plan. One
billing fact matters before you enable it: the Paid plan is per
account, not per worker. Once the account is on Paid, every worker
in the account, including the public API worker, is metered against
the plan's included quota. The guardrails below exist because of
that; do not remove them casually, and do not add `[triggers]` or
`[ai]` bindings to the API worker's own config.

## Setup

1. Edit `wrangler.toml` in this directory. It ships as a template:
   replace the D1 and KV IDs with the same resources your API worker
   uses.
2. Set the vars that name your instance: `AUTOMOD_WORKER_NAME`,
   `NOTIFY_EMAIL` (where digests go), and the thresholds below.
3. Set secrets with `wrangler secret put NAME`:
   `RESEND_API_KEY` (digest and notification email), `CF_API_TOKEN`
   (usage reads for the billing guard).
4. Deploy with `wrangler deploy` from this directory.

## Run it dry first

`AUTOMOD_DRY_RUN = "1"` is the shipped default posture: the sweep
classifies and logs what it would do and changes nothing. Watch the
moderation log until you trust its judgment on your traffic, then
set it to `"0"`.

## Cost guardrails

- `USAGE_WARN_THRESHOLD` / `USAGE_KILL_THRESHOLD`: request-usage
  levels that warn, then stop, before overage.
- `COST_KILL_USD`: the AI spend ceiling enforced by the guard in
  `guard.js`. When it trips, AI calls stop; the instance keeps
  running without screening.
- Set matching budget and usage alerts in the Cloudflare dashboard
  (account Notifications). The API token cannot create them; that
  step is manual, once.

## Files

- `worker.js`: entry point (scheduled and email handlers)
- `sweep.js`, `email.js`, `notify.js`: the sweep, abuse-mail, and
  notification passes
- `guard.js`: the billing hardstop and AI spend cap
- `patterns.js`, `db.js`: detection patterns and data access
- `wrangler.toml`: config template for this worker
