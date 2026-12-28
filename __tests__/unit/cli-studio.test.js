import { expect, it, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mockStudio, digest, workspace } from '../fixtures/cli-studio.mjs';
import { TRY_OUTPUT } from '../../sdk/tryContract.js';
import { loadRuntimeConfig } from '../../sdk/runtime/config.mjs';
import { OBSERVE_WARNING } from '../../sdk/runtime/posture.mjs';

let studio, root;
const cli = path.resolve('sdk/cli.js');
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'osuite-studio-'));
  studio = await mockStudio();
});
afterEach(async () => {
  await studio.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function run(args, { connected = true, stopAfter, onLine } = {}) {
  const env = { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: root, TMPDIR: root, OSUITE_NO_BROWSER: '1',
    OSUITE_BASE_URL: studio.url, OSUITE_STATE_DIR: path.join(root, 'state'), ...connected && {
      OSUITE_API_KEY: studio.key, OSUITE_AGENT_ID: 'mock-agent', OSUITE_RUNTIME_ADAPTER_ID: 'codex_hooks',
    } };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', signaled = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Timeout ' + args.join(' '))); }, 12000);
    child.stdout.on('data', data => {
      stdout += data;
      onLine?.();
      if (!signaled && stdout.trim().split('\n').length >= stopAfter) {
        signaled = true;
        child.kill('SIGINT');
      }
    });
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const commands = [
  'decisions explain act_1', 'policies preview-amount --tool pay --amount 1250 --currency USD',
  'status', 'doctor', 'decisions list', 'decisions show act_1', 'decisions trace act_1',
  'approvals list', 'approvals show act_1', 'approvals watch',
  'receipts get act_1', 'logs tail', 'logs export', 'policies list', 'policies show pol_1', 'policies test',
  'policies simulate --policy-type risk_threshold --rules {}', 'policies prompt', 'agents list', 'agents show mock-agent',
  'runtimes list', 'runtimes show codex', 'runtimes posture get codex', 'api /api/actions',
];
it.each(commands)('%s handles Studio responses, authorization failures, revocation and disconnects', async command => {
  const stream = ['logs tail', 'approvals watch'].includes(command);
  for (const [failure, exit] of [[null, 0], [401, 3], [403, 4], [404, 1], ['revoked', 4], ['revoked-ok', 4], ['offline', 1]]) {
    studio.requests.length = 0;
    studio.failure = failure;
    const r = await run([...command.split(' '), '--json'], { stopAfter: stream ? 1 : undefined });
    const revoked = failure === 'revoked' || failure === 'revoked-ok';
    const diagnosis = command === 'doctor' && failure && !revoked;
    expect(r.code, JSON.stringify({ failure, ...r })).toBe(diagnosis ? 1 : stream && !failure ? 130 : exit);
    expect(r.stdout + r.stderr).not.toMatch(/secret-marker|synthetic-project-key|PRIVATE KEY/);
    if (!failure || diagnosis) {
      const result = JSON.parse(r.stdout);
      if (command === 'status') expect(result).toMatchObject({ cli: JSON.parse(fs.readFileSync('sdk/package.json')).version, credential_source: 'environment',
        workspace, project: { agent_id: 'mock-agent', identity: 'active' }, pending_approvals: 1, studio: { reachable: true } });
      if (command === 'doctor') expect(result.ok).toBe(!failure);
      if (command === 'receipts get act_1') expect(result.quota).toMatch(/workspace receipt quota/);
    } else {
      const { error } = JSON.parse(r.stderr);
      expect(error).toMatchObject({ message: expect.any(String), hint: expect.any(String), next: expect.any(Array) });
      if (revoked) {
        expect(error.code).toBe('AGENT_IDENTITY_REVOKED');
        expect(error.hint).toContain('Never retry under another identity');
        expect(studio.requests).toHaveLength(1);
      }
    }
  }
}, 30_000); // Seven processes, one after another.

