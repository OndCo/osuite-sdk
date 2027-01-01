import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalJson, createApiClient, HOOK_START_CAPABILITY, sha256 } from '../../sdk/runtime/protocol.mjs';
import { invalidatePostureCache, POSTURE_SCHEMA, resolveRemotePosture } from '../../sdk/runtime/posture.mjs';

const config = { host: 'claude', runtimeId: 'claude_code_hooks', agentId: 'agent-test', apiKey: 'test-only-key',
  baseUrl: 'https://workspace.example', mode: 'enforce', guardFailureMode: 'block', signatureMode: 'workspace_key_optional',
  installChannel: 'project_settings', settingsScope: 'project', approvalWaitMs: 0 };
const event = { hook_event_name: 'PreToolUse', session_id: 'sess-test', tool_use_id: 'tool-test', tool_name: 'Bash', tool_input: { command: 'echo harmless' } };
const now = Date.now();
function posture(mode = 'enforce') {
  return { schema_version: POSTURE_SCHEMA, org_id: 'org-test', runtime_id: config.runtimeId,
    credential_id: 'key-test', credential_fingerprint: sha256(config.apiKey), targeting: { agent_id: config.agentId, provider: null },
    revision: sha256(mode), issued_at: new Date(now).toISOString(), valid_until: new Date(now + 300000).toISOString(),
    posture: { runtime_id: config.runtimeId, mode, on_guard_unavailable: 'block', require_signature: false, require_assumption_capture: false, approval_timeout_seconds: 600 } };
}
async function run({ input = event, host = 'claude', remote = posture(), guard = 'allow', status = 'running', failState = false, failGuard = false, failAction = null, cfg = {}, state = new Map(), onRequest, onWrite } = {}) {
  expect(existsSync(path.resolve('sdk/runtime/hook.mjs')), 'Node hook entry exists').toBe(true);
  const { runHook } = await import('../../sdk/runtime/hook.mjs');
  const requests = [];
  const store = { read: key => state.get(key) ?? null, remove: key => state.delete(key), write: (key, value) => {
    if (failState && key.startsWith('action:')) throw new Error('disk unavailable');
    state.set(key, JSON.parse(JSON.stringify(value)));
    onWrite?.({ key, store });
  } };
  store.update = (key, update) => { const next = update(store.read(key)); store.write(key, next); return next; };
  const api = { request: async (method, endpoint, body) => {
    requests.push({ method, endpoint, body });
    const override = await onRequest?.({ method, endpoint, body, store, api });
    if (override) return override;
    if (endpoint.includes('/posture?')) return remote ? { ok: true, status: 200, body: remote } : { ok: false, status: 0, error: 'transport_failure' };
    if (endpoint === '/api/guard') return failGuard ? (typeof failGuard === 'object' ? failGuard : { ok: false, status: 0, error: 'transport_failure' }) : { ok: true, status: 200, body: { decision: guard } };
    if (endpoint === '/api/actions' && method === 'POST') return failAction || { ok: true, status: 200, body: {
      action_id: 'act-test', action: { action_id: 'act-test', status, tool_input_digest: body.tool_input_digest },
      decision: { decision: guard }, approval: status === 'cancelled' ? { state: 'not_requested' } : { state: 'pending' },
    } };
    if (endpoint === '/api/actions/act-held' && method === 'GET') return { ok: true, status: 200, body: { action: { action_id: 'act-held', status: 'running', approved_by: 'human', timestamp_end: null, approval_redeemed_at: null } } };
    return { ok: true, status: 200, body: { ok: true } };
  } };
  const result = await runHook(input, { ...config, host, ...cfg }, { api, store, now: () => now });
  return { result, requests, state };
}

