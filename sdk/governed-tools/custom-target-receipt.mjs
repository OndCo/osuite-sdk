import { randomUUID, sign, verify } from 'node:crypto';
import { canonicalJson, safeId, sha256, toolInputDigest } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { CUSTOM_RECEIPT_SCHEMA, ownerReceiptKey, ownerReceiptPayload, readerKeyValidAt, receiptPin } from './owner-receipt.mjs';
import { checkedPlan, evaluateFacts, exactKeys, validActionTimes, validInput, validRequestId } from './custom-target-engine.mjs';

export function customMarker({ ref, spec }, scope) {
  const { tool, environment, visibilityMs, timeoutMs, reviewerId } = spec;
  return Object.freeze({ connector: 'custom_target', ref, tool, scope, environment, visibilityMs, timeoutMs, reviewerId });
}

export function targetTiming(action, visibilityMs) {
  const start = new Date(action.timestamp_start).getTime();
  const dispatchMs = action.approval_redeemed_at == null ? start : Math.max(start, new Date(action.approval_redeemed_at).getTime());
  const reportedEndMs = action.timestamp_end == null ? null : new Date(action.timestamp_end).getTime();
  return { dispatchMs, reportedEndMs, studioDeadlineMs: Math.max(dispatchMs, reportedEndMs ?? dispatchMs) + visibilityMs };
}

export function targetAction(marker, resource, orgId, actionId, operationId, args, context) {
  const { ref, tool, scope } = marker.target;
  const { dispatchMs, reportedEndMs, studioDeadlineMs, previous_proof_digest, observation_digest } = context;
  return Object.freeze({ orgId, ref, tool, scope, keyId: resource.key_id, bindingDigest: marker.binding_digest,
    operationId, actionId, inputDigest: marker.input_digest, args, dispatchMs, reportedEndMs, studioDeadlineMs,
    previous_proof_digest, observation_digest });
}

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const actionFields = ['orgId', 'ref', 'tool', 'scope', 'keyId', 'bindingDigest', 'operationId', 'actionId',
  'args', 'inputDigest', 'dispatchMs', 'reportedEndMs', 'studioDeadlineMs', 'previous_proof_digest', 'observation_digest'];

export function approvedPlan(plan, pins) {
  const copy = checkedPlan(plan);
  const approved = jsonSnapshot(pins);
  const { templateId, version, digest } = copy.ref;
  if (!exactKeys(approved, ['org_id', 'template_id', 'version', 'digest']) || !safeId(approved.org_id)
      || approved.template_id !== templateId || approved.version !== version || approved.digest !== digest) {
    reject('INVALID_TARGET_PIN');
  }
  return { ...copy, orgId: approved.org_id };
}

// This projection comes from an already authenticated approval. Never use a
// returned row, or even the receipt itself, as the source of these expectations.
export function checkAction(target, action) {
  if (!exactKeys(action, actionFields) || !validInput(action) || !validActionTimes(action)
      || action.orgId !== target.orgId || action.tool !== target.spec.tool
      || canonicalJson(action.ref) !== canonicalJson(target.ref)
      || typeof action.previous_proof_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(action.previous_proof_digest)
      || !digest(action.observation_digest) || !digest(action.scope) || !digest(action.keyId) || !digest(action.bindingDigest)
      || !safeId(action.operationId) || action.operationId.length > 128
      || action.actionId !== 'act_' + sha256(canonicalJson([action.scope, action.operationId]))
      || action.inputDigest !== toolInputDigest(target.spec.tool, action.args)) reject('INVALID_TARGET_ACTION');
}

export function readerKey(keys, resourceId, keyId) {
  const pin = receiptPin(keys, { resource_id: resourceId, key_id: keyId, receipt_schema: CUSTOM_RECEIPT_SCHEMA });
  if (!pin || pin.evidence_class !== 'keyed_readback'
      || keys.filter(k => k?.resource_id === resourceId && k.evidence_class === 'keyed_readback').length !== 1) {
    reject('INVALID_READER_KEY');
  }
  return ownerReceiptKey(pin.public_key).key;
}

