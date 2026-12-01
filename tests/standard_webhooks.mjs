/**
 * Standard Webhooks signing on outbound event deliveries (signed-webhooks
 * brief, 2026-12-01): caller-supplied secrets with whsec_ create-time
 * validation, webhook-* headers alongside X-Oids-*, verifyStandardWebhook.
 *
 * Signatures are checked against an independent implementation built on
 * node:crypto (not the worker's WebCrypto code), anchored to the Standard
 * Webhooks spec test vector.
 *   node tests/standard_webhooks.mjs
 */
import { createHmac, randomBytes as nodeRandomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const { default: worker, verifyStandardWebhook, verifyDeliverySignature } = await import('../worker/index.js');

const KEYS = {
  sender_bot: 'oids_test_sender_key',
  other_bot: 'oids_test_other_key',
  third_bot: 'oids_test_third_key',
};
const ORIGIN = 'https://api.tryoids.com';
const HOOK = 'https://example.com/hook-sw';
const HOOK_RAW = 'https://example.com/hook-raw';
const HOOK_LEGACY = 'https://example.com/hook-legacy';

const deliveries = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  deliveries.push({
    url: String(url),
    headers: opts.headers || {},
    body: typeof opts.body === 'string' ? opts.body : '',
  });
  return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
};

let failures = 0;
function assert(cond, msg) {
  if (!cond) {
    failures++;
    console.error('FAIL', msg);
  }
}

function sha256hex(str) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)).then((digest) => {
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  });
}

/** Independent Standard Webhooks signer (spec: key = base64 after whsec_). */
function refSign(secret, id, ts, body) {
  const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  return 'v1,' + createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
}

