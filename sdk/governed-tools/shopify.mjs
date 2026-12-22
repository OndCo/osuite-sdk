import { createPublicKey, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isObject, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { createGovernedTools } from './executor.mjs';
import { ownerReceiptPayload, validReadback } from './owner-receipt.mjs';
import { inspectShopify, marker, refundId, requestId, shopifyFacts, shopifyLookup, transactionId, units } from './shopify-refund.mjs';

const name = 'shopify_refund';
const version = '2026-07';
const credential = value => typeof value === 'string' && /^[!-~]+$/.test(value);
const params = args => ({ name, arguments: args });
const create = `mutation CreateRefund($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) {
    refund { id }
    userErrors { field message }
  }
}`;
// Order.refunds is an array. Its optional first argument would truncate it.
const list = `query OrderRefunds($id: ID!) {
  order(id: $id) { id refunds { id note } }
}`;
const page = `query RefundTransactions($id: ID!, $after: String) {
  refund(id: $id) {
    id note order { id }
    transactions(first: 50, after: $after) {
      nodes {
        id kind status gateway order { id } parentTransaction { id }
        amountSet { presentmentMoney { amount currencyCode } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

function endpointFor(shop, apiBase) {
  if (typeof shop !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop)) {
    reject('INVALID_CONFIGURATION');
  }
  const origin = 'https://' + shop;
  if (apiBase !== undefined && (typeof apiBase !== 'string' || !/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(apiBase)
      || !validatedBaseUrl(apiBase) || new URL(apiBase).origin !== apiBase)) reject('INVALID_CONFIGURATION');
  return new URL((apiBase ?? origin) + '/admin/api/' + version + '/graphql.json');
}

// Exactly one POST. Neither the Location header nor a GraphQL field selects a destination.
function request(endpoint, token, signal, query, variables) {
  const transport = endpoint.protocol === 'https:' ? https : http;
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json', Accept: 'application/json' };
  return new Promise((resolve, rejectRequest) => {
    const fail = () => rejectRequest(new Error('Refund request unavailable'));
    const req = transport.request(endpoint, { method: 'POST', headers, signal, agent: false }, res => {
      res.on('error', fail);
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          res.destroy();
          return fail();
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const httpStatus = res.statusCode;
        const served = res.headers['x-shopify-api-version'];
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* No usable result. */ }
        const ok = httpStatus === 200 && (served === undefined || served === version) && isObject(body)
          && !Object.hasOwn(body, 'errors') && !Object.hasOwn(body, 'userErrors') && isObject(body.data);
        resolve({ httpStatus, data: ok ? body.data : null, requestId: res.headers['x-request-id'] });
      });
    });
    req.on('error', fail);
    req.end(JSON.stringify({ query, variables }));
  });
}

function aggregate(states) {
  if (states.has('PENDING')) return 'PENDING';
  if (states.has('AWAITING_RESPONSE')) return 'AWAITING_RESPONSE';
  if ([...states].some(s => !['SUCCESS', 'FAILURE', 'ERROR'].includes(s))) return 'UNKNOWN';
  if (states.has('SUCCESS')) return states.size === 1 ? 'SUCCESS' : 'MIXED';
  return states.has('ERROR') ? 'ERROR' : 'FAILURE';
}

async function scan(read, signal, operationId, key, note) {
  const { data } = await read(list, { id: key.orderId }, signal);
  const order = data?.order;
  if (!order?.id || !Array.isArray(order.refunds) || order.refunds.length >= 25000) return null;
  if (order.id !== key.orderId) return [{ conflict: true }];
  if (!order.refunds.every(isObject)) return null;
  const matches = order.refunds.filter(row => row.note === note);
  if (!matches.length) return [];
  if (matches.length > 1) return [{ conflict: true }];
  const reference = matches[0].id;
  if (!refundId(reference)) return null;

  const cursors = new Set(), ids = new Set(), states = new Set();
  let after = null, total = 0n, conflict = false;
  for (;;) {
    const reply = await read(page, { id: reference, after }, signal);
    const refund = reply.data?.refund;
    if (!refund || refund.note !== note) return [];
    if (refund.id !== reference || !refund.order?.id) return null;
    if (refund.order.id !== key.orderId) return [{ conflict: true }];
    const { nodes, pageInfo } = refund.transactions ?? {};
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 50 || typeof pageInfo?.hasNextPage !== 'boolean') return null;
    for (const tx of nodes) {
      const money = tx?.amountSet?.presentmentMoney;
      const amount = units(money?.amount);
      if (!transactionId(tx?.id) || ids.has(tx.id) || amount === null || !money.currencyCode
          || !tx.kind || typeof tx.status !== 'string') return null;
      ids.add(tx.id);
      states.add(tx.status);
      total += amount;
      if (amount < 0n || tx.kind !== 'REFUND' || tx.order?.id !== key.orderId || tx.parentTransaction?.id !== key.parentId
          || tx.gateway !== key.gateway || money.currencyCode !== key.currency) conflict = true;
    }
    if (ids.size >= 25000) return null;
    if (!pageInfo.hasNextPage) {
      const state = aggregate(states);
      if (conflict || total !== units(key.amount) || state === 'MIXED') return [{ conflict: true }];
      // Preserve the caller's decimal spelling only after exact equality.
      return [{ ...key, reference, operationId, note, state, requestId: reply.requestId }];
    }
    after = pageInfo.endCursor;
    if (typeof after !== 'string' || !after || after.length > 2048 || cursors.has(after)) return null;
    cursors.add(after);
  }
}

function readerQuery(read, privateKey) {
  return async ({ signal, operationId, lookupKey, visibleAt, ...scope }) => {
    const records = await scan(read, signal, operationId, lookupKey, marker(operationId, scope));
    if (!records || signal.aborted) return { complete: false, records: [] };
    const result = inspectShopify(records, { ...scope, operationId, lookupKey }, visibleAt);
    if (!result.outcome) return { complete: true, records };
    const claims = { ...scope, evidence_class: 'keyed_readback', readback: shopifyFacts(records[0]),
      receipt_id: randomUUID(), observed_at: new Date().toISOString(), complete: true, final: true,
      outcome: result.outcome, resource_reference: result.reference };
    if (!validReadback(claims, { lookupKey })) return { complete: false, records: [] };
    const signature = sign(null, ownerReceiptPayload(claims), privateKey).toString('base64');
    return { complete: true, records, receipt: { claims, signature } };
  };
}

export function createShopifyRefundTools({ shop, apiBase, readKey, readerPrivateKey, resourceId, reviewerId,
  visibilityMs = 30000, timeoutMs = 5000, ...executor } = {}) {
  const endpoint = endpointFor(shop, apiBase);
  if (!credential(readKey) || readerPrivateKey?.type !== 'private' || readerPrivateKey.asymmetricKeyType !== 'ed25519') {
    reject('INVALID_CONFIGURATION');
  }
  const publicKey = createPublicKey(readerPrivateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  // Block reflected credentials in signed IDs, even when several writers overlap.
  // Only fingerprints and lengths survive the call.
  const writers = new Map();
  function reflected(value) {
    if (typeof value !== 'string') return false;
    if (value.includes(readKey)) return true;
    for (const [length, hashes] of writers) {
      for (let i = 0; i + length <= value.length; i++) {
        if (hashes.has(sha256(value.slice(i, i + length)))) return true;
      }
    }
    return false;
  }
  const read = async (query, variables, signal) => {
    if (reflected(variables.id) || reflected(variables.after)) throw new Error('Invalid refund lookup');
    const reply = await request(endpoint, readKey, signal, query, variables);
    if (!reply.data || !requestId(reply.requestId) || reflected(reply.requestId)) throw new Error('Invalid refund response');
    return reply;
  };
  const tools = createGovernedTools({ ...executor, bindings: { [name]: {
    revision: 'refund-v1-' + sha256(shop + '/' + endpoint.href),
    describe: args => ({ action_type: 'refund', declared_goal: 'Refund a Shopify order',
      systems_touched: ['Shopify'], reversible: false, input_summary: args }),
    ownerReceipt: { connector: name, resourceId, reviewerId, publicKey, visibilityMs, timeoutMs,
      query: readerQuery(read, readerPrivateKey) },
  } } });
  return Object.freeze({
    async create(operationId, input, { writeKey, ...options } = {}) {
      if (!credential(writeKey) || writeKey === readKey) reject('INVALID_CONFIGURATION');
      if (!safeId(operationId) || operationId.length > 128) reject('INVALID_OPERATION_ID');
      const original = jsonSnapshot(params(input), 32768);
      if (!writers.has(writeKey.length)) writers.set(writeKey.length, new Set());
      writers.get(writeKey.length).add(sha256(writeKey));
      if (!shopifyLookup(original.arguments)
          || [operationId, resourceId, reviewerId, ...Object.values(original.arguments)].some(reflected)) reject('INVALID_INPUT');
      let createReply = { kind: 'no_reply', httpStatus: null };
      try {
        await tools.run(operationId, original, async (native, scope) => {
          const { currency, ...transaction } = native.arguments;
          const variables = { key: operationId, input: { orderId: transaction.orderId, currency, notify: false,
            note: marker(operationId, scope), transactions: [{ ...transaction, kind: 'REFUND' }] } };
          const { httpStatus, data } = await request(endpoint, writeKey, AbortSignal.timeout(timeoutMs), create, variables);
          const payload = data?.refundCreate;
          const accepted = refundId(payload?.refund?.id) && Array.isArray(payload.userErrors) && !payload.userErrors.length;
          createReply = { httpStatus, kind: accepted ? 'accepted' : 'unconfirmed' };
          return null;
        }, options);
      } catch (error) {
        if (error.code !== 'OUTCOME_UNKNOWN' || error.status?.state !== 'uncertain') throw error;
      }
      return Object.freeze({ ...await tools.reconcile(operationId, original, options), createReply });
    },
    reconcile: (operationId, input, options) => tools.reconcile(operationId, params(input), options),
    verifyUnresolved: (loadInput, options) => tools.verifyUnresolved(async item => params(await loadInput(item)), options),
    listUnresolved: tools.listUnresolved,
    status: tools.status,
    close: tools.close,
  });
}
