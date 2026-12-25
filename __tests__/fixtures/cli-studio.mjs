// Loopback-only Studio for child-process tests and installed-package transcripts.
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const sdkVersion = JSON.parse(readFileSync(new URL('../../sdk/package.json', import.meta.url), 'utf8')).version;
export const workspace = { id: 'org_mock', name: 'Mock Studio' };
export const basic = { receipt_type: 'osuite.basic_receipt.v1', workspace_id: workspace.id, action_id: 'act_1', action_type: 'test' };
const hash = input => createHash('sha256').update(input).digest('hex');
export const digest = 'sha256:' + hash(JSON.stringify(basic, null, 2) + '\n');
const action = { action_id: 'act_1', declared_goal: 'npm test', agent_id: 'mock-agent', status: 'pending_approval', risk_score: 30 };
const key = 'synthetic-project-key';

// Independent wire checks for Studio's validatePolicy and validatePolicyPatch.
// Edits in this fixture target an existing risk_threshold policy.
export function policyIssue(method, body, userId) {
  const edit = method === 'PATCH';
  const allowed = ['name', 'policy_type', 'rules', 'active', 'agent_ids', edit ? 'id' : 'created_by'];
  if (Object.keys(body).some(key => !allowed.includes(key))) return 'body';
  if (edit) {
    if (typeof body.id !== 'string' || !body.id.trim()) return 'id';
    if (body.policy_type != null && body.policy_type !== 'risk_threshold') return 'policy_type';
    if (body.name == null && body.rules == null && body.active == null && body.agent_ids === undefined) return 'body';
  } else if (body.created_by != null && body.created_by !== userId) return 'created_by';
  if (body.active != null && !(edit ? [0, 1, true, false] : [0, 1]).includes(body.active)) return 'active';
  const name = edit ? body.name ?? 'Review' : body.name;
  if (typeof name !== 'string' || !name.length || name.length > 256) return 'name';
  const type = edit ? 'risk_threshold' : body.policy_type;
  if (!['risk_threshold', 'amount_threshold', 'require_approval', 'block_action_type', 'rate_limit', 'webhook_check',
    'behavioral_anomaly', 'semantic_check', 'coding_agent_guardrails', 'deny_if_prior_denied'].includes(type)) return 'policy_type';
  const decode = value => {
    const text = edit && typeof value !== 'string' ? JSON.stringify(value) : value;
    if (typeof text !== 'string' || text.length > 4000) return;
    try { return JSON.parse(text); } catch { return; }
  };
  const rules = decode(edit ? body.rules ?? '{"threshold":50}' : body.rules);
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return 'rules';
  if (body.agent_ids != null) {
    const ids = decode(body.agent_ids);
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)) return 'agent_ids';
  }
  if (type === 'risk_threshold' && (!Number.isFinite(rules.threshold) || rules.threshold < 0 || rules.threshold > 100)) {
    return 'rules.threshold';
  }
}

// parseExportScope plus the mandatory expiry in the personal proposal route.
export function validExportProposal(body) {
  const fields = ['destination', 'tool_name', 'data_classification', 'agent_id', 'credential_id',
    'key_fingerprint', 'destination_tenant_id', 'expires_at'];
  const id = s => typeof s === 'string' && /^\w[\w.-]{0,199}$/.test(s) && !s.includes('..');
  const { destination, expires_at, data_classification: label } = body;
  if (typeof destination !== 'string' || destination.length > 2048 || /[\s\\%?#@]/.test(destination)
      || !/^https:\/\/[^/:]+\/[\w.~/-]*$/i.test(destination) || destination.slice(8).includes('//')
      || destination.split('/').some(s => s === '.' || s === '..') || !URL.canParse(destination)) return false;
  const { hostname } = new URL(destination);
  return Object.keys(body).every(k => fields.includes(k))
    && [body.tool_name, body.agent_id, body.credential_id, label].every(id)
    && (body.destination_tenant_id == null || id(body.destination_tenant_id))
    && label.length <= 64 && !/^(unknown|unspecified|unclassified|none|null)$/i.test(label)
    && typeof body.key_fingerprint === 'string' && /^[a-f0-9]{64}$/.test(body.key_fingerprint)
    && hostname.length <= 253 && hostname.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))
    && typeof expires_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(expires_at)
    && Date.parse(expires_at) > Date.now() && new Date(expires_at).toISOString().slice(0, 19) === expires_at.slice(0, 19);
}

