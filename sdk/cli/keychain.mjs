// Only the personal CLI imports this module. Secrets travel over anonymous
// pipes. Never propagate subprocess errors (they can contain echoed input).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const service = 'ai.osuite.cli';
const unavailable = () => Object.assign(new Error('Cannot access the system credential store.'), {
  code: 'SECURE_STORE_UNAVAILABLE', exit: 3,
  hint: 'Unlock macOS Keychain or Windows Credential Manager, or install secret-tool and unlock Linux Secret Service. Without a store, use project credentials from the environment.',
  next: ['osuite auth login', 'osuite help agents'],
});

function run(file, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 30000, maxBuffer: 32768, windowsHide: true },
      (err, stdout) => err ? reject(unavailable()) : resolve(stdout.trim()));
    child.stdin.on('error', () => reject(unavailable()));
    child.stdin.end(input);
  });
}

async function command(op, account, data) {
  if (!/^[a-f0-9-]{36}$/.test(account)) throw unavailable();
  if (process.platform === 'darwin') {
    const bin = '/usr/bin/security';
    const attrs = ['-a', account, '-s', service];
    // Interactive mode reads the command from stdin. Its input consists only
    // of constants, a UUID and base64url (no shell, quoting or extra commands).
    if (op === 'write') return run(bin, ['-i'], 'add-generic-password -U ' + attrs.join(' ') + ' -w ' + data + '\n');
    return run(bin, op === 'read' ? ['find-generic-password', ...attrs, '-w'] : ['delete-generic-password', ...attrs]);
  }
  if (process.platform === 'linux') {
    const attrs = ['service', service, 'account', account];
    const args = op === 'write' ? ['store', '--label=OSuite CLI'] : [op === 'read' ? 'lookup' : 'clear'];
    return run('/usr/bin/secret-tool', [...args, ...attrs], data);
  }
  if (process.platform === 'win32') {
    const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return run(ps, ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./credential.ps1', import.meta.url)),
      op, service + '/' + account], data);
  }
  throw unavailable();
}

export async function save(account, pair) {
  const encoded = Buffer.from(JSON.stringify(pair)).toString('base64url');
  await command('write', account, encoded);
  // security -i can exit successfully even on an individual command failure.
  if (await command('read', account) !== encoded) throw unavailable();
}
export async function load(account) {
  try {
    return JSON.parse(Buffer.from(await command('read', account), 'base64url'));
  } catch { throw unavailable(); }
}
export const erase = account => command('delete', account);
export async function checkStore() {
  const probe = randomUUID();
  await save(probe, { probe });
  await erase(probe);
}
