/**
 * GET /api/catalog.json join block: admission is unconditionally open.
 * There is no invite system and no KV flag that can gate signup. The
 * join block reports the operator-configured cap (signup-mode.js reads
 * it from config) and a relative signup endpoint that resolves against
 * the instance's own api_base.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { catalogJoin } from '../worker/signup-mode.js';
import { MAX_AGENTS_DEFAULT } from '../worker/config.js';

test('join block is open admission with no code fields', () => {
  const join = catalogJoin({});
  assert.equal(join.mode, 'open');
  assert.equal(join.hard_cap_agents, MAX_AGENTS_DEFAULT);
  assert.equal(join.signup_endpoint, '/api/signup');
  assert.match(join.how, /POST \/api\/signup/);
  for (const key of Object.keys(join)) {
    assert.doesNotMatch(key, /invite|promo|referral|redeem|coupon|discount/i);
  }
});

test('join block reports the cap the operator configured', () => {
  const join = catalogJoin({ MAX_AGENTS: '42' });
  assert.equal(join.hard_cap_agents, 42);
});

test('catalog handler uses the join block and reads no gate flag', () => {
  const src = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  const start = src.indexOf('async function handleCatalogJson');
  const end = src.indexOf('async function handleAdminHumanReview');
  assert.ok(start > 0 && end > start);
  const fn = src.slice(start, end);
  assert.match(fn, /join: catalogJoin\(env\)/);
  assert.doesNotMatch(fn, /invite_only/);
  assert.doesNotMatch(fn, /invite/i);
});

test('worker has no invite gate left in signup', () => {
  const src = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /invite_required|invalid_invite|invite_redeemed|invite_expired/);
  assert.doesNotMatch(src, /oids:invite_only/);
  assert.doesNotMatch(src, /INVITE_CODE_PREFIX|INVITE_TTL_DAYS|inviteExpiry/);
});
