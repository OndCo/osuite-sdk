import { createPublicKey, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isObject, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { createGovernedTools } from './executor.mjs';
import { ownerReceiptPayload, validReadback } from './owner-receipt.mjs';
import { inspectPayment, paymentExceptions, paymentFacts, paymentFields, validPaymentRequestId } from './modern-treasury-payment-order.mjs';

const name = 'modern_treasury_payment_order';
const params = args => ({ name, arguments: args });
const credential = key => typeof key === 'string' && /^[!-~]+$/.test(key);
const basic = (org, key) => 'Basic ' + Buffer.from(org + ':' + key).toString('base64');

// One transport attempt. Never follow redirects or use a response URL.
// Expose only a status code to the writer, including on error responses.
function request(url, authorization, signal, order) {
  const transport = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: authorization, Accept: 'application/json' };
  if (order) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = order.external_id;
  }
  return new Promise((resolve, rejectRequest) => {
    const fail = () => rejectRequest(new Error('Payment request unavailable'));
    const req = transport.request(url, { method: order ? 'POST' : 'GET', headers, signal, agent: false }, res => {
      res.on('error', fail);
      const status = res.statusCode;
      const requestId = res.headers['x-request-id'];
      const cursor = res.headers['x-after-cursor'];
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          res.destroy();
          return fail();
        }
        if (!order && status === 200) chunks.push(chunk);
      });
      res.on('end', () => {
        if (order) return resolve(status);
        if (!validPaymentRequestId(requestId) || ![200, 404].includes(status)
            || res.headersDistinct['x-after-cursor']?.length > 1) return fail();
        try {
          const body = status === 200 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
          resolve({ status, body, requestId, cursor });
        } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end(order && JSON.stringify(order));
  });
}

function project(order, requestId) {
  return { reference: order.id, external_id: order.external_id ?? null,
    operationId: order.metadata?.osuite_operation_id ?? null,
    action_id: order.metadata?.osuite_action_id ?? null, input_digest: order.metadata?.osuite_input_digest ?? null,
    state: order.status, live_mode: order.live_mode, requestId,
    ...Object.fromEntries(paymentFields.map(key => [key, order[key] ?? null])) };
}

// Cross-check a direct hit against all metadata matches. One order visible on
// both paths is one observation. Never pick a winner across different IDs.
async function scan(endpoint, read, operationId, signal) {
  const direct = await read(new URL(endpoint + '/' + encodeURIComponent(operationId)), signal);
  if (direct.status === 200 && (!isObject(direct.body) || !safeId(direct.body.id))) return null;
  const first = direct.status === 200 ? project(direct.body, direct.requestId) : null;
  const url = new URL(endpoint);
  url.searchParams.set('metadata[osuite_operation_id]', operationId);
  url.searchParams.set('per_page', '100');
  const cursors = new Set(), seen = new Set();
  const matches = [];
  for (;;) {
    const { body, requestId, cursor } = await read(url, signal);
    if (!Array.isArray(body)) return null;
    for (const order of body) {
      if (!isObject(order) || !safeId(order.id) || seen.has(order.id)) return null;
      seen.add(order.id);
      if (order.metadata?.osuite_operation_id !== operationId && order.external_id !== operationId) continue;
      if (matches.length < 2) matches.push(project(order, requestId));
    }
    if (cursor === undefined) break;
    if (!cursor || cursor.length > 2048 || cursors.has(cursor)) return null;
    cursors.add(cursor);
    url.searchParams.set('after_cursor', cursor);
  }
  if (!first || matches.length > 1) return matches;
  if (first.operationId !== operationId || first.external_id !== operationId || paymentExceptions.includes(first.state)) return [first];
  const [listed] = matches;
  if (!listed) return null;
  if (Object.keys(first).some(k => !['requestId', 'state'].includes(k) && first[k] !== listed[k])) return [first, listed];
  // Require a stable state for signing. Escalate an exception in either view.
  if (paymentExceptions.includes(listed.state)) return [listed];
  return first.state === listed.state ? [first] : null;
}

