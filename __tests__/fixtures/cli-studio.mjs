// Loopback-only Studio for child-process tests and installed-package transcripts.
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync } from 'node:crypto';

export const workspace = { id: 'org_mock', name: 'Mock Studio' };
export const basic = { receipt_type: 'osuite.basic_receipt.v1', workspace_id: workspace.id, action_id: 'act_1', action_type: 'test' };
const hash = input => createHash('sha256').update(input).digest('hex');
export const digest = 'sha256:' + hash(JSON.stringify(basic, null, 2) + '\n');
const action = { action_id: 'act_1', declared_goal: 'npm test', agent_id: 'mock-agent', status: 'pending_approval', risk_score: 30 };
const key = 'synthetic-project-key';
export async function mockStudio() {
  const requests = [], events = [];
  const state = { requests, actions: [action], approvalCode: null, tryDecision: null, failure: null, key };
  let enrolled, signing, walkthrough;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, state.url);
    const path = url.pathname;
    const method = req.method;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    requests.push({ path, method, query: url.searchParams, cursor: req.headers['last-event-id'],
      body: path.startsWith('/api/onboarding/') ? undefined : body });
    const send = (data, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (state.failure && (!state.failAt || path.endsWith(state.failAt))) {
      if (state.failure === 'offline') return req.socket.destroy();
      if (state.failure === 'revoked-ok') return send({ error: { code: 'AGENT_IDENTITY_REVOKED' } });
      const revoked = state.failure === 'revoked';
      if (revoked && path === '/api/guard') {
        const code = 'AGENT_IDENTITY_REVOKED';
        const observe = Boolean(body.hook_observation);
        const decision = observe ? 'warn' : 'block';
        return send({ code, action_id: 'act_refused', decision, authorized: false, observe_only: observe,
          receipt: { decision: observe ? 'warn' : 'blocked', policy_reference: code } });
      }
      if (revoked && path === '/api/actions' && method === 'POST') return send({ code: 'AGENT_IDENTITY_REVOKED' }, 401);
      if (state.failure === 'stream-revoked') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end('event: error\ndata: {"error":"AGENT_IDENTITY_REVOKED"}\n\n');
      }
      return send({ code: revoked ? 'AGENT_IDENTITY_REVOKED' : 'STUDIO_ERROR', error: 'Mock refusal' }, revoked ? 403 : state.failure);
    }
    if (path === '/api/health') return send({ status: 'healthy' });
    if (path.endsWith('/start')) {
      enrolled = body;
      const suffix = body.onboarding ? '?source=login#code=OS-K7QP2M' : `?runtime=${body.runtime}&source=cli&code=OS-K7QP2M`;
      return send({ protocol_version: 2, user_code: 'OS-K7QP2M', device_code: 'mock', poll_token: 'fixture',
        verification_uri_complete: state.url + '/connect' + suffix, expires_in: 420, connection_id: 'dev_fixture',
        sample: Boolean(body.sample_only), runtime_requests: [] }, 201);
    }
    if (path.endsWith('/poll')) {
      signing ??= generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
      const runtime = enrolled.runtime;
      return send({ status: 'approved', credential: { runtime, protocol_version: 2, key_id: 'key_mock', ack_token: 'ack',
        org_id: workspace.id, env: {
          OSUITE_BASE_URL: state.url, OSUITE_AGENT_ID: enrolled.agent_id, OSUITE_API_KEY: key, OSUITE_SIGNATURE_MODE: 'required',
          OSUITE_PRIVATE_KEY_BASE64: Buffer.from(signing).toString('base64'),
          OSUITE_RUNTIME_ADAPTER_ID: { codex: 'codex_hooks', claude: 'claude_code_hooks', cursor: 'cursor_hooks' }[runtime] || runtime,
        } } });
    }
    if (path.endsWith('/ack')) return send({ status: 'finalized', key_id: 'key_mock', active: true });
    if (path.endsWith('/bootstrap')) return send({ files: {} });
    if (req.headers['x-api-key'] !== key) return send({ error: 'Bad test credentials' }, 401);
    if (path === '/api/onboarding/first-decision') {
      if (method === 'GET') return send({ connected: true, workspace, connection_id: 'dev_fixture' });
      if (body.operation === 'configured') return send({ configured: true });
      if (body.operation === 'test' && body._signature) {
        const receipt = { action_id: body.action_id, decision: 'allow', workspace, reason: 'Test policy', sample: Boolean(enrolled.sample_only) };
        state.actions = [{ action_id: body.action_id, agent_id: enrolled.agent_id, status: 'completed', decision: 'allow', declared_goal: 'CLI test' }, action];
        return send({ receipt }, 201);
      }
    }
    if (state.tryDecision && path === '/api/actions' && method === 'POST' && body.action_id?.startsWith('act_try_')) {
      if (walkthrough?.action_id !== body.action_id) {
        walkthrough = { ...body, status: 'pending_approval' };
        return send({ action: walkthrough }, 201);
      }
      if (walkthrough.status !== 'running' || walkthrough.approval_redeemed_at) return send({}, 409);
      walkthrough.approval_redeemed_at = new Date().toISOString();
      return send({ action: walkthrough, approval: { state: 'approved', reused: true } });
    }
    if (walkthrough && path === '/api/actions/' + walkthrough.action_id) {
      if (method === 'GET' && walkthrough.status === 'pending_approval') {
        if (state.tryDecision === 'allow') Object.assign(walkthrough, {
          status: 'running', approval_decision: 'allow', approved_by: 'human', approved_at: new Date().toISOString(),
          approval_expires_at: new Date(Date.now() + 60000).toISOString(),
        });
        else if (state.tryDecision === 'deny') Object.assign(walkthrough, { status: 'failed', approval_decision: 'deny' });
        else walkthrough.status = state.tryDecision;
      }
      if (method === 'PATCH' && walkthrough.approval_redeemed_at) Object.assign(walkthrough, body);
      return send({ action: walkthrough });
    }
    if (path === '/api/actions' && ['GET', 'HEAD'].includes(method)) {
      const actions = state.actions.filter(a => !url.searchParams.get('status') || url.searchParams.get('status') === a.status);
      return send({ actions: actions.map(a => ({ timestamp_start: new Date().toISOString(), ...a })), total: actions.length });
    }
    if (path === '/api/actions/act_1') return send({ action });
    if (path === '/api/actions/act_1/trace') return send({ trace: [action] });
    if (path === '/api/actions/act_1/receipt') return send({ receipt: basic, integrity_reference: { digest } });
    if (path === '/api/approvals/act_1' && method === 'POST') {
      if (state.approvalCode) return send({ code: state.approvalCode, review_url: state.url + '/approvals?action=act_1&review=fixture' }, 403);
      return send({ actor_type: 'programmatic_approver', decision: body.decision });
    }
    if (path === '/api/agents') return send({ agents: [{ agent_id: 'mock-agent' }], meta: { org_id: workspace.id } });
    if (path === '/api/agents/mock-agent') return send({ agent_id: 'mock-agent' });
    if (path === '/api/orgs') return send({ organizations: [workspace] });
    if (path === '/api/identities') return send({ identities: [{ id: 'identity' }] });
    if (path === '/api/policies') return send({ policies: [{ id: 'pol_1', active: true }] });
    if (path === '/api/policies/test') return send({ results: { success: true } });
    if (path === '/api/policies/simulate') return send({ summary: { total: 1 }, matches: [] });
    if (path === '/api/keys') return send({ keys: [{ id: 'k1', role: 'member', api_key: key, secret: 'secret-marker', nested: { private: key } }] });
    if (path === '/api/runtimes') return send({ items: [{ id: 'codex_hooks' }] });
    if (path === '/api/runtimes/codex_hooks') return send({ id: 'codex_hooks' });
    if (path.endsWith('/posture')) {
      const runtime_id = path.split('/')[3];
      return send({ schema_version: 'osuite.runtime_posture.v1', runtime_id, org_id: workspace.id, credential_id: 'key_mock',
        credential_fingerprint: hash(key), targeting: { agent_id: url.searchParams.get('agent_id'), provider: url.searchParams.get('provider') },
        revision: hash('current'), issued_at: new Date().toISOString(), valid_until: new Date(Date.now() + 60000).toISOString(),
        posture: { runtime_id, mode: runtime_id === 'cursor_hooks' ? 'observe' : 'enforce',
          on_guard_unavailable: 'block', require_signature: true, require_assumption_capture: false, approval_timeout_seconds: 60 } });
    }
    if (path === '/api/runtime-sessions') return send({ runtime_session: { runtime_session_id: body.runtime_session_id } });
    if (path.endsWith('/events')) {
      if (method === 'GET') return send({ items: events });
      events.push(body);
      return send({ ok: true, event: body });
    }
    if (path === '/api/guard') return send({ decision: 'allow' });
    if (path === '/api/actions' && method === 'POST') return send({
      action_id: 'act_fixture', decision: { decision: 'allow' },
      action: { action_id: 'act_fixture', status: 'running', tool_input_digest: body.tool_input_digest },
    });
    if (path === '/api/actions/act_fixture') return send({ action: { action_id: 'act_fixture', ...body } });
    if (path === '/api/activity/export') {
      if (url.searchParams.get('format') === 'csv') return res.end('id,title\n1,hello\n');
      return send({ events: [{ id: 1, title: 'Hello, world', created_at: new Date().toISOString() }, { id: 2, created_at: '2000-01-01' }] });
    }
    if (path === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ping\r\nevent: connected\ndata: {"status":"ok"}\n\n');
      const event = n => `id: ${n}\r\nevent: action.created\r\ndata: ${JSON.stringify({ ...action, action_id: 'act_' + n })}\r\n\r\n`;
      if (!req.headers['last-event-id']) return res.end(event(1));
      res.write(event(2) + event(3));
      return;
    }
    return send({ error: 'Mock route missing' }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
  return state;
}
