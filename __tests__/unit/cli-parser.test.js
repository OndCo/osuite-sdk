import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { parse } from '../../sdk/cli/parser.mjs';
import { registry, sections, helpText } from '../../sdk/cli/registry.mjs';
import { completion } from '../../sdk/cli/completion.mjs';
import { selectFields } from '../../sdk/cli/output.mjs';
import { supportsHybridReceipts } from '../../sdk/receipt-crypto.mjs';

it('resolves global flags, short names, negation, terminators and repeated values', () => {
  const request = parse(['--json', '-C', 'demo', 'connect', 'claude-code', '--no-force', '--agent-id=a', '-q', '--no-browser']);
  expect(request.entry.path).toBe('connect claude');
  expect(request.opts).toMatchObject({ project: 'demo', json: true, quiet: true, 'no-browser': true });
  expect(request.args).toMatchObject({ force: false, 'agent-id': 'a' });
  expect(parse(['explain', '--', '--help', '-h'])).toMatchObject({ help: false, args: { _: ['--help', '-h'] } });
  expect(parse(['login', '--runtimes=sdk', '--runtimes', 'claude']).args.runtimes).toBe('claude');
  expect(parse(['codex', 'exec', '--model=x', '--', '--help']).raw).toEqual(['--model', 'x', '--', '--help']);
  expect(parse(['--json', 'approvals']).opts.json).toBe(true);
  expect(parse(['checkpoint', 'verify-workspace', '--json']).raw).toEqual(['--json']);
  expect(selectFields([{ a: 0, b: 1, c: 2 }, { b: 4 }], 'a,b')).toEqual([{ a: 0, b: 1 }, { b: 4 }]);
});

const run = (...args) => spawnSync(process.execPath, ['sdk/cli.js', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/nonexistent/osuite-test' } });

it('publishes registry metadata, structured errors and help topics', () => {
  expect(JSON.parse(run('help', '--json').stdout)).toEqual(registry);
  // Offline window checks need Node 24. Older versions say so before reading any file.
  const absent = ['expected', 'keys', 'heads', 'index', 'files'].flatMap(name => ['--' + name, '/nonexistent']);
  expect(JSON.parse(run('checkpoint', 'verify-workspace', ...absent, '--json').stdout)).toMatchObject({ verified: false,
    ...(supportsHybridReceipts() ? { class: 'input', code: 'ENOENT' } : { class: 'runtime', code: 'ML_DSA_RUNTIME_UNAVAILABLE' }) });
  const metadata = Object.fromEntries(registry.map(entry => [entry.path, entry]));
  expect(metadata).toMatchObject({
    'ids build': { auth: 'none' }, 'ids check': { auth: 'none' },
    'decisions explain': { auth: 'personal or project' },
    'policies preview-amount': { auth: 'personal or project', offlineFlag: 'local' },
    'approvals approve': { auth: 'personal or project' }, 'approvals deny': { auth: 'personal' },
    'confirmations wait': { auth: 'personal', positional: 'id' }, 'confirmations list': { auth: 'personal' },
    doctor: { auth: 'both', offlineFlag: 'imports' },
  });
  for (const topic of ['agents', 'identities', 'exit-codes', 'json', 'environment']) expect(run('help', topic).status).toBe(0);
  const invalid = run('--json', 'login', '--no-browsre');
  expect([invalid.status, invalid.stdout]).toEqual([2, '']);
  expect(JSON.parse(invalid.stderr).error.message).toContain('Did you mean "--no-browser"?');
  const missing = run('approvals', '--json');
  expect([missing.status, missing.stdout]).toEqual([3, '']);
  expect(JSON.parse(missing.stderr).error).toMatchObject({ code: 'NOT_CONNECTED', next: ['osuite setup --json', 'osuite login --json'], retryable: false });
});

it('distinguishes receipt verification from a human handoff in a short agent guide', () => {
  const guide = JSON.parse(run('help', 'agents', '--json').stdout);
  expect(guide.exit_codes[5]).toContain('handoff');
  expect(guide.receipt_verification_exit_codes[5]).toContain('evidence');
  expect(run('help', 'agents').stdout.trim().split('\n').length).toBeLessThanOrEqual(60);
});

for (const shell of ['bash', 'zsh', 'fish', 'powershell']) {
  it(`generates ${shell} completion from command paths`, () => {
    const script = completion(shell);
    expect(script).toContain('checkpoint verify-cohort');
    expect(script).toContain('--base-url');
    expect(script).toContain('--workspace');
    expect(script).toContain('policies export-preapprovals revoke');
    for (const token of ['confirmations list', 'confirmations show', 'confirmations wait', 'confirmations cancel',
      '--no-wait', '--body', '--active', '--agent-ids', '--destination', '--tool-name', '--data-classification', '--agent-id', '--credential-id',
      '--key-fingerprint', '--destination-tenant-id', '--expires-at']) expect(script).toContain(token);
    expect(script).toContain('runtimes posture set');
    for (const name of ['ids build', 'ids check', 'decisions explain', 'policies preview-amount', '--imports', '--from', '--local']) {
      expect(script).toContain(name);
    }
    if (shell === 'powershell') return;
    const result = spawnSync(shell, ['-n'], { input: script, encoding: 'utf8' });
    if (result.error?.code === 'ENOENT' && shell !== 'bash') return;
    expect(result.status, result.stderr).toBe(0);
  });
}

it('groups every top-level command once and handles personal selectors and multiple positionals', () => {
  const text = helpText(null, 'test');
  const titles = Object.keys(sections);
  expect(titles).toEqual(['Get started', 'Govern', 'Proofs', 'Account', 'More']);
  expect(text.split('\n').filter(line => titles.includes(line))).toEqual(titles);
  expect(Object.values(sections).join(' ').split(' ').sort()).toEqual(registry.filter(c => !c.path.includes(' ')).map(c => c.path).sort());
  expect(registry.every(c => sections[c.section]?.split(' ').includes(c.handler))).toBe(true);
  expect(parse(['-w', 'a', 'policies', 'export-preapprovals', 'revoke', 'exp_1', '--version', '3']))
    .toMatchObject({ opts: { workspace: 'a' }, args: { _: ['exp_1'], version: '3' } });
  expect(parse(['runtimes', 'posture', 'set', '--json', 'codex', 'strict']).args._).toEqual(['codex', 'strict']);
  expect(() => parse(['-w', 'a', 'status', '--workspace=b'])).toThrow('one workspace');
});