export async function mockStudio() {
  const requests = [], events = [];
  const state = { requests, actions: [action], approvalCode: null, tryDecision: null, failure: null, key };
  let enrolled, signing, walkthrough, access, refresh, device, session;
  const secret = type => 'osuite_cli_' + type + '_' + randomBytes(32).toString('base64url');
  Object.assign(state, {
    user: { id: 'usr_1', name: 'Example', email: 'person@example.test' },
    workspaces: [{ ...workspace, role: 'owner' }, { id: 'org_other', name: 'Other', role: 'member' }],
    scopes: [{ id: 'exp_1', version: 2, tool_name: 'export', revoked_at: null }],
    posture: { mode: 'observe', on_guard_unavailable: 'allow', require_signature: true,
      require_assumption_capture: true, approval_timeout_seconds: 75 },
    polls: [], confirmationsEnabled: false, confirmations: new Map(), confirmationPolls: [], approvalPolls: [],
  });
  function issue() {
    access = secret('at');
    refresh = secret('rt');
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, session };
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, state.url);
    const path = url.pathname;
    const method = req.method;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const auth = path.startsWith('/api/cli/auth/');
    const personal = Boolean(req.headers.authorization);
    const org = req.headers['osuite-workspace'];
    const project = Boolean(req.headers['x-api-key']);
    requests.push({ path, method, query: url.searchParams, cursor: req.headers['last-event-id'], org, personal, project,
      hasBody: Boolean(chunks.length), revision: req.headers['if-match'],
      body: path.startsWith('/api/onboarding/') || auth && !path.endsWith('/start') ? undefined : body });
    const send = (data, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const fail = (code, status, extra) => send({ error: 'Mock refusal', code, ...extra }, status);
    const exact = (...fields) => Object.keys(body).sort().join(',') === fields.sort().join(',');
    if (state.disabled && (auth || personal)) return fail('CLI_PERSONAL_AUTH_DISABLED', 503);
    if ((auth || personal) && (project || req.headers.cookie || auth && org || req.headersDistinct.authorization?.length > 1)) {
      return fail('CLI_CREDENTIAL_CONFLICT', 400);
    }
    if (auth && method === 'POST') {
      if (personal) return fail('CLI_CREDENTIAL_CONFLICT', 400);
      if (path.endsWith('/start')) {
        if (!exact('client', 'client_version', 'device_label') || body.client !== 'osuite-cli'
            || body.client_version !== sdkVersion || !/^[ -~]{1,64}$/.test(body.device_label)) return fail('INVALID_REQUEST', 400);
        device = secret('dc');
        const uri = state.url + '/cli/login';
        const start = { device_code: device, user_code: 'OS-K7QP2M', verification_uri: uri,
          verification_uri_complete: uri + '#code=OS-K7QP2M', expires_in: 600, interval: 2 };
        if (state.startResponse) return state.startResponse(res, start);
        return send(start, 201);
      }
      if (path.endsWith('/poll')) {
        if (!device || !exact('device_code') || device !== body.device_code) return fail('EXPIRED_TOKEN', 410);
        switch (state.polls.shift()) {
          case 'pending': return send({ status: 'pending', interval: 2 }, 202);
          case 'slow': return fail('SLOW_DOWN', 429, { interval: 2 });
          case 'deny': return fail('ACCESS_DENIED', 403);
          case 'expired': return fail('EXPIRED_TOKEN', 410);
        }
        device = null;
        state.revoked = false;
        session = { id: 'cls_' + randomUUID(), device_label: 'Test', expires_at: new Date(Date.now() + 2592000000).toISOString() };
        return send({ ...issue(), user: state.user, workspaces: state.workspaces });
      }
      if (!exact('refresh_token')) return fail('INVALID_REQUEST', 400);
      if (path.endsWith('/logout')) {
        if (refresh === body.refresh_token) state.revoked = true;
        return res.writeHead(204).end();
      }
      if (path.endsWith('/refresh')) {
        if (refresh !== body.refresh_token || state.reuse || state.revoked) {
          state.revoked = true;
          return fail('CLI_SESSION_REVOKED', 401);
        }
        state.expired = false;
        const result = issue();
        if (state.lost) return req.socket.destroy();
        return send(result);
      }
      return fail('INVALID_REQUEST', 400);
    }
    if (personal) {
      if (state.revoked || !access || req.headers.authorization !== 'Bearer ' + access) return fail('CLI_SESSION_REVOKED', 401);
      if (state.expired || state.alwaysExpired) return fail('CLI_TOKEN_EXPIRED', 401);
      if (path === '/api/cli/auth/me') return send({ user: state.user, workspaces: state.workspaces, session });
      if (!org) return fail('WORKSPACE_REQUIRED', 400);
      if (!state.workspaces.some(w => w.id === org)) return fail('WORKSPACE_FORBIDDEN', 403);
      if (state.echo) return send({ unexpected: req.headers.authorization });
      if (state.forbid) return fail('FORBIDDEN', 403);
      if (state.redirect) return res.writeHead(307, { location: state.redirect }).end();
      const human = page => fail('HUMAN_IN_STUDIO_REQUIRED', 403, { studio_url: state.reviewLink || state.url + page });
      const own = () => [...state.confirmations.values()].filter(c => c.user === state.user.id && c.org === org);
      const publicRecord = ({ user, org, sessionId, ...record }) => record;
      const propose = (operation, page) => {
        if (!state.confirmationsEnabled) return human(page);
        if (state.confirmationsDisabled) return fail('CLI_CONFIRMATIONS_DISABLED', 503);
        if (Buffer.byteLength(JSON.stringify(body)) > 16384) return fail('REQUEST_TOO_LARGE', 413);
        if (operation === 'export_preapproval.create' && !validExportProposal(body)) return fail('INVALID_REQUEST', 400);
        if (operation === 'policy.create' || operation === 'policy.edit') {
          const path = policyIssue(method, body, state.user.id);
          if (path) return fail('POLICY_INVALID_FIELD', 400, { path, validation_mode: 'strict' });
        }
        if (state.proposalError) return fail(state.proposalError, 400);
        if (own().filter(c => c.state === 'pending' && c.sessionId === session.id).length >= 5) return fail('CONFIRMATION_LIMIT', 429);
        const id = 'clc_' + randomBytes(16).toString('base64url');
        const expires_in = state.proposalLifetime ?? 600;
        const summary = 'Review ' + operation + ' in ' + org;
        const now = Date.now();
        state.confirmations.set(id, { id, operation, summary, user: state.user.id, org, sessionId: session.id,
          state: 'pending', created_at: new Date(now).toISOString(), expires_at: new Date(now + expires_in * 1000).toISOString() });
        const proposal = { code: 'HUMAN_CONFIRMATION_REQUIRED', confirmation_id: id,
          confirm_url: state.url + '/cli/confirm#code=' + randomBytes(32).toString('base64url'), expires_in, summary };
        if (state.proposalResponse) return state.proposalResponse(res, proposal);
        return send(proposal, 428);
      };
      if (path === '/api/cli/confirmations' || path.startsWith('/api/cli/confirmations/')) {
        if (!state.confirmationsEnabled) return fail('CLI_CONFIRMATIONS_DISABLED', 503);
        const rows = own();
        for (const row of rows) {
          if (row.state === 'pending' && Date.parse(row.expires_at) <= Date.now()) row.state = 'expired';
        }
        if (path === '/api/cli/confirmations' && method === 'GET') {
          return send({ confirmations: rows.reverse().slice(0, 50).map(publicRecord) });
        }
        if (!['GET', 'DELETE'].includes(method)) return fail('NOT_AVAILABLE_FOR_CLI', 403);
        const row = rows.find(c => path === '/api/cli/confirmations/' + c.id);
        if (!row) return fail('NOT_FOUND', 404);
        if (method === 'DELETE') {
          if (row.state !== 'pending') return fail('CONFIRMATION_NOT_PENDING', 409);
          Object.assign(row, { state: 'cancelled', decided_at: new Date().toISOString() });
        } else if (state.confirmationPolls.length && ['pending', 'executing'].includes(row.state)) {
          // Simulate the independent browser's decision between status reads.
          const step = state.confirmationPolls.shift();
          if (typeof step === 'function') return step(res, publicRecord(row));
          Object.assign(row, step);
        }
        return send(publicRecord(row));
      }
      if (path === '/api/policies' && ['POST', 'PATCH', 'DELETE'].includes(method)) {
        if (method === 'DELETE' && !url.searchParams.get('id')) return fail('INVALID_REQUEST', 400);
        return propose({ POST: 'policy.create', PATCH: 'policy.edit', DELETE: 'policy.delete' }[method], '/policies');
      }
      if ((path === '/api/keys' || path === '/api/orgs/' + org + '/keys') && method === 'POST') return propose('key.create', '/settings/keys');
      if (path === '/api/policies/export-preapprovals') {
        if (method === 'GET') return send({ scopes: state.scopes, org_id: org });
        if (method === 'DELETE') {
          const scope = state.scopes.find(s => s.id === body.id && s.version === body.version && !s.revoked_at);
          if (!exact('id', 'version') || !scope) return fail('SCOPE_CHANGED', 409);
          scope.revoked_at = new Date().toISOString();
          return send({ scope });
        }
        if (method === 'POST') return propose('export_preapproval.create', '/policies#export-preapprovals');
        return human('/policies#export-preapprovals');
      }
      if (method === 'POST' && path.startsWith('/api/approvals/')) {
        if (body.decision !== 'deny') return human('/approvals?action=' + path.split('/').at(-1));
        if (!exact('decision') && !(exact('decision', 'reasoning') && body.reasoning.length <= 1000)) return fail('INVALID_REQUEST', 400);
        return send({ decision: 'deny', actor_type: 'cli_denier', channel: 'cli', user_id: state.user.id });
      }
      if (path.endsWith('/posture')) {
        if (method === 'GET') return send({ effective_posture: state.posture, revision: hash(JSON.stringify(state.posture)) });
        if (method !== 'POST') return fail('NOT_AVAILABLE_FOR_CLI', 403);
        if (state.race) { state.posture.approval_timeout_seconds++; return fail('POSTURE_CHANGED', 409); }
        const modes = ['observe', 'enforce', 'strict'];
        const p = body.posture;
        if (!exact('posture', ...url.searchParams.keys()) || !p || Object.keys(p).length !== 5
            || modes.indexOf(p.mode) <= modes.indexOf(state.posture.mode)
            || !(p.on_guard_unavailable === state.posture.on_guard_unavailable || p.on_guard_unavailable === 'block')
            || ['approval_timeout_seconds','require_signature','require_assumption_capture'].some(k => p[k] !== state.posture[k])) {
          return propose('posture.set', '/runtimes');
        }
        state.posture = p;
        return send({ success: true, posture: p });
      }
      if (method === 'DELETE' && !chunks.length && (/^\/api\/identities\/[^/]+$/.test(path)
          || path === '/api/keys' && [...url.searchParams].length === 1 && url.searchParams.get('id'))) return send({ revoked: true });
      const amountPreview = method === 'POST' && ['/api/policies/amount-preview', '/api/policies/rules-file'].includes(path);
      if (!['GET', 'HEAD'].includes(method) && !amountPreview) return human(path.startsWith('/api/policies') ? '/policies' : '/settings/keys');
      if (/^\/api\/(guard|runtime-sessions|cli|onboarding)/.test(path)) return fail('NOT_AVAILABLE_FOR_CLI', 403);
    }
    if (!personal && state.projectRevoked && project) return fail('AGENT_IDENTITY_REVOKED', 403);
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
    if (!personal && req.headers['x-api-key'] !== key) return send({ error: 'Bad test credentials' }, 401);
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
      const [offset, limit] = ['offset', 'limit'].map(key => Number(url.searchParams.get(key)) || 0);
      return send({ actions: actions.slice(offset, limit ? offset + limit : undefined)
        .map(a => ({ timestamp_start: new Date().toISOString(), ...a })), total: actions.length });
    }
    if (state.approvalCode && path === '/api/actions/act_1/approval-status' && method === 'GET') {
      return fail(state.approvalCode, 403);
    }
    if (state.approvalPolls.length && path === '/api/actions/act_1/approval-status' && method === 'GET') {
      return send({ action_id: action.action_id, ...state.approvalPolls.shift() });
    }
    if (path === '/api/actions/act_1/approval-status' && method === 'GET') return send({
      action_id: action.action_id, operation_id: 'op_1', execution: { state: 'not_started', released: false, outcome_known: true },
      approval: { state: 'pending', required: 2, received: 1, programmatic_votes: 0, missing: { count: 1, reason: 'QUORUM_NOT_MET' },
        expires_at: null, review_url: state.url + '/approvals?action=act_1' },
      business: { decision: 'require_approval', reason_code: 'QUORUM_NOT_MET' },
      basis: [{ kind: 'approval', ref: 'ticket_1' }], uncertainty: ['APPROVAL_OPEN'], summary: 'Approval is still open.',
    });
    if (path === '/api/policies/amount-preview' && method === 'POST') return send({
      matched_rules: [], amount_source: body.request.signed_amount ? 'signed' : 'display', outcome: 'allow',
      reason_code: 'NO_MATCH', unmapped_tools: [], notes: [],
    });
    if (path === '/api/actions/act_1') return send({ action: state.actions.find(row => row.action_id === 'act_1' && row.policy_snapshot) ?? action });
    if (path === '/api/actions/act_1/trace') return send({ trace: [action] });
    if (path === '/api/actions/act_1/receipt') return send({ receipt: basic, integrity_reference: { digest } });
    if (path === '/api/approvals/act_1' && method === 'POST') {
      return send({ actor_type: 'programmatic_approver', decision: body.decision });
    }
    if (path === '/api/agents') return send({ agents: [{ agent_id: 'mock-agent' }], meta: { org_id: workspace.id } });
    if (path === '/api/agents/mock-agent') return send({ agent_id: 'mock-agent' });
    if (path === '/api/orgs') return send({ organizations: [workspace] });
    if (path === '/api/identities') return send({ identities: [{ id: 'identity' }] });
    if (path === '/api/policies') return send({ policies: [{ id: 'pol_1', active: true }] });
    if (path === '/api/policies/rules-file') {
      if (state.rulesFile) return send(...state.rulesFile);
      if (method === 'GET') return send({ format: 'osuite.rules/v1', prompt: url.searchParams.get('names') === 'false' ? 'Prompt' : 'Prompt with refund', names: { actions: ['refund'], tools: [] } });
      const review = { source: { title: 'Refund policy' }, rules: [{ state: 'new' }, { state: 'present' }], questions: ['How many?'], not_covered: [{ quote: 'Be kind.' }], to_correct: null, ...state.review };
      return send(body.propose ? { review, proposal: { id: 'rf_1', review_url: 'https://studio.example/policies/import?proposal=rf_1', expires_at: '2027-01-08T00:00:00.000Z' } } : { review }, body.propose ? 201 : 200);
    }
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