function readerQuery(endpoint, read, readerPrivateKey) {
  return async ({ operationId, lookupKey, signal, visibleAt, ...scope }) => {
    const records = await scan(endpoint, read, operationId, signal);
    if (!records || signal.aborted) return { complete: false, records: [] };
    const result = inspectPayment(records, { ...scope, operationId, lookupKey }, visibleAt);
    if (!result.outcome) return { complete: true, records };
    const claims = { ...scope, evidence_class: 'keyed_readback', readback: paymentFacts(records[0]),
      receipt_id: randomUUID(), observed_at: new Date().toISOString(), complete: true, final: true,
      outcome: result.outcome, resource_reference: result.reference };
    if (!validReadback(claims, { lookupKey })) return { complete: false, records: [] };
    const signature = sign(null, ownerReceiptPayload(claims), readerPrivateKey).toString('base64');
    return { complete: true, records, receipt: { claims, signature } };
  };
}

export function createModernTreasuryPaymentTools({ apiBase = 'https://app.moderntreasury.com',
  organizationId, readKey, readerPrivateKey, resourceId, reviewerId,
  visibilityMs = 30000, timeoutMs = 5000, ...executor } = {}) {
  const base = validatedBaseUrl(apiBase);
  if (!base || base !== new URL(base).origin || !safeId(organizationId) || !credential(readKey)
      || readerPrivateKey?.type !== 'private' || readerPrivateKey.asymmetricKeyType !== 'ed25519') reject('INVALID_CONFIGURATION');
  const endpoint = base + '/api/payment_orders';
  const publicKey = createPublicKey(readerPrivateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  const authorization = basic(organizationId, readKey);
  // Retain only fingerprints of writer credentials, even across overlapping
  // calls. Reject credentials reflected as identifiers or pagination tokens.
  const sensitive = new Set();
  function protect(key) {
    sensitive.add(sha256(key));
    sensitive.add(sha256(basic(organizationId, key).slice(6)));
  }
  protect(readKey);
  const reflected = value => typeof value === 'string' && (value.includes(readKey) || sensitive.has(sha256(value)));
  const read = async (url, signal) => {
    const response = await request(url, authorization, signal);
    const orders = Array.isArray(response.body) ? response.body : [response.body];
    if (reflected(response.requestId) || reflected(response.cursor) || orders.some(order => reflected(order?.id))) {
      throw new Error('Invalid payment response');
    }
    return response;
  };
  const tools = createGovernedTools({ ...executor, bindings: { [name]: {
    revision: 'payment-v1-' + sha256(base + '/' + organizationId),
    describe: args => ({ action_type: 'payment', declared_goal: 'Create a Modern Treasury payment order',
      systems_touched: ['Modern Treasury'], reversible: false, input_summary: args }),
    ownerReceipt: { connector: name, resourceId, reviewerId, publicKey, visibilityMs, timeoutMs,
      query: readerQuery(endpoint, read, readerPrivateKey) },
  } } });
  return Object.freeze({
    async create(operationId, input, { writeKey, ...options } = {}) {
      if (!credential(writeKey) || writeKey === readKey) reject('INVALID_CONFIGURATION');
      const original = jsonSnapshot(params(input), 32768);
      protect(writeKey);
      if ([operationId, ...Object.values(original.arguments ?? {})].some(reflected)) reject('INVALID_INPUT');
      let httpStatus = null;
      try {
        await tools.run(operationId, original, async (native, scope) => {
          const order = { ...native.arguments, external_id: operationId, metadata: {
            osuite_operation_id: operationId, osuite_action_id: scope.action_id, osuite_input_digest: scope.input_digest } };
          httpStatus = await request(new URL(endpoint), basic(organizationId, writeKey), AbortSignal.timeout(timeoutMs), order);
          return null;
        }, options);
      } catch (error) {
        if (error.code !== 'OUTCOME_UNKNOWN' || error.status?.state !== 'uncertain') throw error;
      }
      return Object.freeze({ ...await tools.reconcile(operationId, original, options), createReply: { httpStatus } });
    },
    reconcile: (operationId, input, options) => tools.reconcile(operationId, params(input), options),
    verifyUnresolved: (loadInput, options) => tools.verifyUnresolved(async item => params(await loadInput(item)), options),
    listUnresolved: tools.listUnresolved,
    status: tools.status,
    close: tools.close,
  });
}
