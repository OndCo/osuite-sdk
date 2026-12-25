// Shared by the worker, Studio and offline verification. No API credentials.
import { safeId, sha256 } from '../runtime/protocol.mjs';

export const paymentFields = Object.freeze(['type', 'direction', 'originating_account_id', 'receiving_account_id', 'amount', 'currency']);
export const paymentStates = Object.freeze({ committed: 'completed', absent: Object.freeze(['failed', 'denied', 'cancelled']) });
const pending = ['pending', 'needs_approval', 'approved', 'processing', 'sent', 'held'];
export const paymentExceptions = Object.freeze(['returned', 'reversed', 'stopped']);
const identifier = value => safeId(value) && value.length <= 128;
export const validPaymentRequestId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

function validPayment(args) {
  return ['ach', 'wire', 'rtp', 'book', 'check'].includes(args?.type)
    && (args.direction === 'credit' || (args.direction === 'debit' && ['ach', 'book'].includes(args.type)))
    && identifier(args.originating_account_id) && identifier(args.receiving_account_id)
    && Number.isSafeInteger(args.amount) && args.amount > 0
    && typeof args.currency === 'string' && /^[A-Z]{3}$/.test(args.currency);
}

export function paymentLookup(args) {
  if (!validPayment(args) || Object.keys(args).some(k => !paymentFields.includes(k))) return null;
  return Object.freeze({ ...args });
}

export function paymentFacts(row) {
  return { system: 'modern_treasury', object: 'payment_order', id: row.reference, status: row.state,
    ...Object.fromEntries(paymentFields.map(field => [field, row[field]])),
    operation_id: row.operationId, request_id: row.requestId, live_mode: row.live_mode };
}

const fields = [...paymentFields, 'system', 'object', 'id', 'status', 'operation_id', 'request_id', 'live_mode'];
export function validPaymentReadback(claims, expected) {
  const row = claims.readback;
  return claims.evidence_class === 'keyed_readback' && row.system === 'modern_treasury' && row.object === 'payment_order'
    && Object.keys(row).length === fields.length && fields.every(field => Object.hasOwn(row, field))
    && validPayment(row) && identifier(row.id) && identifier(row.operation_id)
    && typeof row.live_mode === 'boolean' && validPaymentRequestId(row.request_id)
    && (claims.outcome === 'committed' ? row.status === paymentStates.committed && claims.resource_reference === row.id
      : claims.outcome === 'absent' && paymentStates.absent.includes(row.status) && claims.resource_reference === null)
    && (!expected.operation_digest || expected.operation_digest === sha256(row.operation_id))
    && (!expected.lookupKey || Object.entries(expected.lookupKey).every(([k, v]) => row[k] === v));
}

export function inspectPayment(records, request, visibleAt) {
  if (!records.length) return { state: Date.now() < visibleAt ? 'waiting_visibility' : 'unconfirmed' };
  const [row] = records;
  if (records.length !== 1 || row?.operationId !== request.operationId || row.external_id !== request.operationId
      || row.action_id !== request.action_id || row.input_digest !== request.input_digest
      || !paymentFields.every(field => row[field] === request.lookupKey[field])
      || paymentExceptions.includes(row.state)) return { state: 'conflict' };
  if (row.state === paymentStates.committed) return { outcome: 'committed', reference: row.reference };
  const details = { paymentStatus: row.state };
  if (paymentStates.absent.includes(row.state)) {
    if (Date.now() < visibleAt) return { state: 'waiting_visibility', details };
    return { outcome: 'absent', reference: null };
  }
  return pending.includes(row.state) ? { state: 'pending', details } : { state: 'unconfirmed' };
}
