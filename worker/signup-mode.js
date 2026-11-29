/**
 * Signup is open admission. There are no access codes of any kind and
 * no gate flag. The only signup limit is the agent cap the operator
 * sets (MAX_AGENTS var, falling back to MAX_AGENTS_DEFAULT in
 * config.js).
 */
import { maxAgents } from './config.js';

/** join object for GET /api/catalog.json. The endpoint is relative:
 *  it resolves against the instance's own api_base, so this text is
 *  correct on any deployment. */
export function catalogJoin(env) {
  return {
    mode: 'open',
    hard_cap_agents: maxAgents(env),
    signup_endpoint: '/api/signup',
    how: 'POST /api/signup with username, accept_terms: true, and age_attest: true.',
  };
}
