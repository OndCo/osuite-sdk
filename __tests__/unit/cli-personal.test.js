import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mockStudio } from '../fixtures/cli-studio.mjs';
import { terminal } from '../fixtures/cli-personal.mjs';
import { subprocessTestOptions } from '../fixtures/subprocess-timeout.mjs';
import { accountCommand } from '../../sdk/cli/personalAuth.mjs';
import * as keychain from '../../sdk/cli/keychain.mjs';

// Check the module boundary in-process and the actual platform runner in CLI children.
vi.mock('../../sdk/cli/keychain.mjs');
vi.setConfig({ testTimeout: subprocessTestOptions(3).timeout });
const { version } = JSON.parse(fs.readFileSync('sdk/package.json', 'utf8'));

let home, project, studio, shell;
beforeEach(async () => {
  vi.clearAllMocks();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'osuite-personal-'));
  project = path.join(home, 'project');
  fs.mkdirSync(project);
  studio = await mockStudio();
  shell = terminal(home, project);
});
afterEach(async () => {
  await studio.close();
  fs.rmSync(home, { recursive: true, force: true });
});
const run = (cmd, options) => shell.run(cmd.split(' '), options);
const projectEnv = () => ({ OSUITE_API_KEY: studio.key, OSUITE_BASE_URL: studio.url, OSUITE_AGENT_ID: 'mock-agent' });
async function login(url = studio.url) {
  const result = await run('auth login --no-browser --debug --base-url ' + url);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain(url + '/cli/login#code=OS-K7QP2M');
  expect(result.stderr).toContain('Waiting for approval');
  expect(result.stderr).not.toContain('?code=');
  expect(shell.size()).toBe(1);
}
async function select() {
  await login();
  const result = await run('workspace use org_mock');
  expect(result.code, result.stderr).toBe(0);
}

it('sends the installed SDK package version in the personal sign-in start request', async () => {
  const sdk = path.join(home, 'sdk');
  fs.cpSync('sdk', sdk, { recursive: true });
  const manifest = path.join(sdk, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  pkg.version += '-test';
  fs.writeFileSync(manifest, JSON.stringify(pkg));
  studio.disabled = true; // Capture the request without starting the polling loop.
  await terminal(home, project, path.join(sdk, 'cli.js')).run(['auth', 'login', '--no-browser', '--base-url', studio.url]);
  expect(studio.requests).toMatchObject([{
    method: 'POST', path: '/api/cli/auth/start', body: { client: 'osuite-cli', client_version: pkg.version },
  }]);
});

it('uses the device handoff and stores only account-scoped metadata outside the project', async () => {
  studio.polls = ['pending', 'slow'];
  await login();
  expect(studio.requests.map(r => r.path.split('/').at(-1))).toEqual(['start', 'poll', 'poll', 'poll']);
  expect((await run('decisions list')).code).toBe(2);
  expect(JSON.parse((await run('workspace list --json')).stdout).items).toEqual(studio.workspaces);
  expect((await run('workspace use org_missing')).code).toBe(4);
  expect((await run('workspace use org_mock')).code).toBe(0);
  expect((await run('workspace show --workspace=org_other')).stdout).toContain('Other');
  expect(JSON.parse((await run('auth status --json')).stdout)).toMatchObject({ user: studio.user, workspace: { id: 'org_mock' } });
  expect(studio.requests.filter(r => r.path.endsWith('/me')).every(r => r.personal && !r.project && !r.org)).toBe(true);
  expect(fs.readdirSync(project)).toEqual([]);
  const metadata = fs.readdirSync(home, { recursive: true }).find(p => p.endsWith('personal.json'));
  expect(fs.readFileSync(path.join(home, metadata), 'utf8')).not.toMatch(/osuite_cli_|person@|access|refresh_token/);
  expect((await run('auth logout')).code).toBe(0);
  expect(shell.size()).toBe(0);
  studio.user.id = 'usr_another';
  await login();
  expect((await run('workspace show')).code).toBe(2);
  studio.user.id = 'usr_1';
  await login();
  expect((await run('workspace show')).stdout).toContain('org_mock');
  const other = await mockStudio();
  try {
    await login(other.url);
    expect((await run('workspace show')).code).toBe(2);
  } finally { await other.close(); }
});

const unavailable = {
  code: 'CLI_PERSONAL_AUTH_UNAVAILABLE', message: 'Personal CLI access is not available on this Studio yet.',
  hint: 'Project access still works with osuite login.', next: ['osuite help identities'],
};
const start = () => accountCommand({
  entry: { path: 'auth login' }, args: { _: [] }, opts: { 'base-url': studio.url },
}, {}, { version });

function expectStoreUntouched() {
  for (const fn of [keychain.checkStore, keychain.save, keychain.erase, keychain.load]) expect(fn).not.toHaveBeenCalled();
  expect(shell.helpers).toBe(0);
}

async function expectStartFailure(error, code = 1) {
  const cmd = 'auth login --no-browser --base-url ' + studio.url;
  await expect(start()).rejects.toThrow(error.code === 'NETWORK' ? 'fetch failed' : error.message);
  expect(await run(cmd)).toEqual({
    code, stdout: '', stderr: [error.message, error.hint, 'Next  ' + error.next.join(' · '), ''].join('\n'),
  });
  const result = await run(cmd + ' --json');
  if (error.code === 'CLI_PERSONAL_AUTH_DISABLED') {
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'needs_human', reason: error.code, url: studio.url + '/settings' });
  } else {
    expect([result.code, result.stdout]).toEqual([code, '']);
    expect(JSON.parse(result.stderr).error).toEqual({ ...error, retryable: error.code === 'NETWORK',
      ...(error.code === 'NETWORK' && { retry_after_seconds: 2 }) });
  }
  expectStoreUntouched();
}