it('prints only the redeemed acknowledgement on stdout and all walkthrough messages on stderr', async () => {
  studio.tryDecision = 'allow';
  const r = await run(['try']);
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).toBe(TRY_OUTPUT + '\n');
  const replayUrl = studio.url + '/replay/' + studio.requests[0].body.action_id;
  expect(r.stderr.split('\n')).toEqual([
    expect.stringMatching(/^Synthetic walkthrough:/),
    'Waiting for a review. Open ' + studio.url + '/approvals?action=' + studio.requests[0].body.action_id,
    'Walkthrough completed. Evidence: ' + replayUrl, '',
  ]);
  expect(studio.requests.map(r => r.method)).toEqual(['POST', 'GET', 'POST', 'PATCH']);
  expect(studio.requests[3].body).toMatchObject({ status: 'completed', output_summary: TRY_OUTPUT });
});

it('keeps the try result in quiet mode and in a single JSON document', async () => {
  studio.tryDecision = 'allow';
  expect(await run(['try', '--quiet'])).toEqual({ code: 0, stdout: TRY_OUTPUT + '\n', stderr: '' });
  const start = await run(['try', '--json']);
  expect(start.code).toBe(5);
  const r = await run(JSON.parse(start.stdout).resume.split(' ').slice(1));
  expect(r.code, r.stderr).toBe(0);
  expect(r.stderr).toBe('');
  const actionId = studio.requests.at(-1).path.split('/').at(-1);
  expect(JSON.parse(r.stdout)).toEqual({ status: 'completed', actionId, replayUrl: studio.url + '/replay/' + actionId, output: TRY_OUTPUT });
});

it.each([['deny', 1], ['expired', 1], ['blocked', 6]])('does not print or redeem a try action on %s', async (decision, exit) => {
  studio.tryDecision = decision;
  for (const flags of [[], ['--json']]) {
    studio.requests.length = 0;
    const start = await run(['try', ...flags]);
    const r = flags.length ? await run(JSON.parse(start.stdout).resume.split(' ').slice(1)) : start;
    expect(r.code).toBe(exit);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain(TRY_OUTPUT);
    expect(studio.requests.map(r => r.method)).toEqual(['POST', 'GET']);
  }
});

it.each(['HUMAN_APPROVER_REQUIRED', 'PASSKEY_REQUIRED'])('reports %s on SDK and API reads without retrying', async code => {
  studio.approvalCode = code;
  const path = '/api/actions/act_1/approval-status';
  const hint = 'A person must review this action in Studio.';
  const json = await run(['decisions', 'explain', 'act_1', '--json']);
  expect(json.code).toBe(5);
  expect(JSON.parse(json.stdout)).toMatchObject({ status: 'needs_human', reason: code, url: studio.url + '/approvals' });
  expect(JSON.parse(json.stderr).error).toMatchObject({ code, hint, next: ['osuite approvals list'] });
  const text = await run(['api', path]);
  expect(text.code).toBe(5);
  expect(text.stdout).toBe('');
  expect(text.stderr).toContain(hint);
  expect(studio.requests.map(r => [r.method, r.path])).toEqual([['GET', path], ['GET', path]]);
});

it('keeps both approval spellings link-only even when Studio would accept a project vote', async () => {
  for (const cmd of ['approve', 'approvals approve']) {
    const r = await run([...cmd.split(' '), 'act_1', '--reason=review', '--json']);
    expect(r.code).toBe(5);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'needs_human', review_url: studio.url + '/approvals?action=act_1' });
    expect(r.stderr).toBe('');
  }
  const selected = await run(['approvals', 'approve', 'act_1', '--json=status']);
  expect(selected.code).toBe(5);
  expect(JSON.parse(selected.stdout).review_url).toBe(studio.url + '/approvals?action=act_1');
  const link = await run(['approve', 'act_1&org=other', '--base-url', 'https://studio.example/'], { connected: false });
  expect(link.code).toBe(3);
  expect(link.stdout).toBe('');
  expect((await run(['approve', 'act_1', '--base-url', 'https://user:pass@studio.example'])).code).toBe(2);
  expect(studio.requests).toHaveLength(3);
  expect(studio.requests.every(r => r.method === 'GET' && r.path.endsWith('/approval-status'))).toBe(true);
});

