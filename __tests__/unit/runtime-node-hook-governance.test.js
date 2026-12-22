import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { loadRuntimeConfig } from '../../sdk/runtime/config.mjs';
import { runHook } from '../../sdk/runtime/hook.mjs';
import { POSTURE_SCHEMA } from '../../sdk/runtime/posture.mjs';
import { sha256, toolInputDigest } from '../../sdk/runtime/protocol.mjs';

const config = { host: 'codex', runtimeId: 'codex_hooks', agentId: 'test-agent', apiKey: 'test-key',
  mode: 'enforce', guardFailureMode: 'block', approvalWaitMs: 0 };
const session = 'test-session';
const operation = `hact_${'a'.repeat(64)}`;
const matches = ['other', 'builtin:governance_config_change'];
const ok = body => ({ ok: true, status: 200, body });

async function invoke(input, { state = new Map(), mode = 'enforce', failure = 'allow', guard = { decision: 'allow' },
  signed = false, held, env = {} } = {}) {
  const now = Date.now();
  const requests = [];
  const store = {
    read: key => state.get(key) ?? null,
    write: (key, value) => state.set(key, value),
    remove: key => state.delete(key),
    update(key, update) { const next = update(this.read(key)); this.write(key, next); return next; },
  };
  const api = { async request(method, path, body) {
    requests.push({ method, path, body });
    if (path.includes('/posture?')) return ok({
      schema_version: POSTURE_SCHEMA, runtime_id: config.runtimeId, org_id: 'org', credential_id: 'key',
      credential_fingerprint: sha256(config.apiKey), targeting: { agent_id: config.agentId, provider: null },
      revision: sha256(mode + failure), issued_at: new Date(now).toISOString(), valid_until: new Date(now + 60000).toISOString(),
      posture: { runtime_id: config.runtimeId, mode, on_guard_unavailable: failure,
        require_signature: false, require_assumption_capture: false, approval_timeout_seconds: 60 },
    });
    if (path === '/api/runtime-sessions') return ok({ runtime_session: { runtime_session_id: session } });
    if (path === '/api/guard') return ok(guard);
    if (path === '/api/actions') {
      const action_id = body.action_id || 'test-action';
      return ok({ action_id, action: { action_id, status: body.status, tool_input_digest: body.tool_input_digest },
        decision: { decision: guard.decision } });
    }
    if (path === '/api/actions/held') return held;
    return ok({ ok: true });
  } };
  const result = await runHook({ session_id: session, tool_use_id: 'tool', ...input }, {
    ...loadRuntimeConfig({ host: config.host, env }), ...config, mode, privateKeyBase64: signed ? 'fixture' : undefined,
  }, { store, api, now: () => now });
  return { result, state, requests, bodyAt: path => requests.find(r => r.path === path)?.body };
}

