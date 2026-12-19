import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createApiClient, isObject, safeId } from './protocol.mjs';
import { createStateStore } from './state.mjs';
import { loadRuntimeConfig } from './config.mjs';
import { OBSERVE_WARNING, captureRejectionFence, invalidatePostureCache, rejectionFenceUnchanged, resolveRemotePosture } from './posture.mjs';
import { buildActionContext, deriveSessionId } from './context.mjs';
import { admitAction, cavaFingerprint, matchesAction } from './admission.mjs';
import { recordOutcome } from './outcome.mjs';
import { validateGitPublication } from './git.mjs';

const ADAPTER_VERSION = '1.0.0';
const TOOL_INPUT_FIELDS = ['command', 'path', 'file_path', 'notebook_path', 'glob', 'pattern',
  'run_in_background', 'dangerouslyDisableSandbox', 'working_directory', 'workdir', 'cwd'];

function adapterMetadata(config) {
  return { runtime_adapter_id: config.runtimeId, adapter_version: ADAPTER_VERSION, guard_failure_mode: config.guardFailureMode };
}

function guardToolInput({ tool_name, tool_input: input = {} }) {
  if (tool_name === 'apply_patch') {
    // Match the patch forms recognized by extractCodingAgentFacts, without sending edit bodies.
    const patch = [input, input?.patch, input?.input, input?.diff, input?.command].find(value => typeof value === 'string') || '';
    return { patch: patch.split(/\r?\n/).filter(line => /^\*\*\* (Add File|Update File|Delete File|Move to): /.test(line)).join('\n') };
  }
  if (!isObject(input)) return {};
  return Object.fromEntries(TOOL_INPUT_FIELDS
    .filter(key => Object.hasOwn(input, key) && ['string', 'boolean'].includes(typeof input[key]))
    .map(key => [key, input[key]]));
}

const note = message => ({ exitCode: 0, stdout: message ? { systemMessage: `[OSuite] ${message}` } : {}, stderr: '' });
const accessChanged = 'Runtime access changed during this request. No execution is authorized. Do not retry automatically; reconcile in Studio.';
export function deny(message) {
  const reason = `[OSuite] ${message}`;
  return { exitCode: 2, stderr: reason, stdout: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } };
}

export function applyPosture(config, posture, resolution = {}) {
  const modeEvidence = { local_mode: resolution.local_mode ?? null, remote_mode: resolution.remote_mode ?? null,
    effective_mode: posture.mode, mode_source: resolution.mode_source || 'local',
    ...(posture.mode === 'observe' ? { warning: OBSERVE_WARNING } : {}) };
  const guardObservation = posture.mode === 'observe' && resolution.source === 'remote' && !resolution.ruleRollout?.enabled
    ? { runtime_id: config.runtimeId, provider: config.provider ?? null,
      local_mode: posture.mode, valid_until: resolution.validUntil, revision: resolution.revision } : null;
  return { ...config, modeEvidence, guardObservation, mode: posture.mode, guardFailureMode: posture.mode === 'strict' ? 'block' : posture.on_guard_unavailable,
    signatureMode: posture.require_signature ? 'required' : 'workspace_key_optional',
    requireAssumptionCapture: posture.require_assumption_capture, approvalTimeoutSeconds: posture.approval_timeout_seconds };
}

export function trackPostureRejections(api, config, store, now = Date.now) {
  return { request: async (...args) => {
    const response = await api.request(...args);
    // These requests use the same credential, including observational reads and outcome telemetry.
    if ([401, 403, 409].includes(response.status)) invalidatePostureCache(config, store, now());
    return response;
  } };
}

export async function emitRuntimeEvent(api, config, context, eventType, actionId = null, payload = {}) {
  return api.request('POST', `/api/runtime-sessions/${encodeURIComponent(context.runtime_session_id)}/events`, {
    event_id: `evt_${randomUUID()}`, runtime_session_id: context.runtime_session_id, event_type: eventType,
    tool_name: context.tool_name || null, tool_use_id: context.tool_use_id || null, action_id: actionId,
    payload: { hook_mode: config.mode, guard_failure_mode: config.guardFailureMode, ...payload },
  }, { timeoutMs: 1500 });
}

