import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mockStudio, policyIssue, validExportProposal } from '../fixtures/cli-studio.mjs';
import { terminal } from '../fixtures/cli-personal.mjs';
import { subprocessTestOptions } from '../fixtures/subprocess-timeout.mjs';
import { proposal, waitForConfirmation } from '../../sdk/cli/confirmations.mjs';
import { manage } from '../../sdk/cli/management.mjs';
import { parse } from '../../sdk/cli/parser.mjs';

const base = '/api/cli/confirmations';
const example = 'clc_' + 'a'.repeat(22);
const fragment = '#code=' + 'x'.repeat(43);
const policy = { name: 'Review', policy_type: 'risk_threshold', rules: '{"threshold":52}' };
const scope = { destination: 'https://reports.example.com/v1/invoices', tool_name: 'report.export',
  data_classification: 'internal', agent_id: 'a_1', credential_id: 'key_1', key_fingerprint: 'a'.repeat(64),
  destination_tenant_id: 't_1', expires_at: '2099-06-01T12:00:00Z' };
const done = { state: 'done', result: { status: 201, resource_id: 'pol_2' } };
const errorCode = result => JSON.parse(result.stderr.trim().split('\n').at(-1)).error.code;

it('distinguishes the strict POST schema from PATCH validation against the existing policy', () => {
  expect(policyIssue('POST', policy)).toBeUndefined();
  for (const [field, value] of [['name', undefined], ['policy_type', undefined], ['rules', { threshold: 52 }],
    ['rules', '[]'], ['rules', '"{}"'], ['rules', '{'], ['active', true], ['agent_ids', ['bot']], ['agent_ids', '[1]']]) {
    expect(policyIssue('POST', { ...policy, [field]: value })).toBe(field);
  }
  const patch = { id: 'pol_1', rules: { threshold: 52 }, agent_ids: ['bot'], active: false };
  expect(policyIssue('PATCH', patch)).toBeUndefined();
  expect(policyIssue('PATCH', { id: 'pol_1' })).toBe('body');
  expect(policyIssue('PATCH', { ...patch, policy_type: 'amount_threshold' })).toBe('policy_type');
  expect(policyIssue('PATCH', { ...patch, rules: '{"threshold":101}' })).toBe('rules.threshold');
});

it('rejects malformed policy fields before contacting Studio', async () => {
  const client = { _request: vi.fn() };
  const invalid = [
    ...['name', 'policy_type', 'rules'].map(key => ({ ...policy, [key]: undefined })),
    ...[[], null, '[]', '"{}"', true, '{', '{"x":"' + 'a'.repeat(4000) + '"}'].map(rules => ({ ...policy, rules })),
    { ...policy, active: true }, { ...policy, active: '1' }, { ...policy, agent_ids: [1] },
    { ...policy, agent_ids: '[""]' }, { ...policy, policyType: policy.policy_type }, { ...policy, extra: 1 },
  ];
  for (const data of invalid) {
    await expect(manage(client, parse(['policies', 'create', '--body', JSON.stringify(data)]), { progress() {} }))
      .rejects.toMatchObject({ exit: 2 });
  }
  expect(client._request).not.toHaveBeenCalled();
});

it('requires the seven exact export fields, a future UTC instant and a literal HTTPS path', async () => {
  const client = { _request: vi.fn() };
  expect(validExportProposal(scope)).toBe(true);
  const invalid = [
    ...Object.keys(scope).filter(k => k !== 'destination_tenant_id').map(k => ({ [k]: undefined })),
    { expires_at: null }, { expires_at: '2099-02-30T00:00:00Z' }, { expires_at: '2099-01-01T00:00:00+00:00' },
    { expires_at: '2099-01-01T00:00:00.0001Z' }, { key_fingerprint: 'A'.repeat(64) }, { tool_name: '*' },
    { data_classification: 'Unclassified' }, { credential_id: 123 }, { agent_id: 'bot..1' },
    { destination_tenant_id: [] }, { destination_url: scope.destination },
    ...['https://example.com', 'https://example.com:443/path', 'https://example.com/a/../b', 'https://bad_host/path',
      'https://example.com/a//b', 'https://example.com/%2e', 'https://example.com/a?x'].map(destination => ({ destination })),
  ];
  for (const change of invalid) {
    const body = { ...scope, ...change };
    expect(validExportProposal(body), JSON.stringify(change)).toBe(false);
    const cmd = parse(['policies', 'export-preapprovals', 'add', '--body', JSON.stringify(body)]);
    await expect(manage(client, cmd, { progress() {} })).rejects.toMatchObject({ exit: 2 });
  }
  expect(client._request).not.toHaveBeenCalled();
});

