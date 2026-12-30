// Preload in a child so the real hook can run even without a listening socket.
import fs, { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { sha256, hookActionId } from '../../sdk/runtime/protocol.mjs';
import { POSTURE_SCHEMA } from '../../sdk/runtime/posture.mjs';

let agent;
const runtime_id = 'claude_code_hooks';
const key = 'synthetic-key';
const org_id = 'org_trial';
const now = () => new Date().toISOString();

export function studio(url, body, decision) {
  const { pathname, origin, searchParams } = new URL(url);
  if (pathname === '/api/onboarding/device-connect/start') {
    agent = body.agent_id;
    return [201, { protocol_version: 2, device_code: 'private-device', poll_token: 'private-poll', user_code: 'OS-SAMPLE',
      verification_uri_complete: origin + '/connect?source=login#code=OS-SAMPLE', runtime_requests: [], sample: false }];
  }
  if (pathname === '/api/onboarding/device-connect/poll' && body.poll_token === 'private-poll') {
    const { privateKey } = generateKeyPairSync('ed25519');
    return [200, { status: 'approved', credential: { runtime: 'claude', protocol_version: 2, org_id,
      key_id: 'test_id', ack_token: 'private-ack', env: { OSUITE_BASE_URL: origin, OSUITE_API_KEY: key,
        OSUITE_AGENT_ID: decision === 'wrong-agent' ? 'other' : agent, OSUITE_RUNTIME_ADAPTER_ID: runtime_id,
        OSUITE_PRIVATE_KEY_BASE64: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64') } } }];
  }
  if (pathname === '/api/onboarding/device-connect/ack' && body.ack_token === 'private-ack') {
    if (decision === 'lost-ack') throw new Error('Disconnected');
    return [200, { status: 'finalized', key_id: body.key_id, active: decision !== 'inactive' }];
  }
  if (pathname === '/api/runtimes/claude_code_hooks/posture') {
    return [200, { schema_version: POSTURE_SCHEMA, runtime_id, org_id, credential_id: 'test_id', credential_fingerprint: sha256(key),
      targeting: { agent_id: searchParams.get('agent_id'), provider: null }, revision: sha256('enforce'), issued_at: now(),
      valid_until: new Date(Date.now() + 60000).toISOString(), posture: { runtime_id, mode: 'enforce',
        on_guard_unavailable: decision === 'guard-offline' ? 'allow' : 'block', require_signature: false, require_assumption_capture: false, approval_timeout_seconds: 60 } }];
  }
  if (pathname === '/api/runtime-sessions') return [200, { runtime_session: { runtime_session_id: body.runtime_session_id } }];
  if (pathname.endsWith('/events')) {
    const { runtime_session_id, event_type, tool_use_id, action_id, payload } = body;
    return [200, { ok: true, event: { runtime_session_id, event_type, tool_use_id, action_id, payload } }];
  }
  if (pathname === '/api/guard' && decision === 'guard-offline') return [503, {}];
  if (pathname === '/api/guard') return [200, { decision,
    ...(body.hook_dispatch ? { hook_action_id: hookActionId(org_id, body) } : {}) }];
  if (pathname === '/api/actions') {
    const action_id = body.action_id || 'act_trial';
    return [201, { action_id, action: { action_id, status: body.status, tool_input_digest: body.tool_input_digest }, decision: { decision } }];
  }
  if (pathname.endsWith('/dispatch')) return [201, { action_id: body.hook_action_id, hook_dispatch_at: now() }];
  if (pathname.startsWith('/api/actions/')) return [200, { action: { action_id: pathname.split('/').at(-1),
    status: body.status, timestamp_end: body.timestamp_end } }];
  return [404, {}];
}

// Redirect system settings to the synthetic home before the child imports the hook.
if (process.env.STUDIO_LOG) {
  for (const name of ['readFileSync', 'readdirSync']) {
    const original = fs[name];
    fs[name] = (path, ...args) => {
      const part = typeof path === 'string' && path.match(/[\\/](managed-settings(?:\.json|\.d.*))$/);
      return original(part ? join(process.env.HOME, part[1]) : path, ...args);
    };
  }
  syncBuiltinESMExports();
}

if (process.env.STUDIO_LOG) globalThis.fetch = async (url, request) => {
  const body = request.body && JSON.parse(request.body);
  appendFileSync(process.env.STUDIO_LOG, JSON.stringify({ url, body }) + '\n');
  if (process.env.DECISION === 'offline') throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  const [status, reply] = studio(url, body, process.env.DECISION);
  return Response.json(reply, { status });
};