it('decides a request when a person gave this key a permission for it', async () => {
  const waiting = { approval: { state: 'pending', can_decide: true, expires_at: null, review_url: studio.url + '/approvals?action=act_1' } };
  for (const [command, decision, status] of [['approve', 'allow', 'approved'], ['deny', 'deny', 'denied']]) {
    studio.requests.length = 0;
    studio.approvalPolls = [waiting];
    const r = await run(['approvals', command, 'act_1', '--reason=lockfile checked', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ action_id: 'act_1', status, decision, decided_by: 'permission' });
    expect(studio.requests.map(request => request.method)).toEqual(['GET', 'POST']);
    expect(studio.requests[1]).toMatchObject({ path: '/api/approvals/act_1', body: { decision, reasoning: 'lockfile checked' } });
  }
  studio.approvalPolls = [waiting];
  expect((await run(['approvals', 'approve', 'act_1'])).stdout).toContain('under the permission a person gave this agent');
});

it('requires personal sign-in for management commands and explicit workspaces', async () => {
  for (const cmd of ['agents identities list', 'keys list',
    'policies export-preapprovals list', 'keys revoke key_1', 'agents identities revoke a', 'runtimes posture set codex strict',
    'policies export-preapprovals revoke exp_1', '-w org_mock decisions list']) {
    const r = await run([...cmd.split(' '), '--json']);
    expect(r.code, cmd).toBe(3);
    expect(JSON.parse(r.stderr).error).toMatchObject({ code: 'NOT_SIGNED_IN', next: ['osuite auth login --json'] });
  }
  expect(studio.requests).toHaveLength(0);
});

it('reports a wrong argument before a missing sign-in', async () => {
  for (const [cmd, text] of [['keys create reporting', 'Usage: osuite keys create'], ['keys create --label reporting', 'Choose a key role'],
    ['policies delete', 'Usage: osuite policies delete']]) {
    const r = await run([...cmd.split(' '), '--json']);
    expect(r.code, cmd).toBe(2);
    expect(JSON.parse(r.stderr).error.message).toContain(text);
  }
  expect(studio.requests).toHaveLength(0);
});

it('keeps the review and approvals aliases', async () => {
  expect((await run(['review', 'act_1'])).code).toBe(0);
  expect((await run(['approvals'])).stdout).toContain('act_1');
});

it('filters decisions, selects fields, exports CSV, saves and verifies exact receipt bytes', async () => {
  const rows = await run(['decisions', 'list', '--since', '1h', '--status=pending_approval', '--agent', 'mock-agent',
    '--offset=0', '--limit', '2', '--json', 'id,agent,summary,verdict']);
  expect(JSON.parse(rows.stdout).items).toEqual([{ id: 'act_1', agent: 'mock-agent', summary: 'npm test', verdict: 'pending_approval' }]);
  expect(Object.fromEntries(studio.requests[0].query)).toEqual({ status: 'pending_approval', agent_id: 'mock-agent', limit: '2', offset: '0' });
  const csv = await run(['logs', 'export', '--since=7d', '--format', 'csv', '-o', 'activity.csv']);
  expect(csv.code).toBe(0);
  const file = fs.readFileSync(path.join(root, 'activity.csv'), 'utf8');
  expect(file).toContain('"Hello, world"');
  expect(file).not.toContain('2000-01-01');
  const get = await run(['receipt', 'get', 'act_1', '-o', 'r.json']);
  expect(get.stdout).toContain('workspace receipt quota');
  const verify = await run(['receipts', 'verify', '--file', 'r.json', '--digest', digest], { connected: false });
  expect(JSON.parse(verify.stdout).verified).toBe(true);
});

it('GET and HEAD remain on Studio, preserve repeated queries and reject writes before authentication', async () => {
  for (const input of [['/actions', '-X', 'POST'], ['/api/actions', '--method=DELETE'], ['https://example.invalid'], ['//example.invalid'], ['../admin']]) {
    expect((await run(['api', ...input], { connected: false })).code).toBe(2);
  }
  expect(studio.requests).toHaveLength(0);
  const r = await run(['api', 'actions', '-X', 'HEAD', '-f', 'a=b', '--query=a=c']);
  expect(r.code).toBe(0);
  expect(studio.requests[0].query.getAll('a')).toEqual(['b', 'c']);
  expect(studio.requests[0].method).toBe('HEAD');
});