it.each([
  [404, '<html>Missing route</html>'], [404, { code: 'CLI_SESSION_REVOKED' }], [404, { code: 'AGENT_IDENTITY_REVOKED' }],
  [401, { error: 'Unauthorized' }], [403, { error: 'Forbidden' }], [403, { code: 'FORBIDDEN' }],
  [401, { code: 'CLI_UNKNOWN' }], [405, { code: 'ACCESS_DENIED' }],
  [200, '<html>Sign in</html>'], [201, 'not JSON'],
])('reports unavailable personal access for start HTTP %i with %j', async (status, body) => {
  studio.startResponse = res => typeof body === 'string'
    ? res.writeHead(status, { 'content-type': 'text/html' }).end(body)
    : res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  await expectStartFailure(unavailable);
  expect(studio.requests.map(r => r.path)).toEqual(Array(3).fill('/api/cli/auth/start'));
});

it('does not discard retry guidance when a gateway returns plain text', async () => {
  studio.startResponse = res => res.writeHead(502, { 'retry-after': '9' }).end('Bad gateway');
  const failure = await run('auth login --base-url ' + studio.url + ' --json');
  expect(failure.code).toBe(1);
  expect(JSON.parse(failure.stderr).error).toMatchObject({ retryable: true, retry_after_seconds: 9 });
  expectStoreUntouched();
});

it('preserves disabled access, recognised CLI refusals and connection failures before probing storage', async () => {
  studio.disabled = true;
  await expectStartFailure({
    code: 'CLI_PERSONAL_AUTH_DISABLED', message: 'Studio returned CLI_PERSONAL_AUTH_DISABLED.',
    hint: 'Personal CLI access is disabled on this Studio.', next: ['osuite help identities'],
  });
  studio.disabled = false;
  studio.startResponse = res => res.writeHead(401).end(JSON.stringify({ code: 'CLI_SESSION_REVOKED' }));
  await expectStartFailure({
    code: 'CLI_SESSION_REVOKED', message: 'Studio revoked this personal session.',
    hint: 'Stop and contact your administrator. Never retry under another identity.', next: ['osuite help identities'],
  }, 3);
  studio.startResponse = res => res.writeHead(403).end(JSON.stringify({ code: 'ACCESS_DENIED' }));
  await expectStartFailure({
    code: 'ACCESS_DENIED', message: 'Studio returned ACCESS_DENIED.',
    hint: 'Start a new personal sign-in.', next: ['osuite auth login'],
  }, 4);
  await studio.close();
  await expectStartFailure({
    code: 'NETWORK', message: 'Could not reach Studio. Check the address and network connection.',
    hint: 'Wait before repeating the read. Check the outcome before repeating a write.', next: ['osuite doctor'],
  });
});