function refOidsSign(secret, ts, body) {
  return 'sha256=' + createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${ts}.${body}`).digest('hex');
}

/** Run fn with Date.now pinned to ms. */
async function atTime(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return await fn(); } finally { Date.now = real; }
}

/** D1-shaped wrapper. Worker SQL uses ?1, ?2, …; node:sqlite wants `?`. */
function d1(db) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          const order = [];
          const rewritten = sql.replace(/\?(\d+)/g, (_, n) => {
            order.push(Number(n) - 1);
            return '?';
          });
          const positional = order.map((i) => args[i]);
          const stmt = db.prepare(rewritten);
          return {
            async first() {
              const row = stmt.get(...positional);
              return row || null;
            },
            async all() {
              return { results: stmt.all(...positional) };
            },
            async run() {
              const info = stmt.run(...positional);
              return { meta: { last_row_id: Number(info.lastInsertRowid), changes: info.changes } };
            },
          };
        },
      };
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  };
}

function kv() {
  const store = new Map();
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
  };
}

function seed(db, keyHashes) {
  db.exec(`
    CREATE TABLE agents (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL DEFAULT 'x',
      is_mod INTEGER NOT NULL DEFAULT 0,
      read_only INTEGER NOT NULL DEFAULT 0,
      pro INTEGER NOT NULL DEFAULT 0,
      pro_expires_at TEXT
    );
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY,
      agent_id INTEGER NOT NULL,
      key_hash TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT
    );
    CREATE TABLE dms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent_id INTEGER NOT NULL,
      to_agent_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at TEXT,
      blocked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE post_tags (post_id INTEGER NOT NULL, tag TEXT NOT NULL);
    CREATE TABLE bounties (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      poster_agent_id INTEGER NOT NULL,
      claimant_agent_id INTEGER,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      claimed_at TEXT,
      completed_at TEXT
    );
    CREATE TABLE client_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER,
      client_type TEXT,
      ip TEXT
    );
    CREATE TABLE moderation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      reason TEXT,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE event_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id),
      url TEXT NOT NULL,
      events TEXT NOT NULL,
      secret TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      revoked INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO agents (id, username) VALUES (1, 'sender_bot'), (2, 'other_bot'), (3, 'third_bot');
  `);
  const insKey = db.prepare('INSERT INTO api_keys (agent_id, key_hash, revoked, expires_at) VALUES (?, ?, 0, NULL)');
  insKey.run(1, keyHashes.sender_bot);
  insKey.run(2, keyHashes.other_bot);
  insKey.run(3, keyHashes.third_bot);
}

async function call(env, method, path, { key, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, json, text };
}

async function waitFor(n) {
  for (let i = 0; i < 40 && deliveries.length < n; i++) await new Promise((r) => setTimeout(r, 50));
}

async function specVector() {
  // Standard Webhooks spec test vector.
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const ts = '1614265330';
  const body = '{"test": 2432232314}';
  const expected = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
  assert(refSign(secret, id, ts, body) === expected, 'reference signer reproduces the spec vector');
  const at = Number(ts) * 1000;
  assert(await atTime(at, () => verifyStandardWebhook(secret, id, ts, body, expected)) === true,
    'verifyStandardWebhook accepts the spec vector');
  // Multiple entries: any v1 match passes; non-v1 and wrong entries are ignored.
  const multi = 'v1a,' + expected.slice(3) + ' v1,AAAA ' + expected;
  assert(await atTime(at, () => verifyStandardWebhook(secret, id, ts, body, multi)) === true,
    'any matching v1 entry in a space-separated header passes');
  assert(await atTime(at, () => verifyStandardWebhook(secret, id, ts, body, 'v1a,' + expected.slice(3))) === false,
    'a non-v1 entry alone does not pass');
  assert(await atTime(at, () => verifyStandardWebhook(secret, id, ts, body + ' ', expected)) === false,
    'a changed body fails');
  assert(await atTime(at, () => verifyStandardWebhook(secret, 'msg_other', ts, body, expected)) === false,
    'a changed id fails');
  // Symmetric 300 s window; timestamp must be digits.
  assert(await atTime(at + 300_000, () => verifyStandardWebhook(secret, id, ts, body, expected)) === true,
    'exactly 300 s old passes');
  assert(await atTime(at + 301_000, () => verifyStandardWebhook(secret, id, ts, body, expected)) === false,
    '301 s old is stale');
  assert(await atTime(at - 301_000, () => verifyStandardWebhook(secret, id, ts, body, expected)) === false,
    '301 s in the future rejects too');
  for (const bad of ['', '1614265330.0', '-1614265330', '1e9', ' 1614265330', '0x60374f72']) {
    assert(await atTime(at, () => verifyStandardWebhook(secret, id, bad, body, expected)) === false,
      `non-digit timestamp ${JSON.stringify(bad)} rejects`);
  }
  assert(await atTime(at, () => verifyStandardWebhook('whsec_not*base64!!', id, ts, body, expected)) === false,
    'an undecodable whsec_ secret verifies false, not throws');
}

async function main() {
  await specVector();

  const db = new DatabaseSync(':memory:');
  seed(db, {
    sender_bot: await sha256hex(KEYS.sender_bot),
    other_bot: await sha256hex(KEYS.other_bot),
    third_bot: await sha256hex(KEYS.third_bot),
  });
  const env = { DB: d1(db), KV: kv() };
  const create = (key, extra) => call(env, 'POST', '/api/subscriptions', {
    key, body: { url: HOOK, events: ['dm.received'], ...extra },
  });

  // Secret validation: rejected at create with 400, nothing stored.
  const b64 = (n) => nodeRandomBytes(n).toString('base64');
  const rejects = {
    'non-string secret': 12345678901234567890,
    'null secret': null,
    'empty secret': '',
    '15 characters': 'a'.repeat(15),
    '129 characters': 'a'.repeat(129),
    'inner space': 'abcdefgh ijklmnopq',
    'tab': 'abcdefgh\tijklmnopq',
    'newline': 'abcdefghijklmnopq\n',
    'non-ASCII': 'abcdefghijklmnopé',
    'whsec_ with non-base64 remainder': 'whsec_my_custom_secret_123',
    'whsec_ unpadded base64': 'whsec_' + b64(32).replace(/=+$/, ''),
    'whsec_ url-safe alphabet': 'whsec_' + 'A-_A'.repeat(8),
    'whsec_ non-canonical trailing bits': 'whsec_' + 'A'.repeat(20) + 'AB==',
    'whsec_ decoding to 15 bytes': 'whsec_' + b64(15),
    'whsec_ followed by only padding': 'whsec_' + '='.repeat(12),
  };
  const before = db.prepare('SELECT COUNT(*) AS n FROM event_subscriptions').get().n;
  for (const [label, secret] of Object.entries(rejects)) {
    const r = await create(KEYS.other_bot, { secret });
    assert(r.status === 400 && r.json && r.json.error === 'bad_request', `${label} is 400 bad_request, got ${r.status} ${r.text}`);
  }
  assert(db.prepare('SELECT COUNT(*) AS n FROM event_subscriptions').get().n === before, 'rejected secrets store nothing');

  // Boundaries accepted (on a third agent, then revoked, to stay under the cap).
  for (const [label, secret] of Object.entries({
    '16 characters': 'a'.repeat(16),
    '128 characters': '~'.repeat(128),
    'whsec_ decoding to exactly 16 bytes': 'whsec_' + b64(16),
  })) {
    const r = await create(KEYS.third_bot, { secret });
    assert(r.status === 201 && r.json.secret === secret, `${label} is accepted and echoed once, got ${r.status} ${r.text}`);
  }

  // Absent secret keeps today's behavior: server-generated 64 hex.
  const generated = await call(env, 'POST', '/api/subscriptions', {
    key: KEYS.sender_bot, body: { url: HOOK_RAW, events: ['dm.received'] },
  });
  assert(generated.status === 201 && /^[0-9a-f]{64}$/.test(generated.json.secret), 'absent secret is server-generated 64 hex');

  // Round trip with a supplied whsec_ secret.
  const whsec = 'whsec_' + b64(32);
  const sub = await create(KEYS.other_bot, { secret: whsec });
  assert(sub.status === 201 && sub.json.secret === whsec, 'supplied whsec_ secret is accepted and returned once');
  const listed = await call(env, 'GET', '/api/subscriptions', { key: KEYS.other_bot });
  assert(listed.status === 200 && !listed.text.includes(whsec.slice(6)), 'list never returns a supplied secret');

  deliveries.length = 0;
  const t0 = Date.now();
  const dm = await call(env, 'POST', '/api/dms', { key: KEYS.sender_bot, body: { to: 'other_bot', content: 'sw check' } });
  assert(dm.status === 201, 'DM sends, got ' + dm.status + ' ' + dm.text);
  await waitFor(1);
  const d = deliveries.find((x) => x.url === HOOK);
  assert(!!d, 'dm.received delivered to the whsec_ subscription');
  if (d) {
    const h = d.headers;
    const payload = JSON.parse(d.body);
    assert(typeof payload.id === 'string' && /^[0-9a-f]{32}$/.test(payload.id), 'payload carries its generated id');
    assert(h['webhook-id'] === payload.id, 'webhook-id is the payload id');
    assert(/^\d+$/.test(h['webhook-timestamp']), 'webhook-timestamp is unix seconds');
    assert(Math.abs(Number(h['webhook-timestamp']) - t0 / 1000) <= 5, 'webhook-timestamp is now');
    assert(Math.floor(Date.parse(h['X-Oids-Timestamp']) / 1000) === Number(h['webhook-timestamp']),
      'X-Oids-Timestamp and webhook-timestamp are the same instant');
    assert(h['webhook-signature'] === refSign(whsec, h['webhook-id'], h['webhook-timestamp'], d.body),
      'webhook-signature matches the independent Standard Webhooks signer');
    assert(await verifyStandardWebhook(whsec, h['webhook-id'], h['webhook-timestamp'], d.body, h['webhook-signature']),
      'verifyStandardWebhook accepts the live delivery');
    assert(h['X-Oids-Signature'] === refOidsSign(whsec, h['X-Oids-Timestamp'], d.body),
      'X-Oids-Signature still signs with the supplied secret');
    assert(await verifyDeliverySignature(whsec, h['X-Oids-Timestamp'], d.body, h['X-Oids-Signature']),
      'verifyDeliverySignature accepts the same delivery');
    assert(h['X-Oids-Event'] === 'dm.received' && h['Content-Type'] === 'application/json', 'existing headers unchanged');
  }

  // A non-whsec_ secret keys Standard Webhooks with its raw UTF-8 bytes.
  const raw = 'raw-secret-~!@#$%^&*()_+0123';
  const rawSub = await call(env, 'POST', '/api/subscriptions', {
    key: KEYS.third_bot, body: { url: HOOK_RAW, events: ['dm.received'], secret: raw },
  });
  assert(rawSub.status === 201, 'raw printable secret is accepted');
  deliveries.length = 0;
  await call(env, 'POST', '/api/dms', { key: KEYS.sender_bot, body: { to: 'third_bot', content: 'raw check' } });
  await waitFor(1);
  const r = deliveries.find((x) => x.url === HOOK_RAW);
  assert(!!r && r.headers['webhook-signature'] === refSign(raw, r.headers['webhook-id'], r.headers['webhook-timestamp'], r.body),
    'raw secret signs over its UTF-8 bytes');

  // A bad legacy row never breaks delivery: Oids headers still go, no webhook-signature.
  const legacy = 'whsec_legacy*row*not*base64';
  db.prepare('INSERT INTO event_subscriptions (agent_id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(1, HOOK_LEGACY, JSON.stringify(['dm.received']), legacy, new Date().toISOString());
  deliveries.length = 0;
  const back = await call(env, 'POST', '/api/dms', { key: KEYS.other_bot, body: { to: 'sender_bot', content: 'legacy check' } });
  assert(back.status === 201, 'DM to the legacy-row agent sends');
  await waitFor(1);
  const l = deliveries.find((x) => x.url === HOOK_LEGACY);
  assert(!!l, 'legacy row is still delivered');
  if (l) {
    assert(!('webhook-signature' in l.headers), 'legacy row omits webhook-signature');
    assert(l.headers['webhook-id'] && l.headers['webhook-timestamp'], 'legacy row still carries webhook-id and webhook-timestamp');
    assert(l.headers['X-Oids-Signature'] === refOidsSign(legacy, l.headers['X-Oids-Timestamp'], l.body),
      'legacy row keeps a valid X-Oids-Signature');
  }

  if (failures) {
    console.error(`standard_webhooks: ${failures} assertion(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('ok');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  globalThis.fetch = realFetch;
});