it('resumes SSE using Last-Event-ID, filters events and handles SIGINT', async () => {
  const r = await run(['logs', 'tail', '--type=action.created', '--agent', 'mock-agent', '--json', 'event_id'], { stopAfter: 3 });
  expect(r.code).toBe(130);
  expect(r.stdout.trim().split('\n').map(JSON.parse)).toEqual(['1', '2', '3'].map(event_id => ({ event_id })));
  expect(studio.requests[1].cursor).toBe('1');
});

it('prints the prompt, checks a rules file and leaves it in Studio for a person', async () => {
  expect((await run(['policies', 'prompt'])).stdout).toBe('Prompt with refund\n');
  expect((await run(['policies', 'prompt', '--no-names'])).stdout).toBe('Prompt\n');
  const file = path.join(root, 'rules.yaml');
  fs.writeFileSync(file, 'format: osuite.rules/v1\n');
  const posts = () => studio.requests.filter(r => r.method === 'POST' && r.path === '/api/policies/rules-file').map(r => r.body);
  const checked = await run(['policies', 'propose', file, '--check', '--json']);
  expect(checked.code, checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ status: 'checked', new_rules: 1, already_in_place: 1, questions: ['How many?'] });
  expect(posts()).toEqual([{ text: 'format: osuite.rules/v1\n' }]);
  const sent = await run(['policies', 'propose', file]);
  expect(sent.code, sent.stderr).toBe(0);
  expect(sent.stdout).toContain('No rule changes until an owner or admin adds it there.');
  expect(sent.stdout).toContain('https://studio.example/policies/import?proposal=rf_1');
  expect(posts().at(-1)).toEqual({ text: 'format: osuite.rules/v1\n', propose: true });
  // A file with a rule nobody can use goes back to the AI. Nothing waits in Studio.
  studio.review = { to_correct: 'Rule 1: a rule cannot allow anything.' };
  studio.requests.length = 0;
  const refused = await run(['policies', 'propose', file, '--json']);
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stderr).error).toMatchObject({ code: 'RULES_FILE_NEEDS_CORRECTION', message: 'Rule 1: a rule cannot allow anything.', hint: expect.stringContaining('Nothing was sent') });
  studio.review = { rules: [{ state: 'present' }] };
  expect((await run(['policies', 'propose', file])).stdout).toContain('no new rule for this workspace');
  expect(posts().some(body => body.propose)).toBe(false);
  studio.review = { rules: [{ state: 'new' }, { state: 'unusable' }] };
  expect((await run(['policies', 'propose', file])).stdout).toContain('1 rule cannot be added while a rule test is running.');
  // Each refusal says what to do about the file, not about the connection.
  for (const [answer, code, hint, next] of [
    [[{ error: 'The rules file cannot be read.', code: 'RULES_FILE_UNREADABLE', line: 3 }, 422], 'RULES_FILE_UNREADABLE', 'The prompt describes the format', 'osuite policies prompt'],
    [[{ error: 'Too many rules files are waiting for a person.', code: 'RULES_FILES_WAITING' }, 409], 'RULES_FILES_WAITING', 'Add from a policy', 'osuite status'],
    [[{ error: 'Not found' }, 404], 'STUDIO_TOO_OLD', 'Update Studio', 'osuite status'],
  ]) {
    studio.rulesFile = answer;
    const { error } = JSON.parse((await run(['policies', 'propose', file, '--json'])).stderr);
    expect(error).toMatchObject({ code, hint: expect.stringContaining(hint), next: [next] });
  }
  delete studio.rulesFile;
  expect((await run(['policies', 'propose', path.join(root, 'missing.yaml')])).code).toBe(2);
  expect((await run(['policies', 'propose'])).code).toBe(2);
});

it('only emits changed approval records', async () => {
  const r = await run(['approvals', 'watch', '--interval=1', '--json'], { stopAfter: 2, onLine() { studio.actions = []; } });
  expect(r.code).toBe(130);
  expect(r.stdout.trim().split('\n').map(line => JSON.parse(line).type)).toEqual(['pending', 'removed']);
});

