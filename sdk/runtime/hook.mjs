import { collectMcpDestination } from './mcp-destination.mjs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, opendirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { actionConflict, ALREADY_RECORDED, BLOCKED_BY_RULE, canonicalJson, createApiClient, exactNumbers, hookActionId, hookFetch, isObject, safeId, sha256, toolInputDigest, unconfirmedReason } from './protocol.mjs';
import { createStateStore } from './state.mjs';
import { loadRuntimeConfig } from './config.mjs';
import { OBSERVE_WARNING, captureRejectionFence, invalidatePostureCache, rejectionFenceUnchanged, resolveRemotePosture } from './posture.mjs';
import { collectPackageEvidence, foldScripts } from './package-scripts.mjs';
import { packageScriptIdentity } from './common.mjs';
import { buildActionContext, deriveSessionId, InputTooLarge, shellFolders } from './context.mjs';
import { admitAction, cavaFingerprint, matchesAction } from './admission.mjs';
import { recordOutcome, resultFields } from './outcome.mjs';
import { evidence, projectFolder, validateGitPublication } from './git.mjs';

const ADAPTER_VERSION = '1.0.0';
const TOOL_INPUT_FIELDS = ['command', 'cmd', 'path', 'file_path', 'notebook_path', 'glob', 'pattern',
  'run_in_background', 'dangerouslyDisableSandbox', 'working_directory', 'workdir', 'cwd', 'source', 'destination', 'cli_command',
  'script', 'commands', 'paths', 'files', 'file', 'filePath', 'filename', 'relative_path', 'target_file', 'endpoint'];
const LISTS = ['commands', 'paths', 'files'];
// Of a list only the commands or the places in it are sent, never what a file
// is to contain. An empty word tells the guard that something was left out.
function listed(key, value) {
  const names = key === 'commands' ? ['command', 'cmd'] : ['path', 'file_path', 'filePath', 'filename', 'relative_path', 'target_file', 'name'];
  const word = item => typeof item === 'string' ? item : isObject(item) ? names.map(name => item[name]).find(one => typeof one === 'string') ?? '' : '';
  const words = (Array.isArray(value) ? value : key === 'commands' ? [''] : Object.keys(value)).slice(0, 501).map(word);
  return words.length > 500 ? [...words.slice(0, 500), ''] : words.map(one => key !== 'commands' && one.length > 1000 ? '' : one);
}

function adapterMetadata(config) {
  return { runtime_adapter_id: config.runtimeId, adapter_version: ADAPTER_VERSION, guard_failure_mode: config.guardFailureMode };
}

export function guardToolInput({ tool_name, tool_input: input = {} }) {
  if (tool_name === 'apply_patch') {
    // Match the patch forms recognized by extractCodingAgentFacts, without sending edit bodies.
    const patch = [input, input?.patch, input?.input, input?.diff, input?.command].find(value => typeof value === 'string') || '';
    return { patch: patch.split(/\r?\n/).filter(line => /^\*\*\* (Add File|Update File|Delete File|Move to): /.test(line)).join('\n') };
  }
  if (!isObject(input)) return {};
  // Some hosts pass a command as a list of words.
  const words = Array.isArray(input.command) && input.command.every(word => typeof word === 'string') ? input.command : null;
  const sent = words ? { ...input, command: words.map(word => /^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`).join(' ') } : input;
  return { ...Object.fromEntries(TOOL_INPUT_FIELDS
    .filter(key => Object.hasOwn(sent, key) && (['string', 'boolean'].includes(typeof sent[key]) || (LISTS.includes(key) && sent[key] && typeof sent[key] === 'object')))
    .map(key => [key, typeof sent[key] === 'object' ? listed(key, sent[key]) : sent[key]])), ...pageAddress(input.url) };
}

// The page a tool reads, without the values after the question mark. An address
// that is long or holds something like a key stays out, and the guard then asks.
const KEY_LIKE = /[\w+=]{65,}|(?:^|[^a-z\d])(?:(?:sk|pk|rk)[-_](?=[\w-]*\d)[\w-]{10,}|(?:npm|hf|gh[pousr])_[a-z\d]{16,}|(?:github_pat|nd_im)_\w{8,}|(?:glpat|xox[a-z])-[\w-]{10,})|\b(?:AKIA|ASIA)[A-Z\d]{12,}|\b(?:AIza|eyJ)[\w-]{20,}|=[^&#]{40,}/i;
function pageAddress(value) {
  if (typeof value !== 'string') return {};
  if (value.length > 400 || KEY_LIKE.test(value)) return { url: '' };
  try {
    const { protocol, host, pathname, searchParams } = new URL(value), names = [...searchParams.keys()];
    return { url: `${protocol}//${host}${pathname}${names.length ? `?${names.map(name => `${encodeURIComponent(name)}=`).join('&')}` : ''}` };
  } catch { return {}; }
}

const note = message => ({ exitCode: 0, stdout: message ? { systemMessage: `[OSuite] ${message}` } : {}, stderr: '' });
const accessChanged = 'Runtime access changed during this request. No execution is authorized. Do not retry automatically; reconcile in Studio.';
export function deny(message) {
  const reason = `[OSuite] ${message}`;
  return { exitCode: 2, stderr: reason, stdout: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } };
}

// How a review ended, with the reviewer's note if there is one. The server has
// taken keys and other secrets out of the note.
function reviewEnded(review) {
  if (review?.state === 'expired') return 'Nobody decided in time, so this action did not run. Ask the user before you send it again.';
  if (review?.state !== 'denied') return null;
  const said = typeof review.reason === 'string' && !/^Denied (?:by|via|in) [\w ]+$/.test(review.reason) ? review.reason.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
  return `A reviewer denied this action, so it did not run.${said ? ` The reviewer wrote: "${said}"` : ''} Do not send it again unchanged.`;
}

const unconfirmed = code => deny(`${code}: Admission unconfirmed. The tool was not executed. Reconcile in Studio before retrying.`);