describe('personal Studio confirmations', subprocessTestOptions(5), () => {
  let home, studio, shell;
  const run = (cmd, options) => shell.run(cmd.split(' '), options);
  const propose = async () => {
    const result = await run('policies delete pol_1 --json=id');
    expect(result.code, result.stderr).toBe(5);
    return JSON.parse(result.stdout).confirmation_id;
  };

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'osuite-confirm-'));
    studio = await mockStudio();
    studio.confirmationsEnabled = true;
    shell = terminal(home, home);
    const login = await run('auth login --no-browser --base-url ' + studio.url);
    expect(login.code, login.stderr).toBe(0);
    expect((await run('workspace use org_mock')).code).toBe(0);
    studio.requests.length = 0;
  }, subprocessTestOptions(2).timeout);
  afterEach(async () => {
    await studio.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('sends the exact export fields or JSON body and returns one complete handoff even without --json', async () => {
    const fields = Object.entries(scope).flatMap(([key, value]) => ['--' + key.replaceAll('_', '-'), value]);
    const missingExpiry = fields.slice(0, fields.indexOf('--expires-at'));
    const rejected = await shell.run(['policies', 'export-preapprovals', 'add', ...missingExpiry]);
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain('--expires-at');
    expect(studio.requests).toHaveLength(0);
    for (const [args, tty] of [[fields, false], [['--body', JSON.stringify(scope), '--no-wait'], true],
      [[...fields, '--no-input', '--json=status'], true]]) {
      const result = await shell.run(['policies', 'export-preapprovals', 'add', ...args], { tty });
      expect(result.code, result.stderr).toBe(5);
      const info = JSON.parse(result.stdout);
      expect(info).toMatchObject({ status: 'needs_human', confirmation_id: expect.stringMatching(/^clc_[\w-]{22}$/),
        confirm_url: studio.url + '/cli/confirm#code=' + info.confirm_url.split('#code=')[1],
        expires_in: 600, summary: 'Review export_preapproval.create in org_mock' });
      expect(info.confirm_url.split('#code=')[1]).toMatch(/^[\w-]{43}$/);
      expect(studio.requests.at(-1)).toMatchObject({ path: '/api/policies/export-preapprovals', method: 'POST',
        personal: true, org: 'org_mock', project: false });
      expect(studio.requests.at(-1).body).toEqual(scope);
    }
    expect(shell.opened).toEqual([]);
    expect(studio.requests).toHaveLength(3);
    expect(studio.scopes).toHaveLength(1);
  });

  it('sends JSON text exactly once for policy flags, structured bodies and pre-encoded bodies', async () => {
    const full = { ...policy, active: 0, agent_ids: '["bot"]' };
    const edit = { id: 'pol_1', rules: policy.rules, active: 1, agent_ids: '[]' };
    const cases = [
      ['create', ['--name', policy.name, '--policy-type', policy.policy_type, '--rules', policy.rules], policy],
      ['create', ['--name', policy.name, '--policy-type', policy.policy_type, '--rules', policy.rules,
        '--active', '0', '--agent-ids', '["bot"]', '--no-wait'], full],
      ['create', ['--body', JSON.stringify(full)], full],
      ['edit', [edit.id, '--active', '1', '--agent-ids', '[]', '--rules', policy.rules], edit],
      ['edit', [edit.id, '--body', JSON.stringify({ rules: { threshold: 52 }, active: false, agent_ids: null })],
        { id: edit.id, rules: policy.rules, active: false, agent_ids: null }],
    ];
    for (const [op, args, expected] of cases) {
      const result = await shell.run(['policies', op, ...args]);
      expect(result.code, result.stderr).toBe(5);
      const request = studio.requests.at(-1);
      expect(request).toMatchObject({ method: op === 'create' ? 'POST' : 'PATCH', path: '/api/policies' });
      expect(request.body).toEqual(expected);
      expect(JSON.parse(request.body.rules)).toEqual({ threshold: 52 });
    }
    expect(studio.requests).toHaveLength(cases.length);
  });

  it('forwards policy shapes, binds the edit ID and lets Studio classify changes for the exact target', async () => {
    const body = { name: 'Check risk', policyType: 'risk_threshold', rules: { threshold: 40 }, agentIds: ['bot'] };
    expect((await shell.run(['policies', 'create', '--body', JSON.stringify(body)])).code).toBe(5);
    expect((await run('policies edit pol_1 --name test --rules {"threshold":70}')).code).toBe(5);
    await propose();
    studio.posture.mode = 'strict';
    studio.posture.on_guard_unavailable = 'block';
    const result = await run('runtimes posture set codex observe --agent-id agent_2 --provider local --on-guard-unavailable allow --no-require-signature');
    expect(result.code, result.stderr).toBe(5);
    expect(JSON.parse(result.stdout).status).toBe('needs_human');
    expect(studio.requests).toMatchObject([
      { path: '/api/policies', method: 'POST', body: { name: body.name, policy_type: body.policyType, rules: '{"threshold":40}', agent_ids: '["bot"]' } },
      { path: '/api/policies', method: 'PATCH', body: { name: 'test', id: 'pol_1', rules: '{"threshold":70}' } },
      { path: '/api/policies', method: 'GET' },
      { path: '/api/policies', method: 'DELETE', hasBody: false },
      { path: '/api/runtimes/codex_hooks/posture', method: 'GET' },
      { path: '/api/runtimes/codex_hooks/posture', method: 'POST', revision: expect.any(String) },
    ]);
    expect([...studio.requests[3].query]).toEqual([['id', 'pol_1']]);
    const target = { agent_id: 'agent_2', provider: 'local' };
    for (const request of studio.requests.slice(-2)) expect(Object.fromEntries(request.query)).toEqual(target);
    expect(studio.requests.at(-1).body).toEqual({ ...target, posture: { ...studio.posture, mode: 'observe',
      require_signature: false, on_guard_unavailable: 'allow' } });
    expect(studio.posture.mode).toBe('strict');
    expect(studio.confirmations.size).toBe(4);
    expect((await run('runtimes posture set codex strict')).code).toBe(5); // lateral
    const limited = await run('policies delete pol_1 --json');
    expect([limited.code, errorCode(limited)]).toEqual([1, 'CONFIRMATION_LIMIT']);
    expect(studio.confirmations.size).toBe(5);
  });

  it('rejects invalid inputs and preserves route errors, auth and workspace exit codes', async () => {
    for (const cmd of ['policies edit pol_1 --body {"id":"pol_2","active":0}', 'policies create --body []',
      'policies edit pol_1 --policy-type risk_threshold', 'policies edit pol_1 --rules []', 'policies edit pol_1 --rules {',
      'policies create --name Example --policy-type risk_threshold --rules null', 'policies edit pol_1 --active 2',
      'policies create --name Example --body {}', 'confirmations cancel ../execute', 'confirmations show clc_short',
      'policies export-preapprovals add --tool-name *', 'policies export-preapprovals add --destination http://example.com/x',
      'policies export-preapprovals add --body {"destination":"https://example.com/*"}',
      'policies export-preapprovals add --key-fingerprint bad', 'policies export-preapprovals add --expires-at 2001-01-01T12:00:00Z']) {
      expect((await run(cmd)).code, cmd).toBe(2);
    }
    expect(studio.requests).toHaveLength(0);
    const large = await shell.run(['policies', 'create', '--body', JSON.stringify({ ...policy,
      rules: { threshold: 52, note: '字'.repeat(3500) }, agent_ids: Array(25).fill('字'.repeat(100)) }), '--json']);
    expect([large.code, errorCode(large)]).toEqual([1, 'REQUEST_TOO_LARGE']);
    const bad = await run('policies edit pol_1 --rules {"threshold":101} --json');
    expect([bad.code, errorCode(bad)]).toEqual([1, 'POLICY_INVALID_FIELD']);
    studio.proposalError = 'POLICY_BLOCKED';
    const blocked = await run('policies create --body ' + JSON.stringify(policy) + ' --json');
    expect([blocked.code, errorCode(blocked)]).toEqual([6, 'POLICY_BLOCKED']);
    expect(studio.confirmations.size).toBe(0);
    expect((await run('confirmations list -w org_missing')).code).toBe(4);
    studio.revoked = true;
    expect((await run('confirmations list')).code).toBe(3);
  });

  it('rejects foreign, noncanonical and malformed handoffs before display or launch, and never follows redirects', async () => {
    const other = await mockStudio();
    try {
      const prefix = studio.url + '/cli/confirm';
      for (const url of [other.url + '/cli/confirm' + fragment, studio.url + '/cli/login' + fragment,
        prefix + '#code=short', prefix + '?x=1' + fragment, prefix + fragment + '&next=evil']) {
        studio.proposalResponse = (res, data) => res.writeHead(428).end(JSON.stringify({ ...data, confirm_url: url }));
        const r = await run('policies delete pol_1 --json', { tty: true });
        expect([r.code, errorCode(r), r.stdout]).toEqual([1, 'CONFIRMATION_LINK_INVALID', '']);
        expect(r.stderr).not.toContain(url);
      }
      expect(shell.opened).toEqual([]);
      studio.redirect = other.url + base;
      for (const cmd of ['confirmations wait ' + example, 'confirmations cancel ' + example, 'policies delete pol_1']) {
        expect((await run(cmd)).code).toBe(1);
      }
      expect((await run('confirmations list --base-url ' + other.url)).code).toBe(2);
      expect(other.requests).toHaveLength(0);
    } finally { await other.close(); }
  });

  it('lists, shows and cancels only a pending proposal and never issues a browser request', async () => {
    const id = await propose();
    expect(JSON.parse((await run('confirmations list --json')).stdout).items).toMatchObject([{ id, state: 'pending' }]);
    expect(JSON.parse((await run('confirmations show ' + id + ' --json')).stdout)).toMatchObject({ id, state: 'pending' });
    expect((await run('confirmations show ' + id + ' -w org_other')).code).toBe(1);
    const cancel = await run('confirmations cancel ' + id + ' --json');
    expect(cancel.code).toBe(0);
    expect(JSON.parse(cancel.stdout)).toMatchObject({ id, state: 'cancelled' });
    expect(studio.requests.at(-1)).toMatchObject({ method: 'DELETE', hasBody: false, path: base + '/' + id });
    const again = await run('confirmations cancel ' + id + ' --json');
    expect([again.code, errorCode(again)]).toEqual([1, 'CONFIRMATION_NOT_PENDING']);
    expect((await run('confirmations wait ' + id)).code).toBe(1);
    expect(studio.requests.slice(2).every(r => [base, base + '/' + id].includes(r.path) && r.personal && !r.project)).toBe(true);
  });

  it('returns only the validated fragment, polls through execution and never prints or persists key material', async () => {
    const secret = 'secret-marker-never-log';
    const writes = shell.writes;
    studio.confirmationPolls = [{ state: 'executing' }, { state: 'done', secret,
      result: { status: 201, resource_id: 'key_2', api_key: secret, secret, response: { value: secret } } }];
    const proposal = await run('keys create --role member --label reporting --json', { tty: true });
    expect(proposal.code).toBe(5);
    const handoff = JSON.parse(proposal.stdout);
    expect(handoff.url).toContain(studio.url + '/cli/confirm#code=');
    expect(handoff.summary).toContain('Review key.create');
    expect(shell.opened).toHaveLength(0);
    expect(proposal.stderr).toContain('browser only');
    const result = await run(handoff.resume.slice(7) + ' --wait 10');
    expect(result.code, result.stderr).toBe(0);
    const info = JSON.parse(result.stdout);
    expect(info).toEqual({ status: 'done', confirmation_id: handoff.confirmation_id, resource_id: 'key_2' });
    const statusPath = base + '/' + info.confirmation_id;
    expect(studio.requests).toMatchObject([{ path: '/api/orgs/org_mock/keys', method: 'POST', body: { label: 'reporting', role: 'member' } },
      { method: 'GET', path: statusPath }, { method: 'GET', path: statusPath }]);
    expect(studio.requests.every(r => !r.query.size && r.personal && !r.project)).toBe(true);
    expect(result.stdout + result.stderr).not.toContain(secret);
    for (const cmd of ['confirmations list', 'confirmations show ' + info.confirmation_id]) {
      const r = await run(cmd + ' --json');
      expect(r.stdout).toContain('key_2');
      expect(r.stdout + r.stderr).not.toContain(secret);
    }
    expect(shell.writes).toBe(writes);
    studio.proposalResponse = res => res.writeHead(201).end(JSON.stringify({ api_key: secret }));
    const unexpected = await run('keys create --body {"label":"demo","role":"member"} --debug');
    expect(unexpected.code).toBe(1);
    expect(unexpected.stdout + unexpected.stderr).not.toContain(secret);
    expect(shell.writes).toBe(writes);
    for (const file of fs.readdirSync(home, { recursive: true })) {
      const location = path.join(home, file);
      if (fs.statSync(location).isFile()) expect(fs.readFileSync(location, 'utf8')).not.toContain(secret);
    }
  });

  it('keeps browser instructions off stdout for key creation without waiting', async () => {
    const result = await run('keys create --body {"label":"reports","role":"member"} --no-wait', { tty: true });
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'needs_human', summary: 'Review key.create in org_mock' });
    expect(result.stderr).toContain('browser only');
    expect(shell.opened).toEqual([]);
    expect(studio.requests).toMatchObject([{ method: 'POST', path: '/api/orgs/org_mock/keys', body: { label: 'reports', role: 'member' } }]);
  });

  it('resumes explicitly in a pipe and returns route failures, declines, cancellation and expiry as exit 1', async () => {
    for (const [state, code] of [['failed', 'PASSKEY_REQUIRED'], ['declined', 'CONFIRMATION_DECLINED'],
      ['cancelled', 'CONFIRMATION_CANCELLED'], ['expired', 'CONFIRMATION_EXPIRED']]) {
      const id = await propose();
      studio.confirmationPolls = [{ state, result: { code: 'PASSKEY_REQUIRED' } }];
      const result = await run('confirmations wait ' + id + ' --json');
      expect([result.code, errorCode(result), result.stdout]).toEqual([1, code, '']);
    }
    const id = await propose();
    studio.confirmationPolls = [done];
    const result = await run('confirmations wait ' + id + ' --json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).resource_id).toBe('pol_2');
  });

  it('obeys rate limiting on reads and rejects mismatched or malformed status responses', async () => {
    const id = await propose();
    const cmd = 'confirmations wait ' + id + ' --json --wait 10';
    studio.confirmationPolls = [
      res => res.writeHead(429, { 'retry-after': '2' }).end('{"code":"SLOW_DOWN"}'),
      res => res.writeHead(200).end(JSON.stringify({ ...done, id: example })),
      res => res.writeHead(200).end('secret-marker-invalid-json'),
    ];
    expect((await run(cmd)).code).toBe(1);
    const malformed = await run(cmd);
    expect(malformed.code).toBe(1);
    expect(malformed.stdout + malformed.stderr).not.toContain('secret-marker');
    expect(studio.requests.map(r => r.method)).toEqual(['GET', 'DELETE', 'GET', 'GET', 'GET']);
  });

  it('stops at the 428 deadline without a late poll, and leaves an interrupted proposal pending with a resume command', async () => {
    studio.proposalLifetime = 1;
    const expired = await run('policies delete pol_1 --no-browser', { tty: true });
    expect(expired.code).toBe(1);
    expect(expired.stderr).toContain('CONFIRMATION_EXPIRED');
    expect(studio.requests).toHaveLength(2);
    studio.proposalLifetime = 600;
    let sent = false;
    const paused = await run('policies delete pol_1 --no-browser', { tty: true, onProgress(text, child) {
      if (text.includes('Waiting for confirmation') && !sent) { sent = true; child.kill('SIGINT'); }
    } });
    const id = [...studio.confirmations.keys()].at(-1);
    expect(paused.code).toBe(130);
    expect(paused.stderr).toContain('osuite confirmations wait ' + id);
    expect(studio.confirmations.get(id).state).toBe('pending');
    expect(shell.opened).toEqual([]);
    expect(studio.requests).toHaveLength(4);
  });

  it('uses the v1 link on 503 or 403 and never polls when the flag is off', async () => {
    studio.confirmationsDisabled = true;
    for (const enabled of [true, false]) {
      studio.confirmationsEnabled = enabled;
      const result = await run('policies delete pol_1 --json', { tty: true });
      expect(result.code).toBe(5);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: 'needs_human', studio_url: studio.url + '/policies' });
    }
    expect((await run('confirmations list --json')).code).toBe(5);
    expect(studio.requests.map(r => r.method)).toEqual(['GET', 'DELETE', 'GET', 'DELETE', 'GET']);
    expect(shell.opened).toEqual([]);
  });

  it('waits for a terminal approval in a TTY, without voting, creating proposals or trusting a link in status data', async () => {
    for (const flag of ['--no-input', '--no-wait']) {
      const result = await run('approve act_1 --json ' + flag + ' --base-url ' + studio.url, { tty: true });
      expect(result.code).toBe(5);
      expect(JSON.parse(result.stdout).review_url).toBe(studio.url + '/approvals?action=act_1');
    }
    expect(studio.requests).toHaveLength(2);
    studio.approvalPolls = [
      { approval: { state: 'pending', review_url: 'https://other.example.com' } },
      { approval: { state: 'approved' }, business: { decision: 'allow' } },
      { approval: { state: 'denied' }, business: { decision: 'deny' } },
      { approval: { state: 'pending', expires_at: '2000-01-01T00:00:00Z' } },
    ];
    const allowed = await run('approvals approve act_1 --json --wait 10', { tty: true });
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({ action_id: 'act_1', status: 'approved', decision: 'allow' });
    expect(allowed.stderr).toBe('');
    expect(allowed.stderr).not.toContain('other.example.com');
    for (const code of ['APPROVAL_DENIED', 'APPROVAL_EXPIRED']) {
      const result = await run('approve act_1 --json', { tty: true });
      expect([result.code, errorCode(result)]).toEqual([1, code]);
    }
    expect(studio.requests).toHaveLength(6);
    expect(studio.requests.every(r => r.personal && !r.project && r.method === 'GET' && r.path === '/api/actions/act_1/approval-status')).toBe(true);
    expect(studio.confirmations.size).toBe(0);
  });

  it('uses only the configured project origin for a project status read, and refuses unverified links', async () => {
    expect((await run('auth logout')).code).toBe(0);
    studio.requests.length = 0;
    const env = { OSUITE_API_KEY: studio.key, OSUITE_BASE_URL: studio.url, OSUITE_AGENT_ID: 'mock-agent' };
    const other = await mockStudio();
    try {
      const link = await run('approve act_1 --json --base-url ' + other.url, { tty: true, env });
      expect(link.code).toBe(3);
      expect(link.stdout).toBe('');
      expect(other.requests).toHaveLength(0);
    } finally { await other.close(); }
    expect((await run('approve act_1', { tty: true })).code).toBe(3);
    studio.approvalPolls = [{ approval: { state: 'expired' } }];
    const expired = await run('approve act_1 --json', { tty: true, env });
    expect([expired.code, errorCode(expired)]).toEqual([1, 'APPROVAL_EXPIRED']);
    expect(studio.requests).toMatchObject([{ method: 'GET', path: '/api/actions/act_1/approval-status', project: true, personal: false }]);
  });
});

