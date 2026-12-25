import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { loadRuntimeConfig } from './runtime/config.mjs';
import { canonicalJson, createApiClient, sha256 } from './runtime/protocol.mjs';
import { emitRuntimeEvent, openSession } from './runtime/hook.mjs';
import { createStateStore } from './runtime/state.mjs';

const review = 'Open codex in this project, trust the workspace if prompted, then use /hooks to review and trust the OSuite entries.';
const expected = { PreToolUse: 'preToolUse', PostToolUse: 'postToolUse', SessionStart: 'sessionStart', Stop: 'stop' };

function listNativeHooks({ projectRoot, env }) {
  return new Promise(resolve => {
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: projectRoot, env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    let finished = false;
    let bytes = 0;
    const finish = value => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.destroy();
      child.kill();
      resolve(value);
    };
    const timeout = setTimeout(() => finish(null), 3000);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 524288) finish(null); });
    lines.on('line', line => {
      if (finished) return;
      try {
        const reply = JSON.parse(line);
        if (reply.id === 2) finish(reply.result?.data?.find(entry => entry.cwd === projectRoot) || null);
      } catch { finish(null); }
    });
    const messages = [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'osuite', version: '1' }, capabilities: { experimentalApi: true } } },
      { method: 'initialized' },
      { id: 2, method: 'hooks/list', params: { cwds: [projectRoot] } },
    ];
    child.stdin.write(messages.map(message => JSON.stringify(message) + '\n').join(''));
  });
}

export async function inspectCodexTrust({ projectRoot, installation, env = process.env, listHooks = listNativeHooks }) {
  if (!installation?.pretool) return { status: 'missing', guidance: 'Run osuite connect codex in this project.' };
  if (!installation.hostEnabled) return { status: 'disabled', guidance: 'Review the project hook enablement in Codex.' };
  const root = fs.realpathSync(projectRoot);
  const settings = installation.settingsFile || path.join(root, '.codex/hooks.json');
  const registrations = installation.diagnostics?.registrations || [];
  if (installation.diagnostics?.status !== 'current' || !(installation.settingsFile ? fs.statSync : fs.lstatSync)(settings, { throwIfNoEntry: false })?.isFile()
      || Object.keys(expected).some(event => registrations.filter(hook => hook.event === event).length !== 1)) {
    return { status: 'modified', guidance: 'Verify the installed OSuite hook files, then review their trust in Codex with /hooks.' };
  }
  const native = await listHooks({ projectRoot: root, env });
  if (!Array.isArray(native?.hooks)) return { status: 'unavailable', guidance: 'Use a Codex CLI that supports hooks/list, then run osuite doctor.' };
  const current = registrations.filter(hook => Object.hasOwn(expected, hook.event)).map(hook => native.hooks.find(entry =>
    (entry.sourcePath === settings || (installation.settingsFile && entry.sourcePath === fs.realpathSync(settings))) && entry.eventName === expected[hook.event] && entry.command === hook.command));
  if (current.some(hook => hook?.trustStatus === 'modified')) return { status: 'modified', guidance: review };
  if (current.some(hook => !hook || !hook.enabled || hook.async || hook.matcher || !['trusted', 'managed'].includes(hook.trustStatus))) {
    return { status: 'untrusted', guidance: review };
  }
  return { status: 'trusted', fingerprint: sha256(canonicalJson(current.map(hook => hook.currentHash || hook.command))) };
}

export async function auditCodexTrust(projectRoot, env, trust) {
  try {
    const config = loadRuntimeConfig({ host: 'codex', installDir: path.join(projectRoot, '.codex'), env });
    if (!config.apiKey || !config.baseUrl) return;
    const store = createStateStore(config);
    const sessionId = `codex-trust-${sha256(fs.realpathSync(projectRoot)).slice(0, 32)}`;
    const key = `trust:${sessionId}`;
    const current = { status: trust.status, fingerprint: trust.fingerprint || null };
    const previous = store.read(key);
    if (canonicalJson(previous) === canonicalJson(current)) return;
    const api = createApiClient(config);
    await openSession(api, config, { session_id: sessionId }, store);
    const response = await emitRuntimeEvent(api, config, { runtime_session_id: sessionId }, 'hook_trust_changed', null,
      { previous: previous?.status || null, ...current });
    if (response.ok && response.body?.ok) store.write(key, current);
  } catch { /* The current trust verdict is still printed locally. */ }
}

export function codexExecArguments(args) {
  const flagValues = new Set(['--model', '--sandbox']);
  const flags = new Set(['--json', '--ephemeral', '--skip-git-repo-check']);
  let prompt = false;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === '--') return args.length === index + 2 && !prompt;
    if (flags.has(value) && !prompt) continue;
    if (flagValues.has(value) && !prompt && args[index + 1] && !args[index + 1].startsWith('-')) {
      const option = args[++index];
      if (value === '--sandbox' && !['read-only', 'workspace-write'].includes(option)) return false;
      continue;
    }
    if (value.startsWith('-') || prompt || ['resume', 'review'].includes(value)) return false;
    prompt = true;
  }
  return prompt;
}
