import { approvalRolloutReport } from './mcp-destination-format.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { actionConflict, canonicalJson, sha256, isObject, isTransientFailure, safeId, unconfirmedReason, HOOK_START_TIMEOUT_MS, RULE_ROLLOUT_CAPABILITY } from './protocol.mjs';

export const IDENTITY_REFUSALS = new Set(['AGENT_IDENTITY_REVOKED', 'AGENT_IDENTITY_UNKNOWN', 'AGENT_IDENTITY_KEY_INVALID',
  'AGENT_IDENTITY_UNAVAILABLE', 'INVALID_AGENT_SIGNATURE', 'SIGNATURE_REQUIRED']);
const REVIEW_DECISIONS = new Set(['require_approval', 'require_dual_approval']);
const DECISIONS = new Set(['allow', 'warn', 'block', ...REVIEW_DECISIONS]);
const closed = (reason, extra = {}) => ({ authorized: false, decision: 'block', reason, retryAutomatically: false, ...extra });

function rolloutSnapshots(payload) {
  const current = isObject(payload?.decision) ? payload.decision : payload;
  return [current?.policy_snapshot, payload?.contracts?.policy_snapshot, payload?.action?.policy_snapshot,
    payload?.action?.proof_bundle?.policy_snapshot, payload?.contracts?.proof_bundle?.policy_snapshot].filter(isObject);
}

function sameDestination(observation, binding) {
  return observation?.schema_version === binding.schema_version && observation.evidence_state === 'observed'
    && observation.server_name === binding.server_name && ['transport', 'source', 'pin_strength', 'definition_sha256']
      .every(key => observation[key] === binding.actual[key]);
}

function validDestinationBinding(payload, context, negotiated, current, binding, report, digest) {
  const dest = binding?.mcp_destination;
  const rules = Array.isArray(report?.rules) ? report.rules.filter(r => r?.policy_type === 'mcp_destination' && r.mode === 'enforce') : [];
  const required = negotiated?.mcp_destination_enforced && context.tool_name?.startsWith('mcp__');
  if (!rules.length && !dest && !required && !current?.mcp_preflight_id && !current?.binding_sha256) return true;
  if (current.decision === 'block') return true;
  if (!isObject(dest) || rules.length !== 1 || dest.mode !== 'enforce' || dest.evidence_state !== 'observed'
      || !digest(dest.actual?.definition_sha256) || !digest(dest.policy_revision) || !digest(dest.policy_context_fingerprint)
      || !Array.isArray(dest.expected?.definition_sha256) || !dest.expected.definition_sha256.length
      || !dest.expected.definition_sha256.every(digest) || !Array.isArray(dest.expected.scopes) || !dest.expected.scopes.length
      || !Array.isArray(dest.expected.allowed_sources) || !dest.expected.allowed_sources.includes(dest.actual.source)
      || dest.expected.transport !== dest.actual.transport || dest.schema_version !== 'osuite.mcp_destination.v1'
      || !dest.server_name || dest.tool_use_id !== context.tool_use_id || dest.tool_name !== context.tool_name
      || dest.mcp_preflight_id !== current.mcp_preflight_id || !/^act_gd_[a-f0-9]{16}$/.test(current.mcp_preflight_id)
      || current.binding_sha256 !== dest.binding_sha256
      || ['policy_id', 'policy_version', 'policy_revision', 'reason_code', 'evidence_state'].some(k => rules[0][k] !== dest[k])
      || (dest.expected.definition_sha256.includes(dest.actual.definition_sha256)
        ? dest.reason_code !== 'mcp_match' || rules[0].applied_action !== 'allow'
        : dest.reason_code !== 'mcp_digest_mismatch' || rules[0].applied_action !== 'require_approval'
          || !REVIEW_DECISIONS.has(current.decision))) return false;
  if (current === payload) {
    if (current.action_id !== dest.mcp_preflight_id || dest.policy_context_fingerprint !== binding.policy_context_fingerprint) return false;
  } else if (!isObject(payload.action?.policy_snapshot) || !isObject(payload.contracts?.policy_snapshot)
      || payload.action_id !== 'act_mcp_' + sha256(canonicalJson([binding.scope.org_id, dest.mcp_preflight_id]))) return false;
  const { binding_sha256, ...fields } = dest;
  return binding_sha256 === sha256('osuite.mcp_destination_binding.v1\n' + canonicalJson({
    ...binding, policy_context_fingerprint: dest.policy_context_fingerprint, mcp_destination: fields,
  }));
}

