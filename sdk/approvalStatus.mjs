import { sha256 } from './runtime/protocol.mjs';

// Shared with the executor. A terminal review stops admission. Evidence of
// what happened at the resource is a separate question.
export function terminalReview(action, approval) {
  if (action === 'expired' || approval === 'expired') return 'expired';
  if (action === 'cancelled' || approval === 'cancelled') return 'cancelled';
  if (action === 'blocked' || action === 'denied' || approval === 'denied') return 'denied';
  return null;
}

export function checkActionId(actionId) {
  if (typeof actionId !== 'string' || !actionId || actionId === '.' || actionId === '..') throw new TypeError('Supply an action ID.');
}

function summaryObject(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

export function expiryMessage(action, review, released) {
  const neutral = 'The review expired.';
  if (released || action.approval_redeemed_at != null || action.released || ['completed', 'failed'].includes(action.status)
      || review?.state === 'denied' || action.approval_decision === 'deny') return neutral;
  if (action.approval_decision === 'allow' || (review?.state === 'approved' && action.approval_decision == null)) {
    return 'The approval expired before the call ran.';
  }
  // A partial vote is neither a grant nor evidence that nobody decided.
  const votes = summaryObject(action.approval_votes);
  if (action.approval_decision != null || action.approved_at || action.approved_by || review?.decided_at || review?.decided_by
      || review?.approvals_granted || review?.approvers?.length || review?.received || review?.programmatic_votes
      || action.approval_receipts?.length || action.proof_bundle?.approval_receipts?.length
      || (action.approval_votes != null && (!Array.isArray(votes) || votes.length))) return neutral;
  return action.approval_decision === null || Array.isArray(votes) || review?.approvals_granted === 0
    || (review?.received === 0 && review.programmatic_votes === 0)
    ? 'The request expired before anyone decided.' : neutral;
}

function describeResult(result, action, review) {
  const { uncertainty, execution, approval, business } = result;
  if (uncertainty.includes('OPERATION_ID_MISMATCH')) return 'The operation identifiers disagree. Reconcile the original action.';
  if (uncertainty.includes('OUTCOME_UNKNOWN')) return 'The execution outcome is unknown. Check the resource before taking further action.';
  if (uncertainty.includes('APPROVAL_OPEN')) return 'Approval is still open. Wait for the existing review.';
  if (business.decision === 'deny') return 'The action was denied before release.';
  if (approval.state === 'expired') return expiryMessage(action, review, execution.released);
  if (approval.state === 'cancelled') return 'The review was cancelled.';
  if (execution.state === 'failed') return 'Execution failed. No reviewer denial was confirmed.';
  if (approval.state === 'approved' && !execution.released) return 'Approved. Release has not been confirmed.';
  return `Execution is ${execution.state.replaceAll('_', ' ')}.`;
}

function checkIdentity({ actionId, operationId, status, action: payload, server }, action, review) {
  const expected = operationId ?? status?.operationId;
  const ids = [server?.operation_id, payload?.operation_id, action.operation_id, review.operation_id,
    server?.approval?.operation_id].filter(id => id != null);
  const digests = [action.input_summary, action.action_envelope?.input_summary]
    .map(value => summaryObject(value)?.osuite_native_call?.operation_digest).filter(digest => digest != null);
  const actions = [actionId, status?.actionId, server?.action_id, payload?.action_id, action.action_id,
    action.action_envelope?.action_id, review.action_id];
  const operation = ids[0] ?? expected;
  if ((server && server.action_id !== actionId) || new Set(actions.filter(id => id != null)).size > 1 || status?.remote?.bindingMismatch
      || new Set([...ids, status?.operationId, operationId].filter(id => id != null)).size > 1
      || new Set(digests).size > 1 || (operation != null && (typeof operation !== 'string'
        || digests.some(digest => digest !== sha256(operation))))) return 'OPERATION_ID_MISMATCH';
  if (expected != null && !digests.length && !ids.length && !status?.remote?.available) return 'OUTCOME_UNKNOWN';
  return null;
}

function localReview(action, review, lifecycle) {
  if (lifecycle === 'expired') return 'expired';
  if (review.state) return review.state;
  if (action.approval_decision === 'deny') return 'denied';
  if (action.approval_decision === 'allow') return 'approved';
  if (lifecycle === 'pending_approval' || lifecycle === 'held') return 'pending';
  if (['cancelled', 'denied'].includes(lifecycle)) return lifecycle;
  return 'not_required';
}

// Read only the lifecycle, review and commitment fields. Never return the
// original arguments, private output, or free-form error text.
export function approvalExplanation(input) {
  const { actionId, operationId, status, action: payload, approval, server } = input;
  const action = payload?.action ?? payload ?? {};
  const review = approval ?? payload?.approval ?? action.approval ?? {};
  const observed = server?.execution ?? {};
  const remote = server?.approval ?? {};
  const output = summaryObject(action.output_summary);
  const observation = output?.observation ?? output ?? action.output_summary;
  const uncertainty = new Set();
  for (const list of [server?.uncertainty, payload?.uncertainty, action.uncertainty]) {
    if (Array.isArray(list)) for (const code of list) uncertainty.add(code);
  }
  const identityIssue = checkIdentity(input, action, review);
  if (identityIssue) uncertainty.add(identityIssue);

  const lifecycle = action.status ?? status?.remote?.status ?? status?.state;
  const approvalState = remote.state ?? localReview(action, review, lifecycle);
  const terminal = terminalReview(lifecycle, approvalState);
  const open = [approvalState, review.state, payload?.approval?.state, action.approval?.state]
    .some(state => state === 'pending' || state === 'open') || lifecycle === 'pending_approval';
  if (open) uncertainty.add('APPROVAL_OPEN');
  const state = observed.state ?? (['running', 'completed', 'failed'].includes(lifecycle) ? lifecycle
    : terminal || open ? 'not_started' : 'unknown');
  const released = observed.released === true || action.released === true || action.approval_redeemed_at != null
    || state === 'completed' || action.status === 'completed' || ['dispatching', 'uncertain', 'completed'].includes(status?.state)
    || ['native_return', 'outcome_unknown'].includes(observation);
  const denied = server ? server.business?.decision === 'deny' : terminal === 'denied';
  if (observed.outcome_known === false || state === 'unknown' || action.outcome_known === false
      || action.outcome_unknown === true || [action.outcome, action.observation, observation].includes('outcome_unknown')
      || ['uncertain', 'uncertain_request', 'uncertain_redemption'].includes(status?.state)
      || (denied && (released || action.verified === false || state === 'running' || action.approval_decision === 'allow'))) {
    uncertainty.add('OUTCOME_UNKNOWN');
  }
  const unknown = uncertainty.has('OUTCOME_UNKNOWN') || uncertainty.has('OPERATION_ID_MISMATCH');
  const pending = uncertainty.has('APPROVAL_OPEN');
  const localDecision = denied ? 'deny' : approvalState === 'approved' ? 'allow' : null;
  let business = server ? server.business?.decision ?? null : localDecision;
  if (denied && uncertainty.size) business = null;
  if (pending) business = 'require_approval';
  if (unknown) business = null;
  const result = {
    source: server ? 'server' : 'local', action_id: actionId,
    operation_id: server?.operation_id ?? action.operation_id ?? payload?.operation_id ?? operationId ?? status?.operationId ?? null,
    execution: { state, released, outcome_known: !unknown },
    approval: {
      state: pending ? 'pending' : approvalState,
      required: remote.required ?? review.required ?? null, received: remote.received ?? review.received ?? null,
      programmatic_votes: remote.programmatic_votes ?? review.programmatic_votes ?? null,
      missing: remote.missing ?? review.missing ?? { count: null, reason: null },
      expires_at: remote.expires_at ?? review.expires_at ?? action.approval_expires_at ?? null,
      review_url: remote.review_url ?? review.review_url ?? status?.reviewUrl ?? null,
    },
    business: { decision: business, reason_code: uncertainty.size && denied ? null : server?.business?.reason_code ?? null },
    basis: server?.basis ?? (review.state || action.approval_decision ? [{ kind: 'approval', ref: review.id ?? actionId }] : []),
    uncertainty: [...uncertainty],
  };
  result.summary = uncertainty.size || !server?.summary || approvalState === 'expired'
    ? describeResult(result, action, server?.approval ?? review) : server.summary;
  return result;
}

export async function explainOperation({ client, status, action, approval, operationId,
  actionId = status?.actionId ?? action?.action_id ?? action?.action?.action_id } = {}) {
  checkActionId(actionId);
  let server;
  if (client) {
    try {
      server = await client.getApprovalStatus(actionId);
    } catch (error) {
      if (error.status !== 404) throw error;
      // A cached action must never mask a missing or inaccessible action.
      action = await client.getAction(actionId);
      if ((action?.action ?? action)?.action_id !== actionId) throw error;
    }
    // Native tools persist a digest instead of the caller's operation ID.
    if (server && server.operation_id == null && (operationId ?? status?.operationId) && !action) {
      action = await client.getAction(actionId);
    }
  }
  return approvalExplanation({ actionId, operationId, status, action, approval, server });
}