it.each(['codex', 'claude', 'cursor'])('only installs %s hooks after Studio approval and preserves default mode', async runtime => {
  studio.failure = 'revoked';
  studio.failAt = '/poll';
  const cmd = ['connect', runtime, '--base-url', studio.url, '--no-browser'];
  const first = await run(cmd, { connected: false });
  expect(first.code).toBe(4);
  expect(first.stderr).toContain('AGENT_IDENTITY_REVOKED');
  expect(first.stderr).toContain('Never retry under another identity');
  expect(studio.requests.filter(r => r.path.endsWith('/poll'))).toHaveLength(1);
  expect(fs.existsSync(path.join(root, '.' + runtime, 'hooks'))).toBe(false);
  studio.failure = null;
  const second = await run(cmd, { connected: false });
  const ack = studio.requests.findIndex(r => r.path.endsWith('/ack'));
  expect(ack).toBeGreaterThan(0);
  expect(studio.requests.findIndex(r => r.path.endsWith('/posture'))).toBeGreaterThan(ack);
  expect(fs.existsSync(path.join(root, '.' + runtime, 'hooks/osuite_pretool.mjs'))).toBe(true);
  // Cursor starts by only watching. That is a working connection, and the text says what is missing.
  expect(second.code, second.stderr).toBe(0);
  if (runtime === 'cursor') expect(second.stderr).toContain('Connected, but only watching');
  expect(second.stderr.includes('The Grok Build terminal runs these hooks only with')).toBe(runtime === 'cursor');
  expect(second.stdout).toBe('');
  expect(second.stderr).not.toContain('Installing project files into');
  expect(second.stderr).toMatch(/Approve this terminal[\s\S]*Approved in Studio[\s\S]*Install hooks[\s\S]*3\/3  Test/);
  expect(second.stderr).toMatch(/#code=OS-K7QP2M/);
  expect(second.stderr).not.toMatch(/[?&]code=/);
  // The recovered journal retains its original deadline across both commands.
  const [, amount, unit] = second.stderr.match(/expires in (\d+) (min|sec)/);
  const remaining = Number(amount) * (unit === 'min' ? 60 : 1);
  expect(remaining).toBeGreaterThan(410);
  expect(remaining).toBeLessThanOrEqual(420);
  const mode = loadRuntimeConfig({ host: runtime, env: {}, installDir: path.join(root, '.' + runtime) }).mode;
  expect(mode).toBe(runtime === 'cursor' ? 'observe' : 'enforce');
  if (runtime === 'cursor') expect(second.stderr).toContain(OBSERVE_WARNING);
  else expect(second.stderr).toContain('enforce by default');
});

it('keeps the demo receipt separate from setup progress', async () => {
  const args = ['demo', '--base-url', studio.url, '--no-browser'];
  const r = await run(args, { connected: false });
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).toContain('Local demo sample');
  expect(r.stdout).toContain('Test decision recorded · Allowed');
  expect(r.stdout).not.toContain('Approve this terminal');
  expect(r.stderr).toContain('Approve this terminal');
  expect(r.stderr).not.toContain('act_test_');
  const json = await run([...args, '--json'], { connected: false });
  expect(JSON.parse(json.stdout)).toMatchObject({ sample: true, decision: 'allow' });
});

it('handles revoked ACK and signed terminal test without a second attempt', async () => {
  const login = ['login', '--base-url', studio.url, '--no-browser', '--test'];
  studio.failure = 'revoked';
  studio.failAt = '/ack';
  const refused = await run(login, { connected: false });
  expect(refused.code).toBe(4);
  expect(refused.stderr).toContain('AGENT_IDENTITY_REVOKED');
  expect(refused.stderr).toContain('Never retry under another identity');
  expect(studio.requests.filter(r => r.path.endsWith('/ack'))).toHaveLength(1);
  studio.failure = null;
  const success = await run(login, { connected: false });
  expect(success.code, success.stderr).toBe(0);
  expect(success.stdout).toContain('First decision recorded · allow');
  expect(success.stderr).not.toContain('act_test_');
  const test = await run(['test'], { connected: false });
  expect(test.stdout).toContain('Test decision recorded · Allowed');
  expect(test.stdout).not.toContain('3/3  Test');
  expect(test.stderr).toContain('3/3  Test');
  studio.failure = 'revoked';
  studio.failAt = '/first-decision';
  const r = await run(['test', '--json'], { connected: false });
  expect(r.code).toBe(4);
  expect(JSON.parse(r.stderr).error).toMatchObject({ code: 'AGENT_IDENTITY_REVOKED', next: ['osuite help identities'] });
});


