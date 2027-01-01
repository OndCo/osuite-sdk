import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { loadRuntimeConfig } from './runtime/config.mjs';
import { createApiClient, safeId } from './runtime/protocol.mjs';
import { createStateStore } from './runtime/state.mjs';
import { recordOutcome } from './runtime/outcome.mjs';
import { resolveRemotePosture } from './runtime/posture.mjs';
import { inspectCodexTrust } from './codexTrust.mjs';

export function nativeCodexResult(item) {
  if (!safeId(item?.id) || !['commandExecution', 'mcpToolCall', 'fileChange'].includes(item.type)) return null;
  if (item.status === 'declined' || item.status === 'cancelled') {
    return { status: 'cancelled', summary: 'Codex reported that execution was declined or cancelled.' };
  }
  if (item.type === 'commandExecution' && Number.isSafeInteger(item.exitCode)) {
    return { status: item.exitCode === 0 && item.status === 'completed' ? 'completed' : 'failed',
      summary: `Codex reported process exit code ${item.exitCode}.` };
  }
  if (item.status === 'failed') {
    return { status: 'failed', summary: 'Codex reported a failed tool result without a process exit code.' };
  }
  if (item.status === 'completed' && item.type !== 'commandExecution') {
    return { status: 'completed', summary: 'Codex reported a terminal tool result.', response: item.result };
  }
  return null;
}

export async function runCodexExec(projectRoot, args, env, installation, { strict = true } = {}) {
  const options = { sandbox: 'read-only', ephemeral: false };
  const json = args.includes('--json');
  let prompt;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--model') options.model = args[++index];
    else if (arg === '--sandbox') options.sandbox = args[++index];
    else if (arg === '--ephemeral') options.ephemeral = true;
    else if (arg === '--') { prompt = args[index + 1]; break; }
    else if (!arg.startsWith('-')) prompt = arg;
  }
  if (strict) env = { ...env, OSUITE_HOOK_MODE: 'strict' };
  const config = loadRuntimeConfig({ host: 'codex', installDir: path.join(installation.root || projectRoot, '.codex'), env, ...(installation.root && { scope: 'user' }) });
  const store = createStateStore(config);
  const api = createApiClient(config);
  if (strict) {
    const remote = await resolveRemotePosture(config, { api, store });
    if (!remote.available || remote.blocked || !['enforce', 'strict'].includes(remote.posture.mode)
        || remote.posture.on_guard_unavailable !== 'block') {
      process.stderr.write(JSON.stringify({
        type: 'osuite.governance_status', host: 'codex', status: 'blocked', mode: 'strict', hook_trust: 'trusted',
        reason: 'runtime_posture_not_enforcing', message: 'Set Codex to enforce with guard failures blocked in Studio, then run osuite doctor.',
      }) + '\n');
      return 2;
    }
  }
  const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
    cwd: projectRoot, env, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = new Promise(resolve => {
    child.on('error', () => resolve(1));
    child.on('close', code => resolve(code ?? 1));
  });
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  const messages = createInterface({ input: child.stdout });
  child.stdin.on('error', () => {});
  let threadId;
  let turnId;
  const startup = setTimeout(() => child.kill(), 12000);
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'osuite', version: '1' }, capabilities: { experimentalApi: true } } });
    for await (const line of messages) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && message.error) {
        process.stderr.write(`[OSuite] Codex request failed (${message.error.code}).\n`);
        return 1;
      }
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'thread/start', params: { cwd: projectRoot, approvalPolicy: 'never', ...options } });
      } else if (message.id === 2 && safeId(message.result?.thread?.id)) {
        threadId = message.result.thread.id;
        send({ id: 3, method: 'hooks/list', params: { cwds: [projectRoot] } });
      } else if (message.id === 3) {
        const trust = await inspectCodexTrust({ projectRoot, installation, env,
          listHooks: ({ projectRoot: root }) => message.result?.data?.find(entry => entry.cwd === root) });
        if (trust.status !== 'trusted') {
          process.stderr.write(JSON.stringify({ type: 'osuite.governance_status', host: 'codex', status: 'blocked',
            hook_trust: trust.status, message: trust.guidance }) + '\n');
          return 2;
        }
        send({ id: 4, method: 'turn/start', params: { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }] } });
      } else if (message.id === 4 && safeId(message.result?.turn?.id)) {
        turnId = message.result.turn.id;
        clearTimeout(startup);
      } else if (message.method && Object.hasOwn(message, 'id')) {
        send({ id: message.id, error: { code: -32601, message: 'Interactive requests require a Codex terminal session' } });
      } else if (message.method && message.params?.threadId === threadId) {
        if (message.method === 'turn/started' && safeId(message.params.turn?.id)) turnId = message.params.turn.id;
        if (json) process.stdout.write(line + '\n');
        const { item } = message.params;
        if (message.method === 'item/completed' && message.params.turnId === turnId) {
          const nativeOutcome = nativeCodexResult(item);
          if (nativeOutcome) await recordOutcome(config, { session_id: threadId, tool_use_id: item.id }, { api, store, nativeOutcome });
          if (!json && item?.type === 'agentMessage') process.stdout.write(`${item.text}\n`);
        }
        if (message.method === 'turn/completed' && message.params.turn?.id === turnId) {
          return message.params.turn.status === 'completed' ? 0 : 1;
        }
      }
    }
    await exited;
    return 1;
  } finally {
    clearTimeout(startup);
    messages.close();
    child.stdin.destroy();
    child.kill();
    await exited;
  }
}