function rolloutAuthority(payload, context, config, expected) {
  const current = isObject(payload?.decision) ? payload.decision : payload;
  const snapshots = rolloutSnapshots(payload);
  const present = [current, ...snapshots].filter(isObject)
    .some(value => Object.hasOwn(value, 'rule_rollout') || Object.hasOwn(value, 'rule_rollout_binding'));
  const negotiated = config.ruleRollout;
  if (!present && !expected && !negotiated?.enabled) return { valid: true, binding: null };
  const binding = current?.rule_rollout_binding, report = current?.rule_rollout;
  const scopeKeys = ['org_id', 'runtime_id', 'agent_id', 'provider', 'connection_id'];
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  // These fields arrive from the authenticated API, never the tool request.
  // Their only authority is to forbid observe bypass, not to grant execution.
  if (expected === null || !isObject(binding) || !isObject(report) || (negotiated && !negotiated.enabled)
      || binding.schema_version !== 'osuite.rule_rollout_binding.v1' || binding.enforcement_required !== true
      || !isObject(binding.scope) || Object.keys(binding.scope).length !== scopeKeys.length
      || scopeKeys.some(key => !safeId(binding.scope[key]) || binding.scope[key].length > 128)
      || binding.scope.agent_id !== config.agentId || binding.scope.agent_id !== context.agent_id
      || binding.scope.runtime_id !== config.runtimeId
      || (negotiated?.enabled && (binding.version !== negotiated.version || canonicalJson(binding.scope) !== canonicalJson(negotiated.scope)
        || binding.credential_id !== negotiated.credential_id || binding.connection_generation !== negotiated.connection_generation
        || binding.expires_at !== negotiated.expires_at))
      || (config.orgId && binding.scope.org_id !== config.orgId) || (config.provider && binding.scope.provider !== config.provider)
      || !Number.isSafeInteger(binding.version) || binding.version < 1
      || !Number.isFinite(approvalTime(binding.expires_at)) || approvalTime(binding.expires_at) <= Date.now()
      || !safeId(binding.runtime_session_id) || binding.runtime_session_id !== context.runtime_session_id
      || !digest(binding.tool_input_digest) || binding.tool_input_digest !== context.tool_input_digest
      || !binding.action_type || binding.action_type !== context.action_type
      || !digest(binding.policy_context_fingerprint) || binding.policy_context_fingerprint !== current.policy_context_fingerprint
      || report.schema_version !== 'osuite.rule_rollout_evaluation.v1' || report.status !== 'evaluated'
      || report.version !== binding.version || report.expires_at !== binding.expires_at
      || canonicalJson(report.scope) !== canonicalJson(binding.scope)
      || !isObject(current.policy_snapshot) || !snapshots.length
      || current.policy_snapshot.effective_decision !== ({ block: 'deny', warn: 'allow_with_evidence' }[current.decision] || current.decision)
      || snapshots.some(snapshot => canonicalJson(snapshot.rule_rollout_binding) !== canonicalJson(binding)
        || canonicalJson(approvalRolloutReport(snapshot.rule_rollout)) !== canonicalJson(approvalRolloutReport(report)))
      || !validDestinationBinding(payload, context, negotiated, current, binding, report, digest)
      || (expected && canonicalJson(binding) !== canonicalJson(expected))) return { valid: false, binding: null };
  return { valid: true, binding };
}

function approvalReceipts(payload) {
  const action = payload?.action || payload || {};
  return [action.approval_receipts, action.proof_bundle?.approval_receipts,
    payload?.approval_receipts, payload?.contracts?.proof_bundle?.approval_receipts]
    .flatMap(value => Array.isArray(value) ? value.filter(isObject) : []);
}