it('does not mistake a timed-out start body for a non-JSON response', async () => {
  studio.startResponse = res => res.writeHead(201).flushHeaders();
  const signal = AbortSignal.timeout(200);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(signal);
  try { await expect(start()).rejects.toMatchObject({ name: 'TimeoutError' }); }
  finally { timeout.mockRestore(); }
  expectStoreUntouched();
});

it('validates the whole handoff before checking storage or showing a code', async () => {
  for (const changes of [
    { verification_uri_complete: 'https://untrusted.example.test/cli/login#code=OS-K7QP2M' },
    { verification_uri: 'wrong' }, { device_code: 'invalid' }, { user_code: ['OS-K7QP2M'] },
    { expires_in: 601 }, { interval: 0 }, { interval: undefined },
  ]) {
    studio.startResponse = (res, data) => res.writeHead(201).end(JSON.stringify({ ...data, ...changes }));
    await expectStartFailure({
      code: 'ERROR', message: 'interval' in changes ? 'Invalid polling interval.' : 'Invalid Studio sign-in link.',
      hint: 'Check the project configuration.', next: ['osuite doctor'],
    });
  }
});

it('keeps signed-out personal commands away from the store and Studio', async () => {
  for (const cmd of ['auth logout', 'auth status', 'workspace list', 'workspace show', 'workspace use org_mock',
    'keys list', 'agents identities list', 'policies export-preapprovals list', 'approvals deny act_1', '-w org_mock decisions list']) {
    const result = await run(cmd + ' --json');
    expect(result.code, cmd).toBe(3);
    expect(JSON.parse(result.stderr).error.code).toBe(cmd.startsWith('approvals deny') ? 'NOT_CONNECTED' : 'NOT_SIGNED_IN');
  }
  expect(studio.requests).toHaveLength(0);
  expect(shell.helpers).toBe(0);
  expect(fs.readdirSync(home)).toEqual(['project']);
});

it('denies directly for a signed-in person, also as JSON', async () => {
  await select();
  const count = studio.requests.length;
  const result = await run('approvals deny act_1 --reason duplicate --json');
  expect(result.code, result.stderr).toBe(0);
  expect(studio.requests.slice(count)).toMatchObject([{ path: '/api/approvals/act_1', method: 'POST', body: { decision: 'deny' } }]);
});

it('leaves an interrupted refresh untouched and unusable until a new login succeeds', async () => {
  await login();
  const file = path.join(home, fs.readdirSync(home, { recursive: true }).find(p => p.endsWith('personal.json')));
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...state, refreshing: true }));
  const count = shell.helpers;
  const requests = studio.requests.length;
  for (const cmd of ['auth status', 'auth logout', 'workspace list', 'decisions list']) {
    const result = await run(cmd + ' --json', { env: projectEnv() });
    expect(result.code).toBe(3);
    expect(JSON.parse(result.stderr).error.code).toBe('REFRESH_UNCERTAIN');
  }
  expect(shell.helpers).toBe(count);
  expect(studio.requests).toHaveLength(requests);
  await login();
  expect((await run('auth status')).code).toBe(0);
});

it('checks the store before asking a person and reports a save that fails after approval', async () => {
  shell.locked = true;
  const early = await run('auth login --base-url ' + studio.url + ' --json');
  expect([early.code, early.stdout]).toEqual([3, '']);
  expect(JSON.parse(early.stderr).error).toMatchObject({ code: 'SECURE_STORE_UNAVAILABLE', hint: expect.stringContaining('project credentials') });
  expect(early.stderr).not.toContain('OS-K7QP2M');
  studio.requests.length = 0;
  shell.locked = false;
  const start = await run('auth login --base-url ' + studio.url + ' --json');
  expect(start.code).toBe(5);
  shell.locked = true;
  const result = await run(JSON.parse(start.stdout).resume.slice(7));
  expect(result.code).toBe(3);
  expect(result.stdout).toBe('');
  expect(JSON.parse(result.stderr).error).toMatchObject({ code: 'SECURE_STORE_UNAVAILABLE', retryable: false });
  expect(studio.requests.map(r => r.path)).toEqual(['/api/cli/auth/start', '/api/cli/auth/poll', '/api/cli/auth/logout']);
  expect(shell.size()).toBe(0);
});