async function sizeResult(error, config, dependencies = {}, data) {
  // An observe hint must not override a stricter workspace or a rejection fence.
  const refused = deny(`${error.message} The tool was not executed.`);
  if (config.mode !== 'observe') return refused;
  try {
    const store = dependencies.store || createStateStore(config, { wait: true });
    if ((config.baseUrl && config.apiKey) || config.ruleRolloutCapability) {
      const api = dependencies.api || (dependencies.apiFactory || createApiClient)(config);
      const remote = await resolveRemotePosture(config, { store, api, now: dependencies.now?.() });
      if (remote.blocked || remote.posture.mode !== 'observe' || remote.ruleRollout?.enabled
          || !rejectionFenceUnchanged(config, store, remote.rejectionFence)) return refused;
    }
    if (!config.service?.handedBack) rememberSizeGap(store, error, data, dependencies.now?.() ?? Date.now());
    return note(`${error.message} Observe only. No decision was made and no authorization is claimed.`);
  } catch { return refused; }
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

export function trackPostureRejections(api, config, store, now = Date.now, expected = () => false) {
  return { request: async (...args) => {
    const response = await api.request(...args);
    // These are about this one call. Another call that waits for a person goes on.
    if ((response.status === 409 && (expected(...args) || response.body?.code === ALREADY_RECORDED || actionConflict(response.body)))
        || (response.status === 403 && response.body?.code === BLOCKED_BY_RULE)) return response;
    // These requests use the same credential, including observational reads and outcome telemetry.
    if ([401, 403, 409].includes(response.status)) invalidatePostureCache(config, store, now());
    return response;
  } };
}

function runtimeEvent(config, context, eventType, actionId = null, payload = {}) {
  return {
    event_id: `evt_${randomUUID()}`, runtime_session_id: context.runtime_session_id, event_type: eventType,
    tool_name: context.tool_name || null, tool_use_id: context.tool_use_id || null, action_id: actionId,
    payload: { hook_mode: config.mode, guard_failure_mode: config.guardFailureMode, ...payload },
  };
}

function postEvent(api, event) {
  return api.request('POST', `/api/runtime-sessions/${encodeURIComponent(event.runtime_session_id)}/events`, event, { timeoutMs: 1500 });
}

export async function emitRuntimeEvent(api, config, context, ...args) {
  return postEvent(api, runtimeEvent(config, context, ...args));
}

function prepareSession(config, data, store, now) {
  const sessionId = deriveSessionId(data, config);
  const marker = `session:${sessionId}`;
  const cached = store.read(marker);
  const metadata = { ...config.modeEvidence, implementation: 'node', ...adapterMetadata(config) };
  const evidence = JSON.stringify(metadata);
  if (cached?.evidence === evidence && cached?.mode === config.mode && cached?.signature_mode === config.signatureMode
      && Number.isSafeInteger(cached.at) && now - cached.at >= 0 && now - cached.at < 1800000) return { sessionId };
  const body = {
    runtime_session_id: sessionId, agent_id: config.agentId, runtime_adapter_id: config.runtimeId,
    runtime_family: 'tool_hook_runtime', adapter_mode: 'hook', client_name: config.host,
    governance_posture: config.mode, signature_mode: config.signatureMode,
    install_channel: config.installChannel, settings_scope: config.settingsScope,
    trusted_project_required: config.trustedProjectRequired === true, status: 'active',
    metadata,
  };
  return { sessionId, body, confirm(id) {
    if (id === sessionId) store.write(marker, { at: now, evidence, mode: config.mode, signature_mode: config.signatureMode });
  } };
}

export async function openSession(api, config, data, store, now = Date.now()) {
  const session = prepareSession(config, data, store, now);
  if (session.body) {
    const response = await api.request('POST', '/api/runtime-sessions', session.body, { timeoutMs: 1500 });
    if (response.ok) session.confirm(response.body?.runtime_session?.runtime_session_id);
  }
  return session.sessionId;
}

// Install below field negotiation so only the first wire request carries
// telemetry, and its acknowledgement is consumed even on input_required.
function withPreflightRecords(api, session, event) {
  let sent = false;
  return { async request(method, path, body, options) {
    if (sent || path !== '/api/guard' || method !== 'POST') return api.request(method, path, body, options);
    sent = true;
    const records = session?.body ? { session: session.body, event } : { event };
    const response = await api.request(method, path, { ...body, hook_records: records }, options);
    const receipt = response.body?.hook_records;
    if (response.ok && receipt?.session === 'stored') session?.confirm?.(receipt.runtime_session_id);
    return response;
  } };
}

function rememberGap(store, reason, now) {
  try {
    const previous = store.read('governance-gap');
    store.write('governance-gap', { since: previous?.since || new Date(now).toISOString(), last_seen: new Date(now).toISOString(),
      calls: Math.min(Number(previous?.calls || 0) + 1, Number.MAX_SAFE_INTEGER), reason });
  } catch { /* The user still receives the explicit ungoverned notice. */ }
}

// Keep separate measurements for consecutive oversized observations. The
// ordinary availability counter must not overwrite their input evidence.
const SIZE_GAPS = 'governance-gap:input_too_large';

// Persist before release. An unreadable or full store cannot record a gap.
function rememberSizeGap(store, { field, size, limit, unit, reason = 'input_too_large' }, data, now) {
  const gap = { id: randomUUID(), since: new Date(now).toISOString(), reason, field, size, limit, unit,
    ...(data ? { tool_input_digest: toolInputDigest(data.tool_name, data.tool_input) } : {}) };
  store.update(SIZE_GAPS, previous => [...(previous ?? []), gap]);
}

async function flushSizeGaps(api, config, context, store, pending) {
  if (!pending?.length) return;
  // Avoid attaching the following tool's identity to an earlier observation.
  const session = { runtime_session_id: context.runtime_session_id };
  // Stop starting new reports after one telemetry interval.
  const until = performance.now() + 1500;
  for (const gap of pending) {
    if (performance.now() >= until) break;
    const { id, since, reason, field, size, limit, unit, tool_input_digest } = gap;
    const response = await emitRuntimeEvent(api, config, session, 'governance_unavailable', null, {
      since, last_seen: since, ungoverned_tool_calls: 1, reason, field, size, limit, unit, tool_input_digest,
    });
    if (!response.ok || response.body?.ok !== true) break;
    store.update(SIZE_GAPS, current => current.filter(entry => entry.id !== id));
  }
}

async function flushGap(api, config, context, store) {
  const gap = store.read('governance-gap');
  if (!gap) return;
  const response = await emitRuntimeEvent(api, config, context, 'governance_unavailable', null, {
    since: gap.since, last_seen: gap.last_seen, ungoverned_tool_calls: gap.calls, reason: gap.reason,
  });
  if (response.ok && response.body?.ok === true) store.remove('governance-gap');
}

const entries = value => Array.isArray(value) ? value : [];

// The requests of this session that wait for a person. `entry` replaces what is
// kept for the same request, null ends it.
function updatePending(store, context, actionId, entry = null) {
  const key = `pending:${context.runtime_session_id}`;
  if (!entry && !entries(store.read(key)).some(value => value.action_id === actionId)) return;
  store.update(key, current => [...entries(current).filter(value => value.action_id !== actionId), ...(entry ? [entry] : [])].slice(-64));
}

// A command does something else in another folder or on another state of the
// repository. A full path or a call to a server does not depend on them.
function placeOf(data, context) {
  const file = /^(?:Read|Write|Edit|MultiEdit|NotebookEdit)$/.test(data.tool_name) && (data.tool_input?.file_path ?? data.tool_input?.notebook_path);
  const summary = JSON.parse(context.input_summary);
  const folder = /^mcp(?:__|:)/i.test(data.tool_name) || (typeof file === 'string' && path.isAbsolute(file)) ? null : data.cwd || process.cwd();
  const place = [folder, summary.git_push_branch ?? null, summary.git_state ?? null, summary.git_publication ?? null];
  if (summary.package_scripts !== undefined) place.push(packageScriptIdentity(summary.package_scripts));
  if (summary.package_root) place.push(summary.package_root);
  return sha256(canonicalJson(place));
}

export function validateRelease(context, response, data, config) {
  if (!validateGitPublication(context, response)) return false;
  if (data.tool_name !== 'Bash' && !(config.host === 'cursor' && data.tool_name === 'Shell')) return true;
  const { package_scripts: expected, package_root } = JSON.parse(context.input_summary);
  if (expected === 'unknown') return true;
  const { cwd, other } = shellFolders(data, config);
  const current = collectPackageEvidence(data.tool_input.command, cwd, other);
  if (current.package_root !== package_root) return false;
  let scripts = current.package_scripts;
  if (expected?.length === 1 && Array.isArray(scripts) && scripts.length > 1) scripts = [foldScripts(scripts)];
  return canonicalJson(packageScriptIdentity(expected)) === canonicalJson(packageScriptIdentity(scripts));
}

// A call that waited for a person gets a new ID when the agent sends it again.
// It takes up the request it already has, so nobody is asked twice and a late
// approval still counts. The mark keeps a parallel call from sharing it, and
// ends with the time a hook has, so a hook that is cut off loses no approval.
const TAKEN_MS = 20_000;
function takeHeld(store, context, place, now) {
  const key = `pending:${context.runtime_session_id}`;
  const matches = entry => entry.tool_input_digest === context.tool_input_digest && entry.agent_id === context.agent_id && entry.place === place
    && safeId(entry.tool_use_id) && entry.tool_use_id !== context.tool_use_id && !(now - entry.taken >= 0 && now - entry.taken < TAKEN_MS);
  if (!entries(store.read(key)).some(matches)) return null;
  let held = null;
  store.update(key, current => {
    held = entries(current).findLast(matches) ?? null;
    return entries(current).map(entry => entry === held ? { ...entry, taken: now } : entry);
  });
  return held;
}

// Only a request that still waits, or an approval that nobody has used, is worth
// taking up. Without an answer the admission finds out.
async function heldState(api, held) {
  const { ok, body } = await api.request('GET', `/api/actions/${encodeURIComponent(held.action_id)}`, undefined, { timeoutMs: 1500 });
  const action = body?.action;
  if (!ok) return 'unknown';
  if (action?.action_id !== held.action_id || action.timestamp_end != null || action.approval_redeemed_at != null) return 'closed';
  return action.status === 'pending_approval' ? 'waiting' : action.status === 'running' && (action.approved_by || action.approved_at) ? 'approved' : 'closed';
}

async function stopHook(data, config, api, store, fenceUnchanged, now) {
  const session = deriveSessionId(data, config), key = `pending:${session}`;
  const saved = entries(store.read(key));
  if (!saved.length) return note();
  const retained = [], decided = [];
  const deadline = performance.now() + 3000;
  for (const entry of saved) {
    if (!fenceUnchanged()) return note(accessChanged);
    if (!safeId(entry.action_id)) continue;
    // Said already, or a call that runs right now has taken it up.
    if (entry.approved || (now() - entry.taken >= 0 && now() - entry.taken < TAKEN_MS)) { retained.push(entry); continue; }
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
      // Said once. The next identical call takes the approval up.
      retained.push({ ...entry, approved: true });
    } else if (action.status === 'running') {
      decided.push('A held action has an uncertain execution outcome. Do not retry automatically; reconcile its action/replay in Studio.');
    } else {
      const ended = reviewEnded(response.body?.approval), goal = typeof action.declared_goal === 'string' ? action.declared_goal.replace(/\s+/g, ' ').slice(0, 120) : '';
      decided.push(ended ? `${goal ? `${goal}: ` : ''}${ended}` : 'A held action was denied, expired, or closed. Do not retry automatically; tell the user.');
    }
  }
  if (!fenceUnchanged()) return note(accessChanged);
  // A tool call may have added or taken an entry in the meantime.
  const kept = new Map(retained.map(entry => [entry.action_id, entry])), seen = new Set(saved.map(entry => entry.action_id));
  if (decided.length || retained.length < saved.length) {
    store.update(key, current => entries(current).flatMap(entry => !seen.has(entry.action_id) ? [entry]
      : kept.has(entry.action_id) ? [{ ...entry, ...(kept.get(entry.action_id).approved ? { approved: true } : {}) }] : []));
    if (!fenceUnchanged()) {
      store.update(key, current => [...saved, ...entries(current).filter(entry => !seen.has(entry.action_id))].slice(-64));
      return note(accessChanged);
    }
  }
  if (decided.length && !data.stop_hook_active) return { exitCode: 0, stderr: '', stdout: { decision: 'block', reason: `[OSuite] ${decided.join(' ')}` } };
  return note(decided.join(' ') || (retained.some(entry => !entry.approved)
    ? 'An action is still held for human review. No tool was executed by this hook.' : ''));
}