export async function openSession(api, config, data, store, now = Date.now()) {
  const sessionId = deriveSessionId(data, config);
  const marker = `session:${sessionId}`;
  const cached = store.read(marker);
  const metadata = { ...config.modeEvidence, implementation: 'node', ...adapterMetadata(config) };
  const evidence = JSON.stringify(metadata);
  if (cached?.evidence === evidence && cached?.mode === config.mode && cached?.signature_mode === config.signatureMode && now - cached.at >= 0 && now - cached.at < 1800000) return sessionId;
  const response = await api.request('POST', '/api/runtime-sessions', {
    runtime_session_id: sessionId, agent_id: config.agentId, runtime_adapter_id: config.runtimeId,
    runtime_family: 'tool_hook_runtime', adapter_mode: 'hook', client_name: config.host,
    governance_posture: config.mode, signature_mode: config.signatureMode,
    install_channel: config.installChannel, settings_scope: config.settingsScope,
    trusted_project_required: config.trustedProjectRequired === true, status: 'active',
    metadata,
  }, { timeoutMs: 1500 });
  if (response.ok && response.body?.runtime_session?.runtime_session_id === sessionId) {
    store.write(marker, { at: now, evidence, mode: config.mode, signature_mode: config.signatureMode });
  }
  return sessionId;
}

function rememberGap(store, reason, now) {
  try {
    const previous = store.read('governance-gap');
    store.write('governance-gap', { since: previous?.since || new Date(now).toISOString(), last_seen: new Date(now).toISOString(),
      calls: Math.min(Number(previous?.calls || 0) + 1, Number.MAX_SAFE_INTEGER), reason });
  } catch { /* The user still receives the explicit ungoverned notice. */ }
}

async function flushGap(api, config, context, store) {
  const gap = store.read('governance-gap');
  if (!gap) return;
  const response = await emitRuntimeEvent(api, config, context, 'governance_unavailable', null, {
    since: gap.since, last_seen: gap.last_seen, ungoverned_tool_calls: gap.calls, reason: gap.reason,
  });
  if (response.ok && response.body?.ok === true) store.remove('governance-gap');
}

function updatePending(store, context, entry = null) {
  const key = `pending:${context.runtime_session_id}`;
  const saved = store.read(key);
  const entries = (Array.isArray(saved) ? saved : []).filter(value => value.tool_input_digest !== context.tool_input_digest);
  if (entry) entries.push(entry);
  if (entries.length) store.write(key, entries.slice(-64));
  else store.remove(key);
}

async function stopHook(data, config, api, store, fenceUnchanged) {
  const session = deriveSessionId(data, config), key = `pending:${session}`;
  const saved = store.read(key);
  if (!Array.isArray(saved) || !saved.length) return note();
  const retained = [], decided = [];
  const deadline = performance.now() + 3000;
  for (const entry of saved) {
    if (!fenceUnchanged()) return note(accessChanged);
    if (!safeId(entry.action_id)) continue;
    if (performance.now() >= deadline) { retained.push(entry); continue; }
    const response = await api.request('GET', `/api/actions/${encodeURIComponent(entry.action_id)}`, undefined, { timeoutMs: Math.max(1, deadline - performance.now()) });
    if ([401, 403, 409].includes(response.status) || !fenceUnchanged()) return note(accessChanged);
    if (!response.ok) { retained.push(entry); continue; }
    const action = response.body?.action || response.body;
    if (!matchesAction(response.body, entry, { actionId: entry.action_id, fingerprint: entry.fingerprint })) {
      decided.push('Held action evidence no longer matches. Do not retry automatically; reconcile in Studio.'); continue;
    }
    if (action.status === 'pending_approval') { retained.push(entry); continue; }
    if (action.status === 'running' && (action.approved_by || action.approved_at) && action.approval_redeemed_at == null && action.timestamp_end == null) {
      decided.push('A held action was approved. Submit exactly the same tool call through OSuite again; current policy and one-use POST admission must still authorize it.');
    } else if (action.status === 'running') {
      decided.push('A held action has an uncertain execution outcome. Do not retry automatically; reconcile its action/replay in Studio.');
    } else decided.push('A held action was denied, expired, or closed. Do not retry automatically; tell the user.');
  }
  if (!fenceUnchanged()) return note(accessChanged);
  if (retained.length) store.write(key, retained); else store.remove(key);
  if (!fenceUnchanged()) { store.write(key, saved); return note(accessChanged); }
  if (decided.length && !data.stop_hook_active) return { exitCode: 0, stderr: '', stdout: { decision: 'block', reason: `[OSuite] ${decided.join(' ')}` } };
  return note(decided.join(' ') || 'An action is still held for human review. No tool was executed by this hook.');
}

