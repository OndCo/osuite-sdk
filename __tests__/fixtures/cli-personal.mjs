import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function terminal(home, cwd, cli = path.resolve('sdk/cli.js')) {
  const keyring = new Map();
  const helper = fileURLToPath(new URL('./cli-store.cjs', import.meta.url));
  const state = { locked: false, helpers: 0, size: () => keyring.size };
  state.run = (args, { env, onProgress, stopAfter } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', helper, cli, ...args], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], cwd,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, XDG_CONFIG_HOME: path.join(home, '.config'), ...env },
    });
    let stdout = '', stderr = '', stop = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('CLI timed out')); }, 30000);
    child.on('message', ({ op, key, data }) => {
      state.helpers++;
      if (state.locked) return child.send({ error: true });
      if (op === 'write') keyring.set(key, data);
      else if (op === 'delete') keyring.delete(key);
      else if (op !== 'read') return child.send({ error: true });
      child.send({ value: op === 'read' ? keyring.get(key) : '' });
    });
    child.stdout.on('data', text => {
      stdout += text;
      if (stopAfter && !stop && stdout.trim().split('\n').length >= stopAfter) { stop = true; child.kill('SIGINT'); }
    });
    child.stderr.on('data', text => { stderr += text; onProgress?.(stderr); });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (/osuite_cli_(at|rt|dc)_/.test(stdout + stderr)) return reject(Error('Secret in CLI output'));
      resolve({ code, stdout, stderr });
    });
  });
  return state;
}