function projection({ ref, spec, orgId }, action, decision, scan) {
  const { receipt_id, request_id, scan_start_ms, observed_ms, response_digest } = scan;
  if (!safeId(receipt_id) || !validRequestId(request_id) || !digest(response_digest)) reject('INVALID_TARGET_SCAN');
  return {
    schema_version: CUSTOM_RECEIPT_SCHEMA, evidence_class: 'keyed_readback', receipt_id, key_id: action.keyId,
    org_id: orgId, resource_id: spec.resourceId, template_id: ref.templateId, version: ref.version,
    template_digest: ref.digest, engine: ref.engine, tool_name: spec.tool,
    operation_id: action.operationId, action_id: action.actionId, input_digest: action.inputDigest,
    binding_digest: action.bindingDigest, action_digest: sha256(canonicalJson(action)),
    previous_proof_digest: action.previous_proof_digest, observation_digest: action.observation_digest,
    tenant: spec.tenant, environment: spec.environment, facts: decision.facts,
    lookup: 'direct', candidate_count: 1, complete: true, final: true,
    request_id, scan_start_ms, observed_ms, response_digest,
    outcome: decision.proposed, resource_reference: decision.proposed === 'committed' ? decision.id : null,
  };
}

export function signTargetReceipt(target, action, decision, scan, signer, token) {
  const claims = jsonSnapshot(projection(target, action, decision, { ...scan, receipt_id: randomUUID() }), 256 * 1024);
  const payload = ownerReceiptPayload(claims);
  // A target may reflect a bearer token even in a whitelisted object or request ID.
  if (payload.includes(token)) reject('INVALID_TARGET_SCAN');
  const signature = sign(null, payload, signer).toString('base64');
  return Object.freeze({ claims, signature });
}

// Keep the boolean API for live callers. Offline reports distinguish a bad
// signature from a signed observation that contradicts the declaration.
export function verifyTargetReceipt(options) {
  return targetReceiptIssue(options) === null;
}

export function targetReceiptIssue(options) {
  try {
    const { receipt, plan, action, pins, keys } = options;
    const target = approvedPlan(plan, pins);
    const original = jsonSnapshot(action);
    checkAction(target, original);
    const registry = jsonSnapshot(keys, 256 * 1024);
    const pin = receiptPin(registry, { resource_id: target.spec.resourceId, key_id: original.keyId, receipt_schema: CUSTOM_RECEIPT_SCHEMA });
    if (!pin) return 'INVALID_READER_KEY';
    const { valid_from, valid_until } = pin;
    const timed = valid_from !== undefined || valid_until !== undefined;
    const key = readerKey(timed ? [pin] : registry, target.spec.resourceId, original.keyId);
    const copy = jsonSnapshot(receipt, 257 * 1024);
    if (!exactKeys(copy, ['claims', 'signature'])) return 'INVALID_TARGET_SIGNATURE';
    const { claims, signature } = copy;
    if (typeof signature !== 'string' || signature.length !== 88) return 'INVALID_TARGET_SIGNATURE';
    const bytes = Buffer.from(signature, 'base64');
    if (bytes.length !== 64 || bytes.toString('base64') !== signature
        || !verify(null, ownerReceiptPayload(claims), key, bytes)) return 'INVALID_TARGET_SIGNATURE';

    const { scan_start_ms: scanStartMs, observed_ms: observedMs, facts } = claims;
    if (!readerKeyValidAt(pin, observedMs)) return 'READER_KEY_OUTSIDE_VALIDITY';
    const result = evaluateFacts(target.spec, { ...original, scanStartMs, observedMs }, facts);
    if (result.kind !== 'candidate') return 'INVALID_TARGET_FACTS';
    if (claims.outcome !== result.proposed) return 'TARGET_OUTCOME_MISMATCH';
    const expected = projection(target, original, { ...result, facts }, claims);
    return canonicalJson(expected) === canonicalJson(claims) ? null : 'TARGET_CLAIMS_MISMATCH';
  } catch (error) { return error?.code || 'INVALID_TARGET_RECEIPT'; }
}