export function cavaFingerprint(payload) {
  return [payload?.contracts?.action_envelope?.cava?.fingerprint,
    payload?.contracts?.proof_bundle?.action_envelope?.cava?.fingerprint,
    payload?.action?.action_envelope?.cava?.fingerprint,
    payload?.action?.proof_bundle?.action_envelope?.cava?.fingerprint,
    payload?.action_envelope?.cava?.fingerprint, payload?.proof_bundle?.action_envelope?.cava?.fingerprint]
    .find(value => typeof value === 'string' && value.trim()) || null;
}

export function matchesAction(payload, context, { actionId = null, fingerprint = null } = {}) {
  const action = payload?.action || payload;
  if (!isObject(action) || !safeId(action.action_id)) return false;
  if (actionId && action.action_id !== actionId) return false;
  if (payload.action_id && payload.action_id !== action.action_id) return false;
  if (action.tool_input_digest && action.tool_input_digest !== context.tool_input_digest) return false;
  if (action.agent_id && action.agent_id !== context.agent_id) return false;
  if (action.runtime_session_id && action.runtime_session_id !== context.runtime_session_id) return false;
  for (const envelope of [action.action_envelope, payload.contracts?.action_envelope]) {
    if (envelope?.runtime_session_id !== undefined && envelope.runtime_session_id !== context.runtime_session_id) return false;
  }
  if (fingerprint) {
    const receipts = approvalReceipts(payload).filter(receipt => ['allow', 'approved', 'approve'].includes(receipt.decision || receipt.status));
    const fingerprints = receipts.flatMap(receipt => {
      const scope = receipt.approval_scope || {};
      if (scope.reusable === true || (receipt.action_id || scope.action_id) !== action.action_id) return [];
      return [receipt.canonical_fingerprint || scope.canonical_fingerprint].filter(Boolean);
    });
    if (fingerprints.length ? !fingerprints.includes(fingerprint) : cavaFingerprint(payload) !== fingerprint) return false;
  }
  return true;
}

function approvalTime(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value) : NaN;
}

function confirmedRedemption({ action, approval }) {
  if (approval?.state !== 'approved' || approval.reused !== true || action.approval_decision !== 'allow'
      || typeof action.approved_by !== 'string' || !action.approved_by.trim()) return false;
  const approvedAt = approvalTime(action.approved_at);
  const redeemedAt = approvalTime(action.approval_redeemed_at);
  const expiresAt = approvalTime(action.approval_expires_at);
  const now = Date.now();
  // A GET-shaped approval is not a redeemed grant. These are consistency checks,
  // not independent proof of the server's atomic update or exactly-once effects.
  if (![approvedAt, redeemedAt, expiresAt].every(Number.isFinite)
      || approvedAt > redeemedAt || redeemedAt > now || expiresAt <= now) return false;
  if (approval.decided_by !== undefined && approval.decided_by !== action.approved_by) return false;
  if (approval.decided_at !== undefined && approvalTime(approval.decided_at) !== approvedAt) return false;
  if (approval.expires_at !== undefined && approvalTime(approval.expires_at) !== expiresAt) return false;
  return true;
}

export function actionAdmission(payload, requestedDecision, context, expected = {}) {
  if (!isObject(payload) || payload.error || !isObject(payload.action) || !safeId(payload.action_id)
      || payload.action.action_id !== payload.action_id || !matchesAction(payload, context)) return closed('action_creation_not_authorized');
  const actionId = payload.action_id;
  const action = payload.action;
  const decision = payload.decision?.decision;
  const base = { actionId, response: payload };
  if (!DECISIONS.has(decision) || !['running', 'pending_approval'].includes(action.status)
      || (payload.status !== undefined && payload.status !== action.status)
      || action.timestamp_end != null || ['denied', 'expired'].includes(payload.approval?.state)
      || requestedDecision === 'block' || decision === 'block') return closed('action_creation_not_authorized', base);
  if (action.status === 'pending_approval') return { ...base, authorized: false, decision: 'require_approval', reason: 'awaiting_approval' };
  if (REVIEW_DECISIONS.has(decision) || REVIEW_DECISIONS.has(requestedDecision)) {
    if (!confirmedRedemption(payload)
        || !matchesAction(payload, context, expected)) return closed('approval_not_confirmed', base);
    return { ...base, authorized: true, decision: 'approved_by_reviewer' };
  }
  return { ...base, authorized: true, decision: decision === 'warn' || requestedDecision === 'warn' ? 'warn' : 'allow' };
}