describe('Runnable Node hook orchestration', () => {
  it('tells the agent it can retry the unchanged command only after a registration 404 read', async () => {
    const id = 'hact_' + 'a'.repeat(64);
    const { result, requests, state } = await run({
      cfg: { privateKeyBase64: 'fixture' }, failAction: { ok: false, status: 0, error: 'timeout' },
      onRequest: ({ endpoint }) => {
        if (endpoint === '/api/guard') return { ok: true, status: 200, body: { decision: 'allow', hook_action_id: id } };
        if (endpoint === '/api/actions/' + id) return { ok: false, status: 404, error: 'http_error' };
      },
    });
    expect(requests.filter(r => r.endpoint.startsWith('/api/actions')).map(r => [r.method, r.endpoint]))
      .toEqual([['POST', '/api/actions'], ['GET', '/api/actions/' + id]]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.hookSpecificOutput.permissionDecisionReason).toMatch(/not registered.*retry the original command unchanged/i);
    expect(state.has('action:tool-test')).toBe(false);
    expect(requests.at(-1).body).toMatchObject({ event_type: 'tool_blocked', action_id: id,
      payload: { reason: 'action_not_registered', phase: 'action_registration', retry_same_operation: true } });
  });

  it('requires a separate dispatch claim after confirming a running registration', async () => {
    const id = 'hact_' + 'a'.repeat(64);
    let registration;
    const { result, requests } = await run({
      cfg: { privateKeyBase64: 'fixture' },
      onRequest: ({ endpoint, body }) => {
        if (endpoint === '/api/guard') return { ok: true, status: 200, body: { decision: 'allow', hook_action_id: id } };
        if (endpoint === '/api/actions') {
          registration = body;
          return { ok: false, status: 0, error: 'timeout' };
        }
        if (endpoint === '/api/actions/' + id) return { ok: true, status: 200,
          body: { action_id: id, decision: { decision: 'allow' }, action: registration } };
        if (endpoint.endsWith('/dispatch')) return { ok: false, status: 409, error: 'http_error' };
      },
    });
    expect(requests.filter(r => r.endpoint.startsWith('/api/actions')).map(r => [r.method, r.endpoint]))
      .toEqual([['POST', '/api/actions'], ['GET', '/api/actions/' + id], ['POST', '/api/actions/' + id + '/dispatch']]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Dispatch was not confirmed');
  });

  it('fetches scoped posture before guard, persists exact input state before releasing, and emits doctor-compatible events', async () => {
    const { result, requests, state } = await run();
    expect(result.exitCode).toBe(0);
    expect(requests[0].endpoint).toContain('/api/runtimes/claude_code_hooks/posture?agent_id=agent-test');
    expect(requests.filter(r => r.endpoint === '/api/guard')).toHaveLength(1);
    expect(state.get('action:tool-test')).toMatchObject({ schema: 'osuite.node_action.v1', action_id: 'act-test', tool_use_id: 'tool-test', runtime_session_id: 'sess-test' });
    expect(state.get('action:tool-test')).not.toHaveProperty('tool_input');
    expect(requests.find(r => r.body?.event_type === 'tool_allowed')?.body).toMatchObject({ action_id: 'act-test', payload: { decision: 'allow', hook_mode: 'enforce' } });
    expect(result.stdout).not.toHaveProperty('hookSpecificOutput.permissionDecision');
  });
  it.each(['claude', 'codex'])('denies through the documented %s pre-tool protocol without unsupported continue/ask fields', async host => {
    const { result } = await run({ host, guard: 'block' });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.any(String) } });
    expect(result.stderr).toContain('policy');
  });
  it.each([null, 'different'])('refuses long commands without a matching full-judgment response (%s)', async echo => {
    const input = { ...event, tool_input: { command: 'x'.repeat(2000) } };
    const { result, requests } = await run({ input, onRequest: ({ endpoint }) => {
      if (endpoint === '/api/guard') return { ok: true, status: 200, body: {
        decision: 'allow', command_form: echo && { kind: 'shell_long_v1', command_sha256: sha256(echo), judged: 'full' },
      } };
    } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/long_command_unsupported.*2000.*upgrade.*2,000/);
    expect(requests.some(r => r.endpoint === '/api/actions')).toBe(false);
  });
  it.each([{}, [], null, { tool_name: 'Bash', tool_input: { command: 'x'.repeat(64001) } }])('fails closed on missing or invalid invocation evidence', async input => {
    const { result, requests } = await run({ input });
    expect(result.exitCode).toBe(2);
    expect(requests.filter(r => r.endpoint === '/api/actions')).toHaveLength(0);
  });
  it('does not release an enforce call if receipt state cannot be persisted', async () => {
    expect((await run({ failState: true })).result).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('receipt') });
  });
  it('does not fall back to local observe on failed remote refresh after an enforce posture', async () => {
    const first = await run();
    const second = await run({ state: first.state, remote: null, cfg: { mode: 'observe' }, guard: 'block' });
    expect(second.result.exitCode).toBe(2);
  });
  it('blocks unverified or unavailable remote posture in enforce even with availability allow configured', async () => {
    const { result, requests } = await run({ remote: null, cfg: { guardFailureMode: 'allow' } });
    expect(result.exitCode).toBe(2);
    expect(requests.filter(r => r.endpoint === '/api/guard')).toHaveLength(0);
  });
  it.each(['enforce', 'strict'])('records the local %s minimum over remote observation', async mode => {
    const { result, requests } = await run({ cfg: { mode }, remote: posture('observe'), guard: 'block' });
    expect(result.exitCode).toBe(2);
    const session = requests.find(r => r.endpoint === '/api/runtime-sessions').body;
    expect(session).toMatchObject({ governance_posture: mode, metadata: {
      mode_source: 'local', local_mode: mode, remote_mode: 'observe', effective_mode: mode,
    } });
    expect(session.metadata).not.toHaveProperty('warning');
  });
  it('preserves explicit fresh observe intent without reporting governance authorization', async () => {
    const { result, requests, state } = await run({ cfg: { mode: 'observe' }, remote: posture('observe'), guard: 'block' });
    expect(result.exitCode).toBe(0);
    const warning = 'Observe only: actions are not blocked and approvals are not enforced.';
    expect(result.stdout.systemMessage).toContain(warning);
    expect(requests.find(r => r.endpoint === '/api/runtime-sessions').body.metadata)
      .toMatchObject({ mode_source: 'remote', effective_mode: 'observe', warning });
    expect(state.has('action:tool-test')).toBe(false);
    expect(requests.find(r => r.body?.event_type === 'tool_blocked')?.body.payload.decision).toBe('observe_would_block');
  });
  it('honors explicit availability allow only after valid posture and labels the gap', async () => {
    const remote = posture(); remote.posture.on_guard_unavailable = 'allow';
    const { result, state } = await run({ remote, failGuard: true });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.systemMessage).toContain('Not governed');
    expect(state.has('action:tool-test')).toBe(false);
    expect(state.get('governance-gap')).toMatchObject({ calls: 1 });
  });
  it.each([
    ['allow', 'enforce', 'running', false, 'tool_allowed'],
    ['warn', 'enforce', 'running', false, 'tool_allowed'],
    ['allow', 'enforce', 'running', true, 'governance_unavailable'],
    ['block', 'observe', 'blocked', false, 'tool_blocked'],
    ['require_approval', 'observe', 'pending_approval', false, 'tool_requires_approval'],
  ].flatMap(row => [false, true].map(recover => [...row, recover])))('fences late %s/%s release after rejection (status=%s outage=%s event=%s recovery=%s)', async (guard, mode, status, failGuard, eventType, recover) => {
    const remote = posture(mode); remote.posture.on_guard_unavailable = 'allow';
    let rejected = false;
    const { result, state } = await run({ cfg: { mode }, remote, guard, status, failGuard, onRequest: async ({ body, store, api }) => {
      if (body?.event_type !== eventType) return;
      rejected = true;
      invalidatePostureCache(config, store, now);
      if (recover) expect((await resolveRemotePosture(config, { api, store, now })).available).toBe(true);
    } });
    expect(rejected).toBe(true);
    expect(result.exitCode).toBe(2);
    if (recover) expect(state.get('posture').rejected).toBe(false);
    if (!failGuard && mode === 'enforce') expect(state.get('action:tool-test').action_id).toBe('act-test');
  });
  it('checks the fence after the last synchronous offline-observe gap write', async () => {
    const { result } = await run({ remote: null, cfg: { mode: 'observe' }, onWrite: ({ key, store }) => {
      if (key === 'governance-gap') invalidatePostureCache(config, store, now);
    } });
    expect(result.exitCode).toBe(2);
  });
  it('does not turn a failed fence read into an allow by immediately reading again', async () => {
    const { result } = await run({ onRequest: ({ endpoint, store }) => {
      if (endpoint !== '/api/runtime-sessions') return;
      const read = store.read;
      let invalid = true;
      store.read = key => {
        if (key === 'posture' && invalid) { invalid = false; return { ...read(key), mac: 'invalid' }; }
        return read(key);
      };
    } });
    expect(result.exitCode).toBe(2);
  });
  it.each([401, 403, 409])('final telemetry HTTP %s fences both current release and later fallback', async status => {
    const remote = posture(); remote.posture.on_guard_unavailable = 'allow';
    const first = await run({ remote, onRequest: ({ body }) => body?.event_type === 'tool_allowed' ? { ok: false, status, error: 'http_error' } : undefined });
    expect(first.result.exitCode).toBe(2);
    expect(first.state.get('action:tool-test').action_id).toBe('act-test');
    const next = await run({ state: first.state, remote: null, failGuard: true, cfg: { guardFailureMode: 'allow' } });
    expect(next.result.exitCode).toBe(2);
    expect(next.requests.some(request => request.endpoint === '/api/guard')).toBe(false);
  });
  it.each([401, 403, 409])('guard HTTP %s prevents a later transport failure from resurrecting cached availability fallback', async status => {
    const remote = posture(); remote.posture.on_guard_unavailable = 'allow';
    const first = await run({ remote, failGuard: { ok: false, status, error: 'http_error' } });
    expect(first.result.exitCode).toBe(2);
    const second = await run({ state: first.state, remote: null, failGuard: true, cfg: { guardFailureMode: 'allow' } });
    expect(second.result.exitCode).toBe(2);
    expect(second.requests.filter(request => request.endpoint === '/api/guard')).toHaveLength(0);
    expect(second.state.has('action:tool-test')).toBe(false);
  });
  it.each([401, 403, 409])('action HTTP %s also fences cached availability across the following invocation', async status => {
    const remote = posture(); remote.posture.on_guard_unavailable = 'allow';
    const first = await run({ remote, failAction: { ok: false, status, error: 'http_error' } });
    expect(first.result.exitCode).toBe(2);
    const second = await run({ state: first.state, remote: null, failGuard: true, cfg: { guardFailureMode: 'allow' } });
    expect(second.result.exitCode).toBe(2);
    expect(second.requests.filter(request => request.endpoint === '/api/guard')).toHaveLength(0);
  });
  it('refuses a call that Studio has already without fencing the calls beside it', async () => {
    const failAction = { ok: false, status: 409, error: 'http_error', body: { code: 'HOOK_OPERATION_ALREADY_RECORDED' } };
    const { result, state } = await run({ failAction });
    expect(result.exitCode).toBe(2);
    expect(state.has('posture-rejection')).toBe(false);
    for (const body of [{ code: 'EFFECT_UNRESOLVED', previous_action_id: 'act-1', action_id: 'act-test' }, { code: 'ALREADY_COMMITTED', previous_action_id: 'act-1', action_id: 'act-test' }]) {
      const repeated = await run({ failAction: { ...failAction, body } });
      expect(repeated.result.exitCode).toBe(2);
      expect(repeated.state.has('posture-rejection')).toBe(false);
    }
    const stopped = await run({ failAction: { ...failAction, body: { code: 'AGENT_STOPPED' } } });
    expect(stopped.result.exitCode).toBe(2);
    expect(stopped.state.has('posture-rejection')).toBe(true);
  });
  it('reports a call that a rule blocks without fencing the calls beside it', async () => {
    const answer = body => run({ cfg: { mode: 'observe' }, remote: posture('observe'), guard: 'block', failAction: { ok: false, status: 403, error: 'http_error', body } });
    const blocked = await answer({ code: 'ACTION_BLOCKED_BY_RULE' });
    expect(blocked.result.exitCode).toBe(2);
    expect(blocked.state.has('posture-rejection')).toBe(false);
    const refused = await answer(undefined);
    expect(refused.result.exitCode).toBe(2);
    expect(refused.state.has('posture-rejection')).toBe(true);
  });
  it('takes a 403 for a rule only when it says so about the same call', async () => {
    const read = async (body, options = { readActionConflict: true }) => (await createApiClient({ ...config, fetchImpl: async () => new Response(JSON.stringify(body), { status: 403 }) })
      .request('POST', '/api/actions', { action_id: 'act-test' }, options)).body;
    const blocked = { error: 'Action blocked by policy', action_id: 'act-test', decision: { decision: 'block' } };
    expect(await read(blocked)).toEqual({ code: 'ACTION_BLOCKED_BY_RULE' });
    // An amount limit puts its code on the answer and on the decision.
    expect(await read({ ...blocked, code: 'NATIVE_AMOUNT_REQUIRED', decision: { decision: 'block', code: 'NATIVE_AMOUNT_REQUIRED' } })).toEqual({ code: 'ACTION_BLOCKED_BY_RULE' });
    for (const other of [{ ...blocked, action_id: 'act-other' }, { ...blocked, action_id: undefined }, { ...blocked, code: 'INVALID_HOOK_OPERATION' }, { ...blocked, decision: { decision: 'allow' } }, { error: 'Forbidden' }, null]) {
      expect(await read(other)).toBeUndefined();
    }
    expect(await read(blocked, {})).toBeUndefined();
  });
  it.each([['HOOK_OPERATION_ALREADY_RECORDED', { code: 'HOOK_OPERATION_ALREADY_RECORDED' }], ['AGENT_STOPPED', undefined], ['HOOK_OPERATION_CONFLICT', undefined]])('reads from a rejection only whether it is about this call: %s', async (code, body) => {
    const api = createApiClient({ ...config, fetchImpl: async () => new Response(JSON.stringify({ code, action_id: 'act-test' }), { status: 409 }) });
    expect((await api.request('POST', '/api/actions', {}, { readActionConflict: true })).body).toEqual(body);
  });
  it.each([401, 403, 409])('observe mode does not ignore HTTP %s rejection while recording a would-block action', async status => {
    const first = await run({ cfg: { mode: 'observe' }, remote: posture('observe'), guard: 'block', failAction: { ok: false, status, error: 'http_error' } });
    expect(first.result.exitCode).toBe(2);
    expect(first.state.get('posture-rejection')).toMatchObject({ schema: 'osuite.posture-rejection.v1' });
  });
  it('preserves a held exact-action reference without caching authorization', async () => {
    const { result, state } = await run({ guard: 'require_dual_approval', status: 'pending_approval' });
    expect(result.exitCode).toBe(2);
    expect(state.get('pending:sess-test')).toEqual([expect.objectContaining({ action_id: 'act-test', tool_input_digest: expect.any(String) })]);
    expect(state.has('action:tool-test')).toBe(false);
  });
  it('reports a doctor hold without telling anyone it executed or caching an approval', async () => {
    const { result, state, requests } = await run({ guard: 'require_approval', status: 'cancelled', cfg: { installCheck: true } });
    expect(result.exitCode).toBe(2);
    expect(state.has('action:tool-test')).toBe(false);
    expect(requests.find(r => r.body?.event_type === 'install_check_policy_result')?.body.payload).toMatchObject({ approval_state: 'not_requested', install_check: true });
  });
  it('marks an allowed doctor probe as diagnostic in persisted receipt state', async () => {
    const { state } = await run({ cfg: { installCheck: true } });
    expect(state.get('action:tool-test').install_check).toBe(true);
  });
  it('refreshes configuration at SessionStart without creating an action', async () => {
    const { result, requests } = await run({ input: { session_id: 'sess-test', hook_event_name: 'SessionStart' } });
    expect(result.exitCode).toBe(0);
    expect(requests[0].endpoint).toContain('/posture?');
    expect(requests.some(r => r.endpoint === '/api/actions')).toBe(false);
  });
  it('Stop observes a grant but never redeems or repeats the side effect and avoids stop loops', async () => {
    const state = new Map([['pending:sess-test', [{ action_id: 'act-held', tool_input_digest: 'abc', agent_id: config.agentId, runtime_session_id: 'sess-test' }]]]);
    const { result, requests } = await run({ state, input: { session_id: 'sess-test', hook_event_name: 'Stop' } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatchObject({ decision: 'block', reason: expect.stringContaining('exactly the same') });
    expect(requests.some(r => r.endpoint === '/api/actions' && r.method === 'POST')).toBe(false);
    state.set('pending:sess-test', [{ action_id: 'act-held', tool_input_digest: 'abc' }]);
    expect((await run({ state, input: { session_id: 'sess-test', hook_event_name: 'Stop', stop_hook_active: true } })).result.stdout).not.toHaveProperty('decision');
  });
  it.each([401, 403, 409])('Stop GET HTTP %s retains held evidence, stops polling and fences the next invocation', async status => {
    const pending = [{ action_id: 'act-held', tool_input_digest: 'abc' }, { action_id: 'act-other', tool_input_digest: 'def' }];
    const state = new Map([['pending:sess-test', pending]]);
    const remote = posture(); remote.posture.on_guard_unavailable = 'allow';
    const first = await run({ state, remote, input: { session_id: 'sess-test', hook_event_name: 'Stop' },
      onRequest: ({ method, endpoint }) => method === 'GET' && endpoint.startsWith('/api/actions/') ? { ok: false, status, error: 'http_error' } : undefined });
    expect(state.get('posture-rejection')).toBeDefined();
    expect(state.get('pending:sess-test')).toEqual(pending);
    expect(first.requests.filter(request => request.method === 'GET' && request.endpoint.startsWith('/api/actions/'))).toHaveLength(1);
    expect(JSON.stringify(first.result.stdout)).toMatch(/do not retry automatically/i);
    const next = await run({ state, remote: null, failGuard: true, cfg: { guardFailureMode: 'allow' } });
    expect(next.result.exitCode).toBe(2);
    expect(next.requests.some(request => request.endpoint === '/api/guard')).toBe(false);
  });
  it('Stop suppresses stale approval guidance and retains held evidence after rejection and recovery', async () => {
    const pending = [{ action_id: 'act-held', tool_input_digest: 'abc' }];
    const state = new Map([['pending:sess-test', pending]]);
    const { result } = await run({ state, input: { session_id: 'sess-test', hook_event_name: 'Stop' }, onRequest: async ({ method, endpoint, store, api }) => {
      if (method !== 'GET' || !endpoint.startsWith('/api/actions/')) return;
      invalidatePostureCache(config, store, now);
      await resolveRemotePosture(config, { api, store, now });
    } });
    expect(state.get('pending:sess-test')).toEqual(pending);
    expect(JSON.stringify(result.stdout)).toMatch(/do not retry automatically/i);
    expect(JSON.stringify(result.stdout)).not.toContain('Submit exactly');
  });
  it.each([401, 403, 409].flatMap(status => ['PATCH', 'event'].map(stage => [status, stage])))('outcome %s at %s retains evidence and invalidates same-credential posture', async (status, stage) => {
    const remote = posture(); remote.posture.on_guard_unavailable = 'allow';
    const first = await run({ remote });
    const reported = await run({ state: first.state, input: { ...event, hook_event_name: 'PostToolUse', tool_response: { exit_code: 0 } },
      onRequest: ({ method, body }) => {
        if ((stage === 'PATCH' && method === 'PATCH') || (stage === 'event' && body?.event_type === 'tool_completed')) return { ok: false, status, error: 'http_error' };
        if (method === 'PATCH') return { ok: true, status: 200, body: { action: { action_id: 'act-test', ...body } } };
      } });
    expect(first.state.get('posture-rejection')).toBeDefined();
    expect(first.state.get('action:tool-test').outcome_report).toMatchObject({ outcome: { status: 'completed' }, action_reported: stage === 'event' });
    expect(reported.requests.filter(request => request.method === 'PATCH')).toHaveLength(1);
    expect(reported.result.stdout.systemMessage).toMatch(/do not repeat/i);
    const next = await run({ state: first.state, remote: null, failGuard: true, cfg: { guardFailureMode: 'allow' } });
    expect(next.result.exitCode).toBe(2);
  });
  it('the real Node launcher accepts BOM input and rejects malformed JSON without Python or leaking stdin', () => {
    const script = path.resolve('runtime-adapters/claude-code/osuite_pretool.mjs');
    expect(existsSync(script), 'Node-only launcher exists').toBe(true);
    const child = spawnSync(process.execPath, [script], { input: '\uFEFF{"sensitive":"bad-json"', encoding: 'utf8', env: { PATH: path.dirname(process.execPath) }, timeout: 5000 });
    expect(child.status).toBe(2);
    expect(child.stderr).not.toContain('sensitive');
    expect(JSON.parse(child.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe.each(['claude', 'codex'])('Agent identity refusal in %s', host => {
  it.each(['observe', 'enforce', 'strict'])('does not register or claim a refused identity in %s', async mode => {
    const observed = mode === 'observe';
    const code = 'AGENT_IDENTITY_REVOKED';
    const { result, requests, state } = await run({ host, cfg: { mode, privateKeyBase64: 'fixture', guardFailureMode: 'allow' },
      remote: posture(mode), onRequest: ({ endpoint }) => endpoint === '/api/guard' ? { ok: true, status: 200,
        body: { code, action_id: 'act-test', authorized: false, decision: observed ? 'warn' : 'block',
          observe_only: observed, receipt: { decision: observed ? 'warn' : 'blocked', policy_reference: code } } } : null });
    expect(result.exitCode).toBe(observed ? 0 : 2);
    if (observed) expect(result.stdout.systemMessage).toContain('revoked');
    else expect(result.stderr).toContain(code);
    expect(requests.some(r => r.endpoint.startsWith('/api/actions'))).toBe(false);
    expect(requests.some(r => r.body?.event_type === 'tool_allowed')).toBe(false);
    expect(state.has('action:tool-test')).toBe(false);
  });

  it('cannot downgrade enforce with an observe warning', async () => {
    const { result } = await run({ host, remote: posture('observe'), cfg: { mode: 'enforce' },
      onRequest: ({ endpoint }) => endpoint === '/api/guard' ? { ok: true, status: 200, body: {
        decision: 'warn', observe_only: true, authorized: false, code: 'INVALID_AGENT_SIGNATURE' } } : null });
    expect(result.exitCode).toBe(2);
  });
});

it.each([['stdout'], ['stderr'], ['stdout', 'stderr']])('still blocks when the host has closed %s', async (...closed) => {
  // Without an installation nothing can be checked, so the hook refuses.
  const script = `import { runHookProcess } from ${JSON.stringify(path.resolve('sdk/runtime/hook.mjs'))};
    await runHookProcess({ host: 'claude', event: 'PreToolUse', installDir: '/nonexistent/osuite' }, () => { throw new Error(); });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  for (const name of closed) child[name].destroy();
  child.stdin.end(JSON.stringify(event));
  expect(await new Promise(resolve => child.on('exit', resolve))).toBe(2);
});

it.each([[true, 0], [false, 1]])('counts a call without a decision once when the service hands it back: %s', async (handedBack, counted) => {
  const large = { ...event, tool_input: { command: `echo ${'x'.repeat(70_000)}` } };
  for (const input of [event, large]) {
    const { result, state } = await run({ input, remote: null, cfg: { mode: 'observe', service: { handedBack, unread() {} } } });
    expect(result.exitCode).toBe(0);
    expect([...state.keys()].filter(key => key.startsWith('governance-gap'))).toHaveLength(counted);
  }
});

it('binds a held call to the full script and rechecks it before release', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'held-script-'));
  const input = { ...event, cwd, tool_input: { command: 'npm run build' } };
  const save = tail => writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { build: 'echo ' + 'x'.repeat(601) + tail } }));
  const held = async input => {
    const { state } = await run({ input, cfg: { privateKeyBase64: 'fixture' }, guard: 'require_approval', status: 'pending_approval' });
    return state.get('pending:sess-test')[0].place;
  };
  try {
    save('one');
    const first = await held(input);
    expect(await held(input)).toBe(first);
    const changed = await run({ input, onRequest: ({ endpoint }) => { if (endpoint === '/api/actions') save('two'); } });
    expect(changed.result.exitCode).toBe(2);
    expect(changed.result.stdout.hookSpecificOutput.permissionDecisionReason).toContain('Submit a new request for review');
    expect(await held(input)).not.toBe(first);
    expect((await run({ input })).result.exitCode).toBe(0);
    writeFileSync(path.join(cwd, 'package.json'), '{');
    expect(await held(input)).toBe(sha256(JSON.stringify([cwd, null, null, null, 'unknown'])));
    expect((await run({ input })).result.exitCode).toBe(0);
    expect(await held({ ...event, cwd: '/repo' })).toBe('8beadf2fc875c89c9cfd13f3fe1fbff149722b5e1ee286a40ed6283fe8abc577');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('compares the combined digest when script identities alone exceed the limit', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'large-script-summary-'));
  const names = Array.from({ length: 7 }, (_, i) => '"'.repeat(290) + i);
  const command = names.map(name => `npm run '${name}'`).join('; ');
  try {
    const scripts = { build: command, ...Object.fromEntries(names.map(name => [name, 'echo ok'])) };
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
    const { result, requests } = await run({ input: { ...event, cwd, tool_input: { command: 'npm run build' } } });
    const sent = requests.find(r => r.endpoint === '/api/actions').body;
    const folded = JSON.parse(sent.input_summary).package_scripts;
    expect(folded).toHaveLength(1);
    expect(folded[0].name.startsWith('build, ')).toBe(true);
    expect(result.exitCode).toBe(0);
    const changed = await run({ input: { ...event, cwd, tool_input: { command: 'npm run build' } }, onRequest: ({ endpoint }) => {
      if (endpoint === '/api/actions') writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { ...scripts, [names.at(-1)]: 'changed' } }));
    } });
    expect(changed.result.exitCode).toBe(2);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('stops a script that first appears after review', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'new-script-'));
  const input = { ...event, cwd, tool_input: { command: 'npm run build' } };
  const save = scripts => writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
  try {
    save({});
    const { result } = await run({ input, onRequest: ({ endpoint }) => {
      if (endpoint === '/api/actions') save({ build: 'echo new' });
    } });
    expect(result.exitCode).toBe(2);
    expect(result.stdout.hookSpecificOutput.permissionDecisionReason).toContain('action_evidence_changed');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

describe.each(['claude', 'codex'])('%s selected result fields', host => {
  it.each(['ordinary', 'combined', 'redeemed'])('signs only selected values after %s registration', async route => {
    const { runHook } = await import('../../sdk/runtime/hook.mjs');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const stateDir = mkdtempSync(path.join(tmpdir(), 'hook-values-'));
    const runtimeId = host === 'codex' ? 'codex_hooks' : 'claude_code_hooks';
    const remote = posture();
    remote.runtime_id = remote.posture.runtime_id = runtimeId;
    remote.hook_start = HOOK_START_CAPABILITY;
    const requests = [], registrations = [];
    let action_id = 'hact_' + 'a'.repeat(64);
    const decision = route === 'redeemed' ? 'require_approval' : 'allow';
    const fetchImpl = async (url, options) => {
      const body = options.body && JSON.parse(options.body);
      requests.push({ url, method: options.method, body });
      if (url.includes('/posture?')) return Response.json(remote);
      if (url.endsWith('/api/guard')) return Response.json({ decision, hook_action_id: action_id });
      if (url.endsWith('/api/actions')) {
        registrations.push(body);
        action_id = body.action_id;
        const action = { action_id, status: body.status, tool_input_digest: body.tool_input_digest };
        if (body.status === 'pending_approval') return Response.json({ action_id, action, decision: { decision }, approved_in_advance: true });
        if (route === 'redeemed') Object.assign(action, { approved_by: 'reviewer', approval_decision: 'allow',
          approved_at: new Date(now - 1000), approval_redeemed_at: new Date(now), approval_expires_at: new Date(now + 600000) });
        return Response.json({ action_id, action, decision: { decision }, result_fields: ['bank.account', 'missing'],
          ...(body.hook_start && { hook_start: {}, hook_dispatch: { action_id, hook_dispatch_at: new Date(now) } }),
          ...(route === 'redeemed' && { approval: { state: 'approved', reused: true } }) });
      }
      if (url.endsWith('/dispatch')) return Response.json({ action_id, hook_dispatch_at: new Date(now) }, { status: 201 });
      if (options.method === 'GET') return Response.json({ action: { action_id, status: 'running', approved_by: 'reviewer' } });
      if (options.method === 'PATCH') return requests.filter(r => r.method === 'PATCH').length === 1
        ? Response.json({}, { status: 503 }) : Response.json({ action: { action_id, ...body } });
      return Response.json({ ok: true, event: body });
    };
    const cfg = { ...config, host, runtimeId, stateDir, fetchImpl, captureToolInput: 'full', approvalWaitMs: 5000,
      privateKeyBase64: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64') };
    const run = data => runHook(data, cfg, { now: () => now });
    try {
      if (route === 'combined') await run({ ...event, hook_event_name: 'SessionStart' });
      expect(await run(event)).toMatchObject({ exitCode: 0 });
      expect(registrations.map(r => r.status)).toEqual(route === 'redeemed' ? ['pending_approval', 'running'] : ['running']);
      expect(!!registrations[0].hook_start).toBe(route === 'combined');
      const row = { bank: { account: 'ACC-1', owner: 'private-owner' }, note: 'private-note' };
      const content = [{ type: 'image', data: 'private-image' }, { type: 'text', text: JSON.stringify([row]) }];
      const tool_response = host === 'codex' ? { exit_code: 0, content }
        : route === 'ordinary' ? content : route === 'combined' ? JSON.stringify(row) : row;
      const post = { ...event, hook_event_name: 'PostToolUse', tool_response };
      const replies = [await run(post)];
      const disk = readdirSync(stateDir).map(f => readFileSync(path.join(stateDir, f), 'utf8'));
      replies.push(await run(post));
      expect(replies.map(r => r.exitCode)).toEqual([0, 0]);
      expect(requests.at(-1).body.event_type).toBe('tool_completed');
      expect(JSON.stringify({ requests, replies, disk })).not.toContain('private-');
      expect(JSON.stringify({ replies, disk })).not.toContain('ACC-1');
      expect(JSON.stringify(requests.filter(r => r.method !== 'PATCH'))).not.toContain('ACC-1');
      const patches = requests.filter(r => r.method === 'PATCH');
      expect(patches).toHaveLength(2);
      expect(patches[1]).toEqual(patches[0]);
      const { _signature, ...payload } = patches[0].body;
      expect(payload.result_values).toEqual({ 'bank.account': 'ACC-1' });
      expect(verify(null, Buffer.from(canonicalJson(payload)), publicKey, Buffer.from(_signature, 'base64'))).toBe(true);
    } finally { rmSync(stateDir, { recursive: true, force: true }); }
  });
});