function conflictingDigest(body, expected) {
  // Older servers may omit the echo. Any returned binding must agree.
  const digests = [body?.tool_input_digest, body?.action?.tool_input_digest];
  for (const envelope of [body?.action_envelope, body?.action?.action_envelope, body?.contracts?.action_envelope]) {
    digests.push(envelope?.tool_input_digest, envelope?.hook_operation?.input_digest);
  }
  return digests.some(value => value != null && value !== expected);
}

export async function runHook(data, localConfig, dependencies = {}) {
  const event = data?.hook_event_name || 'PreToolUse';
  const pre = event === 'PreToolUse';
  // Until such a request is used or replaced, the next identical call can take it up.
  const taken = new Map();
  let putBack = () => {};
  try {
    if (!isObject(data)) return deny('Invalid hook input. No execution was authorized.');
    // Validate before networking, including exact digest and schema bounds.
    const initialContext = pre ? buildActionContext(data, localConfig) : null;
    // Start one bounded read alongside posture discovery. Keep it separate
    // from event data, the input digest and local operation identity.
    const destination = pre && ['claude', 'codex'].includes(localConfig.host)
      ? collectMcpDestination(data, localConfig) : undefined;
    // The service answers only what it could read in full.
    if (localConfig.service) {
      await destination;
      if (localConfig.service.handedBack) return note('');
    }
    const store = dependencies.store || createStateStore(localConfig, { wait: true });
    const now = dependencies.now || Date.now;
    const apiFactory = dependencies.apiFactory || createApiClient;
    let api = dependencies.api || apiFactory(localConfig);
    if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
      const fence = captureRejectionFence(localConfig, store);
      const result = await recordOutcome(localConfig, data, { api: trackPostureRejections(api, localConfig, store, now), store, now });
      if (result.reason === 'host_result_redacted') {
        return note('The host redacted the output and did not provide a tool result. Do not repeat the side effect.');
      }
      if (localConfig.host === 'codex' && result.reason === 'terminal_evidence_missing') {
        return note('Codex did not report an exit status for this command, so OSuite cannot confirm its result. Check the result before repeating the side effect.');
      }
      return note(result.reason ? 'Tool outcome is not yet acknowledged. Evidence was retained; do not repeat the side effect.'
        : rejectionFenceUnchanged(localConfig, store, fence) === true ? '' : accessChanged);
    }
    // Keep transport diagnostics on decision requests only. A telemetry failure
    // must not be mistaken for an unconfirmed admission.
    let failure, mismatch = false;
    const decisionApi = { request: async (...args) => {
      const response = await api.request(...args);
      failure = unconfirmedReason(response);
      if (pre && response.ok && (args[1] === '/api/guard' || args[1].startsWith('/api/actions'))) {
        mismatch ||= conflictingDigest(response.body, initialContext.tool_input_digest);
      }
      return response;
    } };
    const signs = pre && ['claude', 'codex'].includes(localConfig.host) && localConfig.privateKeyBase64 && !localConfig.installCheck;
    // What a hook must compare or collect itself takes more than one request.
    // So does a call that was asked about before, perhaps by a person since.
    const kept = signs && dependencies.start !== false && !dependencies.api && !data.tool_name.startsWith('mcp__')
      && !JSON.parse(initialContext.input_summary).git_publication
      && !store.read(`operation:${initialContext.runtime_session_id}:${initialContext.tool_use_id}`)
      && !store.read(`action:${initialContext.tool_use_id}`);
    const place = signs ? placeOf(data, initialContext) : null;
    const takeNext = () => {
      const next = takeHeld(store, initialContext, place, now());
      if (next) taken.set(next.action_id, next);
      return next;
    };
    putBack = () => { for (const [id, entry] of taken) updatePending(store, initialContext, id, entry); };
    let held = signs && dependencies.resume !== false ? takeNext() : null;
    const remote = await resolveRemotePosture(localConfig, { api: decisionApi, store, now: now(), kept: kept && !held });
    const fence = remote.rejectionFence;
    const fenceUnchanged = () => rejectionFenceUnchanged(localConfig, store, fence) === true;
    const config = { ...applyPosture(localConfig, remote.posture, remote), ruleRollout: remote.ruleRollout,
      orgId: remote.orgId || localConfig.orgId, credentialId: remote.credentialId };
    const checkedNote = message => fenceUnchanged()
      ? note([config.modeEvidence.warning, message].filter(Boolean).join(' '))
      : pre ? deny(accessChanged) : note(accessChanged);
    // Settings that the server confirms with its answer: this event is stored only if it does.
    const postureEvidence = { ...config.modeEvidence, ...(remote.confirm ? { source: 'remote', scope: null, valid_until: null }
      : { source: remote.source, scope: remote.scope || null, valid_until: remote.validUntil || null }),
      revision: remote.revision, fallback: remote.source === 'unavailable' ? config.guardFailureMode : null };
    let resumed = false;
    api = trackPostureRejections(dependencies.api || apiFactory(config), localConfig, store, now,
      (method, url) => resumed && method === 'POST' && url === '/api/actions');
    if (event === 'Stop') {
      const stopped = await stopHook(data, config, api, store, fenceUnchanged, now);
      if (stopped.stdout?.decision !== 'block' && fenceUnchanged()) {
        await emitRuntimeEvent(api, config, { runtime_session_id: deriveSessionId(data, config) }, 'turn_stopped');
      }
      return fenceUnchanged() ? stopped : note(accessChanged);
    }
    if (pre && remote.blocked && failure) return unconfirmed(failure);
    if (remote.blocked) return pre ? deny('POSTURE_UNAVAILABLE. Verified runtime posture is unavailable or expired. Execution is blocked. Reconnect or restore access.')
      : note('Verified runtime posture is unavailable. Enforce hooks will block execution until it can be verified.');
    if (!pre && event !== 'SessionStart' && event !== 'SessionEnd') return note('Unsupported hook event; no execution decision was made.');
    // What a command does depends on its folder. Never judge it by a guess.
    if (pre && data.folder_guessed && config.mode !== 'observe') {
      return deny('This command does not say which folder it runs in, and an earlier command may have changed it. Name the working directory in the tool call, then run the command again.');
    }
    const bundle = pre && remote.bundleHookRecords === true;
    // Backlogged size reports still need a session before the first Guard.
    const pendingGaps = bundle ? store.read(SIZE_GAPS) : null;
    const prepared = bundle && !pendingGaps?.length ? prepareSession(config, data, store, now()) : null;
    const session = prepared?.sessionId ?? await openSession(api, config, data, store, now());
    if (!fenceUnchanged()) return pre ? deny(accessChanged) : note(accessChanged);
    if (!pre) {
      await emitRuntimeEvent(api, config, { runtime_session_id: session }, event === 'SessionStart' ? 'session_started' : 'session_ended');
      return checkedNote(remote.available ? '' : 'Observe mode is active without verified remote posture. This is not governance authorization.');
    }
    const context = { ...initialContext, ...adapterMetadata(config), tool_name: data.tool_name,
      tool_input: guardToolInput(data), cwd: data.cwd || process.cwd(), home_dir: homedir() };
    const projectDir = projectFolder(context.cwd, config.projectRoot);
    if (projectDir) context.project_dir = projectDir;
    // Of several identical requests, take one that was approved before one that waits.
    for (let waiting = null; held; held = takeNext() ?? waiting) {
      const state = held === waiting ? null : await heldState(api, held);
      if (state === 'waiting') waiting = held;
      else if (state !== 'closed') break;
      else {
        updatePending(store, initialContext, held.action_id);
        taken.delete(held.action_id);
      }
    }
    resumed = Boolean(held) && !config.guardObservation;
    if (resumed) context.tool_use_id = held.tool_use_id;
    // The host knows this call, and everything it reports about it, by the new ID.
    const call = { ...context, tool_use_id: initialContext.tool_use_id };
    if (!remote.available) {
      if (!config.service?.handedBack) rememberGap(store, 'posture_unavailable', now());
      return checkedNote('Not governed: remote posture is unavailable; explicit observe mode does not enforce OSuite policy.');
    }
    await flushSizeGaps(api, config, context, store, bundle ? pendingGaps : store.read(SIZE_GAPS));
    if (!fenceUnchanged()) return deny(accessChanged);
    const preflight = runtimeEvent(config, call, 'tool_preflight', null, { tool_input_digest: context.tool_input_digest,
      install_check: config.installCheck === true, runtime_posture: postureEvidence });
    // The second attempt at a call reports the same event.
    if (dependencies.eventId) preflight.event_id = dependencies.eventId;
    if (bundle) api = withPreflightRecords(api, prepared, preflight);
    else await postEvent(api, preflight);
    if (dependencies.prepareAdmissionApi) api = dependencies.prepareAdmissionApi(api, config);
    if (!fenceUnchanged()) return deny(accessChanged);
    const operationKey = `operation:${session}:${context.tool_use_id}`;
    const rememberOperation = signs
      ? actionId => {
        const current = store.update(operationKey, prior => prior || { action_id: actionId, input_digest: context.tool_input_digest });
        return current.action_id === actionId && current.input_digest === context.tool_input_digest;
      } : undefined;
    if (rememberOperation && config.guardObservation) context.hook_observation = config.guardObservation;
    const allowedEvent = (actionId, payload) => runtimeEvent(config, call, 'tool_allowed', actionId,
      { ...payload, approval_required: false, install_check: config.installCheck === true });
    // The host reports the result under the ID of this call.
    const receiptKey = `action:${initialContext.tool_use_id}`;
    const saveReceipt = (actionId, fields) => store.write(receiptKey, { schema: 'osuite.node_action.v1', action_id: actionId,
      runtime_session_id: session, tool_name: data.tool_name, tool_use_id: initialContext.tool_use_id,
      tool_input_digest: context.tool_input_digest, require_signature: config.signatureMode === 'required', install_check: config.installCheck === true,
      ...(fields ? { result_fields: fields } : {}),
      ...(rememberOperation ? { hook_dispatch: true } : {}) });
    let start;
    if (remote.confirm) {
      const actionId = hookActionId(config.orgId, context);
      // The answer may already release the call, so what its result needs must be on disk first.
      try { saveReceipt(actionId); } catch {
        return deny('Cannot write the receipt state for this call. Nothing was sent to OSuite, and the tool was not released.');
      }
      start = { actionId, request: { attempt: randomBytes(16).toString('hex'), runtime_id: config.runtimeId, provider: config.provider ?? null, revision: remote.revision,
        records: { ...(prepared?.body ? { session: prepared.body } : {}), event: preflight }, allowed: allowedEvent(actionId) },
      confirm(confirmed) {
        if (confirmed.session === 'stored') prepared?.confirm?.(confirmed.runtime_session_id);
        remote.confirm(confirmed);
      } };
    }
    const result = await admitAction(context, { api: decisionApi, config, destination, start,
      recollectDestination: () => collectMcpDestination(data, localConfig),
      explicitServerName: config.host === 'claude' && data.mcp_server?.name !== undefined,
      ...dependencies.admission, rememberOperation,
      beforeRelease: response => {
        // An unknown script list has no digest to recheck. Git is always rechecked.
        return validateRelease(context, response, data, config);
      } });
    if (start && !result.authorized) store.remove(receiptKey);
    // The rules changed since the review, so the old request cannot be used. Ask anew.
    if (resumed && result.reason === 'admission_unconfirmed' && result.rejectedStatus === 409) {
      updatePending(store, context, held.action_id);
      taken.delete(held.action_id);
      return runHook(data, localConfig, { ...dependencies, resume: false });
    }
    if (result.restart) return runHook(data, localConfig, { ...dependencies, start: false, eventId: preflight.event_id });
    const dispatchBody = result.hookOperationId ? { hook_action_id: result.hookOperationId, tool_input_digest: context.tool_input_digest } : null;
    const cancelUnreleased = async () => {
      if (!dispatchBody || !fenceUnchanged()) return;
      await api.request('PATCH', `/api/actions/${result.hookOperationId}`, {
        ...dispatchBody, status: 'cancelled', error_message: 'CLIENT_BLOCKED', timestamp_end: new Date(now()).toISOString(),
        output_summary: 'The hook stopped the tool before releasing it to the host.',
      }, { timeoutMs: 1500 });
    };
    if (result.degraded) {
      if (!config.service?.handedBack) rememberGap(store, result.reason, now());
      await emitRuntimeEvent(api, config, call, 'governance_unavailable', null, { decision: result.decision === 'allow' ? 'guard_unavailable' : 'guard_unavailable_blocked',
        phase: result.phase || 'guard', retry_same_operation: result.retrySameOperation === true,
        retry_after_seconds: result.retryAfterSeconds ?? null });
      return result.decision === 'allow' ? checkedNote('Not governed: the guard is unavailable and this verified posture explicitly allows availability fallback. No authorization or completion is claimed.')
        : failure ? unconfirmed(failure) : deny('Guard unavailable. Verified policy requires blocking this call.');
    }
    await flushGap(api, config, context, store);
    if (result.installCheck) {
      await emitRuntimeEvent(api, config, call, 'install_check_policy_result', null, { decision: result.decision, approval_state: 'not_requested', install_check: true });
      return deny('Install check: policy would require human approval. No request was sent to reviewers and no tool was executed.');
    }
    if (mismatch && (result.authorized || result.observeOnly)) {
      await cancelUnreleased();
      return unconfirmed('input_digest_unconfirmed');
    }
    if (result.authorized || result.observeRecorded) {
      try { if (!start) saveReceipt(result.actionId); } catch {
        await cancelUnreleased();
        return deny('Cannot persist the exact-action receipt state. The admitted tool was not released; reconcile its action in Studio before retrying.');
      }
      // Optional result capture must never veto release, including after a combined dispatch.
      try {
        const fields = resultFields(result.response?.result_fields);
        if (fields) saveReceipt(result.actionId, fields);
      } catch { /* Keep the original receipt. */ }
      const allowed = allowedEvent(result.actionId, { decision: result.observeRecorded ? 'observed_dispatch' : result.decision,
        ...(result.observeRecorded ? { observe_only: true, policy_recommendation: result.decision } : {}) });
      const bundleAllowed = bundle && dispatchBody && !result.observeRecorded;
      if (dispatchBody) {
        const claimBody = { ...dispatchBody, ...(start ? { attempt: start.request.attempt } : {}), ...(bundleAllowed ? { hook_records: { event: allowed } } : {}) };
        const claim = result.dispatch ? { ok: true, status: 201, body: result.dispatch } : await decisionApi.request('POST', `/api/actions/${result.hookOperationId}/dispatch`, claimBody, { timeoutMs: 2000 });
        if (failure) return unconfirmed(failure);
        if (mismatch) return unconfirmed('input_digest_unconfirmed');
        if (!claim.ok || claim.status !== 201 || claim.body?.action_id !== result.hookOperationId
            || !Number.isFinite(Date.parse(claim.body.hook_dispatch_at))) {
          return deny(`Dispatch was not confirmed for ${result.hookOperationId}. No tool was released by this hook. Reconcile in Studio.`);
        }
      }
      updatePending(store, context, result.actionId);
      taken.delete(result.actionId);
      if (!bundleAllowed) await postEvent(api, allowed);
      return checkedNote(config.mode === 'observe' && !result.ruleRolloutBinding ? '' : result.decision === 'warn' ? 'OSuite authorized this call with a policy warning.' : '');
    }
    if (result.reason === 'action_evidence_changed') await cancelUnreleased();
    if (result.decision === 'require_approval') {
      // Evidence about a server is good for one attempt, so an approval is too.
      const oneServer = Boolean(result.ruleRolloutBinding?.mcp_destination);
      // So does a state of the repository that nobody could read.
      const unread = !oneServer && /^unknown:/.test(JSON.parse(context.input_summary).git_state ?? ''), oneAttempt = oneServer || unread;
      if (result.observeOnly !== true && !oneAttempt) updatePending(store, context, result.actionId, { action_id: result.actionId, agent_id: config.agentId,
        runtime_session_id: session, tool_use_id: context.tool_use_id, tool_input_digest: context.tool_input_digest, ...(place ? { place } : {}), fingerprint: cavaFingerprint(result.response) });
      taken.delete(result.actionId);
      await emitRuntimeEvent(api, config, call, 'tool_requires_approval', result.actionId, { decision: result.observeOnly === true ? 'observe_would_require_approval' : result.response?.decision?.decision || 'require_approval' });
      return result.observeOnly === true ? checkedNote('Policy would require approval.')
        : deny(`Human approval is still required for action ${result.actionId}. Do not run or automatically retry it. Review it in OSuite Studio. ${unread
          ? 'OSuite could not tell which repository this command works on, so an approval counts only while the call waits. Send the step that uses the repository in a call of its own, with the folder written out in full at the start: `cd /full/path && …`.'
          : oneServer ? 'For this server an approval counts only while the call waits. When a reviewer is ready, submit the call again and have it approved while it waits.'
          : 'Once a person has approved it, submit exactly the same call again.'}`);
    }
    if (result.reason === 'long_command_unsupported') {
      const message = `long_command_unsupported (${result.commandLength} UTF-16 code units). The server must be upgraded to evaluate commands longer than 2,000 characters.`;
      if (result.observeOnly && fenceUnchanged()) {
        if (!config.service?.handedBack) rememberSizeGap(store, { reason: result.reason, field: 'command', size: result.commandLength,
          limit: 2000, unit: 'UTF-16 code units' }, data, now());
        return checkedNote(`${message} Observe only. No decision was made and no authorization is claimed.`);
      }
      await emitRuntimeEvent(api, config, call, 'tool_blocked', result.actionId, { decision: 'block',
        reason: result.reason, phase: null, retry_same_operation: false, retry_after_seconds: null });
      return deny(`${message} The tool was not executed.`);
    }
    await emitRuntimeEvent(api, config, call, 'tool_blocked', result.actionId, { decision: result.observeOnly === true ? 'observe_would_block' : 'block', reason: result.reason,
      phase: result.phase || null, retry_same_operation: result.retrySameOperation === true, retry_after_seconds: result.retryAfterSeconds ?? null });
    if (result.reason === 'action_evidence_changed' && !JSON.parse(context.input_summary).git_publication) {
      return deny('Package scripts changed before execution (action_evidence_changed). Submit a new request for review.');
    }
    const ended = result.reason === 'approval_closed' && reviewEnded(result.review);
    if (ended) return result.observeOnly === true ? checkedNote(ended) : deny(ended);
    if (result.reason === 'action_not_registered') {
      return deny('The action was not registered and the tool did not run. You can retry the original command unchanged.');
    }
    if (result.reason === 'effect_unresolved') {
      return deny(`The outcome of action ${result.previousActionId} is unresolved. Do not retry. Ask a reviewer to check that action in Studio.`);
    }
    if (result.reason === 'effect_already_committed') {
      return deny(`Action ${result.previousActionId} has already taken effect. Do not send it again.`);
    }
    // A confirmation GET cannot supply a diagnostic for the POST, even when the POST had none.
    if (Object.hasOwn(result, 'registrationFailure')) failure = result.registrationFailure;
    if (failure) return result.observeOnly === true
      ? checkedNote(`${failure}: Admission unconfirmed. No authorization is claimed.`) : unconfirmed(failure);
    return result.observeOnly === true ? checkedNote(result.reason === 'AGENT_IDENTITY_REVOKED'
      ? 'This agent’s identity was revoked. OSuite did not authorize the call.' : 'Policy would block this call.')
      : deny(`OSuite policy did not authorize this exact action (${result.reason}). Do not retry automatically.`);
  } catch (error) {
    if (pre && error instanceof InputTooLarge) return sizeResult(error, localConfig, dependencies, data);
    localConfig?.service?.unread();
    return pre ? deny('Hook evidence or state is invalid. Execution is blocked; no successful admission is claimed.')
      : note('Runtime evidence could not be recorded. No completion or authorization is claimed.');
  } finally {
    // The mark ends by itself if this fails.
    try { putBack(); } catch { /* See above. */ }
  }
}

