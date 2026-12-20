// Shared by the SDK and Studio. Only the target owner can attest a final result.
function profile(lookupKey, visibilityMs, committed, signer, reviewer) {
  return Object.freeze({ lookupKey: Object.freeze(lookupKey), visibilityMs,
    finalStates: Object.freeze({ committed, absent: 'not_written' }), signer, reviewer });
}

export const targetConnectors = Object.freeze({
  vendor_master: profile(['supplier', 'changeRequest'], 30000, 'applied', 'Supplier master service', 'Finance reviewer'),
  release: profile(['service', 'environment', 'version'], 120000, 'deployed', 'Deployment controller', 'Release manager'),
});

export const pendingStates = Object.freeze(['pending', 'waiting_visibility', 'verify_timeout', 'unconfirmed', 'conflict']);
export const validWindow = value => Number.isSafeInteger(value) && value > 0 && value <= 86400000;

export function queueItem({ connector, visibilityMs, reviewerId }, since, state, now = Date.now()) {
  const ageMs = Math.max(0, now - since);
  const manual = state === 'conflict' || (state !== 'reviewed' && ageMs >= visibilityMs);
  return { connector, since, ageMs, state, manual, mustAct: manual ? reviewerId : 'SDK verifier' };
}

// The v1 operation journal has a bounded metadata slot and append-only evidence.
// Preserve the original dispatch time across reads, reports and process restarts.
export function targetCode({ connector, visibilityMs, reviewerId }, since, state, document) {
  // A native return alone cannot close a document claim.
  return [document ? 'claim' : 'target', connector, visibilityMs, since, state, reviewerId].join('.');
}

export function targetItem(record) {
  if (!['dispatching', 'uncertain', 'completed'].includes(record?.state)) return null;
  const [prefix, connector, window, since, state, ...reviewer] = record?.errorCode?.split('.') || [];
  if (prefix !== 'claim' && (prefix !== 'target' || record.state === 'completed')) return null;
  if (!Object.hasOwn(targetConnectors, connector) || !validWindow(Number(window))
      || !Number.isSafeInteger(Number(since)) || ![...pendingStates, 'reviewed'].includes(state)) return null;
  const target = { connector, visibilityMs: Number(window), reviewerId: reviewer.join('.') };
  const item = queueItem(target, Number(since), state);
  // A live callback may still be executing. Only surface a stalled dispatch.
  if (record.state === 'dispatching' && state === 'pending' && item.ageMs < target.visibilityMs) return null;
  return { ...item,
    actionId: record.actionId, operationId: record.operationId };
}

export function targetLookupKey(connector, args) {
  const key = {};
  for (const field of targetConnectors[connector].lookupKey) {
    const value = args?.[field];
    if (typeof value !== 'string' || !value.trim() || value.length > 128) return null;
    key[field] = value;
  }
  return Object.freeze(key);
}

export function reviewMatches(review, claims) {
  return !review || (review.outcome === claims?.outcome && review.reference === claims?.resource_reference);
}

// A read must describe the entire result set for this exact action. A receipt
// by itself is insufficient if the lookup returned several matching rows.
export function inspectTarget(response, request, target, since) {
  const pending = { state: 'unconfirmed' };
  const rows = response?.records;
  if (!Array.isArray(rows)) return pending;
  if (rows.length > 1) return { state: 'conflict' };
  if (response.complete !== true) return pending;
  const { finalStates } = targetConnectors[target.connector];
  const claims = response.receipt?.claims;
  if (!rows.length) {
    const visibleAt = since + target.visibilityMs;
    if (Date.now() < visibleAt) return { state: 'waiting_visibility' };
    if (response.state !== finalStates.absent || claims?.outcome !== 'absent'
        || !(Date.parse(claims.observed_at) >= visibleAt)) return pending;
  } else {
    const [row] = rows;
    if (row?.action_id !== request.action_id || row.input_digest !== request.input_digest
        || !Object.entries(request.lookupKey).every(([key, value]) => row[key] === value)
        || row.state !== finalStates.committed || claims?.outcome !== 'committed'
        || row.reference !== claims.resource_reference) return pending;
  }
  return { receipt: response.receipt };
}
