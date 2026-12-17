import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { subprocessTimeout } from './subprocess-timeout.mjs';

export function terminal(home, cwd, cli = path.resolve('sdk/cli.js')) {
  const keyring = new Map();
  const helper = fileURLToPath(new URL('./cli-store.cjs', import.meta.url));
  const state = { locked: false, helpers: 0, writes: 0, opened: [], size: () => keyring.size };
  state.run = (args, { env, onProgress, stopAfter, tty } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', helper, cli, ...args], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], cwd,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, XDG_CONFIG_HOME: path.join(home, '.config'),
        ...(tty && { OSUITE_FIXTURE_TTY: '1', DISPLAY: ':test' }), ...env },
    });
    let stdout = '', stderr = '', stop = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('CLI timed out')); }, subprocessTimeout);
    child.on('message', ({ op, key, data }) => {
      if (op === 'browser') return state.opened.push(data);
      state.helpers++;
      if (state.locked) return child.send({ error: true });
      if (op === 'write') { state.writes++; keyring.set(key, data); }
      else if (op === 'delete') keyring.delete(key);
      else if (op !== 'read') return child.send({ error: true });
      child.send({ value: op === 'read' ? keyring.get(key) : '' });
    });
    child.stdout.on('data', text => {
      stdout += text;
      if (stopAfter && !stop && stdout.trim().split('\n').length >= stopAfter) { stop = true; child.kill('SIGINT'); }
    });
    child.stderr.on('data', text => { stderr += text; onProgress?.(stderr, child); });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (/osuite_cli_(at|rt|dc)_/.test(stdout + stderr)) return reject(Error('Secret in CLI output'));
      resolve({ code, stdout, stderr });
    });
  });
  return state;
}