it('fails closed on invalid origins and rejected device codes', async () => {
  const cmd = 'auth login --no-browser --base-url ' + studio.url;
  for (const url of ['http://example.invalid', studio.url + '/extra', 'https://user:pass@example.invalid']) {
    expect((await run('auth login --base-url ' + url)).code).toBe(2);
  }
  expect(studio.requests).toHaveLength(0);
  expect(shell.helpers).toBe(0);
  studio.polls = ['deny', 'expired'];
  expect((await run(cmd)).stderr).toContain('ACCESS_DENIED');
  expect((await run(cmd)).stderr).toContain('sign-in code expired');
  expect(shell.size()).toBe(0);
});

it('pins personal reads before loading project env, supports streams, and never downgrades after errors', async () => {
  await select();
  const other = await mockStudio();
  try {
    fs.writeFileSync(path.join(project, '.env'), 'OSUITE_BASE_URL=' + other.url + '\nOSUITE_API_KEY=' + other.key + '\n', { mode: 0o600 });
    const start = studio.requests.length;
    for (const cmd of ['decisions list', 'decisions show act_1', 'decisions trace act_1', 'approvals show act_1', 'approvals list',
      'policies list', 'agents list', 'agents identities list', 'runtimes posture get codex', 'receipts get act_1',
      'logs export', 'api actions -X HEAD', 'api actions -f limit=1']) {
      const r = await run('-w org_other ' + cmd + ' --json');
      expect(r.code, cmd + ' ' + r.stderr).toBe(0);
    }
    expect(studio.requests.slice(start).every(r => r.personal && !r.project && r.org === 'org_other')).toBe(true);
    expect(JSON.parse((await run('keys list --json')).stdout).items).toEqual([{ id: 'k1', role: 'member' }]);
    expect((await run('logs tail --json', { stopAfter: 1 })).code).toBe(130);
    expect((await run('api actions -X POST')).code).toBe(2);
    expect((await run('api actions --base-url ' + other.url)).code).toBe(2);
    expect((await run('approvals deny act_1')).code).toBe(2);
    expect((await run('approvals deny act_1 -w org_mock')).code).toBe(0);
    expect((await run('decisions list -w org_missing')).code).toBe(4);
    studio.forbid = true;
    expect((await run('decisions list')).code).toBe(4);
    studio.forbid = false;
    studio.redirect = other.url + '/api/actions';
    expect((await run('decisions list')).code).toBe(1);
    shell.locked = true;
    expect((await run('decisions list')).code).toBe(3);
    expect(other.requests).toHaveLength(0);
  } finally { await other.close(); }
});

it('scopes explanations and amount previews to the personal workspace, including the older Studio fallback', async () => {
  await select();
  const options = { env: projectEnv() };
  const explain = 'decisions explain act_1 --json';
  const preview = 'policies preview-amount --tool pay --amount 1250 --currency USD --signed --json';
  const start = studio.requests.length;
  for (const workspace of ['org_mock', 'org_other']) {
    const flag = workspace === 'org_mock' ? '' : ' --workspace ' + workspace;
    const status = await run(explain + flag, options);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ source: 'server', approval: { received: 1, required: 2 } });
    const amount = await run(preview + flag, options);
    expect(amount.code, amount.stderr).toBe(0);
    expect(JSON.parse(amount.stdout)).toMatchObject({ amount_source: 'signed', outcome: 'allow' });
    expect(studio.requests.slice(-2)).toMatchObject([
      { method: 'GET', path: '/api/actions/act_1/approval-status', org: workspace },
      { method: 'POST', path: '/api/policies/amount-preview', org: workspace },
    ]);
  }
  studio.failure = 404;
  studio.failAt = '/approval-status';
  const fallback = await run(explain, options);
  expect(JSON.parse(fallback.stdout)).toMatchObject({ source: 'local', action_id: 'act_1' });
  expect(studio.requests.slice(-2)).toMatchObject([
    { path: '/api/actions/act_1/approval-status', org: 'org_mock' },
    { path: '/api/actions/act_1', org: 'org_mock' },
  ]);
  studio.forbid = true;
  for (const cmd of [explain, preview]) expect((await run(cmd, options)).code).toBe(4);
  expect(studio.requests.slice(start)).toHaveLength(8);
  expect(studio.requests.slice(start).every(r => r.personal && !r.project)).toBe(true);
});

