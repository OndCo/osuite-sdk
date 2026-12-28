import { createPrivateKey } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readCredentialFile } from './runtime/credentials.mjs';
import { safeId } from './runtime/protocol.mjs';
import { DEFAULT_BASE_URL } from './cli/deviceConnect.mjs';

// The SDK also reads launcher and cache settings directly in this child process.
for (const name of Object.keys(process.env)) {
  if (/^(?:OSUITE|DASHCLAW)_/i.test(name)) delete process.env[name];
}

export const home = homedir();
export const file = '.osuite/claude-plugin/connection.json';
export const read = name => readCredentialFile(home, name, { checkGit: false, maxBytes: 65536 });
export const conflict = 'Remove the other OSuite hooks before connecting this plugin, or disable the plugin. For managed hooks, contact your administrator.';

export function validate(env) {
  if (env?.OSUITE_BASE_URL !== DEFAULT_BASE_URL || !safeId(env.OSUITE_AGENT_ID)
      || env.OSUITE_RUNTIME_ADAPTER_ID !== 'claude_code_hooks' || typeof env.OSUITE_PRIVATE_KEY_BASE64 !== 'string'
      || typeof env.OSUITE_API_KEY !== 'string' || !/^[!-~]+$/.test(env.OSUITE_API_KEY)) throw new Error('Invalid credential');
  createPrivateKey(Buffer.from(env.OSUITE_PRIVATE_KEY_BASE64, 'base64'));
  return env;
}

export function connection() {
  const saved = read(file);
  if (saved !== null) return validate(JSON.parse(saved));
  if (read(file + '.pending') !== null) throw new Error('Pairing incomplete');
  return null;
}

function optional(read) {
  try { return read(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Our own hooks by the name of their script, whatever starts it. Another tool may
// live in a folder called osuite.
function osuiteHook(hook) {
  const line = [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].join(' ');
  return /osuite_(?:pretool|posttool|session|stop)\.(?:mjs|py)(?![\w.-])/.test(line)
    || /[\\/]osuite[\\/](?:\S*[\\/])?(?:managed-hook\.mjs|windows-launch\.ps1)/i.test(line);
}

// Settings can veto a second installation. They cannot prove a hook actually ran.
export function overlap() {
  const managed = { darwin: '/Library/Application Support/ClaudeCode', win32: 'C:\\Program Files\\ClaudeCode',
    linux: '/etc/claude-code' }[process.platform];
  const config = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const paths = new Set([join(config, 'settings.json'), join(config, 'remote-settings.json')]);
  if (managed) {
    paths.add(join(managed, 'managed-settings.json'));
    const parts = join(managed, 'managed-settings.d');
    for (const name of optional(() => readdirSync(parts)) || []) if (name.endsWith('.json')) paths.add(join(parts, name));
  }
  for (const start of [process.env.CLAUDE_PROJECT_DIR, process.cwd()].filter(Boolean)) {
    for (let dir = resolve(start); dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
      for (const name of ['settings.json', 'settings.local.json']) paths.add(join(dir, '.claude', name));
    }
  }
  for (const path of paths) {
    const text = optional(() => readFileSync(path, 'utf8'));
    if (!text) continue;
    const settings = JSON.parse(text);
    const hooks = Object.values(settings?.hooks || settings?.settings?.hooks || {});
    if (hooks.flat().flatMap(group => group?.hooks || []).some(osuiteHook)) return true;
  }
  return false;
}