it.each([
  ['claude', '/posture'], ['claude', '/guard'], ['codex', '/guard'], ['cursor', '/guard'], ['codex', '/actions'],
])('propagates %s probe revocation at %s without further requests', async (runtime, endpoint) => {
  const bootstrap = await run(['connect', runtime, '--base-url', studio.url, '--no-browser'], { connected: false });
  expect(bootstrap.code, bootstrap.stderr + bootstrap.stdout).toBe(0);
  studio.failure = 'revoked';
  studio.failAt = endpoint;
  studio.requests.length = 0;
  const result = await run(['doctor', '--json'], { connected: false });
  expect(result.code, result.stdout + result.stderr).toBe(4);
  expect(JSON.parse(result.stderr).error).toMatchObject({ code: 'AGENT_IDENTITY_REVOKED', next: ['osuite help identities'],
    hint: expect.stringContaining('Never retry under another identity') });
  expect(studio.requests.filter(item => item.path.endsWith(endpoint))).toHaveLength(1);
  expect(studio.requests.at(-1).path.endsWith(endpoint)).toBe(true);
  if (endpoint === '/posture') expect(studio.requests.map(item => item.path)).toEqual(['/api/health', '/api/runtimes/claude_code_hooks/posture']);
  if (runtime === 'cursor') expect(studio.requests.at(-1).body.hook_observation.local_mode).toBe('observe');
});

it('reports HTTP 200 Guard refusals in plain output', async () => {
  studio.failure = 'revoked';
  const response = await run(['api', '/api/guard']);
  expect(response.code).toBe(4);
  expect(response.stdout).toBe('');
  expect(response.stderr).toContain('AGENT_IDENTITY_REVOKED');
  expect(response.stderr).toContain('Never retry under another identity');
  expect(studio.requests.map(item => item.path)).toEqual(['/api/guard']);
});

it('stops on revocation before filtering or reconnecting an event stream', async () => {
  studio.failure = 'stream-revoked';
  const stream = await run(['logs', 'tail', '--type=action.created', '--json']);
  expect(stream.code).toBe(4);
  expect(JSON.parse(stream.stderr).error).toMatchObject({ code: 'AGENT_IDENTITY_REVOKED', next: ['osuite help identities'] });
  expect(studio.requests.map(item => item.path)).toEqual(['/api/stream']);
});

it('reports missing inputs before any network request and keeps offline verifier result codes', async () => {
  studio.failure = 'offline';
  const result = await run(['status', '--json'], { connected: false });
  expect(result.code).toBe(3);
  expect(JSON.parse(result.stderr).error.code).toBe('NOT_CONNECTED');
  for (const name of ['codex exec', 'checkpoint verify', 'receipts verify', 'receipt emit']) {
    const invalid = await run([...name.split(' '), '--json'], { connected: false });
    expect([invalid.code, invalid.stdout], name).toEqual([2, '']);
    expect(JSON.parse(invalid.stderr).error.code).toBe('USAGE');
  }
  const invalidReceipt = await run(['receipt', 'verify'], { connected: false });
  expect(JSON.parse(invalidReceipt.stdout).code).toBe('usage_error');
  expect(studio.requests).toHaveLength(0);
});

it('explains reviews with a read-only fallback only when the action exists', async () => {
  const command = ['decisions', 'explain', 'act_1'];
  const summary = await run(command);
  expect(summary.stdout).toContain('Approval pending (1/2)');
  expect(studio.requests.map(r => [r.method, r.path])).toEqual([['GET', '/api/actions/act_1/approval-status']]);
  expect(studio.requests[0]).toMatchObject({ project: true, personal: false, org: undefined });
  studio.failure = 404;
  studio.failAt = '/approval-status';
  const fallback = await run([...command, '--json']);
  expect(fallback.code).toBe(0);
  expect(JSON.parse(fallback.stdout)).toMatchObject({ source: 'local', action_id: 'act_1',
    approval: { state: 'pending' }, uncertainty: ['APPROVAL_OPEN'] });
  expect(studio.requests.slice(1).map(r => [r.method, r.path])).toEqual([
    ['GET', '/api/actions/act_1/approval-status'], ['GET', '/api/actions/act_1'],
  ]);
});