function installCheck(payload, context) {
  if (!context.health_check || payload?.approval?.state !== 'not_requested') return null;
  if (payload.error || !safeId(payload.action_id) || payload.action?.action_id !== payload.action_id
      || payload.action?.status !== 'cancelled' || (payload.status !== undefined && payload.status !== 'cancelled')
      || !REVIEW_DECISIONS.has(payload.decision?.decision)) return closed('invalid_install_check');
  return { authorized: false, decision: payload.decision.decision, installCheck: true, reason: 'approval_not_requested', response: payload };
}

function effectClosed(conflict) {
  return closed(conflict.code === 'EFFECT_UNRESOLVED' ? 'effect_unresolved' : 'effect_already_committed', {
    actionId: conflict.action_id, previousActionId: conflict.previous_action_id,
    rejectedStatus: 409, phase: 'action_registration', retrySameOperation: false });
}

// A stored action can outlive its original invocation. Require positive binding
// evidence on a read, even where older POST replies may omit an echo.
function matchesRegistration(payload, context, operationId, status, config) {
  const action = payload?.action;
  const blocked = payload?.decision?.decision === 'block' && action?.status === 'blocked';
  const pending = action?.status === 'pending_approval';
  // Registration may impose review even if preflight allowed the call.
  if (payload?.action_id !== operationId || !isObject(action) || (!blocked && !pending && action.status !== status)
      || (!blocked && action.timestamp_end != null) || action.hook_dispatch_at != null || action.approval_redeemed_at != null
      || action.approval_decision != null || action.approved_at != null || action.approved_by != null
      || action.action_envelope?.hook_observation
      || !matchesAction(payload, context, { actionId: operationId })) return false;
  if (REVIEW_DECISIONS.has(payload.decision?.decision) !== pending
      || (payload.approval != null && (!pending || payload.approval.state !== 'pending'))) return false;

  const envelope = action.action_envelope;
  const operation = envelope?.hook_operation;
  const echoes = [payload, action, envelope, payload.action_envelope, payload.contracts?.action_envelope].filter(isObject);
  if (echoes.some(value => (value.action_id != null && value.action_id !== operationId)
      || (config.orgId && value.org_id != null && value.org_id !== config.orgId))) return false;
  if (action.verified && (!operation || operation.protocol !== 'v1' || !operation.credential_id)) return false;
  for (const { hook_operation: binding } of echoes) {
    if (binding != null && (binding.action_id !== operationId || binding.input_digest !== context.tool_input_digest
        || (config.credentialId && binding.credential_id !== config.credentialId))) return false;
  }
  for (const field of ['agent_id', 'runtime_session_id', 'tool_input_digest', 'tool_use_id']) {
    const values = [action[field], envelope?.[field]];
    if (field === 'tool_input_digest') values.push(operation?.input_digest);
    if (!context[field] || !values.includes(context[field])
        || echoes.some(value => value[field] != null && value[field] !== context[field])) return false;
  }
  return true;
}