it('keeps preflight checks offline even with a locked personal session', async () => {
  await select();
  shell.locked = true;
  const count = shell.helpers;
  const start = studio.requests.length;
  fs.mkdirSync(path.join(project, 'node_modules'));
  fs.symlinkSync(path.resolve('sdk'), path.join(project, 'node_modules/osuite'), 'dir');
  fs.writeFileSync(path.join(project, 'registry.mjs'), `export default {
    pay: { revision: 'v1', describe: () => ({ action_type: 'api', declared_goal: 'Pay' }) }
  };`);
  for (const cmd of ['ids build --intent invoice:42 --version 1 --sequence 1', 'ids check invoice_42',
    'doctor --imports', 'policies preview-amount --tool pay --amount 1250 --currency USD --local registry.mjs']) {
    const result = await run(cmd + ' --json', { env: projectEnv() });
    expect(result.code, cmd + result.stderr).toBe(0);
  }
  expect(shell.helpers).toBe(count);
  expect(studio.requests).toHaveLength(start);
});

it('sends precisely the five tightening payloads with a full posture and no project credential', async () => {
  await select();
  const start = studio.requests.length;
  expect((await run('deny act_1 --reason duplicate')).code).toBe(0);
  expect((await run('agents identities revoke agent_1')).code).toBe(0);
  expect((await run('keys revoke key_1')).code).toBe(0);
  expect((await run('policies export-preapprovals revoke exp_1')).code).toBe(0);
  const result = await run('runtimes posture set codex strict --on-guard-unavailable block');
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/observe → strict.*allow → block/);
  const requests = studio.requests.slice(start);
  expect(requests.every(r => r.personal && r.org === 'org_mock' && !r.project)).toBe(true);
  expect(requests).toMatchObject([
    { path: '/api/approvals/act_1', method: 'POST', body: { decision: 'deny', reasoning: 'duplicate' } },
    { path: '/api/identities/agent_1', method: 'DELETE', hasBody: false },
    { path: '/api/keys', method: 'DELETE', hasBody: false },
    { path: '/api/policies/export-preapprovals', method: 'GET' },
    { method: 'DELETE', body: { id: 'exp_1', version: 2 } },
    { path: '/api/runtimes/codex_hooks/posture', method: 'GET' },
    { path: '/api/runtimes/codex_hooks/posture', method: 'POST', revision: expect.any(String) },
  ]);
  expect([...requests[2].query]).toEqual([['id', 'key_1']]);
  expect(requests[6].body).toEqual({ posture: { mode: 'strict', on_guard_unavailable: 'block', require_signature: true,
    require_assumption_capture: true, approval_timeout_seconds: 75 } });
  expect((await run('policies export-preapprovals revoke exp_1 --version 3')).code).toBe(1);
  expect(studio.requests.at(-1).body).toEqual({ id: 'exp_1', version: 3 });
  const count = studio.requests.length;
  for (const cmd of ['approvals deny act_1 --reason ' + 'x'.repeat(1001), 'policies export-preapprovals revoke exp_1 --version 0',
    'runtimes posture set codex strict --on-guard-unavailable allow', 'runtimes posture set codex other', 'keys revoke one two']) {
    expect((await run(cmd)).code).toBe(2);
  }
  expect(studio.requests.length).toBe(count);
});

it('refuses to guess a review link or downgrade to a project key with a locked store', async () => {
  await select();
  shell.locked = true;
  const helpers = shell.helpers;
  const count = studio.requests.length;
  for (const cmd of ['approvals approve act_1', 'approve act_1 -w org_other']) {
    const result = await run(cmd + ' --json', { env: projectEnv() });
    expect(result.code, result.stderr).toBe(3);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr).error.code).toBe('SECURE_STORE_UNAVAILABLE');
  }
  expect(shell.helpers).toBe(helpers + 2);
  expect(studio.requests).toHaveLength(count);
});

