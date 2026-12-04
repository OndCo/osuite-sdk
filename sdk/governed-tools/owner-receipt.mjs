import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson, isObject, safeId, sha256 } from '../runtime/protocol.mjs';

export const OWNER_RECEIPT_SCHEMA = 'osuite.native_owner_receipt.v1';
export const OWNER_CLOSURE_RECEIPT_SCHEMA = 'osuite.native_owner_receipt.v2';
const closureSchema = 'osuite.native_owner_closure.v1';
const digest = /^[a-f0-9]{64}$/;
const proofDigest = /^sha256:[a-f0-9]{64}$/;
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const resourceReference = /^[A-Za-z0-9_:/.-]{1,240}$/;
const scopeIds = ['org_id', 'action_id', 'resource_id'];
const scopeDigests = ['input_digest', 'key_id'];
const receiptFields = [...scopeIds, ...scopeDigests, 'schema_version', 'complete', 'final', 'outcome', 'receipt_id', 'observed_at'];
const closureFields = ['resource_reference', 'previous_proof_digest', 'observation_digest'];

function exactFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function bytes(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size / 3) * 4) return null;
  const buffer = Buffer.from(value, 'base64');
  return buffer.length === size && buffer.toString('base64') === value ? buffer : null;
}

export function ownerReceiptKey(value) {
  const spki = bytes(value, 44);
  if (!spki) return null;
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? { key, id: sha256(spki) } : null;
  } catch { return null; }
}

export function ownerReceiptPayload(claims) {
  return Buffer.from(`${claims.schema_version}\n${canonicalJson(claims)}`);
}

export function verifyOwnerReceipt(receipt, expected, publicKey, { startedAt, now = Date.now() } = {}) {
  const { claims, signature } = receipt || {};
  const schema = expected.schema_version ?? OWNER_RECEIPT_SCHEMA;
  const closure = schema === OWNER_CLOSURE_RECEIPT_SCHEMA;
  if ((!closure && schema !== OWNER_RECEIPT_SCHEMA) || !exactFields(receipt, ['claims', 'signature'])
      || !exactFields(claims, closure ? [...receiptFields, ...closureFields] : receiptFields)
      || claims.schema_version !== schema || claims.complete !== true || claims.final !== true
      || !['committed', 'absent'].includes(claims.outcome) || !safeId(claims.receipt_id)
      || !scopeIds.every(key => safeId(claims[key]) && claims[key] === expected[key])
      || !scopeDigests.every(key => matches(claims[key], digest) && claims[key] === expected[key])
      || !matches(claims.observed_at, timestamp)) return false;
  if (closure && (!matches(claims.previous_proof_digest, proofDigest) || claims.previous_proof_digest !== expected.previous_proof_digest
      || !matches(claims.observation_digest, digest) || claims.observation_digest !== expected.observation_digest
      || (claims.outcome === 'absent' ? claims.resource_reference !== null : !matches(claims.resource_reference, resourceReference)))) return false;
  const date = Date.parse(claims.observed_at);
  const start = startedAt instanceof Date ? startedAt.getTime() : Date.parse(startedAt);
  if (!Number.isFinite(date) || date > now + 30000 || (startedAt !== undefined && !(date >= start))) return false;
  if (closure && (startedAt == null || claims.observed_at !== new Date(date).toISOString())) return false;
  const signer = ownerReceiptKey(publicKey);
  const sig = bytes(signature, 64);
  return Boolean(signer?.id === claims.key_id && sig && verify(null, ownerReceiptPayload(claims), signer.key, sig));
}

function isoTime(value) {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function ownerClosureObservation(action, routeDecision) {
  return {
    status: action.status,
    timestamp_start: isoTime(action.timestamp_start),
    timestamp_end: isoTime(action.timestamp_end),
    error_message: action.error_message ?? null,
    route_decision: routeDecision ?? null,
    approval_decision: action.approval_decision ?? null,
  };
}

export function ownerClosureContext(previousProofDigest, original) {
  return { previous_proof_digest: previousProofDigest, observation_digest: sha256(canonicalJson(original)) };
}

export function buildOwnerClosure(claims, original) {
  return {
    schema_version: closureSchema,
    source: 'resource_owner',
    closed_by: { resource_id: claims.resource_id },
    authentication: { method: 'ed25519', key_id: claims.key_id },
    previous_proof_digest: claims.previous_proof_digest,
    original,
  };
}

export function verifyOwnerClosure(closure, receipt, scope, publicKey) {
  const original = closure?.original;
  if (!isObject(original) || !['running', 'failed', 'completed'].includes(original.status)
      || !['allow', null].includes(original.approval_decision)
      || typeof original.route_decision !== 'string'
      || (original.error_message !== null && typeof original.error_message !== 'string')
      || canonicalJson(original) !== canonicalJson(ownerClosureObservation(original, original.route_decision))) return false;
  const context = ownerClosureContext(closure.previous_proof_digest, original);
  return verifyOwnerReceipt(receipt, { ...scope, ...context, schema_version: OWNER_CLOSURE_RECEIPT_SCHEMA }, publicKey,
    { startedAt: original.timestamp_start })
    && canonicalJson(closure) === canonicalJson(buildOwnerClosure(receipt.claims, original));
}
