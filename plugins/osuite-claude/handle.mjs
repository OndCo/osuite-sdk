import { isAbsolute } from 'node:path';
import { connection, conflict, overlap } from './connection.mjs';
import { deny, readHookInput, runHook, runHookProcess } from './runtime/hook.mjs';
import { createApiClient, isTransientFailure } from './runtime/protocol.mjs';
import { runProjectPreTool } from './runtime/project/pretool.mjs';

const notice = message => console.log(JSON.stringify({ systemMessage: '[OSuite] ' + message }));

async function preTool(data, config) {
  // The CLI can opt into offline observation. This plugin requires a live check.
  let unavailable = false;
  function apiFactory(settings) {
    const api = createApiClient(settings);
    return { async request(method, path, ...args) {
      const reply = await api.request(method, path, ...args);
      if ((path === '/api/guard' || path.includes('/posture?')) && isTransientFailure(reply)) {
        unavailable = true;
        throw new Error('Studio unavailable');
      }
      return reply;
    } };
  }
  const result = await runProjectPreTool(data, config, { apiFactory });
  if (unavailable) return deny('Studio is unavailable. The call was blocked.');
  const pending = /^\[OSuite\] Human approval is still required for action ([\w.-]+)\. /.exec(result.stderr);
  if (!pending) return result;
  return deny(result.stderr.slice('[OSuite] '.length) + ' ' + config.baseUrl + '/approvals?action=' + encodeURIComponent(pending[1]));
}

export async function handle(event) {
  const pre = event === 'PreToolUse';
  try {
    const env = connection();
    if (!env) {
      if (event !== 'SessionStart') return process.stdin.resume();
      if ((await readHookInput()).source === 'startup' && !overlap()) {
        notice('OSuite is disconnected. Use /osuite:connect to link this computer to a workspace.');
      }
      return;
    }
    if (overlap()) return fail(conflict);
    await runHookProcess({ event, host: 'claude', runtimeId: 'claude_code_hooks',
      env: { ...env, OSUITE_INSTALL_CHANNEL: 'plugin', OSUITE_SETTINGS_SCOPE: 'user' } }, async (data, config) => {
      if (isAbsolute(process.env.CLAUDE_PROJECT_DIR || '')) config.projectRoot = process.env.CLAUDE_PROJECT_DIR;
      data.hook_event_name ||= event;
      if (pre) return preTool(data, config);
      if (data.hook_event_name !== event && !(event === 'PostToolUse' && data.hook_event_name === 'PostToolUseFailure')) {
        throw new Error('Unexpected hook event');
      }
      return runHook(data, config);
    });
  } catch {
    fail('Cannot verify the OSuite connection or hook settings. Check permissions and resume /osuite:connect if pairing was interrupted.');
  }

  function fail(message) {
    if (!pre) return notice(message);
    console.error('[OSuite] ' + message);
    process.exitCode = 2;
  }
}