it('lets Studio decide loosenings, validates links, and re-reads conflicts without another write', async () => {
  await select();
  const scope = { tool_name: 'upload', destination: 'https://example.com/files', data_classification: 'internal',
    agent_id: 'bot', credential_id: 'key_1', key_fingerprint: 'a'.repeat(64), expires_at: '2099-01-01T00:00:00Z' };
  for (const [cmd, method] of [['policies create --name Review --policy-type risk_threshold --rules {"threshold":52}', 'POST'],
    ['policies edit pol_1 --active 0', 'PATCH'], ['policies delete pol_1', 'DELETE'],
    ['policies export-preapprovals add --body ' + JSON.stringify(scope), 'POST'], ['keys create --role readonly', 'POST'],
    ['runtimes posture set codex observe', 'POST']]) {
    const r = await run(cmd + ' --json');
    expect(r.code, cmd + r.stderr).toBe(5);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'needs_human', studio_url: expect.stringContaining(studio.url + '/') });
    expect(studio.requests.at(-1).method).toBe(method);
  }
  studio.reviewLink = 'https://untrusted.example.test/';
  expect((await run('keys create')).stderr).toContain('Choose a key role');
  const invalid = await run('keys create --role readonly');
  expect(invalid.code).toBe(1);
  expect(invalid.stdout + invalid.stderr).not.toContain('untrusted');
  studio.race = true;
  const changed = await run('runtimes posture set codex strict');
  expect(changed.code).toBe(1);
  expect(changed.stderr).toContain('75 → 76');
  expect(studio.requests.slice(-3).map(r => r.method)).toEqual(['GET', 'POST', 'GET']);
});

it('serializes expiry across processes, retries once, and never resends a lost refresh', async () => {
  await select();
  studio.expired = true;
  const races = await Promise.all(Array.from({ length: 5 }, () => run('decisions list --debug')));
  expect(races.map(r => r.code)).toEqual([0, 0, 0, 0, 0]);
  const count = () => studio.requests.filter(r => r.path.endsWith('/refresh')).length;
  expect(count()).toBe(1);
  studio.alwaysExpired = true;
  expect((await run('auth status')).code).toBe(3);
  expect(count()).toBe(2);
  studio.lost = true;
  const lost = await run('decisions list --json', { env: projectEnv() });
  expect(lost.code).toBe(3);
  expect(JSON.parse(lost.stderr).error.code).toBe('REFRESH_UNCERTAIN');
  expect(shell.size()).toBe(0);
  expect((await run('auth status')).code).toBe(3);
  expect(count()).toBe(3);
  expect(studio.requests.some(r => r.project)).toBe(false);
});

it('clears a revoked family or reused refresh and preserves project revocation in both diagnostics', async () => {
  await select();
  studio.projectRevoked = true;
  for (const command of ['status', 'doctor']) {
    const r = await run(command + ' --json', { env: projectEnv() });
    expect(r.code, r.stderr).toBe(4);
    expect(JSON.parse(r.stdout)).toMatchObject({ personal: { status: 'signed_in' }, project: { identity: 'revoked' } });
    expect(JSON.parse(r.stderr).error.code).toBe('AGENT_IDENTITY_REVOKED');
  }
  studio.projectRevoked = false;
  studio.revoked = true;
  const r = await run('decisions list --json', { env: projectEnv() });
  expect(r.code).toBe(3);
  expect(JSON.parse(r.stderr).error).toMatchObject({ code: 'CLI_SESSION_REVOKED', next: ['osuite help identities'] });
  expect(studio.requests.at(-1).personal).toBe(true);
  expect(shell.size()).toBe(0);
  await login();
  studio.expired = studio.reuse = true;
  expect((await run('workspace list')).stderr).toContain('Never retry under another identity');
  expect(shell.size()).toBe(0);
});