const INPUT_LIMIT = 1_048_576;
// performance.now() includes Node startup. Reserve half a second for host
// launch, output and process teardown within the 15 second budget.
const WORK_DEADLINE_MS = 15_000 - 500;

// Measure the complete stdin stream for input_too_large, including JSON
// framing and any BOM. Only decode events that fit in the retained buffer.
export async function readHookInput(input = process.stdin) {
  const chunks = []; let size = 0;
  for await (const chunk of input) {
    size += Buffer.byteLength(chunk);
    // Keep draining the host's pipe after releasing the buffered prefix.
    if (size <= INPUT_LIMIT) chunks.push(Buffer.from(chunk));
    else chunks.length = 0;
  }
  if (size > INPUT_LIMIT) throw new InputTooLarge('hook input', size, INPUT_LIMIT, 'bytes');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/^\uFEFF/, '');
  const value = JSON.parse(exactNumbers(text));
  if (!isObject(value)) throw new Error('Invalid hook input');
  return value;
}

const timedOut = pre => pre ? unconfirmed('hook_timeout') : note('hook_timeout: Runtime event unconfirmed.');
const isPre = event => event === 'PreToolUse' || event === 'preToolUse';

// The deadline also covers a stalled stdin, approval polling, retries and
// sockets that outlive a cancelled fetch. Synchronous store updates finish their
// finally blocks before it runs. `output` answers the host, and process.exit()
// then ends what still runs: the hook, or one thread of the service.
// `mayAsk` says before each request whether the host still waits for the answer.
async function answerEvent(options, handle, formatError, { input, started, output, mayAsk = () => true, service }) {
  const pre = isPre(options.event);
  const elapsed = () => performance.now() - started;
  let result, deadline;
  function arm(at) {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      if (!result) output(formatError(timedOut(pre)));
      process.exit(process.exitCode);
    }, Math.max(1, at - elapsed()));
  }
  arm(WORK_DEADLINE_MS);
  function beginApprovalWait(waitMs) {
    const start = elapsed();
    const allowance = Math.min(waitMs, 57_000 - WORK_DEADLINE_MS);
    arm(WORK_DEADLINE_MS + allowance);
    // Only the actual polling interval is exempt, never the redemption POST.
    return () => arm(WORK_DEADLINE_MS + Math.min(allowance, elapsed() - start));
  }
  let config;
  try {
    // Leave the dispatch request (2 s) and final event (1.5 s) their usual budgets.
    config = { ...loadRuntimeConfig(options), beginApprovalWait, ...(service ? { service } : {}),
      fetchImpl: async (url, request) => {
        if (!mayAsk(url, request)) throw new Error('Nobody waits for this answer');
        try { return await hookFetch(url, request); } catch (error) { service?.lost(error, url, request); throw error; }
      },
      registrationReadDeadlineMs: WORK_DEADLINE_MS - 3500 + started };
    const data = await readHookInput(input);
    result = await handle(data, config);
  } catch (error) {
    service?.unread();
    if (pre && error instanceof InputTooLarge) {
      result = formatError(await sizeResult(error, config));
    } else {
      result = formatError(pre ? deny('Invalid hook input. No execution was authorized.')
        : note('Runtime event could not be processed; no completion is claimed.'), true);
    }
  }
  deadline.unref();
  output(result);
  return { config, deadline };
}

