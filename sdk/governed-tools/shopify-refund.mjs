// Shared by the reader, Studio and offline verification. No credentials.
import { isObject, safeId, sha256 } from '../runtime/protocol.mjs';

export const shopifyFields = Object.freeze(['orderId', 'parentId', 'gateway', 'amount', 'currency']);
export const shopifyStates = Object.freeze({ committed: 'SUCCESS', absent: Object.freeze(['FAILURE', 'ERROR']) });
export const marker = (operationId, scope) => ['osuite:v1', operationId, scope.action_id, scope.input_digest.slice(0, 24)].join(':');
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
export const refundId = value => matches(value, /^gid:\/\/shopify\/Refund\/[1-9]\d{0,19}$/);
export const transactionId = value => matches(value, /^gid:\/\/shopify\/OrderTransaction\/[1-9]\d{0,19}$/);
export const requestId = value => matches(value, /^[A-Za-z0-9_-]{1,200}$/);

// Active 2026-07 CurrencyCode values, excluding the non-currency placeholder XXX.
const currencies = new Set(`
AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD
CAD CDF CHF CLP CNY COP CRC CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD
GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JEP JMD JOD JPY KES KGS KHR KID KMF KRW
KWD KYD KZT LAK LBP LKR LRD LSL LTL LVL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR
MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG
SEK SGD SHP SLL SOS SRD SSP STN SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD USDC UYU
UZS VED VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW
`.trim().split(/\s+/));

// Bound parsing work, then put every amount on the same exact decimal scale.
export function units(value) {
  if (typeof value !== 'string' || value.length > 64 || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(64, '0'));
}

function validInput(args) {
  return matches(args?.orderId, /^gid:\/\/shopify\/Order\/[1-9]\d{0,19}$/)
    && transactionId(args.parentId) && matches(args.gateway, /^[A-Za-z0-9][A-Za-z0-9_. -]{0,99}$/)
    && args.gateway.trim() === args.gateway && !args.gateway.replace(/[^a-z]/gi, '').toLowerCase().includes('storecredit')
    && currencies.has(args.currency) && units(args.amount) > 0n;
}

export function shopifyLookup(args) {
  if (!validInput(args) || Object.keys(args).some(key => !shopifyFields.includes(key))) return null;
  return Object.freeze({ ...args });
}

export function shopifyFacts(row) {
  return { system: 'shopify', object: 'refund', id: row.reference, status: row.state,
    ...Object.fromEntries(shopifyFields.map(key => [key, row[key]])),
    operation_id: row.operationId, request_id: row.requestId };
}

const fields = [...shopifyFields, 'system', 'object', 'id', 'status', 'operation_id', 'request_id'];
export function validShopifyReadback(claims, expected) {
  const row = claims.readback;
  return claims.evidence_class === 'keyed_readback' && isObject(row) && row.system === 'shopify' && row.object === 'refund'
    && Object.keys(row).length === fields.length && fields.every(field => Object.hasOwn(row, field))
    && validInput(row) && refundId(row.id) && requestId(row.request_id) && safeId(row.operation_id) && row.operation_id.length <= 128
    && (claims.outcome === 'committed' ? row.status === 'SUCCESS' && claims.resource_reference === row.id
      : claims.outcome === 'absent' && shopifyStates.absent.includes(row.status) && claims.resource_reference === null)
    && (!expected.operation_digest || expected.operation_digest === sha256(row.operation_id))
    && (!expected.lookupKey || Object.entries(expected.lookupKey).every(([k, v]) => row[k] === v));
}

export function inspectShopify(records, request, visibleAt) {
  if (!records.length) return { state: Date.now() < visibleAt ? 'waiting_visibility' : 'unconfirmed' };
  const [row] = records;
  if (records.length !== 1 || row?.conflict) return { state: 'conflict' };
  if (row?.note !== marker(request.operationId, request)) return { state: 'unconfirmed' };
  if (row.operationId !== request.operationId || !shopifyFields.every(k => row[k] === request.lookupKey[k])) {
    return { state: 'conflict' };
  }
  if (row.state === 'SUCCESS') return { outcome: 'committed', reference: row.reference };
  const details = { refundStatus: row.state };
  if (shopifyStates.absent.includes(row.state)) {
    if (Date.now() < visibleAt) return { state: 'waiting_visibility', details };
    return { outcome: 'absent', reference: null };
  }
  return ['PENDING', 'AWAITING_RESPONSE'].includes(row.state) ? { state: 'pending', details } : { state: 'unconfirmed' };
}