it('sends only the amount preview request and preserves the server answer', async () => {
  const args = ['policies', 'preview-amount', '--tool', 'ledger.pay', '--amount', '1250', '--currency', 'USD',
    '--system', 'billing', '--kind', 'effect', '--signed', '--json'];
  const result = await run(args);
  expect(JSON.parse(result.stdout)).toMatchObject({ amount_source: 'signed', outcome: 'allow' });
  expect(studio.requests).toHaveLength(1);
  expect(studio.requests[0]).toMatchObject({ method: 'POST', path: '/api/policies/amount-preview', project: true, personal: false, org: undefined,
    body: { tool: { name: 'ledger.pay', system: 'billing', kind: 'effect' },
      request: { amount_minor: 1250, currency: 'USD', amount_path: null, signed_amount: true } } });
  const local = path.join(root, 'registry.mjs');
  fs.writeFileSync(local, `export default {
    'ledger.pay': { revision: 'v1', amount: { currency: 'USD', unit: 'minor', path: ['cents'] },
      describe: () => ({ action_type: 'api', declared_goal: 'Pay', systems_touched: ['billing'] }) },
    record: { revision: 'v1', describe: () => ({ action_type: 'api', declared_goal: 'Record', systems_touched: ['billing'] }) }
  };`);
  const offline = await run([...args, '--local', local]);
  expect(JSON.parse(offline.stdout)).toMatchObject({ source: 'local', unmapped_tools: ['record'], amount_source: 'signed' });
  expect(studio.requests).toHaveLength(1);
  expect((await run(args, { connected: false })).code).toBe(3);
  expect((await run([...args, '--kind', 'invalid'])).code).toBe(2);
});

it.each([['login'], ['connect', 'sdk']])('saves %s before returning, then polls and acknowledges once', async (...cmd) => {
  const start = await run([...cmd, '--json'], { connected: false });
  expect(start.code, start.stderr).toBe(5);
  const step = JSON.parse(start.stdout);
  expect(step.url).toContain('#code=' + step.code);
  expect(studio.requests.map(r => r.path.split('/').at(-1))).toEqual(['start']);
  const done = await run(step.resume.split(' ').slice(1), { connected: false });
  expect(done.code, done.stderr).toBe(0);
  expect(JSON.parse(done.stdout).status).toBe('connected');
  expect(studio.requests.map(r => r.path.split('/').at(-1)).slice(0, 3)).toEqual(['start', 'poll', 'ack']);
});

it('checks both review actions without casting a vote', async () => {
  for (const verb of ['approve', 'deny']) {
    const result = await run(['approvals', verb, 'act_1', '--no-wait']);
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'needs_human', url: studio.url + '/approvals?action=act_1',
      expires_at: expect.any(String), resume: expect.stringContaining('osuite approvals') });
    const missing = await run(['approvals', verb, 'act_missing', '--json']);
    expect(missing.stdout).toBe('');
    expect([0, 5]).not.toContain(missing.code);
    expect(JSON.parse(missing.stderr).error.retryable).toBe(false);
  }
  expect(studio.requests).toHaveLength(4);
  expect(studio.requests.every(r => r.method === 'GET')).toBe(true);
});

it('reads a denial as the outcome that was asked for', async () => {
  const verdict = (state, decision) => ({ approval: { state, expires_at: null }, business: { decision } });
  studio.approvalPolls = [verdict('denied', 'deny'), verdict('approved', 'allow'), verdict('denied', 'deny')];
  const denied = await run(['approvals', 'deny', 'act_1', '--json']);
  expect([denied.code, JSON.parse(denied.stdout)]).toEqual([0, { action_id: 'act_1', status: 'denied', decision: 'deny' }]);
  const allowed = await run(['approvals', 'deny', 'act_1', '--json']);
  expect([allowed.code, JSON.parse(allowed.stderr).error.code]).toEqual([1, 'APPROVAL_APPROVED']);
  const refused = await run(['approvals', 'approve', 'act_1', '--json']);
  expect([refused.code, JSON.parse(refused.stderr).error.code]).toEqual([1, 'APPROVAL_DENIED']);
});