export async function admitAction(context, { api, config, sleep = delay, now = () => performance.now(),
  beforeRelease = async () => true, rememberOperation, start, destination, recollectDestination, explicitServerName = false } = {}) {
  // MCP and unsigned observations carry scope only on Guard, never on registration.
  const proposal = config.guardObservation ? { ...context, hook_observation: config.guardObservation } : context;
  let preflight = rememberOperation ? { ...proposal, hook_dispatch: 'v1' } : proposal;
  let observation;
  if (config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY && config.ruleRollout?.enabled === true
      && ['claude', 'codex'].includes(config.host) && context.tool_name?.startsWith('mcp__')) {
    const evidence = await destination;
    if (evidence !== undefined) {
      observation = { mcp_destination: evidence, mcp_server_name_explicit: config.host === 'claude' && explicitServerName };
      preflight = { ...preflight, ...observation };
    }
  }
  // One request can ask for the decision, the record and the release. After any
  // other reply than a decision the hook starts again with separate requests. The
  // server then finds what this one may have recorded, and releases a call once.
  let direct;
  if (start) {
    if (!rememberOperation(start.actionId)) return closed('hook_operation_binding_changed', { actionId: start.actionId });
    direct = await api.request('POST', '/api/actions', { ...context, action_id: start.actionId, hook_dispatch: 'v1', status: 'running',
      hook_start: { ...start.request, sent_at: Date.now() } }, { readActionConflict: true, timeoutMs: HOOK_START_TIMEOUT_MS });
    const receipt = direct.ok && direct.body.hook_start;
    if (!direct.ok && isTransientFailure(direct)) {
      // The server may have decided, and only its reply is missing. The stored
      // attempt says whether it answered this request or another one. A release
      // is not read here: the hook asks for it, and the server checks again.
      const { ok, body } = await api.request('GET', `/api/actions/${start.actionId}`, undefined, { timeoutMs: 1000, confirmRegistration: true });
      const { hook_dispatch_at: _released, ...action } = body?.action ?? {};
      const envelope = action.action_envelope;
      if (ok && envelope?.hook_operation?.attempt === start.request.attempt
          && matchesRegistration({ ...body, action }, context, start.actionId, 'running', config)) {
        // A server that keeps the attempt also judges a long command in full.
        direct = { ok, status: 201, body: { ...body, ...(envelope.command_form ? { command_form: { ...envelope.command_form, judged: 'full' } } : {}) } };
      }
    }
    const conflict = !direct.ok && actionConflict(direct.body);
    if (conflict?.action_id === start.actionId) return { ...effectClosed(conflict), hookOperationId: start.actionId };
    // Without a receipt the server did not check the settings this hook acts on.
    if (!direct.ok || !isObject(direct.body.decision) || (receipt !== false && !isObject(receipt))) return { restart: true };
    if (receipt) start.confirm(receipt);
  }
  const guard = direct ?? await api.request('POST', '/api/guard', preflight);
  const verdict = direct ? guard.body.decision : guard.body;
  if (!guard.ok) {
    // Rejection, bad evidence and unknown errors are not availability failures.
    if (!isTransientFailure(guard)) return closed('guard_rejected', { rejectedStatus: guard.status,
      phase: 'guard', retrySameOperation: guard.status === 429, retryAfterSeconds: guard.retryAfterSeconds });
    const failOpen = ['observe', 'enforce'].includes(config.mode)
      && config.ruleRolloutCapability !== RULE_ROLLOUT_CAPABILITY && !config.ruleRollout?.enabled
      && config.guardFailureMode === 'allow';
    return { ...closed('guard_unavailable'), decision: failOpen ? 'allow' : 'block', degraded: true,
      phase: 'guard', retrySameOperation: !failOpen, retryAfterSeconds: guard.retryAfterSeconds };
  }
  // A refused identity explains itself. It must not read as an unsupported long command.
  const identityRefused = IDENTITY_REFUSALS.has(verdict?.code);
  if (context.command_form && !identityRefused) {
    const ack = guard.body?.command_form;
    if (ack?.kind !== 'shell_long_v1' || ack.judged !== 'full' || ack.command_sha256 !== context.command_form.command_sha256) {
      const rollout = rolloutAuthority(guard.body, context, config);
      const observeOnly = config.mode === 'observe' && rollout.valid && !rollout.binding
        && !verdict?.matched_policies?.includes('builtin:governance_config_change');
      return closed('long_command_unsupported', { commandLength: context.command_form.command_length,
        ...(observeOnly ? { observeOnly } : {}) });
    }
  }
  const requestedDecision = verdict?.decision;
  if (!DECISIONS.has(requestedDecision)) return closed('unsupported_guard_decision');
  const rollout = rolloutAuthority(guard.body, context, config);
  if (!rollout.valid) return closed('rule_rollout_binding_invalid');
  const mandatoryReview = verdict.matched_policies?.includes('builtin:governance_config_change');
  const canObserve = !mandatoryReview && config.mode === 'observe' && !rollout.binding;
  if (mandatoryReview) {
    context = { ...context };
    delete context.hook_observation;
  }
  // A failed identity has no dispatch capability. Only a fresh server-confirmed
  // observation may warn the host, and it never grants execution authority.
  if (identityRefused) {
    const actionId = safeId(guard.body.action_id) ? guard.body.action_id : null;
    const observeOnly = Boolean(canObserve && proposal.hook_observation
      && requestedDecision === 'warn' && guard.body.observe_only === true && guard.body.authorized === false
      && actionId && guard.body.receipt?.policy_reference === guard.body.code && guard.body.receipt.decision === 'warn');
    return closed(guard.body.code, { actionId, observeOnly, identityRefused: true, response: guard.body });
  }
  if (rememberOperation && requestedDecision === 'block' && guard.body.code === 'BINDING_MISMATCH'
      && /^hact_[a-f0-9]{64}$/.test(guard.body.review_action_id || '')) {
    return closed('BINDING_MISMATCH', { actionId: guard.body.review_action_id, response: guard.body });
  }
  const dest = rollout.binding?.mcp_destination;
  if (dest && requestedDecision !== 'block' && (typeof recollectDestination !== 'function'
      || !sameDestination(observation?.mcp_destination, dest))) return closed('rule_rollout_binding_invalid');
  const release = async result => {
    if (!await beforeRelease(result.response)) return finish(closed('action_evidence_changed', { actionId: result.actionId }));
    if (dest && (!sameDestination(await recollectDestination(), dest) || approvalTime(rollout.binding.expires_at) <= Date.now())) {
      return finish(closed('mcp_binding_changed', { actionId: result.actionId, phase: 'release' }));
    }
    return result;
  };
  const operationId = direct ? start.actionId
    : !dest && rememberOperation && /^hact_[a-f0-9]{64}$/.test(guard.body.hook_action_id || '') ? guard.body.hook_action_id : null;
  if (operationId && !direct && !rememberOperation(operationId)) return closed('hook_operation_binding_changed', { actionId: operationId });
  const binding = operationId ? { action_id: operationId, hook_dispatch: 'v1' } : {};
  const finish = result => ({
    ...result,
    ...(operationId ? { hookOperationId: operationId } : {}),
    ...(rollout.binding ? { observeOnly: false, ruleRolloutBinding: rollout.binding } : {}),
  });
  const create = async (fields, reviewId) => {
    let fieldsForDestination = observation;
    if (dest) {
      fieldsForDestination = { ...observation, mcp_destination: await recollectDestination(),
        mcp_preflight_id: dest.mcp_preflight_id, binding_sha256: dest.binding_sha256,
        ...(reviewId ? { mcp_review_action_id: reviewId } : {}) };
    }
    if (!fieldsForDestination) {
      const evidence = await destination;
      if (evidence !== undefined) fieldsForDestination = { mcp_destination: evidence };
    }
    const response = await api.request('POST', '/api/actions', {
      ...context, ...binding, ...fields, ...fieldsForDestination,
    }, { readActionConflict: true });
    // Send a changed sample so the server can retire the original reference.
    if (dest && !sameDestination(fieldsForDestination.mcp_destination, dest)) {
      return { ok: false, status: 409, body: { code: 'mcp_binding_changed' } };
    }
    return response;
  };
  function effectRejection(response, expectedId = operationId) {
    if (response.ok || response.status !== 409) return null;
    if (dest && response.body?.code === 'mcp_binding_changed') return finish(closed('mcp_binding_changed',
      { actionId: expectedId, rejectedStatus: 409 }));
    const conflict = actionConflict(response.body);
    if (!conflict || (expectedId && conflict.action_id !== expectedId)) return null;
    return finish(effectClosed(conflict));
  }
  if (context.hook_observation) {
    if (!operationId || !canObserve) return finish(closed('observation_posture_unconfirmed'));
    const observed = await create({ status: 'running' });
    const action = observed.body?.action;
    if (!observed.ok || action?.status !== 'running' || action.timestamp_end != null
        || action.action_envelope?.hook_observation?.revision !== context.hook_observation.revision
        || !matchesAction(observed.body, context, { actionId: operationId })) {
      return effectRejection(observed) || finish(closed('observation_registration_unconfirmed', { actionId: operationId, rejectedStatus: observed.status }));
    }
    return finish({ authorized: false, observeOnly: true, observeRecorded: true, actionId: operationId,
      decision: observed.body.decision?.decision, response: observed.body });
  }
  if (requestedDecision === 'block') {
    // Observation still persists the would-block result, but never calls it authority.
    const observeOnly = canObserve;
    let actionId = direct?.body.action_id === operationId ? operationId : null;
    if (!direct && (observeOnly || operationId)) {
      const recorded = await create(operationId
        ? { status: 'cancelled', timestamp_end: new Date().toISOString(), error_message: 'CLIENT_BLOCKED' }
        : { status: 'blocked' });
      const rejected = effectRejection(recorded);
      if (rejected) return rejected;
      if (recorded.ok && safeId(recorded.body?.action_id) && (!operationId || recorded.body.action_id === operationId)) actionId = recorded.body.action_id;
      if (!actionId && observeOnly && !recorded.ok && (!isTransientFailure(recorded) || config.guardFailureMode !== 'allow')) {
        return finish(closed('admission_unconfirmed', { rejectedStatus: recorded.status, actionId: operationId }));
      }
    }
    return finish({ ...closed('policy_block'), observeOnly, response: guard.body, actionId });
  }
  const status = REVIEW_DECISIONS.has(requestedDecision) ? 'pending_approval' : 'running';
  const registration = direct ?? await create({ status });
  const unconfirmed = () => finish(closed('admission_unconfirmed', { rejectedStatus: registration.status, actionId: operationId,
    registrationFailure: unconfirmedReason(registration),
    phase: 'action_registration', retrySameOperation: false, retryAfterSeconds: registration.retryAfterSeconds }));
  let created = registration;
  if (!registration.ok) {
    if (!operationId || !isTransientFailure(registration)) return effectRejection(registration) || unconfirmed();
    // Read once within the hook budget. Never reconstruct the registration
    // decision from Guard, a policy snapshot or the stored status.
    const started = now();
    const timeoutMs = Math.min(1000, Math.floor((config.registrationReadDeadlineMs ?? Infinity) - started));
    if (timeoutMs < 1) return unconfirmed();
    try {
      created = await api.request('GET', `/api/actions/${encodeURIComponent(operationId)}`, undefined, { timeoutMs, confirmRegistration: true });
    } catch { return unconfirmed(); }
    if (now() - started >= timeoutMs) return unconfirmed();
    if (created?.ok === false && created.status === 404 && (created.error === undefined || created.error === 'http_error')) {
      return finish(closed('action_not_registered', { actionId: operationId, phase: 'action_registration',
        rejectedStatus: 404, retrySameOperation: true }));
    }
    if (created?.ok !== true || !matchesRegistration(created.body, context, operationId, status, config)) return unconfirmed();
  }
  if (operationId && created.body?.action_id !== operationId) return finish(closed('hook_operation_binding_changed', { actionId: operationId }));
  // A stricter result, or the preserved preflight floor, can open a new
  // review. From then on require the exact registration context as well.
  const reviewBinding = dest && created.body?.action?.status === 'pending_approval'
    ? { ...rollout.binding, policy_context_fingerprint: created.body.decision?.policy_context_fingerprint } : rollout.binding;
  if (!rolloutAuthority(created.body, context, config, reviewBinding).valid) {
    return registration.ok ? closed('rule_rollout_binding_invalid') : unconfirmed();
  }
  if (dest && created.body.action?.approval_redeemed_at != null) return closed('approval_not_confirmed');
  const diagnostic = installCheck(created.body, context);
  if (diagnostic) return registration.ok ? finish(diagnostic) : unconfirmed();
  let result = finish(actionAdmission(created.body, requestedDecision, context));
  if (result.authorized) {
    if (dest) return release(result);
    if (await beforeRelease(result.response)) return { ...result, dispatch: direct?.body.hook_dispatch };
    return registration.ok ? finish(closed('action_evidence_changed', { actionId: result.actionId })) : unconfirmed();
  }
  if (!registration.ok && created.body.action.status === 'blocked' && created.body.decision?.decision === 'block') {
    return finish(closed('policy_block', { actionId: operationId }));
  }
  if (result.decision !== 'require_approval') return registration.ok ? result : unconfirmed();
  if (canObserve) return { ...result, observeOnly: true };

  const expected = { actionId: result.actionId, fingerprint: cavaFingerprint(created.body) };
  const waitMs = Math.max(0, Math.min(config.approvalWaitMs ?? 30000, 600000));
  const resume = config.beginApprovalWait?.(waitMs);
  let held;
  try {
    held = await pollApproval();
  } finally {
    resume?.();
  }
  if (held) return held;

  // GET observes a grant. Only this fresh POST may redeem it. Never retry a lost reply.
  const current = await create({ status: 'running' }, expected.actionId);
  if (!current.ok) return effectRejection(current, expected.actionId)
    || closed('admission_unconfirmed', { actionId: expected.actionId, rejectedStatus: current.status });
  if (!rolloutAuthority(current.body, context, config, reviewBinding).valid) return closed('rule_rollout_binding_invalid', { actionId: expected.actionId });
  result = finish(actionAdmission(current.body, dest ? 'require_approval' : 'allow', context, expected));
  if (result.authorized && dest) return release(result);
  if (result.authorized && !await beforeRelease(result.response)) return finish(closed('action_evidence_changed', { actionId: result.actionId }));
  return result;

  async function pollApproval() {
    const deadline = now() + waitMs;
    // A request that a person allowed in advance is already decided.
    for (let pause = created.body.approved_in_advance === true ? 0 : 3000; now() < deadline; pause = 3000) {
      await sleep(Math.min(pause, Math.max(0, deadline - now())));
      if (rollout.binding && approvalTime(rollout.binding.expires_at) <= Date.now()) return closed('rule_rollout_expired', { actionId: expected.actionId });
      const polled = await api.request('GET', `/api/actions/${encodeURIComponent(expected.actionId)}`, undefined, {
        timeoutMs: Math.max(1, Math.min(2500, deadline - now())),
      });
      if (!polled.ok) {
        if ([401, 403, 409].includes(polled.status)) return closed('approval_access_rejected', { actionId: expected.actionId, rejectedStatus: polled.status });
        continue;
      }
      const action = polled.body?.action || polled.body;
      if (!matchesAction(polled.body, context, expected)) return closed('approval_binding_mismatch', { actionId: expected.actionId });
      if (rollout.binding) {
        const snapshots = rolloutSnapshots(polled.body);
        if (!snapshots.length || snapshots.some(snapshot => canonicalJson(snapshot.rule_rollout_binding) !== canonicalJson(reviewBinding))) {
          return closed('rule_rollout_binding_invalid', { actionId: expected.actionId });
        }
      }
      if (action.status === 'pending_approval') continue;
      if (action.status !== 'running') return closed('approval_closed', { actionId: expected.actionId, review: polled.body?.approval });
      if (action.approval_redeemed_at != null || action.timestamp_end != null) return closed('execution_outcome_unknown', { actionId: expected.actionId });
      if (!(action.approved_by || action.approved_at) || polled.body.approval?.state === 'denied') {
        return closed('approval_not_confirmed', { actionId: expected.actionId });
      }
      return null;
    }
    return result;
  }
}