const lines = reply => [`${JSON.stringify(reply.stdout)}\n`, reply.stderr ? `${reply.stderr}\n` : ''];

// A hook CLI handles a single event.
export async function runHookProcess(options, handle, formatError = result => result) {
  // osuite_send.pl waited for the service before it started this.
  const late = Number(process.env.OSUITE_HOOK_LATE_MS);
  delete process.env.OSUITE_HOOK_LATE_MS;
  // The host has ended, or it ended the shell in front of this hook, so it has given up on the call.
  // A program that stands for Node in PATH may run it as a child. Then both have to be there.
  const agent = Number(process.env.OSUITE_AGENT_PID), parent = process.ppid, ended = agent === 1 && process.platform === 'darwin';
  const mayAsk = () => !isPre(options.event) || process.platform === 'win32'
    || (process.ppid === parent && !ended && (!agent || agent === parent || (parent !== 1 && runs(agent))));
  const { config } = await answerEvent(options, handle, formatError, { input: process.stdin, started: late > 0 ? -late : 0, mayAsk,
    output(reply) {
      // The exit code is the decision. It holds when the host reads no more text.
      process.exitCode = reply.exitCode;
      for (const [at, text] of lines(reply).entries()) {
        try { if (text) writeSync(at + 1, text); } catch { /* closed by the host */ }
      }
    } });
  if (options.scope === 'user' && config?.hookService) startHookService(options.installDir);
}

