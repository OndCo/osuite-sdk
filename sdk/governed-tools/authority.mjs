import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, createApiClient, GUARD_REPLAY_CONFLICT, isTransientFailure, sha256 } from '../runtime/protocol.mjs';
import { signNativeRuntimeCall } from './native-evidence.mjs';
import { MAX_GUARD_WEBHOOK_TIMEOUT_MS } from '../runtime/common.mjs';
import { rejectionFenceUnchanged, resolveRemotePosture } from '../runtime/posture.mjs';
import { createStateStore } from '../runtime/state.mjs';
import { admitAction, actionAdmission, cavaFingerprint } from '../runtime/admission.mjs';
import { matchesStoredAction, reject } from './contract.mjs';
import { nativeAmountIssue } from './amount.mjs';
import { isPrincipalDelegationCode } from './principal-delegation.mjs';

const receiptWindow = Object.freeze({ headersTimeoutMs: 2500, timeoutMs: 5000 });
export const MAX_REDEMPTION_MS = receiptWindow.timeoutMs + MAX_GUARD_WEBHOOK_TIMEOUT_MS;
const guardTimeoutMs = MAX_GUARD_WEBHOOK_TIMEOUT_MS + 5000;

function registrationWindow(guard) {
  let budget = guard.webhook_timeout_ms;
  if (!Number.isFinite(budget) || budget <= 0 || budget > MAX_GUARD_WEBHOOK_TIMEOUT_MS) {
    // Older Studio versions report callback decisions without a budget.
    if (!guard.policy_snapshot?.webhook_decisions?.length) return receiptWindow;
    budget = MAX_GUARD_WEBHOOK_TIMEOUT_MS;
  }
  return {
    headersTimeoutMs: receiptWindow.headersTimeoutMs + budget,
    timeoutMs: receiptWindow.timeoutMs + budget,
  };
}

function failureDetails(phase, response, mayHaveRegistered = false) {
  return {
    phase, httpStatus: response?.status || null, cause: response?.error || 'authority_evidence_unconfirmed',
    retryAfterSeconds: response?.retryAfterSeconds ?? null,
    retrySameOperation: !mayHaveRegistered && (isTransientFailure(response) || response?.status === 429),
  };
}