describe('Node hook governance evidence', () => {
  it('reports the effective adapter metadata and refreshes the session when only the failure mode changes', async () => {
    const input = { tool_name: 'Read', tool_input: { path: 'settings.json' } };
    const state = new Map();
    for (const failure of ['allow', 'block']) {
      const { bodyAt } = await invoke(input, { state, failure });
      const metadata = { runtime_adapter_id: config.runtimeId, adapter_version: '1.0.0', guard_failure_mode: failure };
      expect(bodyAt('/api/runtime-sessions').metadata).toMatchObject(metadata);
      expect(bodyAt('/api/guard')).toMatchObject({ ...metadata, cwd: process.cwd(), home_dir: homedir() });
    }
  });

  describe.each([
    ['default', {}],
    ['full', { OSUITE_CAPTURE_TOOL_INPUT: 'full' }],
  ])('%s input capture', (mode, env) => {
    async function checkInput(tool_name, tool_input, forwarded) {
      const { bodyAt, requests } = await invoke({ tool_name, tool_input, cwd: '/workspace' }, { env });
      for (const path of ['/api/guard', '/api/actions']) {
        const body = bodyAt(path);
        expect(body.tool_input).toEqual(forwarded);
        expect(body.cwd).toBe('/workspace');
        expect(body.tool_input_digest).toBe(toolInputDigest(tool_name, tool_input));
        const summary = JSON.parse(body.input_summary).tool_input_summary;
        if (mode === 'full') expect(summary).toEqual(tool_input);
        else expect(summary).toBeDefined();
      }
      if (mode === 'default') expect(JSON.stringify(requests)).not.toContain('PRIVATE-');
      return bodyAt('/api/guard');
    }

    it('forwards only allowed fields and retains false flags', async () => {
      const allowed = { command: 'pwd', path: 'a', file_path: 'b', notebook_path: 'c', glob: '*.js', pattern: 'word',
        run_in_background: false, dangerouslyDisableSandbox: false, working_directory: 'd', workdir: 'e', cwd: 'f' };
      await checkInput('MultiEdit', { ...allowed, content: 'PRIVATE-body', old_string: 'PRIVATE-old', new_string: 'PRIVATE-new',
        edits: [{ new_string: 'PRIVATE-edit' }], patch: 'PRIVATE-patch', extra: 'unrelated' }, allowed);
    });

    it('excludes file contents from forwarded Write input', async () => {
      const body = await checkInput('Write', { file_path: 'a', content: 'PRIVATE-body' }, { file_path: 'a' });
      if (mode === 'default') expect(JSON.parse(body.input_summary).tool_input_summary).toEqual({
        file_path: 'a', content: { length: 12, sha256: sha256('PRIVATE-body') },
      });
    });

    it('excludes nested bodies and string edits from forwarded input', async () => {
      await checkInput('Edit', { path: 'a', pattern: { content: 'PRIVATE-text' }, edits: 'PRIVATE-edit' }, { path: 'a' });
    });

    it('preserves the original generic tool goal in full mode', async () => {
      const body = await checkInput('custom_tool', { edits: 'PRIVATE-edit' }, {});
      if (mode === 'full') expect(body.declared_goal).toBe('custom_tool: {"edits":"PRIVATE-edit"}');
    });

    it.each(['raw', 'input', 'patch', 'diff', 'command'])('forwards only apply_patch targets from %s', async key => {
      const lines = ['*** Add File: a', '*** Update File: b', '*** Move to: c', '*** Delete File: d'];
      const patch = ['*** Begin Patch', lines[0], '+PRIVATE-text', lines[1], lines[2], '@@', '-PRIVATE-old',
        '+*** Add File: PRIVATE-fake', lines[3], '*** End Patch'].join('\r\n');
      const tool_input = key === 'raw' ? patch : { [key]: patch, path: 'unrelated' };
      await checkInput('apply_patch', tool_input, { patch: lines.join('\n') });
    });
  });

  it.each(['require_approval', 'block'])('enforces a governance config %s in signed observe mode', async decision => {
    const { result, bodyAt, requests, state } = await invoke({ tool_name: 'Write', tool_input: { path: 'settings.json' } },
      { signed: true, mode: 'observe', guard: { decision, matched_policies: matches, hook_action_id: operation } });
    expect(bodyAt('/api/guard').hook_observation).toBeDefined();
    const action = bodyAt('/api/actions');
    expect(action).not.toHaveProperty('hook_observation');
    expect(action).toMatchObject({ action_id: operation, status: decision === 'block' ? 'cancelled' : 'pending_approval' });
    expect(result.exitCode).toBe(2);
    expect(requests.some(r => r.path.endsWith('/dispatch'))).toBe(false);
    if (decision === 'require_approval') expect(state.get(`pending:${session}`)).toMatchObject([{ action_id: operation }]);
  });

  it('does not pass through an observe-only identity warning on a mandatory review', async () => {
    const code = 'AGENT_IDENTITY_REVOKED';
    const { result } = await invoke({ tool_name: 'Edit', tool_input: {} }, { mode: 'observe', guard: {
      decision: 'warn', code, action_id: 'refused', observe_only: true, authorized: false, matched_policies: matches,
      receipt: { policy_reference: code, decision: 'warn' },
    } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(code);
  });

  it.each([[{}, 2], [{ observe_only: true, authorized: false }, 0]])('names a revoked identity on a command over the short limit', async (observed, exitCode) => {
    const code = 'AGENT_IDENTITY_REVOKED';
    const { result, requests } = await invoke({ tool_name: 'Bash', tool_input: { command: `echo ${'x'.repeat(2100)}` } }, { mode: 'observe', guard: {
      decision: exitCode ? 'block' : 'warn', code, action_id: 'refused', ...observed, receipt: { policy_reference: code, decision: 'warn' },
    } });
    const message = `${result.stderr} ${result.stdout?.systemMessage ?? ''}`;
    expect(result.exitCode).toBe(exitCode);
    expect(message).toMatch(exitCode ? /AGENT_IDENTITY_REVOKED/ : /identity was revoked/);
    expect(message).not.toContain('long_command_unsupported');
    expect(requests.some(r => r.path === '/api/actions')).toBe(false);
  });

  it('marks the end of a turn on Stop', async () => {
    const { requests } = await invoke({ hook_event_name: 'Stop' });
    expect(requests.filter(r => r.body?.event_type === 'turn_stopped')).toEqual([{
      method: 'POST', path: `/api/runtime-sessions/${session}/events`,
      body: expect.objectContaining({ runtime_session_id: session }),
    }]);
  });

  it.each([200, 403])('omits turn_stopped when Stop blocks or access changes (HTTP %i)', async status => {
    const state = new Map([[`pending:${session}`, [{ action_id: 'held' }]]]);
    const held = status === 403 ? { ok: false, status } : ok({ action_id: 'held', status: 'denied' });
    const { result, requests } = await invoke({ hook_event_name: 'Stop' }, { state, held });
    if (status === 200) expect(result.stdout.decision).toBe('block');
    else expect(result.stdout.systemMessage).toContain('access changed');
    expect(requests.some(r => r.body?.event_type === 'turn_stopped')).toBe(false);
  });
});

// Mandatory reviews remove the observation from registration. Both requests
// must still filter tool_input, independently of the chosen audit mode.
function signedReview(env = {}) {
  return input => invoke(input, { mode: 'observe', signed: true, env,
    guard: { decision: 'require_approval', matched_policies: matches, hook_action_id: operation } });
}

describe('Signed observe-mode input filtering on mandatory reviews', () => {
  it('forwards only allowed inputs, retaining false flags and the digest of the original edits even with full capture configured', async () => {
    const invoke = signedReview({ OSUITE_CAPTURE_TOOL_INPUT: 'full' });
    const allowed = { command: 'pwd', path: 'a', file_path: 'b', notebook_path: 'c', glob: '*.js', pattern: 'word',
      run_in_background: false, dangerouslyDisableSandbox: false, working_directory: 'd', workdir: 'e', cwd: 'f' };
    const tool_input = { ...allowed, content: 'PRIVATE-body', old_string: 'PRIVATE-old', new_string: 'PRIVATE-new',
      edits: [{ new_string: 'PRIVATE-edit' }], patch: 'PRIVATE-patch', extra: 'unrelated' };
    const { bodyAt, requests } = await invoke({ tool_name: 'MultiEdit', tool_input, cwd: '/workspace' });
    for (const path of ['/api/guard', '/api/actions']) {
      expect(bodyAt(path).tool_input).toEqual(allowed);
      expect(bodyAt(path).cwd).toBe('/workspace');
      expect(bodyAt(path).tool_input_digest).toBe(toolInputDigest('MultiEdit', tool_input));
      expect(JSON.parse(bodyAt(path).input_summary).tool_input_summary).toEqual(tool_input);
    }
    expect(requests.some(r => r.path.endsWith('/dispatch'))).toBe(false);
  });

  it('keeps nested bodies and string edits out of the request', async () => {
    const invoke = signedReview();
    const { bodyAt, requests } = await invoke({ tool_name: 'Edit',
      tool_input: { path: 'a', pattern: { content: 'PRIVATE-text' }, edits: 'PRIVATE-edit' } });
    expect(bodyAt('/api/guard').hook_observation).toBeDefined();
    expect(bodyAt('/api/actions')).not.toHaveProperty('hook_observation');
    expect(bodyAt('/api/guard').tool_input).toEqual({ path: 'a' });
    expect(JSON.stringify(requests)).not.toContain('PRIVATE-');
  });

  it.each(['raw', 'input', 'patch', 'diff', 'command'])('forwards only apply_patch targets from %s', async key => {
    const lines = ['*** Add File: a', '*** Update File: b', '*** Move to: c', '*** Delete File: d'];
    const patch = ['*** Begin Patch', lines[0], '+PRIVATE-text', lines[1], lines[2], '@@', '-PRIVATE-old',
      '+*** Add File: PRIVATE-fake', lines[3], '*** End Patch'].join('\r\n');
    const tool_input = key === 'raw' ? patch : { [key]: patch, path: 'unrelated' };
    const invoke = signedReview();
    const { bodyAt, requests } = await invoke({ tool_name: 'apply_patch', tool_input });
    expect(bodyAt('/api/guard').tool_input).toEqual({ patch: lines.join('\n') });
    expect(bodyAt('/api/actions').tool_input).toEqual({ patch: lines.join('\n') });
    expect(JSON.stringify(requests)).not.toContain('PRIVATE-');
  });
});
