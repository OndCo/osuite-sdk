// Connects Claude Code and Codex to a stand-in for Studio, then runs the installed hook in the
// shells that these agents use. On Windows those are Git Bash and PowerShell.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { POSTURE_SCHEMA } from '../sdk/runtime/posture.mjs';
import { hookActionId, sha256 } from '../sdk/runtime/protocol.mjs';

const cli = fileURLToPath(new URL('../sdk/cli.js', import.meta.url));
const windows = process.platform === 'win32';
const org = 'org_sample', apiKey = 'synthetic-key';
const shells = windows
  ? [['Git Bash', 'C:\\Program Files\\Git\\bin\\bash.exe', command => ['-c', command]],
    ['PowerShell', 'powershell.exe', command => ['-NoProfile', '-Command', command + '; exit $LASTEXITCODE']]]
  : [['Bash', '/bin/bash', command => ['-c', command]]];
let server, base, decision, temporary;
const devices = new Map(), events = [];

function studio(method, url, body) {
  const route = url.pathname, now = () => new Date().toISOString();
  if (method === 'GET' && route.includes('first-decision')) {
    return [200, { connected: true, workspace: { id: org, name: 'Sample' }, connection_id: 'dev_1' }];
  }
  if (body.operation === 'configured') return [200, { configured: true }];
  if (route.endsWith('/device-connect/start')) {
    const add = ({ runtime, agent_id }) => {
      const device = { runtime, agent_id, device_code: `device_${devices.size}`, poll_token: 'poll' };
      devices.set(device.device_code, device);
      return device;
    };
    return [201, { ...add(body), protocol_version: 2, connection_id: 'dev_1', user_code: 'OS-SAMPLE', interval: 1, expires_in: 600,
      verification_uri_complete: `${base}/connect?source=login#code=OS-SAMPLE`, runtime_requests: (body.runtime_requests || []).map(add), sample: false }];
  }
  if (route.endsWith('/device-connect/poll')) {
    const { runtime, agent_id } = devices.get(body.device_code);
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    return [200, { status: 'approved', credential: { runtime, protocol_version: 2, org_id: org, key_id: 'key_1', ack_token: 'ack', env: {
      OSUITE_BASE_URL: base, OSUITE_API_KEY: apiKey, OSUITE_AGENT_ID: agent_id,
      OSUITE_RUNTIME_ADAPTER_ID: runtime === 'codex' ? 'codex_hooks' : 'claude_code_hooks',
      OSUITE_PRIVATE_KEY_BASE64: Buffer.from(key).toString('base64') } } }];
  }
  if (route.endsWith('/device-connect/ack')) return [200, { status: 'finalized', key_id: body.key_id, active: true }];
  if (route.endsWith('/posture')) {
    const runtime_id = route.split('/').at(-2);
    return [200, { schema_version: POSTURE_SCHEMA, runtime_id, org_id: org, credential_id: 'key_1', credential_fingerprint: sha256(apiKey),
      targeting: { agent_id: url.searchParams.get('agent_id'), provider: null }, revision: sha256('enforce'), issued_at: now(),
      valid_until: new Date(Date.now() + 60_000).toISOString(),
      posture: { runtime_id, mode: 'enforce', on_guard_unavailable: 'block', require_signature: false, require_assumption_capture: false, approval_timeout_seconds: 60 } }];
  }
  // The CLI builds the hook from its own files. Studio only adds settings, and there are none here.
  if (route.endsWith('/bootstrap')) return [200, { runtime: { id: route.split('/').at(-2) }, files: {} }];
  if (route === '/api/runtime-sessions') return [200, { runtime_session: { runtime_session_id: body.runtime_session_id } }];
  if (route.endsWith('/events')) {
    if (method === 'GET') return [200, { items: events }];
    const { runtime_session_id, event_type, tool_use_id, action_id, payload } = body;
    events.push({ runtime_session_id, event_type, tool_use_id, action_id, payload });
    return [200, { ok: true, event: events.at(-1) }];
  }
  if (route === '/api/guard') {
    return [200, { decision, ...(decision === 'block' ? { reason: 'Sample rule' } : {}), ...(body.hook_dispatch ? { hook_action_id: hookActionId(org, body) } : {}) }];
  }
  if (route === '/api/actions') {
    const action_id = body.action_id || 'act_sample';
    return [201, { action_id, action: { action_id, status: body.status, tool_input_digest: body.tool_input_digest }, decision: { decision } }];
  }
  if (route.endsWith('/dispatch')) return [201, { action_id: body.hook_action_id, hook_dispatch_at: now() }];
  if (route.startsWith('/api/actions/')) {
    return [200, { action: { action_id: route.split('/').at(-1), status: body.status, timestamp_end: body.timestamp_end } }];
  }
  return [404, {}];
}

function run(file, args, { cwd, input = '' }) {
  const home = path.join(temporary, 'home');
  return new Promise(resolve => {
    const child = spawn(file, args, { cwd, env: { ...process.env, CI: '1', NO_COLOR: '1', HOME: home, USERPROFILE: home,
      APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'Local') } });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', error => { output += error.message; });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
    child.stdin.end(input);
  });
}

before(async () => {
  temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'osuite-connect-')));
  for (const folder of ['home/AppData', 'home/Local']) fs.mkdirSync(path.join(temporary, folder), { recursive: true });
  server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const [status, value] = studio(request.method, new URL(request.url, base), text ? JSON.parse(text) : {});
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections?.();
  server.close();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

for (const [host, folder, settings] of [['claude', 'plain', '.claude/settings.json'], ['claude', 'my project (1)', '.claude/settings.json'],
  ['codex', 'my project', '.codex/hooks.json']]) {
  test(`connects ${host} in "${folder}" and runs its hook`, { timeout: 240_000 }, async () => {
    const cwd = path.join(temporary, host + folder.length, folder);
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd });
    decision = 'allow';
    const connected = await run(process.execPath, [cli, 'connect', host, '--base-url', base, '--agent-id', 'desk'], { cwd });
    assert.equal(connected.code, 0, connected.output);
    assert.match(connected.output, /First decision recorded/);
    const checked = await run(process.execPath, [cli, 'doctor'], { cwd });
    assert.match(checked.output, /OK\s+Hook test/, checked.output);

    const hook = JSON.parse(fs.readFileSync(path.join(cwd, settings), 'utf8')).hooks.PreToolUse[0].hooks[0];
    const command = (windows && hook.commandWindows) || hook.command;
    for (const [name, file, args] of shells) for (const verdict of ['allow', 'block']) {
      decision = verdict;
      const { code, output } = await run(file, args(command), { cwd, input: JSON.stringify({ session_id: `s-${verdict}`, turn_id: 't', cwd,
        hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, tool_use_id: `${name.replace(' ', '')}-${verdict}` }) });
      assert.deepEqual([code, output.includes('"deny"')], verdict === 'block' ? [2, true] : [0, false], `${name}, ${verdict}: ${output}`);
    }
  });
}
