// Shared by the worker, Studio and offline verification. No credentials.
import { isObject, safeId, sha256 } from '../runtime/protocol.mjs';

export const transferFields = Object.freeze(['subject', 'source', 'destination', 'amount', 'currency']);
export const transferStates = Object.freeze({ committed: 'processed', absent: Object.freeze(['failed', 'cancelled']) });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const resourceId = value => typeof value === 'string' && uuid.test(value);
export const requestId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

// Reserve the derived prefix so no literal operation can alias a derived one.
export function transferKey(id) {
  return /^[A-Za-z0-9-]{1,36}$/.test(id) && !id.startsWith('dw1-') ? id : 'dw1-' + sha256(id).slice(0, 32);
}

// Never round a fractional cent returned by the API.
export function decimal(value) {
  if (typeof value !== 'string' || value.length > 64 || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(64, '0'));
}

function validTransfer(row) {
  if (typeof row?.subject !== 'string') return false;
  const parts = row.subject.split('/');
  return parts.length === 2 && ['customers', 'accounts'].includes(parts[0]) && resourceId(parts[1])
    && resourceId(row.source) && resourceId(row.destination) && row.source.toLowerCase() !== row.destination.toLowerCase()
    && row.currency === 'USD' && decimal(row.amount) > 0n && /^\d+(?:\.\d{1,2})?$/.test(row.amount);
}

export function transferLookup(args) {
  if (!validTransfer(args) || Object.keys(args).some(k => !transferFields.includes(k))) return null;
  return Object.freeze({ ...args });
}

export function transferFacts(row) {
  return { system: 'dwolla', object: 'transfer', id: row.reference, status: row.state,
    ...Object.fromEntries(transferFields.map(k => [k, row[k]])),
    operation_id: row.operationId, correlationId: row.correlationId, request_id: row.requestId };
}

const fields = [...transferFields, 'system', 'object', 'id', 'status', 'operation_id', 'correlationId', 'request_id'];
export function validTransferReadback(claims, expected) {
  const row = claims.readback;
  return claims.evidence_class === 'keyed_readback' && isObject(row) && row.system === 'dwolla' && row.object === 'transfer'
    && Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row, k))
    && validTransfer(row) && resourceId(row.id) && requestId(row.request_id)
    && safeId(row.operation_id) && row.operation_id.length <= 128 && row.correlationId === transferKey(row.operation_id)
    && (claims.outcome === 'committed' ? row.status === transferStates.committed && claims.resource_reference === row.id
      : claims.outcome === 'absent' && transferStates.absent.includes(row.status) && claims.resource_reference === null)
    && (!expected.operation_digest || expected.operation_digest === sha256(row.operation_id))
    && (!expected.lookupKey || Object.entries(expected.lookupKey).every(([k, v]) => row[k] === v));
}

export function inspectTransfer(records, request, visibleAt, previous) {
  if (!records.length) return { state: Date.now() < visibleAt ? 'waiting_visibility' : 'unconfirmed' };
  const [row] = records;
  if (records.length !== 1 || row?.conflict) return { state: 'conflict' };
  if (row?.correlationId !== transferKey(request.operationId)) return { state: 'unconfirmed' };
  if (row.operationId !== request.operationId || !transferFields.every(k => row[k] === request.lookupKey[k])) {
    return { state: 'conflict' };
  }
  const details = { transferStatus: row.state };
  if (previous && previous.status !== row.state && ['pending', 'processed', 'failed', 'cancelled'].includes(row.state)) {
    return { state: 'conflict', details: { ...details, previousStatus: previous.status } };
  }
  if (row.state === transferStates.committed) return { outcome: 'committed', reference: row.reference };
  if (transferStates.absent.includes(row.state)) {
    if (Date.now() < visibleAt) return { state: 'waiting_visibility', details };
    return { outcome: 'absent', reference: null };
  }
  return row.state === 'pending' ? { state: 'pending', details } : { state: 'unconfirmed' };
}