it('checks the original confirmation URL without parser normalization', () => {
  const origin = 'https://studio.example';
  const valid = { confirmation_id: example, confirm_url: origin + '/cli/confirm' + fragment, expires_in: 600, summary: 'Review' };
  expect(proposal(origin, valid)).toMatchObject(valid);
  for (const url of ['https://alice@studio.example/cli/confirm', origin + '/other/../cli/confirm',
    origin + '/cli/confirm/', origin + '/cli/confirm?', origin + '/cli/confirm\n', origin + '/cli/confirm%23']) {
    expect(() => proposal(origin, { ...valid, confirm_url: url + fragment })).toThrow('CONFIRMATION_LINK_INVALID');
  }
  for (const invalid of [{ confirmation_id: 'clc_x' }, { expires_in: -1 }, { expires_in: 601 }, { summary: {} }]) {
    expect(() => proposal(origin, { ...valid, ...invalid })).toThrow();
  }
});

describe('confirmation polling clock', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.useRealTimers(); });
  const pending = { id: example, state: 'pending', expires_at: new Date(600000).toISOString() };

  it('does not poll when the expiry timer wakes one millisecond early', async () => {
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce((fn, ms) => schedule(fn, ms - 1));
    const client = { workspace: 'org_mock', http: vi.fn(async () => Response.json(pending)) };
    try {
      const result = expect(waitForConfirmation(client, example, {}, vi.fn(), { deadline: 1000 }))
        .rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
      await vi.advanceTimersByTimeAsync(1000);
      await result;
      expect(client.http).not.toHaveBeenCalled();
    } finally { timer.mockRestore(); }
  });

  it('starts at two seconds, backs off to ten and honors both forms of Retry-After', async () => {
    const times = [];
    const client = { workspace: 'org_mock', async http(path) {
      expect(path).toBe(base + '/' + example);
      times.push(Date.now() / 1000);
      if (times.length === 1) throw Object.assign(new Error('slow down'), { status: 429, retryAfter: '6' });
      if (times.length === 3) return Response.json(pending, { headers: { 'retry-after': new Date(30000).toUTCString() } });
      return Response.json(times.length === 5 ? { ...pending, ...done } : pending);
    } };
    const data = vi.fn();
    const result = waitForConfirmation(client, example, { data }, vi.fn(), { deadline: 600000 });
    await vi.advanceTimersByTimeAsync(40000);
    await result;
    expect(times).toEqual([2, 8, 16, 30, 40]);
    expect(data).toHaveBeenCalledWith(expect.objectContaining({ resource_id: 'pol_2' }), expect.stringContaining('pol_2'));
  });

  it('honors an initial Retry-After and a shortened expiry without another read', async () => {
    const client = { workspace: 'org_mock', http: vi.fn(async () => Response.json({
      ...pending, state: 'executing', expires_at: new Date(6000).toISOString(),
    })) };
    const result = expect(waitForConfirmation(client, example, {}, vi.fn(), { deadline: 600000, retryAfter: '5' }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED', exit: 1 });
    await vi.advanceTimersByTimeAsync(4999);
    expect(client.http).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1001);
    await result;
    expect(client.http).toHaveBeenCalledTimes(1);
  });
});

it('shows the unused field names when a policy is saved, without passing through unrelated results', async () => {
  const data = vi.fn();
  const result = { resource_id: 'pol_2', ignored_fields: ['team_ticket'], raw_key: 'private' };
  const client = { http: async () => Response.json({ id: example, state: 'done', operation: 'policy.create', result }) };
  await waitForConfirmation(client, example, { data }, () => {});
  expect(data).toHaveBeenCalledWith({ status: 'done', confirmation_id: example, resource_id: 'pol_2',
    ignored_fields: ['team_ticket'] }, expect.stringContaining('team_ticket'));
});
