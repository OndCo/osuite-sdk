import { createPublicKey, verify } from 'node:crypto';
import { types } from 'node:util';
import { isLowOrderKey } from './governed-tools/dsse.mjs';

const PROFILE = 'osuite.refund_evidence.v1';
const DOMAIN = 'osuite.refund_evidence.signature.v1';
const APPROVAL = 'osuite.refund.approval.v1';
const OWNER = 'osuite.refund.owner_close.v1';
const MAX_WIRE_BYTES = 4096;
const SCOPE = ['orgId', 'actionId', 'operationId', 'resourceId', 'accountId', 'destination',
  'amountMinor', 'currency', 'closeId'];
const INVALID = Symbol('not an own data field');

// Project only named fields. Never enumerate, clone, stringify or coerce the caller's objects.
function field(object, key) {
  if (object === null || typeof object !== 'object' || types.isProxy(object)) return INVALID;
  const proto = Object.getPrototypeOf(object);
  if (proto !== Object.prototype && proto !== null) return INVALID;
  const d = Object.getOwnPropertyDescriptor(object, key);
  return d === undefined ? undefined : Object.hasOwn(d, 'value') ? d.value : INVALID;
}

function id(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 &&
    /^[a-zA-Z0-9]/.test(value) && !/[^a-zA-Z0-9._:/@+-]/.test(value);
}

function minor(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validScope(tuple) {
  return tuple.every((value, i) => {
    if (SCOPE[i] === 'amountMinor') return minor(value);
    if (SCOPE[i] === 'currency') return typeof value === 'string' && value.length === 3 && !/[^A-Z]/.test(value);
    return id(value);
  });
}

function fact(source, reason, value = null) {
  return { status: reason === 'verified' ? 'known' : 'unknown', source, reason, value };
}

function unknown(reason) {
  return {
    profile: PROFILE,
    approver: fact('approver', reason),
    limitMinor: fact('approver', reason),
    settlement: fact('resource_owner', reason),
  };
}

function base64Bytes(text, size) {
  if (typeof text !== 'string' || text.length !== 4 * Math.ceil(size / 3)) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.length === size && bytes.toString('base64') === text ? bytes : null;
}

function pin(text) {
  if (text === undefined) return { reason: 'missing_pin' };
  const bytes = base64Bytes(text, 44);
  if (bytes) {
    try {
      const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
      const spki = key.export({ format: 'der', type: 'spki' });
      if (key.asymmetricKeyType === 'ed25519' && spki.equals(bytes) && !isLowOrderKey(bytes)) return { key, spki };
    } catch {
      // Incorrect SPKI or unsupported algorithm: never fall back to an envelope key.
    }
  }
  return { reason: 'invalid_pin' };
}

function checkRecord(text, issuer, type, scope) {
  if (issuer.reason) return { reason: issuer.reason };
  if (text === undefined || text === '[]') return { reason: 'missing_evidence' };
  if (typeof text !== 'string') return { reason: 'invalid_evidence' };
  if (text.length > MAX_WIRE_BYTES || Buffer.byteLength(text) > MAX_WIRE_BYTES) {
    return { reason: 'evidence_too_large' };
  }

  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return { reason: 'invalid_evidence' };
  }
  if (Array.isArray(list) && list.length > 1) return { reason: 'ambiguous_evidence' };
  if (!Array.isArray(list) || list.length !== 1) return { reason: 'invalid_evidence' };
  const [r] = list;
  const approval = type === APPROVAL;
  if (!Array.isArray(r) || r.length !== (approval ? 5 : 6) || r[0] !== type) {
    return { reason: 'invalid_evidence' };
  }
  if (!Array.isArray(r[1]) || r[1].length !== scope.length || !scope.every((v, i) => v === r[1][i])) {
    return { reason: 'scope_mismatch' };
  }
  const validFields = approval ? id(r[2]) && minor(r[3]) :
    typeof r[2] === 'boolean' && (r[3] === 'posted' || r[3] === 'not_posted') && (r[4] === null || id(r[4]));
  if (!validFields) return { reason: 'invalid_evidence' };
  const signature = base64Bytes(r.at(-1), 64);
  // Only flat, shape-checked tuples of bounded primitives reach serialization here.
  if (!signature || JSON.stringify(list) !== text) return { reason: 'invalid_evidence' };
  const signed = Buffer.from(JSON.stringify([DOMAIN, ...r.slice(0, -1)]), 'utf8');
  try {
    if (!verify(null, signed, issuer.key, signature)) return { reason: 'invalid_signature' };
  } catch {
    return { reason: 'verification_unavailable' };
  }
  if (approval && r[3] < scope[SCOPE.indexOf('amountMinor')]) return { reason: 'insufficient_limit' };
  if (!approval && !r[2]) return { reason: 'incomplete_observation' };
  if (!approval && (r[3] === 'posted') !== (r[4] !== null)) {
    return { reason: 'contradictory_observation' };
  }
  return { reason: 'verified', record: r };
}

export function assessRefundEvidence(input) {
  const expected = field(input, 'expected');
  const scope = SCOPE.map(key => field(expected, key));
  if (!validScope(scope)) return unknown('invalid_expected_scope');
  const proof = field(input, 'proofExport');
  if (field(proof, 'export_type') !== 'osuite.proof_export.v1' ||
      field(proof, 'org_id') !== scope[0] || field(proof, 'action_id') !== scope[1]) {
    return unknown('locator_mismatch');
  }
  const pins = field(input, 'pins');
  const approver = pin(pins === undefined ? undefined : field(pins, 'approver'));
  const owner = pin(pins === undefined ? undefined : field(pins, 'owner'));
  if (approver.spki && owner.spki && approver.spki.equals(owner.spki)) return unknown('shared_pin');

  const a = checkRecord(field(input, 'approvalEvidence'), approver, APPROVAL, scope);
  const o = checkRecord(field(input, 'ownerEvidence'), owner, OWNER, scope);
  return {
    profile: PROFILE,
    approver: fact('approver', a.reason, a.record?.[2]),
    limitMinor: fact('approver', a.reason, a.record?.[3]),
    settlement: fact('resource_owner', o.reason, o.record ? { outcome: o.record[3], postingRef: o.record[4] } : null),
  };
}