export async function runHook(data, localConfig, dependencies = {}) {
  const event = data?.hook_event_name || 'PreToolUse';
  const pre = event === 'PreToolUse';
  try {
    if (!isObject(data)) return deny('Invalid hook input. No execution was authorized.');
    // Validate before networking, including exact digest and schema bounds.
    // Keep the exact input digest, but never copy file bodies into the hook's input_summary.
    const initialContext = pre ? buildActionContext(data, { ...localConfig, captureToolInput: 'summary' }) : null;
    const store = dependencies.store || createStateStore(localConfig);
    const now = dependencies.now || Date.now;
    const apiFactory = dependencies.apiFactory || createApiClient;
    let api = dependencies.api || apiFactory(localConfig);
    if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
      const fence = captureRejectionFence(localConfig, store);
      const result = await recordOutcome(localConfig, data, { api: trackPostureRejections(api, localConfig, store, now), store, now });
      return note(result.reason ? 'Tool outcome is not yet acknowledged. Evidence was retained; do not repeat the side effect.'
        : rejectionFenceUnchanged(localConfig, store, fence) === true ? '' : accessChanged);
    }
    const remote = await resolveRemotePosture(localConfig, { api, store, now: now() });
    const fence = remote.rejectionFence;
    const fenceUnchanged = () => rejectionFenceUnchanged(localConfig, store, fence) === true;
    const config = { ...applyPosture(localConfig, remote.posture, remote), ruleRollout: remote.ruleRollout,
      orgId: remote.orgId || localConfig.orgId };
    const checkedNote = message => fenceUnchanged()
      ? note([config.modeEvidence.warning, message].filter(Boolean).join(' '))
      : pre ? deny(accessChanged) : note(accessChanged);
    const postureEvidence = { ...config.modeEvidence,
      source: remote.source, scope: remote.scope || null, valid_until: remote.validUntil || null,
      revision: remote.revision, fallback: remote.source === 'unavailable' ? config.guardFailureMode : null };
    api = trackPostureRejections(dependencies.api || apiFactory(config), localConfig, store, now);
    if (event === 'Stop') {
      const stopped = await stopHook(data, config, api, store, fenceUnchanged);
      if (stopped.stdout?.decision !== 'block' && fenceUnchanged()) {
        await emitRuntimeEvent(api, config, { runtime_session_id: deriveSessionId(data, config) }, 'turn_stopped');
      }
      return fenceUnchanged() ? stopped : note(accessChanged);
    }
    if (remote.blocked) return pre ? deny('POSTURE_UNAVAILABLE. Verified runtime posture is unavailable or expired. Execution is blocked. Reconnect or restore access.')
      : note('Verified runtime posture is unavailable. Enforce hooks will block execution until it can be verified.');
    if (!pre && event !== 'SessionStart' && event !== 'SessionEnd') return note('Unsupported hook event; no execution decision was made.');
    const session = await openSession(api, config, data, store, now());
    if (!fenceUnchanged()) return pre ? deny(accessChanged) : note(accessChanged);
    if (!pre) {
      await emitRuntimeEvent(api, config, { runtime_session_id: session }, event === 'SessionStart' ? 'session_started' : 'session_ended');
      return checkedNote(remote.available ? '' : 'Observe mode is active without verified remote posture. This is not governance authorization.');
    }
    const context = { ...initialContext, ...adapterMetadata(config), tool_name: data.tool_name,
      tool_input: guardToolInput(data), cwd: data.cwd || process.cwd(), home_dir: homedir() };
    if (!remote.available) {
      rememberGap(store, 'posture_unavailable', now());
      return checkedNote('Not governed: remote posture is unavailable; explicit observe mode does not enforce OSuite policy.');
    }
    await emitRuntimeEvent(api, config, context, 'tool_preflight', null, { tool_input_digest: context.tool_input_digest,
      install_check: config.installCheck === true, runtime_posture: postureEvidence });
    if (!fenceUnchanged()) return deny(accessChanged);
    const operationKey = `operation:${session}:${context.tool_use_id}`;
    const rememberOperation = ['claude', 'codex'].includes(config.host) && config.privateKeyBase64 && !config.installCheck
      ? actionId => {
        const current = store.update(operationKey, prior => prior || { action_id: actionId, input_digest: context.tool_input_digest });
        return current.action_id === actionId && current.input_digest === context.tool_input_digest;
      } : undefined;
    if (rememberOperation && config.guardObservation) context.hook_observation = config.guardObservation;
    const result = await admitAction(context, { api, config, ...dependencies.admission, rememberOperation,
      beforeRelease: response => validateGitPublication(context, response) });
    const dispatchBody = result.hookOperationId ? { hook_action_id: result.hookOperationId, tool_input_digest: context.tool_input_digest } : null;
    const cancelUnreleased = async () => {
      if (!dispatchBody || !fenceUnchanged()) return;
      await api.request('PATCH', `/api/actions/${result.hookOperationId}`, {
        ...dispatchBody, status: 'cancelled', error_message: 'CLIENT_BLOCKED', timestamp_end: new Date(now()).toISOString(),
        output_summary: 'The hook stopped the tool before releasing it to the host.',
      }, { timeoutMs: 1500 });
    };
    if (result.degraded) {
      rememberGap(store, result.reason, now());
      await emitRuntimeEvent(api, config, context, 'governance_unavailable', null, { decision: result.decision === 'allow' ? 'guard_unavailable' : 'guard_unavailable_blocked',
        phase: result.phase || 'guard', retry_same_operation: result.retrySameOperation === true,
        retry_after_seconds: result.retryAfterSeconds ?? null });
      return result.decision === 'allow' ? checkedNote('Not governed: the guard is unavailable and this verified posture explicitly allows availability fallback. No authorization or completion is claimed.')
        : deny('Guard unavailable. Verified policy requires blocking this call.');
    }
    await flushGap(api, config, context, store);
    if (result.installCheck) {
      await emitRuntimeEvent(api, config, context, 'install_check_policy_result', null, { decision: result.decision, approval_state: 'not_requested', install_check: true });
      return deny('Install check: policy would require human approval. No request was sent to reviewers and no tool was executed.');
    }
    if (result.authorized || result.observeRecorded) {
      try {
        store.write(`action:${context.tool_use_id}`, { schema: 'osuite.node_action.v1', action_id: result.actionId,
          runtime_session_id: session, tool_name: data.tool_name, tool_use_id: context.tool_use_id,
          tool_input_digest: context.tool_input_digest, require_signature: config.signatureMode === 'required', install_check: config.installCheck === true,
          ...(dispatchBody ? { hook_dispatch: true } : {}) });
      } catch {
        await cancelUnreleased();
        return deny('Cannot persist the exact-action receipt state. The admitted tool was not released; reconcile its action in Studio before retrying.');
      }
      if (dispatchBody) {
        const claim = await api.request('POST', `/api/actions/${result.hookOperationId}/dispatch`, dispatchBody, { timeoutMs: 2000 });
        if (!claim.ok || claim.status !== 201 || claim.body?.action_id !== result.hookOperationId
            || !Number.isFinite(Date.parse(claim.body.hook_dispatch_at))) {
          return deny(`Dispatch was not confirmed for ${result.hookOperationId}. No tool was released by this hook. Reconcile in Studio.`);
        }
      }
      updatePending(store, context);
      await emitRuntimeEvent(api, config, context, 'tool_allowed', result.actionId, { decision: result.observeRecorded ? 'observed_dispatch' : result.decision,
        ...(result.observeRecorded ? { observe_only: true, policy_recommendation: result.decision } : {}),
        approval_required: false, install_check: config.installCheck === true });
      return checkedNote(config.mode === 'observe' && !result.ruleRolloutBinding ? '' : result.decision === 'warn' ? 'OSuite authorized this call with a policy warning.' : '');
    }
    if (result.reason === 'action_evidence_changed') await cancelUnreleased();
    if (result.decision === 'require_approval') {
      if (result.observeOnly !== true) updatePending(store, context, { action_id: result.actionId, agent_id: config.agentId,
        runtime_session_id: session, tool_input_digest: context.tool_input_digest, fingerprint: cavaFingerprint(result.response) });
      await emitRuntimeEvent(api, config, context, 'tool_requires_approval', result.actionId, { decision: result.observeOnly === true ? 'observe_would_require_approval' : result.response?.decision?.decision || 'require_approval' });
      return result.observeOnly === true ? checkedNote('Policy would require approval.')
        : deny(`Human approval is still required for action ${result.actionId}. Do not run or automatically retry it. Review it in OSuite Studio.`);
    }
    await emitRuntimeEvent(api, config, context, 'tool_blocked', result.actionId, { decision: result.observeOnly === true ? 'observe_would_block' : 'block', reason: result.reason,
      phase: result.phase || null, retry_same_operation: result.retrySameOperation === true, retry_after_seconds: result.retryAfterSeconds ?? null });
    return result.observeOnly === true ? checkedNote(result.reason === 'AGENT_IDENTITY_REVOKED'
      ? 'This agent’s identity was revoked. OSuite did not authorize the call.' : 'Policy would block this call.')
      : deny(`OSuite policy did not authorize this exact action (${result.reason}). Do not retry automatically.`);
  } catch {
    return pre ? deny('Hook evidence or state is invalid. Execution is blocked; no successful admission is claimed.')
      : note('Runtime evidence could not be recorded. No completion or authorization is claimed.');
  }
}

export async function readHookInput(input = process.stdin) {
  const chunks = []; let size = 0;
  for await (const chunk of input) {
    size += Buffer.byteLength(chunk);
    if (size > 1048576) throw new Error('Hook input exceeds limit');
    chunks.push(Buffer.from(chunk));
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/^\uFEFF/, '');
  const value = JSON.parse(text);
  if (!isObject(value)) throw new Error('Invalid hook input');
  return value;
}

export async function runHookCli({ host, installDir, event = 'PreToolUse', runtimeId } = {}) {
  let result;
  try {
    const data = await readHookInput();
    const allowedEvents = event === 'PostToolUse' ? ['PostToolUse', 'PostToolUseFailure'] : [event];
    if (data.hook_event_name && !allowedEvents.includes(data.hook_event_name)) throw new Error('Unexpected hook event');
    data.hook_event_name ||= event;
    result = await runHook(data, loadRuntimeConfig({ host, installDir, runtimeId }));
  } catch {
    result = event === 'PreToolUse' ? deny('Invalid hook input. No execution was authorized.') : note('Runtime event could not be processed; no completion is claimed.');
  }
  process.stdout.write(`${JSON.stringify(result.stdout)}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.exitCode;
}
