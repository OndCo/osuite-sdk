import { targetConnectors } from './target-verification.mjs';
import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson, isObject, safeId, sha256 } from '../runtime/protocol.mjs';
import { isLowOrderKey } from './dsse.mjs';

export const OWNER_RECEIPT_SCHEMA = 'osuite.native_owner_receipt.v1';
export const OWNER_CLOSURE_RECEIPT_SCHEMA = 'osuite.native_owner_receipt.v2';
export const KEYED_READBACK_SCHEMA = 'osuite.keyed_readback_receipt.v1';
export const CUSTOM_RECEIPT_SCHEMA = 'osuite.keyed_readback_receipt.v2';
export const CUSTOM_UNSUPPORTED = 'CUSTOM_TARGET_RECEIPT_UNSUPPORTED';
export const isClosureSchema = schema => schema === OWNER_CLOSURE_RECEIPT_SCHEMA
  || schema === KEYED_READBACK_SCHEMA || schema === CUSTOM_RECEIPT_SCHEMA;
export const evidenceClass = schema => schema === KEYED_READBACK_SCHEMA || schema === CUSTOM_RECEIPT_SCHEMA
  ? 'keyed_readback' : schema === undefined || schema === OWNER_RECEIPT_SCHEMA || schema === OWNER_CLOSURE_RECEIPT_SCHEMA
    ? 'resource_signed' : null;
export const customEvidence = (resource, receipt) => resource?.receipt_schema === CUSTOM_RECEIPT_SCHEMA
  || receipt?.claims?.schema_version === CUSTOM_RECEIPT_SCHEMA;
// Preserve legacy exports unless a caller requests explicit classes.
// Reader evidence never has an unclassified representation.
export function exportReceiptClass(receipt, includeClasses) {
  const schema = receipt?.claims?.schema_version;
  return schema && (includeClasses || evidenceClass(schema) === 'keyed_readback') ? { evidence_class: evidenceClass(schema) } : {};
}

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
    return key.asymmetricKeyType === 'ed25519' && !isLowOrderKey(spki) ? { key, id: sha256(spki) } : null;
  } catch { return null; }
}

// A public key cannot carry different signing roles under different resource IDs.
export function receiptPin(keys, resource) {
  if (!Array.isArray(keys) || !resource?.key_id) return null;
  const role = evidenceClass(resource.receipt_schema);
  if (!role) return null;
  const matches = keys.filter(entry => entry?.resource_id === resource.resource_id
    && ownerReceiptKey(entry?.public_key)?.id === resource.key_id);
  if (matches.length !== 1) return null;
  const [pin] = matches;
  if (keys.some(entry => entry?.public_key === pin.public_key
      && (entry.evidence_class === undefined ? 'resource_signed' : entry.evidence_class) !== role)) return null;
  return pin;
}

// Optional UTC bounds apply to the signed observation, never to export time.
export function readerKeyValidAt(pin, observedMs) {
  function bound(value, fallback) {
    if (value === undefined) return fallback;
    if (!matches(value, timestamp)) return NaN;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
  }
  if (pin?.valid_from === undefined && pin?.valid_until === undefined) return true;
  return Number.isFinite(observedMs) && bound(pin.valid_from, -Infinity) <= observedMs
    && observedMs < bound(pin.valid_until, Infinity);
}

const readbackFields = ['system', 'object', 'id', 'status', 'amount', 'currency', 'operation_id', 'request_id', 'livemode'];
export const validRequestId = value => matches(value, /^req_[A-Za-z0-9_]{1,196}$/);

export function validReadback(claims, expected) {
  const row = claims.readback;
  const profile = Object.values(targetConnectors).find(item => item.validate && item.system === row?.system);
  if (profile) return profile.validate(claims, expected);
  const field = isObject(row) && Object.hasOwn(row, 'payment_intent') ? 'payment_intent' : 'charge';
  return claims.evidence_class === 'keyed_readback' && exactFields(row, [...readbackFields, field])
    && row.system === 'stripe' && row.object === 'refund' && matches(row.id, /^re_[A-Za-z0-9_]{1,197}$/)
    && (claims.outcome === 'committed' ? row.status === 'succeeded' && claims.resource_reference === row.id
      : ['failed', 'canceled'].includes(row.status))
    && Number.isSafeInteger(row.amount) && row.amount > 0 && matches(row.currency, /^[a-z]{3}$/)
    && matches(row[field], field === 'payment_intent' ? /^pi_[A-Za-z0-9_]{1,125}$/ : /^ch_[A-Za-z0-9_]{1,125}$/)
    && safeId(row.operation_id) && row.operation_id.length <= 128 && validRequestId(row.request_id)
    && typeof row.livemode === 'boolean'
    && (!expected.operation_digest || expected.operation_digest === sha256(row.operation_id))
    && (!expected.lookupKey || Object.entries(expected.lookupKey).every(([k, v]) => row[k] === v));
}

export function ownerReceiptPayload(claims) {
  return Buffer.from(`${claims.schema_version}\n${canonicalJson(claims)}`);
}

export function verifyOwnerReceipt(receipt, expected, publicKey, { startedAt, now = Date.now() } = {}) {
  const { claims, signature } = receipt || {};
  const schema = expected.schema_version ?? OWNER_RECEIPT_SCHEMA;
  if (schema === CUSTOM_RECEIPT_SCHEMA) return false;
  const closure = isClosureSchema(schema);
  const keyed = schema === KEYED_READBACK_SCHEMA;
  const fields = closure ? [...receiptFields, ...closureFields] : receiptFields;
  if ((!closure && schema !== OWNER_RECEIPT_SCHEMA) || !exactFields(receipt, ['claims', 'signature'])
      || !exactFields(claims, keyed ? [...fields, 'evidence_class', 'readback'] : fields)
      || (keyed && !validReadback(claims, expected))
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
    source: evidenceClass(claims.schema_version) === 'keyed_readback' ? 'keyed_readback' : 'resource_owner',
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
  const schema = scope.receipt_schema ?? OWNER_CLOSURE_RECEIPT_SCHEMA;
  return isClosureSchema(schema) && verifyOwnerReceipt(receipt, { ...scope, ...context, schema_version: schema }, publicKey,
    { startedAt: original.timestamp_start })
    && canonicalJson(closure) === canonicalJson(buildOwnerClosure(receipt.claims, original));
}
