// Shared by the worker, Studio and offline verification. No credentials.
import { isObject, safeId, sha256 } from '../runtime/protocol.mjs';

export const mollieFields = Object.freeze(['paymentId', 'amount', 'currency']);
export const mollieStates = Object.freeze({ committed: 'refunded', absent: Object.freeze(['failed', 'canceled']) });
const pending = ['queued', 'pending', 'processing'];
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
export const refundId = id => matches(id, /^re_[A-Za-z0-9_-]{1,29}$/);
export const validOperation = id => safeId(id) && id.length <= 128;
export const refundKey = id => sha256('mollie_refund:v1:' + id);
export const validTime = value => matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/)
  && Number.isFinite(Date.parse(value));

// Mollie's payment currency table. Never infer a scale for a new code.
const twoDecimals = new Set(('AED AUD BRL CAD CHF CZK DKK EUR GBP HKD HUF ILS MXN MYR NOK NZD '
  + 'PHP PLN RON RUB SEK SGD THB TWD UAH USD ZAR').split(' '));
export function minorUnits(value, currency) {
  if (typeof value !== 'string' || value.length > 64) return null;
  if (currency === 'JPY' || currency === 'ISK') return /^\d+$/.test(value) ? BigInt(value) : null;
  if (!twoDecimals.has(currency) || !/^\d+\.\d{2}$/.test(value)) return null;
  return BigInt(value.replace('.', ''));
}

function validInput(row) {
  return matches(row?.paymentId, /^tr_[A-Za-z0-9_-]{1,29}$/) && minorUnits(row.amount, row.currency) > 0n;
}

export function mollieLookup(args) {
  if (!isObject(args) || !validInput(args) || Object.keys(args).length !== mollieFields.length
      || !mollieFields.every(k => Object.hasOwn(args, k))) return null;
  return Object.freeze({ ...args });
}

export function mollieFacts(row) {
  return { system: 'mollie', object: 'refund', id: row.reference, status: row.state,
    paymentId: row.paymentId, amount: row.amount, currency: row.currency, createdAt: row.createdAt,
    operation_id: row.operationId, request_id: row.requestId };
}

const fields = [...mollieFields, 'system', 'object', 'id', 'status', 'createdAt', 'operation_id', 'request_id'];
export function validMollieReadback(claims, expected) {
  const row = claims.readback;
  return claims.evidence_class === 'keyed_readback' && isObject(row) && row.system === 'mollie' && row.object === 'refund'
    && Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row, k))
    && validInput(row) && refundId(row.id) && validTime(row.createdAt) && validOperation(row.operation_id)
    && matches(row.request_id, /^reader-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    && (claims.outcome === 'committed' ? row.status === mollieStates.committed && claims.resource_reference === row.id
      : claims.outcome === 'absent' && mollieStates.absent.includes(row.status) && claims.resource_reference === null)
    && (!expected.operation_digest || expected.operation_digest === sha256(row.operation_id))
    && (!expected.lookupKey || Object.entries(expected.lookupKey).every(([k, v]) => row[k] === v));
}

export function inspectMollie(records, request, visibleAt, previous) {
  const [row] = records;
  const details = { unmarkedSameAmountCount: row?.unmarkedSameAmountCount ?? 0 };
  if (records.length > 1 || row?.conflict) return { state: 'conflict', details };
  if (!row || row.missing) return { state: Date.now() < visibleAt ? 'waiting_visibility' : 'unconfirmed', details };
  if (row.operationId !== request.operationId || !mollieFields.every(k => row[k] === request.lookupKey[k])) {
    return { state: 'conflict', details };
  }
  const known = pending.includes(row.state) || row.state === mollieStates.committed || mollieStates.absent.includes(row.state);
  details.refundStatus = known ? row.state : 'unknown';
  if (previous && previous.status !== row.state) {
    return { state: known ? 'conflict' : 'unconfirmed', details: { ...details, previousStatus: previous.status } };
  }
  if (previous && (previous.id !== row.reference || previous.createdAt !== row.createdAt)) {
    return { state: 'conflict', details };
  }
  if (row.state === mollieStates.committed) return { outcome: 'committed', reference: row.reference };
  if (mollieStates.absent.includes(row.state)) {
    if (Date.now() < visibleAt) return { state: 'waiting_visibility', details };
    return { outcome: 'absent', reference: null };
  }
  return { state: known ? 'pending' : 'unconfirmed', details };
}