export function createStudioAuthority(config, journalPath) {
  const responseLimits = { maxResponseBytes: 1048576 };
  const baseApi = createApiClient(config, responseLimits);
  const store = createStateStore({ ...config, stateDir: path.join(path.dirname(journalPath), 'posture') });
  let currentRead;

  async function readCurrent() {
    let remote, lastResponse;
    const deadline = performance.now() + 2000;
    for (let attempt = 0; attempt < 6; attempt++) {
      let readStatus = null;
      remote = await resolveRemotePosture(config, { store, api: { async request(method, endpoint, ...args) {
        const response = await baseApi.request(method, endpoint, ...args);
        lastResponse = response;
        if (method === 'GET') readStatus = response.status;
        return response;
      } } });
      if (remote.source === 'remote' || readStatus !== 200 || attempt === 5 || performance.now() >= deadline) break;
      // A concurrent cache writer can supersede a valid response or hold its
      // short lock. Reread current configuration, never replay an action POST.
      await delay(10 * (attempt + 1));
    }
    const pinned = config.ruleRollout, actual = remote.ruleRollout;
    const preservesConfiguredFloor = !pinned?.enabled || (actual?.enabled === true
      && canonicalJson(actual.scope) === canonicalJson(pinned.scope)
      && actual.credential_id === pinned.credential_id
      && actual.connection_generation >= pinned.connection_generation && actual.version >= pinned.version
      && (actual.version !== pinned.version || canonicalJson(actual) === canonicalJson(pinned)));
    if (!remote.available || remote.blocked || remote.source !== 'remote'
        || !preservesConfiguredFloor
        || !['enforce', 'strict'].includes(remote.posture.mode)
        || remote.posture.require_assumption_capture !== false
        || remote.posture.require_signature !== true || remote.posture.on_guard_unavailable !== 'block') {
      reject('CURRENT_AUTHORITY_UNAVAILABLE', null, failureDetails('posture', lastResponse));
    }
    const effective = { ...config, mode: remote.posture.mode,
      modeEvidence: { mode_source: remote.mode_source, local_mode: remote.local_mode,
        remote_mode: remote.remote_mode, effective_mode: remote.posture.mode }, guardFailureMode: 'block', signatureMode: 'required',
      approvalWaitMs: 0, ruleRollout: remote.ruleRollout };
    return { api: createApiClient(effective, responseLimits), effective, fence: remote.rejectionFence };
  }

  async function current(aborted) {
    if (aborted()) reject('ABORTED');
    // A single live read can serve overlapping invocations of this scope.
    // The next invocation after it settles must start another remote read.
    currentRead ??= readCurrent().finally(() => { currentRead = null; });
    const value = await currentRead;
    if (aborted()) reject('ABORTED');
    if (!rejectionFenceUnchanged(config, store, value.fence)) reject('CURRENT_AUTHORITY_UNAVAILABLE', null, failureDetails('posture'));
    return value;
  }

  async function read(record, signal) {
    const response = await baseApi.request('GET', `/api/actions/${encodeURIComponent(record.actionId)}`, undefined, { ...receiptWindow, signal });
    if (!response.ok) return { available: false, status: response.status };
    if (!matchesStoredAction(response.body, record, config)) return { available: false, status: response.status, mismatch: true };
    return { available: true, body: response.body, action: response.body.action || response.body };
  }

  const startSession = (api, effective, record, options) => api.request('POST', '/api/runtime-sessions', {
    runtime_session_id: record.sessionId, agent_id: config.agentId, runtime_adapter_id: config.runtimeId,
    runtime_family: 'sdk_tool_runtime', adapter_mode: 'sdk_wrapper', client_name: 'osuite/governed-tools',
    governance_posture: effective.mode, metadata: effective.modeEvidence, signature_mode: 'required', status: 'active',
  }, options);

  // Studio keeps a closed action for a call that the SDK stopped by itself. This
  // releases nothing, and the call stays stopped if Studio can't be reached.
  async function noteRefused({ context, marker, record, signal: caller }) {
    const timeout = AbortSignal.timeout(receiptWindow.timeoutMs), signal = caller ? AbortSignal.any([timeout, caller]) : timeout;
    const { api, effective } = await current(() => signal.aborted);
    const options = { ...receiptWindow, signal };
    const session = await startSession(api, effective, record, options);
    if (!session.ok) return;
    await api.request('POST', '/api/guard', { ...context, native_guard_replay: 'v1',
      native_runtime_evidence: signNativeRuntimeCall(effective, { ...record, operationDigest: sha256(record.operationId),
        document: marker.document, revocationEntry: marker.revocation_entry }) }, options);
  }

  async function admit(invocation, journal, owner, { aborted, signal, requireActionReadback }) {
    const record = { ...journal.get(invocation.record.scope, invocation.record.operationId),
      nativeAmount: invocation.context.native_amount,
      nativeResource: invocation.context.native_resource,
      document: invocation.marker.document,
      revocationEntry: invocation.marker.revocation_entry,
      target: invocation.marker.target,
      principalTarget: invocation.marker.principal_delegation,
      delegationDigest: invocation.context.business_authority_assertion && sha256(canonicalJson(invocation.context.business_authority_assertion.claims)),
      ...(invocation.recovery ? { recovery: invocation.recovery } : {}) };
    if (!record.recovery && !['prepared', 'held'].includes(record.state)) reject('OPERATION_BUSY');
    const phase = record.state === 'held' ? 'redeeming' : 'requesting';
    const { api, effective } = await current(aborted);
    if (aborted()) reject('ABORTED');
    const runtimeEvidence = signNativeRuntimeCall(effective, { ...record, operationDigest: sha256(record.operationId) });
    const session = await startSession(api, effective, record);
    const actualSession = session.body?.session || session.body?.runtime_session;
    if (!session.ok || actualSession?.runtime_session_id !== record.sessionId
        || actualSession?.org_id !== config.orgId || actualSession?.agent_id !== config.agentId
        || actualSession?.runtime_adapter_id !== config.runtimeId) reject('CURRENT_AUTHORITY_UNAVAILABLE', null, failureDetails('runtime_session', session));
    let claimed = false, dispatchDeadline = null;
    let actionWindow = receiptWindow;
    const claim = () => {
      if (claimed) reject('OUTCOME_UNKNOWN');
      if (aborted()) reject('ABORTED');
      if (!journal.claim(record.scope, record.operationId, [record.state], phase, owner)) reject('OPERATION_BUSY');
      claimed = true;
    };
    const settle = (state, patch = {}) => journal.settle(record.scope, record.operationId, owner, phase, state, patch);
    try {
      const result = await admitAction(invocation.context, {
        config: effective,
        api: { async request(method, endpoint, body, options) {
          if (aborted()) reject('ABORTED');
          const registering = method === 'POST' && endpoint === '/api/actions';
          const guardRequest = endpoint === '/api/guard';
          if (registering) {
            claim();
            dispatchDeadline = performance.now() + actionWindow.timeoutMs;
          }
          if (guardRequest || registering) body = { ...body, native_runtime_evidence: runtimeEvidence,
            ...(invocation.revocationVersion ? { revocation_version: invocation.revocationVersion } : {}) };
          if (guardRequest && phase === 'requesting' && !record.principalTarget) body.native_guard_replay = 'v1';
          const window = registering ? actionWindow : guardRequest ? { timeoutMs: guardTimeoutMs, signal } : options;
          const response = await api.request(method, endpoint, body, {
            ...window, readForbiddenBody: registering || guardRequest,
            readActionConflict: registering && phase === 'redeeming',
          });
          if (guardRequest) {
            if (aborted()) reject('ABORTED');
            if (response.status === 409 && response.body?.code === GUARD_REPLAY_CONFLICT) {
              reject('CONFLICT', null, { ...failureDetails('guard', response), cause: GUARD_REPLAY_CONFLICT, field: 'recordedRequest' });
            }
            const issue = nativeAmountIssue(response.body?.code) || nativeAmountIssue(invocation.context.native_amount_issue);
            if (issue && (!response.ok || invocation.context.native_amount_issue)) {
              reject(issue.code, null, { ...failureDetails('guard', response), cause: issue.code,
                ...(issue.code === 'NATIVE_AMOUNT_LEDGER_UNAVAILABLE' ? { retrySameOperation: true } : {}) });
            }
            if (!response.ok) {
              if (response.status === 403 && isPrincipalDelegationCode(response.body?.code)) {
                reject(response.body.code, null, { ...failureDetails('guard', response), cause: response.body.code });
              }
              reject(response.status === 403 && invocation.context.business_authority_assertion ? 'DELEGATION_REJECTED' : 'CURRENT_AUTHORITY_UNAVAILABLE',
                null, failureDetails('guard', response));
            }
            if (record.principalTarget && response.body?.principal_delegation_digest !== record.principalTarget.chain_digest) {
              reject('PRINCIPAL_DELEGATION_MISSING', null, failureDetails('guard', response));
            }
            if (invocation.revocationVersion && response.body?.revocation_version !== invocation.revocationVersion) {
              reject('CURRENT_AUTHORITY_UNAVAILABLE', null, failureDetails('guard', response));
            }
            actionWindow = registrationWindow(response.body);
          }
          if (registering) {
            // Studio blocks this redemption before it spends the original grant.
            if (phase === 'redeeming' && response.status === 409 && response.actionBlocked
                && response.body.action_id === record.actionId && response.body.previous_action_id !== record.actionId) {
              const { code, previous_action_id } = response.body;
              if (settle('held', { errorCode: code })) {
                claimed = false;
                reject(code, null, { ...failureDetails('action_registration', response), cause: code, previous_action_id });
              }
            }
            if (record.document && response.status === 403 && response.body?.code === 'DOCUMENT_CLAIMED') {
              // An earlier request of this operation can arrive late and make the claim itself.
              const own = phase === 'redeeming' && !record.recovery
                && (await read(record, signal)).action?.approval_redeemed_at !== null;
              if (!own && settle('denied')) reject('DOCUMENT_CLAIMED');
            }
            if (response.status === 403 && isPrincipalDelegationCode(response.body?.code)) {
              if (settle('denied')) reject(response.body.code, null, { ...failureDetails('action_registration', response), cause: response.body.code });
            }
            // Studio also closes an expired grant as blocked. Its review says so, the answer to this request does not.
            const lapsed = phase === 'redeeming' && !record.recovery && response.body?.decision?.approval_unused === true;
            if (!lapsed && response.status === 403 && response.body?.decision?.decision === 'block'
                && response.body.action?.status === 'blocked' && matchesStoredAction(response.body, record, config)) {
              const code = nativeAmountIssue(response.body.decision.code)?.code || 'POLICY_DENIED';
              if (settle('denied')) reject(code, null, { ...failureDetails('action_registration', response),
                cause: code, reason: response.body.decision.reason });
            }
            if (!response.ok || !matchesStoredAction(response.body, record, config)
                || !cavaFingerprint(response.body)) {
              settle(phase === 'redeeming' ? 'uncertain_redemption' : 'uncertain_request');
              reject('OUTCOME_UNKNOWN', null, { ...failureDetails('action_registration', response, true),
                ...(lapsed ? { reason: response.body.decision.reason } : {}) });
            }
          }
          return response;
        } },
        beforeRelease: async payload => {
          if (aborted() || !matchesStoredAction(payload, record, config)) return false;
          if (record.document && payload.document_dispatch !== record.actionId) return false;
          // A held operation must redeem its original one-use grant, even when
          // a current guard decision has become less restrictive meanwhile.
          return phase !== 'redeeming' || (Boolean(record.fingerprint) && actionAdmission(payload, 'require_approval', invocation.context,
            { actionId: record.actionId, fingerprint: record.fingerprint }).authorized);
        },
      });
      if (result.authorized) {
        let confirmedActionId;
        if (requireActionReadback) {
          const observed = await read(record, signal);
          if (aborted()) reject('ABORTED');
          if (!observed.available || observed.action.status !== 'running' || observed.action.timestamp_end != null
              || ['denied', 'expired', 'cancelled'].includes(observed.body.approval?.state)
              || cavaFingerprint(observed.body) !== cavaFingerprint(result.response)) {
            reject('OUTCOME_UNKNOWN', null, failureDetails('action_readback', observed, true));
          }
          confirmedActionId = observed.action.action_id;
        }
        if (record.document && record.revocationEntry) {
          // The claim may already be durable when revocation lands in transit.
          // Check the same signed chain again without redeeming or claiming twice.
          const check = await api.request('POST', '/api/guard', { ...invocation.context,
            document_delegation_check: true, native_runtime_evidence: runtimeEvidence,
            revocation_version: invocation.revocationVersion }, { ...receiptWindow, signal, readForbiddenBody: true });
          if (check.status === 403 && isPrincipalDelegationCode(check.body?.code)) {
            reject(check.body.code, null, failureDetails('document_delegation', check, true));
          }
          if (!check.ok || check.body?.document_delegation_checked !== record.actionId
              || check.body.principal_delegation_digest !== record.principalTarget.chain_digest
              || check.body.revocation_version !== invocation.revocationVersion) {
            reject('CURRENT_AUTHORITY_UNAVAILABLE', null, failureDetails('document_delegation', check, true));
          }
        }
        return { phase, dispatchDeadline, confirmedActionId, response: result.response,
          ruleExpiresAt: result.ruleRolloutBinding?.expires_at ?? null };
      }
      if (result.reason === 'policy_block') {
        const issue = nativeAmountIssue(result.response?.code);
        if (issue?.code === 'NATIVE_AMOUNT_LEDGER_UNAVAILABLE') reject(issue.code, null, { phase: 'guard', retrySameOperation: true });
        if (!claimed) claim();
        if (!settle('denied')) reject('OPERATION_BUSY');
        reject(issue?.code || 'POLICY_DENIED', null, { phase: 'guard', reason: result.response?.reason });
      }
      if (result.decision === 'require_approval' && result.response?.action?.status === 'pending_approval') {
        if (!settle('held', { fingerprint: cavaFingerprint(result.response), errorCode: null })) reject('OUTCOME_UNKNOWN');
        return null;
      }
      if (claimed) settle(phase === 'redeeming' ? 'uncertain_redemption' : 'uncertain_request');
      reject(claimed ? 'OUTCOME_UNKNOWN' : 'CURRENT_AUTHORITY_UNAVAILABLE');
    } catch (error) {
      if (claimed) settle(phase === 'redeeming' ? 'uncertain_redemption' : 'uncertain_request');
      if (!claimed && error?.name === 'OperationJournalError' && error.code === 'JOURNAL_BUSY') reject('JOURNAL_BUSY');
      throw error;
    }
  }

  async function report(record, state, resultDigest, order = null) {
    const response = await baseApi.request('PATCH', `/api/actions/${encodeURIComponent(record.actionId)}`, {
      status: state === 'completed' ? 'completed' : 'failed',
      timestamp_end: new Date().toISOString(),
      output_summary: JSON.stringify({ schema_version: 'osuite.native_tool_observation.v1',
        observation: state === 'completed' ? 'native_return' : 'outcome_unknown',
        result_digest: resultDigest, result_retained: false, independent_resource_verification: false,
        ...(order ? { order_check: order } : {}),
        ...(record.recovery ? { recovery: record.recovery, recovery_evidence_digest: record.errorCode?.slice('recovery_'.length) ?? null } : {}) }),
      ...(state === 'uncertain' ? { error_message: 'Native call outcome is uncertain; no automatic resend.' } : {}),
    }, receiptWindow);
    return response.ok && matchesStoredAction(response.body, record, config)
      && response.body.action?.status === (state === 'completed' ? 'completed' : 'failed')
      && typeof response.body.action?.timestamp_end === 'string';
  }

  async function closeOwnerOutcome(record, receipt) {
    const response = await baseApi.request('POST', `/api/actions/${encodeURIComponent(record.actionId)}/resource-confirmation`,
      { agent_id: config.agentId, native_owner_receipt: receipt }, record.target?.ref
        ? { ...receiptWindow, readForbiddenBody: true } : receiptWindow);
    if (record.target?.ref && response.status === 403 && response.body?.code === 'CUSTOM_TARGET_REVOKED') {
      return { code: response.body.code };
    }
    return response.ok && response.body.action_id === record.actionId ? response.body : null;
  }

  async function checkReview({ context, record, marker, revocationVersion }, { aborted, signal }) {
    const { api, effective } = await current(aborted);
    const evidence = signNativeRuntimeCall(effective, { ...record, operationDigest: sha256(record.operationId),
      document: marker.document, revocationEntry: marker.revocation_entry, principalTarget: marker.principal_delegation });
    const response = await api.request('POST', '/api/guard', {
      ...context, review_action_id: record.actionId, native_runtime_evidence: evidence,
      ...(revocationVersion ? { revocation_version: revocationVersion } : {}),
    }, { timeoutMs: guardTimeoutMs, signal });
    if (aborted()) reject('ABORTED');
    return response.ok && response.body?.decision === 'block' && response.body.code === 'BINDING_MISMATCH'
      && response.body.review_action_id === record.actionId;
  }

  async function reportVerification(actionId, state) {
    const response = await baseApi.request('POST', `/api/actions/${encodeURIComponent(actionId)}/resource-confirmation`,
      { agent_id: config.agentId, action_id: actionId, target_verification: state }, receiptWindow);
    return response.ok;
  }

  async function documentRequest(payload, signal) {
    const response = await baseApi.request('POST', '/api/document-claims', payload, { ...receiptWindow, signal });
    if (response.status === 403) reject(payload.intent === 'register' ? 'DOCUMENT_OWNER_REQUIRED' : 'DOCUMENT_ACCESS_DENIED');
    if (response.status === 404) reject('DOCUMENT_NOT_REGISTERED');
    if (response.status === 409) reject('DOCUMENT_CONFLICT');
    if (!response.ok) reject('DOCUMENT_UNAVAILABLE');
    return response.body;
  }

  return { admit, read, report, noteRefused, closeOwnerOutcome, reportVerification, documentRequest, checkReview };
}
