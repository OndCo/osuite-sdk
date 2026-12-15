import { expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const cli = path.resolve('sdk/cli.js');
const pkg = JSON.parse(fs.readFileSync('sdk/package.json', 'utf8'));
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'osuite-imports-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: root,
    env: { PATH: process.env.PATH, HOME: root, NODE_PATH: path.join(root, 'shared', 'node_modules') } });
}

it('builds the same ID across processes and separates validation fields on stderr', () => {
  const args = ['ids', 'build', '--intent', 'invoice:42', '--version', '1', '--sequence', '1'];
  const result = run(...args);
  expect(result.status).toBe(0);
  const operationId = result.stdout.trim();
  expect(operationId).toMatch(/^op_[a-f0-9]{64}$/);
  expect(JSON.parse(run(...args, '--json').stdout)).toEqual({ ok: true, operationId });
  expect(JSON.parse(run('ids', 'check', '--json', operationId).stdout)).toEqual({ ok: true, operationId });
  for (const id of ['x3:case:ref:1', 'ev2:case:ref:1', '.dot', 'a..b', 'a'.repeat(129), '退款']) {
    const error = run('ids', 'check', id, '--json');
    expect([error.status, error.stdout]).toEqual([2, '']);
    expect(JSON.parse(error.stderr).error).toMatchObject({ code: 'INVALID_OPERATION_ID', path: 'operationId',
      message: expect.any(String), hint: expect.any(String), next: expect.any(Array) });
  }
  for (const invalid of [['ids', 'check'], [...args, 'extra'], args.slice(0, -2), [...args, '--sequence=1.5']]) {
    expect(run(...invalid).status).toBe(2);
  }
});

it('resolves each ESM export from the requested directory, ignoring NODE_PATH and missing targets', () => {
  const shared = path.join(root, 'shared');
  fs.mkdirSync(path.join(shared, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.resolve('sdk'), path.join(shared, 'node_modules', pkg.name), 'dir');
  const command = ['doctor', '--imports'];
  const missing = run(...command);
  expect(missing.status).toBe(1);
  expect(missing.stdout).toContain('FAIL  osuite/governed-tools  ERR_MODULE_NOT_FOUND');
  const entries = Object.keys(pkg.exports).map(key => pkg.name + key.slice(1));
  for (const from of [shared, path.resolve('sdk')]) {
    const result = run(...command, '--from', from, '--json');
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, checks: entries.map(specifier => ({ specifier, status: 'ok' })) });
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(root, 'osuite.js'), 'throw Error("must not evaluate")');
  const broken = run(...command, '--json');
  expect(broken.status).toBe(1);
  expect(JSON.parse(broken.stderr).error).toMatchObject({ code: 'DIAGNOSIS_FAILED', message: expect.stringContaining('ERR_MODULE_NOT_FOUND') });
  expect(JSON.parse(broken.stdout)).toMatchObject({ ok: false, checks: expect.arrayContaining([
    { specifier: 'osuite', status: 'ok' },
    { specifier: 'osuite/receipt', status: 'fail', code: 'ERR_MODULE_NOT_FOUND' },
  ]) });
  expect(run(...command, '--runtime', 'sdk').status).toBe(2);
  expect(run('doctor', '--from', shared).status).toBe(2);
});