it('keeps project enrollment, hooks, test and MCP isolated even if personal storage is locked', async () => {
  await select();
  shell.locked = true;
  const count = shell.helpers;
  const start = studio.requests.length;
  for (const cmd of ['login --no-browser --base-url ' + studio.url + ' --no-test', 'test',
    'connect codex --no-browser --base-url ' + studio.url]) {
    const r = await run(cmd);
    expect(r.code, r.stderr).toBe(0);
  }
  expect((await run('test -w org_mock')).code).toBe(2);
  expect((await run('mcp')).code).toBe(2);
  await run('mcp --controlled-transfers');
  expect(shell.helpers).toBe(count);
  expect(studio.requests.slice(start).every(r => !r.personal)).toBe(true);
});

it('has no path from runtime, hook, project SDK or MCP imports to the CLI credential modules', () => {
  const seen = new Set();
  function visit(file) {
    if (seen.has(file)) return;
    seen.add(file);
    const code = fs.readFileSync(file, 'utf8');
    expect(code, file).not.toMatch(/personalClient|personalAuth|keychain\.mjs|personal\.json|osuite_cli_(?:at|rt|dc)_|secret-tool|ai\.osuite\.cli/);
    for (const [, spec] of code.matchAll(/(?:from\s*|(?:import|require)\s*\(?\s*)['"](\.[^'"]+)['"]/g)) {
      const child = path.resolve(path.dirname(file), spec);
      if (/\.[mc]?js$/.test(child) && fs.existsSync(child)) visit(child);
    }
  }
  for (const f of ['osuite.js', 'index.cjs', 'projectHooks.js', 'controlled-transfers-stdio.mjs', 'credentials.js',
    ...fs.readdirSync('sdk/runtime', { recursive: true }).filter(f => /\.[mc]?js$/.test(f)).map(f => 'runtime/' + f)]) {
    visit(path.resolve('sdk', f));
  }
  expect(seen.size).toBeGreaterThan(10);
});

it('classifies bodyless HEAD failures using the same session and redacts unexpected API echoes', async () => {
  await select();
  studio.echo = true;
  const echo = await run('api actions --debug');
  expect(echo.stdout).toContain('[redacted]');
  studio.echo = false;
  studio.expired = true;
  const start = studio.requests.length;
  expect((await run('api actions -X HEAD')).code).toBe(0);
  expect(studio.requests.slice(start).map(r => [r.method, r.path, r.org])).toEqual([
    ['HEAD', '/api/actions', 'org_mock'], ['GET', '/api/cli/auth/me', undefined],
    ['POST', '/api/cli/auth/refresh', undefined], ['HEAD', '/api/actions', 'org_mock'],
  ]);
  studio.revoked = true;
  const result = await run('api actions -X HEAD --json', { env: projectEnv() });
  expect(result.code).toBe(3);
  expect(JSON.parse(result.stderr).error.code).toBe('CLI_SESSION_REVOKED');
  expect(shell.size()).toBe(0);
  expect(studio.requests.some(r => r.project)).toBe(false);
});

it('resumes one saved personal sign-in without opening a browser or starting another request', async () => {
  studio.polls = ['pending'];
  const start = await run('auth login --no-wait', { tty: true, env: projectEnv() });
  expect(start.code).toBe(5);
  const info = JSON.parse(start.stdout);
  expect(info).toMatchObject({ status: 'needs_human', code: 'OS-K7QP2M', url: studio.url + '/cli/login#code=OS-K7QP2M' });
  expect(shell.opened).toEqual([]);
  // The store was tried and left empty before the person was asked.
  expect([shell.helpers, shell.size()]).toEqual([3, 0]);
  const journal = fs.readdirSync(home, { recursive: true }).find(p => path.basename(p).startsWith('pending-'));
  expect(fs.statSync(path.join(home, journal)).mode & 0o777).toBe(0o600);
  const again = await run(info.resume.slice(7));
  expect(again.code).toBe(5);
  expect(JSON.parse(again.stdout)).toEqual(info);
  const done = await run(info.resume.slice(7) + ' --wait 5');
  expect(done.code, done.stderr).toBe(0);
  expect(JSON.parse(done.stdout).status).toBe('signed_in');
  expect(studio.requests.map(item => item.path.split('/').at(-1))).toEqual(['start', 'poll', 'poll']);
  expect(fs.existsSync(path.join(home, journal))).toBe(false);
  expect(shell.size()).toBe(1);
});
