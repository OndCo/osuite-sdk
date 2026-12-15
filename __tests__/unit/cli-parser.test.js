import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { parse } from '../../sdk/cli/parser.mjs';
import { registry } from '../../sdk/cli/registry.mjs';
import { completion } from '../../sdk/cli/completion.mjs';
import { selectFields } from '../../sdk/cli/output.mjs';

it('resolves global flags, short names, negation, terminators and repeated values', () => {
  const request = parse(['--json', '-C', 'demo', 'connect', 'claude-code', '--no-force', '--agent-id=a', '-q', '--no-browser']);
  expect(request.entry.path).toBe('connect claude');
  expect(request.opts).toMatchObject({ project: 'demo', json: true, quiet: true, 'no-browser': true });
  expect(request.args).toMatchObject({ force: false, 'agent-id': 'a' });
  expect(parse(['explain', '--', '--help', '-h'])).toMatchObject({ help: false, args: { _: ['--help', '-h'] } });
  expect(parse(['login', '--runtimes=sdk', '--runtimes', 'claude']).args.runtimes).toBe('claude');
  expect(parse(['codex', 'exec', '--model=x', '--', '--help']).raw).toEqual(['--model', 'x', '--', '--help']);
  expect(parse(['--json', 'approvals']).opts.json).toBe(true);
  expect(selectFields([{ a: 0, b: 1, c: 2 }, { b: 4 }], 'a,b')).toEqual([{ a: 0, b: 1 }, { b: 4 }]);
});

it('publishes registry metadata, structured errors and help topics', () => {
  const run = (...args) => spawnSync(process.execPath, ['sdk/cli.js', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  expect(JSON.parse(run('help', '--json').stdout)).toEqual(registry);
  for (const topic of ['agents', 'exit-codes', 'json', 'environment']) expect(run('help', topic).status).toBe(0);
  const invalid = run('--json', 'login', '--no-browsre');
  expect([invalid.status, invalid.stdout]).toEqual([2, '']);
  expect(JSON.parse(invalid.stderr).error.message).toContain('Did you mean "--no-browser"?');
  const missing = run('approvals', '--json');
  expect([missing.status, missing.stdout]).toEqual([3, '']);
  expect(JSON.parse(missing.stderr).error).toMatchObject({ code: 'NOT_CONNECTED', next: ['osuite login'] });
});

for (const shell of ['bash', 'zsh', 'fish', 'powershell']) {
  it(`generates ${shell} completion from command paths`, () => {
    const script = completion(shell);
    expect(script).toContain('checkpoint verify-cohort');
    expect(script).toContain('--base-url');
    if (shell === 'powershell') return;
    const result = spawnSync(shell, ['-n'], { input: script, encoding: 'utf8' });
    if (result.error?.code === 'ENOENT' && shell !== 'bash') return;
    expect(result.status, result.stderr).toBe(0);
  });
}

