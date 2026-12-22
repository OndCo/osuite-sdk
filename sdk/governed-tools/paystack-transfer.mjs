// Shared by the worker, Studio and the offline verifier. No API credentials.
import { isObject, safeId, sha256 } from '../runtime/protocol.mjs';

export const paystackFields = Object.freeze(['source', 'recipient', 'amount', 'currency']);
export const paystackStates = Object.freeze({ committed: 'success',
  absent: Object.freeze(['failed', 'abandoned', 'blocked', 'rejected', 'reversed']) });
const pending = ['pending', 'received', 'otp'];
const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_.-';

// SDK IDs cannot start with a hyphen. Nonzero digits preserve leading zeros
// and case, and the separate prefix keeps literal and encoded IDs disjoint.
export function paystackReference(id) {
  if (!safeId(id) || id.length > 50) return null;
  if (/^[a-z0-9_-]{16,50}$/.test(id)) return id;
  let value = 0n;
  for (const char of id) value = value * 66n + BigInt(alphabet.indexOf(char) + 1);
  const encoded = value.toString(36);
  return encoded.length <= 49 ? '-' + encoded.padStart(15, '0') : null;
}

function validInput(row) {
  return row?.source === 'balance' && typeof row.recipient === 'string' && /^RCP_[a-zA-Z0-9]{1,124}$/.test(row.recipient)
    && Number.isSafeInteger(row.amount) && row.amount > 0
    && typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency);
}

export function paystackLookup(args) {
  if (!isObject(args) || !validInput(args) || Object.keys(args).length !== paystackFields.length
      || !paystackFields.every(k => Object.hasOwn(args, k))) return null;
  return Object.freeze({ ...args });
}

export function paystackFacts(row) {
  return { system: 'paystack', object: 'transfer', id: row.reference, status: row.state,
    ...Object.fromEntries(paystackFields.map(k => [k, row[k]])),
    reference: row.transferReference, transfer_code: row.transferCode, createdAt: row.createdAt,
    operation_id: row.operationId, request_id: row.requestId };
}

const fields = [...paystackFields, 'system', 'object', 'id', 'status', 'reference', 'transfer_code',
  'createdAt', 'operation_id', 'request_id'];
export function validIdentity(id, code, createdAt) {
  return typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id))
    && typeof code === 'string' && /^TRF_[A-Za-z0-9]{1,124}$/.test(code)
    && typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))
    && new Date(createdAt).toISOString() === createdAt;
}

export function validPaystackReadback(claims, expected) {
  const row = claims.readback;
  return claims.evidence_class === 'keyed_readback' && isObject(row) && row.system === 'paystack' && row.object === 'transfer'
    && Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row, k))
    && validInput(row) && validIdentity(row.id, row.transfer_code, row.createdAt)
    && typeof row.request_id === 'string' && /^reader-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.request_id)
    && typeof row.reference === 'string' && row.reference === paystackReference(row.operation_id)
    && (claims.outcome === 'committed' ? row.status === paystackStates.committed && claims.resource_reference === row.id
      : claims.outcome === 'absent' && paystackStates.absent.includes(row.status) && claims.resource_reference === null)
    && (!expected.operation_digest || expected.operation_digest === sha256(row.operation_id))
    && (!expected.lookupKey || Object.entries(expected.lookupKey).every(([k, v]) => row[k] === v));
}

export function inspectPaystack(records, request, visibleAt, previous) {
  if (!records.length) return { state: Date.now() < visibleAt ? 'waiting_visibility' : 'unconfirmed' };
  const [row] = records;
  if (records.length !== 1 || row?.conflict) return { state: 'conflict' };
  if (row?.operationId !== request.operationId || row.transferReference !== paystackReference(request.operationId)
      || !paystackFields.every(k => row[k] === request.lookupKey[k])) return { state: 'conflict' };
  const known = pending.includes(row.state) || row.state === paystackStates.committed || paystackStates.absent.includes(row.state);
  const details = { transferStatus: known ? row.state : 'unknown' };
  if (previous && previous.status !== row.state) {
    return { state: known ? 'conflict' : 'unconfirmed', details: { ...details, previousStatus: previous.status } };
  }
  if (row.state === paystackStates.committed) return { outcome: 'committed', reference: row.reference };
  if (paystackStates.absent.includes(row.state)) {
    if (Date.now() < visibleAt) return { state: 'waiting_visibility', details };
    return { outcome: 'absent', reference: null };
  }
  return { state: known ? 'pending' : 'unconfirmed', details };
}