const ALLOWED_EVENTS = { PostToolUse: ['PostToolUse', 'PostToolUseFailure'] };
const handlerOf = event => (data, config) => {
  if (data.hook_event_name && !(ALLOWED_EVENTS[event] || [event]).includes(data.hook_event_name)) throw new Error('Unexpected hook event');
  data.hook_event_name ||= event;
  return runHook(data, config);
};

export function runHookCli({ host, installDir, event = 'PreToolUse', runtimeId, scope } = {}) {
  return runHookProcess({ host, installDir, event, runtimeId, scope }, handlerOf(event));
}

// --- One service for all hooks of a coding agent on this computer -----------
// Starting Node takes longer than a decision does. So one process stays, and
// hooks/osuite_send.pl hands it each event through a socket in the folder that
// also holds the credentials, which only this person can open. Every event gets
// a thread to itself, with the environment of the session it comes from, so it
// is judged as the hook would judge it alone. Whatever the service cannot read
// or judge in full, it hands back, and the hook does the check. Nothing depends
// on the service: without it the hook runs on its own.
const SERVICE_IDLE_MS = 15 * 60_000;
const SERVICE_RETRY_MS = 60_000;
const SERVICE_THREADS = 4;
const SPARE_THREADS = 1;
// An event is at most 1 MB. A thread that needs more than this ends, and the hook runs on its own.
const THREAD_MEMORY = { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 6 };
const CONNECTION_IDLE_MS = 30_000;
const HEADER_LIMIT = 4 * 1_048_576;
// The stack of a thread and the stack of a process end at different depths.
const DEPTH_LIMIT = 500;
const NEVER_LEFT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPERM', 'EACCES']);
// osuite_send.pl gives up after 5 seconds without a sign of life.
const SILENT_MS = 4000;