it('prints the fields to act on, names the rest and says which rule stopped an action', async () => {
  const snapshot = { effective_rule_metadata: [
    { rule_id: 'pol_1', rule_name: 'High risk', outcome_action: 'require_approval', source: 'policy' },
    { rule_id: 'pol_2', rule_name: 'No deletes', outcome_action: 'block', source: 'policy' },
    { rule_id: 'builtin:x', rule_name: 'Trust', outcome_action: 'require_approval', source: 'builtin' }] };
  studio.actions = [{ action_id: 'act_1', agent_id: 'bot', declared_goal: 'Drop a table', status: 'blocked', reversible: 0,
    output_summary: null, policy_snapshot: snapshot, proof_bundle: { blob: 'x'.repeat(5000) } }];
  const show = await run(['decisions', 'show', 'act_1', '--json']);
  const brief = JSON.parse(show.stdout);
  expect(brief).toMatchObject({ id: 'act_1', verdict: 'blocked', agent: 'bot', summary: 'Drop a table',
    rules: [{ id: 'pol_2', name: 'No deletes', effect: 'block', built_in: false }, { id: 'pol_1' }, { id: 'builtin:x', built_in: true }],
    omitted: { full: 'osuite decisions show act_1 --full --json' } });
  expect(brief.omitted.fields).toEqual(expect.arrayContaining(['policy_snapshot', 'proof_bundle']));
  expect(brief).not.toHaveProperty('proof_bundle');
  expect(show.stdout.length).toBeLessThan(1500);
  // The printed command, a selected field and the text form all lead to the same record.
  expect(JSON.parse((await run(brief.omitted.full.split(' ').slice(1))).stdout).proof_bundle.blob).toHaveLength(5000);
  expect(JSON.parse((await run(['decisions', 'show', 'act_1', '--json=policy_snapshot'])).stdout)).toEqual({ policy_snapshot: snapshot });
  const text = (await run(['decisions', 'show', 'act_1'])).stdout;
  expect(text).toContain('Stopped by  No deletes (pol_2)');
  expect(text).toContain('Asked for a review  High risk (pol_1) · Trust (built in)');
  expect(text.split('\n').length).toBeLessThan(12);
  const list = JSON.parse((await run(['decisions', 'list', '--json'])).stdout);
  expect(list.items[0]).toMatchObject({ id: 'act_1', agent: 'bot', summary: 'Drop a table' });
  expect(list.items[0]).not.toHaveProperty('proof_bundle');
  expect(list.omitted.fields).toContain('proof_bundle');
  // The next page keeps the choice made for this one.
  studio.actions = [...studio.actions, { ...studio.actions[0], action_id: 'act_2' }];
  expect(JSON.parse((await run(['decisions', 'list', '--limit', '1', '--full', '--json'])).stdout).next)
    .toBe('osuite decisions list --limit 1 --offset 1 --full --json');
  expect(JSON.parse((await run(list.omitted.full.split(' ').slice(1))).stdout).items[0].proof_bundle.blob).toBeDefined();
});

it('marks long list values, keeps Unicode intact and accepts any field on an empty page', async () => {
  studio.actions = [{ action_id: 'act_1', declared_goal: 'x' + '😀'.repeat(300) }];
  const page = JSON.parse((await run(['decisions', 'list', '--json=summary'])).stdout);
  expect(page.truncated).toEqual([{ index: 0, fields: ['summary'], full: 'osuite decisions show act_1 --full --json' }]);
  expect(JSON.parse((await run(['decisions', 'list', '--json', '--full'])).stdout).items[0].summary).toHaveLength(601);
  expect(page.items[0].summary).toBe('x' + '😀'.repeat(255) + '…');
  const invalid = await run(['decisions', 'list', '--json=verdct']);
  expect([invalid.code, invalid.stdout]).toEqual([2, '']);
  expect(JSON.parse(invalid.stderr).error.available_fields).toContain('verdict');
  // With no rows there is nothing to compare a field with, so a poll must not fail.
  studio.actions = [];
  const empty = await run(['approvals', 'list', '--json=action_id,tool_name']);
  expect([empty.code, JSON.parse(empty.stdout)]).toEqual([0, { items: [], has_more: false, next: null }]);
});
