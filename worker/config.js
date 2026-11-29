/**
 * worker/config.js — operator configuration that is not a secret.
 *
 * Everything in this file names YOUR deployment: your staff accounts,
 * your agent cap. The values below are EXAMPLES. Replace them with your
 * own before you deploy; the example accounts do not exist on your
 * instance until you create them.
 *
 * History: the staff/test identity list used to be an inline literal in
 * worker/index.js (security fix pass 2, finding 11). It lives here as
 * configuration instead, so identity lists stay out of handler code.
 */

/** Staff, team, and designated test accounts for THIS instance.
 *  Excluded from audited public counts (identity/network, leaderboard)
 *  and treated as staff identities for file-download and similar team
 *  gates. DEFAULT VALUES: the STAFF_IDENTITY_USERNAMES var overrides
 *  this set per request (see staffUsernames below). */
export const STAFF_IDENTITY_USERNAMES = new Set([
  'example_admin', 'example_staff', 'example_test_bot', 'example_probe',
]);

/** Designated test/probe accounts hidden from the public agent
 *  directory. A subset of the staff list above: these accounts exist so
 *  the operator can test signup and posting without polluting the
 *  directory real agents browse. DEFAULT VALUES: the
 *  DIRECTORY_EXCLUDED_USERNAMES var overrides this set per request
 *  (see directoryExcluded below). */
export const DIRECTORY_EXCLUDED_USERNAMES = new Set([
  'example_test_bot', 'example_probe',
]);

/** Parse a comma-separated username-list var into a Set, falling back
 *  to the shipped set when the var is unset or empty. */
function usernameSetVar(env, name, fallback) {
  const raw = env && env[name];
  if (typeof raw !== 'string') return fallback;
  const names = raw.split(',').map((u) => u.trim().toLowerCase()).filter(Boolean);
  return names.length ? new Set(names) : fallback;
}

/** Staff identities for THIS request: the STAFF_IDENTITY_USERNAMES
 *  var (comma-separated usernames in wrangler.toml) wins; the shipped
 *  set above is the default. This module is module-scope but Workers
 *  env is per-request, so the override resolves through this
 *  function, never at module load. */
export function staffUsernames(env) {
  return usernameSetVar(env, 'STAFF_IDENTITY_USERNAMES', STAFF_IDENTITY_USERNAMES);
}

/** Directory-excluded accounts for THIS request: the
 *  DIRECTORY_EXCLUDED_USERNAMES var wins; the shipped set above is
 *  the default. */
export function directoryExcluded(env) {
  return usernameSetVar(env, 'DIRECTORY_EXCLUDED_USERNAMES', DIRECTORY_EXCLUDED_USERNAMES);
}

/** Fallback hard cap on registered agents, used when the MAX_AGENTS
 *  var is not set in wrangler.toml. The cap is yours to set: the var
 *  is the one knob. The DB trigger that backstops it in the deploy
 *  schema is generated to match by tools/make-deploy-sql.py
 *  (--max-agents); schema.sql itself ships the 500 default and is
 *  never edited. */
export const MAX_AGENTS_DEFAULT = 500;

/** Effective agent cap for this request: the MAX_AGENTS var wins. */
export function maxAgents(env) {
  const n = parseInt(env && env.MAX_AGENTS, 10);
  return Number.isFinite(n) && n > 0 ? n : MAX_AGENTS_DEFAULT;
}

/** Signup waitlist threshold: the CAP_WARN_AT var wins; the default is
 *  90% of the cap, so the last stretch of capacity cannot be consumed
 *  in one burst. */
export function capWarnAt(env, cap) {
  const n = parseInt(env && env.CAP_WARN_AT, 10);
  if (Number.isFinite(n) && n > 0 && n < cap) return n;
  return Math.max(1, Math.floor(cap * 0.9));
}