const identity = file => { try { const { dev, ino, size, mtimeMs, ctimeMs } = lstatSync(file); return [dev, ino, size, mtimeMs, ctimeMs].join(); } catch { return ''; } };

function startHookService(installDir) {
  try {
    const script = path.join(installDir, 'hooks/osuite_service.mjs'), starting = path.join(installDir, 'service.starting');
    // Studio answered this process, so a child of it can reach Studio as well. One
    // that starts in a sandbox without a network would refuse every later call.
    if (!hookFetch.answered || !['darwin', 'linux'].includes(process.platform) || !existsSync(script)
        // osuite_run.sh does without a service then.
        || !existsSync('/usr/bin/perl') || Object.keys(process.env).some(name => /^(PERL(5OPT|IO|_)|LD_)/.test(name))
        || Buffer.byteLength(path.join(installDir, 'service.sock.4194304')) > 100) return;
    // Many hooks can find no service at the same time. One of them starts it, and
    // removes nothing when that fails, so the next attempt has to wait.
    try { mkdirSync(starting, { mode: 0o700 }); } catch {
      if (Math.abs(Date.now() - lstatSync(starting).mtimeMs) < SERVICE_RETRY_MS) return;
      rmdirSync(starting);
      mkdirSync(starting, { mode: 0o700 });
    }
    // It outlives the session, so it keeps nothing else that the session knows.
    const env = Object.fromEntries(['HOME', 'PATH', 'USER', 'LOGNAME', 'TMPDIR'].filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    spawn(process.execPath, [script], { cwd: installDir, detached: true, stdio: 'ignore', env }).on('error', () => {}).unref();
  } catch { /* The next hook tries again. */ }
}

// The same words as in osuite_send.pl.
function standsIn() {
  if (process.platform !== 'linux') return String(statSync('/').ino);
  const spaces = ['mnt', 'net', 'pid', 'user'].map(name => { try { return readlinkSync(`/proc/self/ns/${name}`); } catch { return ''; } });
  let status = '';
  try { status = readFileSync('/proc/self/status', 'latin1'); } catch { /* It is as empty there. */ }
  return [statSync('/').ino, ...spaces, ...[...status.matchAll(/^(?:NoNewPrivs|Seccomp):\s*(\d+)/gm)].map(found => found[1])].join(' ');
}
// macOS opens no sandbox inside one that forbids something. A service that
// started there would read less than the sessions after it.
const confined = () => process.platform === 'darwin'
  && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore', timeout: 5000 }).status !== 0;

const frame = bytes => { const head = Buffer.alloc(4); head.writeUInt32BE(bytes.length); return [head, bytes]; };
const encode = (mark, reply) => Buffer.concat([Buffer.from(mark), Buffer.from([reply.exitCode]), ...lines(reply).flatMap(text => frame(Buffer.from(text)))]);
function deep(bytes) {
  let depth = 0;
  for (let at = 0; at < bytes.length; at++) {
    const byte = bytes[at] | 0x20;
    if (byte === 0x7b) { if (++depth > DEPTH_LIMIT) return true; } else if (byte === 0x7d && depth) depth--;
  }
  return false;
}
// When a sign of life went to the hook, by the clock that runs on and by the one on the wall.
function sign(pulse, alive) {
  Atomics.store(pulse, 0, alive ? process.hrtime.bigint() : 0n);
  Atomics.store(pulse, 1, alive ? BigInt(Date.now()) : 0n);
}
const runs = pid => { try { return process.kill(pid, 0); } catch (error) { return error.code !== 'ESRCH'; } };
const hears = pulse => process.hrtime.bigint() - Atomics.load(pulse, 0) < BigInt(SILENT_MS * 1e6) && Math.abs(Date.now() - Number(Atomics.load(pulse, 1))) < SILENT_MS;

export async function runHookService({ host, runtimeId, installDir, script, preTool = handlerOf('PreToolUse') }) {
  const { isMainThread, parentPort, Worker, workerData } = await import('node:worker_threads');
  const events = Object.fromEntries([['pretool', 'PreToolUse', preTool], ...[['posttool', 'PostToolUse'], ['session', 'SessionStart'], ['stop', 'Stop']]
    .map(([name, event]) => [name, event, handlerOf(event)])].map(([name, event, handle]) => [`osuite_${name}.mjs`, { event, handle }]));
  if (!isMainThread) return serveEvents(parentPort, workerData, { host, runtimeId, installDir, events });

  const { connect, createServer } = await import('node:net');
  process.umask(0o077);
  const socket = path.join(installDir, 'service.sock'), own = `${socket}.${process.pid}`, place = standsIn();
  // It answers for the files that it was started from. When an update or anybody
  // else changes one of them, it leaves, and the next hook runs the new ones.
  const files = () => ['hooks', 'runtime', 'runtime/project'].flatMap(folder => {
    try { return readdirSync(path.join(installDir, folder)).sort().map(name => `${name}:${identity(path.join(installDir, folder, name))}`); } catch { return ['']; }
  }).join('\n');
  const running = files();
  // A file that was replaced while this process loaded it may not be the one it runs.
  if (['hooks', 'runtime', 'runtime/project'].some(folder => readdirSync(path.join(installDir, folder))
    .some(name => lstatSync(path.join(installDir, folder, name)).ctimeMs > performance.timeOrigin)) || confined()) return;
  const threads = new Set(), waiting = new Set();
  const free = () => [...threads].filter(thread => !thread.busy);
  let leaving = false, last = performance.now(), listening = '';
  const leave = () => {
    if (leaving) return;
    leaving = true;
    // Another service may have taken the place in the meantime.
    if (listening && identity(socket) === listening) try { unlinkSync(socket); } catch { /* It is gone. */ }
    server.close(() => process.exit(0));
    for (const thread of free()) thread.end();
  };

  function startThread() {
    const pulse = new BigInt64Array(new SharedArrayBuffer(16)), worker = new Worker(script, { resourceLimits: THREAD_MEMORY, workerData: pulse });
    const thread = { client: null, pulse, send: message => worker.postMessage(message),
      // Between two steps, so it leaves no file half written. A step that hangs gets no more time.
      end() { sign(pulse, false); threads.delete(thread); worker.postMessage({ end: true }); setTimeout(() => worker.terminate(), 3000).unref(); } };
    threads.add(thread);
    worker.on('error', () => {}).on('exit', () => {
      threads.delete(thread);
      // The sender runs the hook on its own when nobody answered.
      thread.client?.destroy();
    }).on('message', ({ reply, done }) => {
      if (done === undefined) {
        const client = thread.client;
        sign(pulse, false);
        thread.client = null;
        clearInterval(client?.beat);
        client?.end(reply ? encode('=', reply) : '!');
        return;
      }
      last = performance.now();
      thread.busy = false;
      if (!done) leave();
      if (leaving || free().length > Math.max(SPARE_THREADS, waiting.size)) thread.end();
    });
    return thread;
  }

  const server = createServer(client => {
    let bytes = Buffer.alloc(0), event = null, handed = false;
    const next = limit => {
      if (bytes.length < 4) return null;
      const length = bytes.readUInt32BE(0);
      if (length > limit) return false;
      if (bytes.length < 4 + length) return null;
      const value = bytes.subarray(4, 4 + length);
      bytes = bytes.subarray(4 + length);
      return value;
    };
    const refuse = mark => { handed = true; waiting.delete(client); clearInterval(client.beat); clearTimeout(client.late); client.end(mark); };
    client.on('error', () => {}).on('close', () => {
      clearInterval(client.beat);
      clearTimeout(client.late);
      waiting.delete(client);
      // Nobody is there any more to run what a late approval would allow.
      const thread = [...threads].find(one => one.client === client);
      if (thread) { thread.client = null; thread.end(); }
    }).on('data', chunk => {
      if (handed) return;
      bytes = bytes.length ? Buffer.concat([bytes, chunk]) : chunk;
      if (!event) {
        const head = next(HEADER_LIMIT);
        if (head === null) return;
        const [version, name, spent, from, ...pairs] = head ? head.toString().split('\0') : [];
        const env = Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
        if (leaving || running !== files()) { refuse('~'); leave(); return; }
        if (version !== '3' || !Object.hasOwn(events, name) || from !== place
            // Node looks up the home directory for the whole process.
            || (env.HOME || '') !== (process.env.HOME || '')
            // The hook would look for these in the folder that it was started in.
            || Object.entries(env).some(([key, value]) => /(^|_)(DIR|HOME|ROOT|TMPDIR|TMP|TEMP)$/.test(key) && value && !path.isAbsolute(value))
            || waiting.size + threads.size - free().length >= SERVICE_THREADS) { refuse('-'); return; }
        event = { name, env, since: process.hrtime.bigint() - BigInt(Math.trunc(Number(spent) * 1e9) || 0) };
        waiting.add(client);
        if (free().length < waiting.size) startThread();
        last = performance.now();
        // The sender hears that somebody is at work, and gives this answer if that ends.
        const fallback = timedOut(name === 'osuite_pretool.mjs');
        client.write(encode('+', fallback));
        client.beat = setInterval(() => client.write('.'), 1000);
        client.late = setTimeout(() => refuse(encode('=', fallback)), Math.max(1, WORK_DEADLINE_MS - Number(process.hrtime.bigint() - event.since) / 1e6));
      }
      const input = next(INPUT_LIMIT);
      if (input === null) return;
      // A thread gets the event as a whole, so nothing that arrives late can meet another one.
      const thread = input && !deep(input) && (free()[0] || (threads.size < SERVICE_THREADS && startThread()));
      // Only the hook itself can say how large it was.
      if (!thread) { refuse('!'); return; }
      handed = true;
      waiting.delete(client);
      clearInterval(client.beat);
      clearTimeout(client.late);
      Object.assign(thread, { client, busy: true });
      const beat = () => { sign(thread.pulse, true); client.write('.'); };
      beat();
      client.beat = setInterval(beat, 1000);
      thread.send({ ...event, input: new Uint8Array(input) });
    });
  });
  // A hook that waited for the same start may have been faster. One that hangs says nothing.
  const taken = await new Promise(resolve => {
    const other = connect(socket, () => other.write(Buffer.concat(frame(Buffer.from('0'))))).on('data', () => resolve(true)).on('error', () => resolve(false)).on('close', () => resolve(false));
    setTimeout(() => { other.destroy(); resolve(false); }, 1500).unref();
  });
  const started = () => { try { rmdirSync(path.join(installDir, 'service.starting')); } catch { /* It was started by hand. */ } };
  if (taken) { started(); process.exit(0); }
  await new Promise((resolve, reject) => server.on('error', reject).listen(own, resolve));
  startThread();
  // It gets the place in one step, so no event finds it half done.
  renameSync(own, socket);
  listening = identity(socket);
  started();
  setInterval(() => {
    const idle = !waiting.size && free().length === threads.size;
    if (identity(socket) !== listening || running !== files() || (idle && performance.now() - last > SERVICE_IDLE_MS)) leave();
  }, 10_000);
}

// One thread. It is to an event what the process of a hook is: the same code,
// the environment of the session, and an end that stops whatever still runs.
function serveEvents(port, pulse, { host, runtimeId, installDir, events }) {
  let last = Date.now();
  port.on('message', async ({ end, input, name, env, since }) => {
    if (end) process.exit();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    // A computer that slept did not hear that a connection was closed.
    if (Date.now() - last > CONNECTION_IDLE_MS) for (const agent of Object.values(hookFetch.agents || {})) agent.destroy();
    const { event, handle } = events[name];
    // Once Studio may have acted upon a request, the hook cannot start over.
    let asked = 0, requests = 0, over = false;
    const acts = (url, { method }) => method !== 'GET' && /\/api\/(guard|actions)\b/.test(url);
    const service = { handedBack: false,
      unread() { if (!asked) service.handedBack = true; },
      // The hook has a connection of its own. A result can go out twice. The first
      // request of another event can when it changes nothing or never left.
      lost(error, url, { method }) {
        // Studio had its time, unless this process stood still meanwhile. The hook would not ask again either.
        if (error.name === 'AbortError' && hears(pulse)) return;
        if (event === 'PostToolUse' || (requests === 1 && (NEVER_LEFT.has(error.code) || (error.reused && method === 'GET')))) service.handedBack = true;
      } };
    evidence.unread = service.unread;
    const waits = Number(env.OSUITE_AGENT_PID);
    const mayAsk = (url, request) => {
      // A result counts even when the clock jumps or the agent has ended.
      if (over || service.handedBack || (event !== 'PostToolUse' && !hears(pulse)) || (event === 'PreToolUse' && waits && !runs(waits))) return false;
      requests++;
      if (acts(url, request)) asked++;
      return true;
    };
    const { config, deadline } = await answerEvent({ host, runtimeId, installDir, event, scope: 'user' }, async (data, settings) => {
      // The hook would look for these in the folder that it was started in.
      if (![data.cwd, settings.stateDir ?? '/'].every(folder => typeof folder === 'string' && path.isAbsolute(folder))) service.unread();
      else try { opendirSync(data.cwd).closeSync(); } catch { service.unread(); }
      return service.handedBack ? note('') : handle(data, settings);
    }, result => result, { input: { async* [Symbol.asyncIterator]() { yield Buffer.from(input); } }, mayAsk, service,
      started: performance.now() - Number(process.hrtime.bigint() - since) / 1e6,
      output: reply => port.postMessage(service.handedBack ? {} : { reply }) });
    clearTimeout(deadline);
    over = true;
    // Nothing else that the session knows stays here.
    for (const key of Object.keys(process.env)) delete process.env[key];
    last = Date.now();
    port.postMessage({ done: config?.hookService !== false });
  });
}
