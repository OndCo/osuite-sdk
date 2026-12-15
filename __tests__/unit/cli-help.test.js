import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { topics } from '../../sdk/cli/parser.mjs';
import { paths } from '../../sdk/cli/registry.mjs';

const original = [
  'ids', 'ids check', 'ids build', 'decisions explain', 'policies preview-amount',
  ...'help version login test demo doctor mcp try status explain approvals review approve deny adapters coverage adapter receipt checkpoint external connect codex init'.split(' '),
  'adapters status', 'adapters coverage', 'coverage status', 'coverage coverage', 'adapter init', 'adapter test', 'adapter deploy',
  'receipt emit', 'receipt sample', 'receipt verify', 'checkpoint witness', 'checkpoint verify', 'checkpoint verify-cohort',
  'external status', 'external providers', 'external configure', 'external disable', 'codex exec',
];

function snapshot(dir) {
  return fs.readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return [name, stat.mode, stat.mtimeMs, stat.isDirectory() ? snapshot(file) : fs.readFileSync(file).toString('hex')];
  });
}
function run(root, args) {
  return spawnSync(process.execPath, ['--require', path.resolve('__tests__/fixtures/cli-deny.cjs'), path.resolve('sdk/cli.js'), ...args], {
    cwd: path.join(root, 'project'), env: { PATH: process.env.PATH, HOME: root }, encoding: 'utf8', timeout: 5000,
  });
}
it('keeps all original and registered help paths offline and read-only', { timeout: 120000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osuite-help-'));
  try {
    fs.mkdirSync(path.join(root, 'project'));
    fs.writeFileSync(path.join(root, 'project/package.json'), '{}');
    const before = snapshot(root);
    for (const name of new Set([...original, ...paths.keys()])) {
      expect(paths.has(name), name).toBe(true);
      const words = name.split(' ');
      for (const args of [[...words, '--help'], [...words, '-h'], ['help', ...words]]) {
        const result = run(root, args);
        expect([result.status, result.stderr], args.join(' ')).toEqual([0, '']);
        expect(result.stdout.trim(), name).not.toBe('');
        if (name !== 'help' && !name.startsWith('-')) expect(result.stdout).toContain(paths.get(name).path);
        expect(snapshot(root)).toEqual(before);
      }
    }
    for (const topic of Object.keys(topics)) {
      const result = run(root, ['help', topic, '--json']);
      expect([result.status, result.stderr], topic).toEqual([0, '']);
      expect(JSON.parse(result.stdout).topic).toBe(topic);
      expect(snapshot(root)).toEqual(before);
    }
    for (const args of [['doctor', '--imports', '--from', 'absent', '--help'],
      ['policies', 'preview-amount', '--local', 'absent.mjs', '-h']]) {
      const result = run(root, args);
      expect([result.status, result.stderr]).toEqual([0, '']);
      expect(snapshot(root)).toEqual(before);
    }
    for (const args of [['doctro'], ['adapter', 'tset'], ['help', 'connect', 'codx']]) {
      const result = run(root, args);
      expect([result.status, result.stdout]).toEqual([2, '']);
      expect(result.stderr).toMatch(/Did you mean "(doctor|test|codex)"\?\nRun "osuite help" for all commands\.\n$/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
