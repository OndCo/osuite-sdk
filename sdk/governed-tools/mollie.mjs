import { createPublicKey, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isObject, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { createGovernedTools } from './executor.mjs';
import { ownerReceiptPayload, validReadback } from './owner-receipt.mjs';
import { inspectMollie, minorUnits, mollieFacts, mollieLookup, refundId, refundKey, validOperation, validTime } from './mollie-refund.mjs';

const name = 'mollie_refund';
const origin = 'https://api.mollie.com';
const maxPages = 40;
const maxBytes = 8 * 1024 * 1024;
const credential = value => typeof value === 'string' && /^[!-~]+$/.test(value);
const validOrigin = base => base === origin || (typeof base === 'string'
  && /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(base) && validatedBaseUrl(base) === base);
const endpoint = (base, paymentId) => base + '/v2/payments/' + paymentId + '/refunds';

function parsePage(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const body = JSON.parse(text);
  if (!isObject(body) || body.error || body.errors || Object.hasOwn(body, 'status')) return null;
  // Reject duplicate keys, including escaped aliases, before matching metadata.
  const stack = [];
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (colon) {
      const key = JSON.parse(quoted);
      if (stack.at(-1).has(key)) return null;
      stack.at(-1).add(key);
    }
  }
  return body;
}

// One attempt. Neither redirects nor response text become instructions.
function request(url, key, signal, budget, write) {
  const transport = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: 'Bearer ' + key, Accept: 'application/hal+json' };
  if (write) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = refundKey(write.operationId);
  }
  return new Promise((resolve, rejectRequest) => {
    const fail = () => rejectRequest(new Error('Refund request unavailable'));
    const req = transport.request(url, { method: write ? 'POST' : 'GET', headers, signal, agent: false }, res => {
      res.on('error', fail);
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > budget) {
          res.destroy();
          return fail();
        }
        if (!write && res.statusCode === 200) chunks.push(chunk);
      });
      res.on('end', () => {
        if (write) return resolve(res.statusCode);
        if (res.statusCode !== 200) return fail();
        try { resolve({ body: parsePage(Buffer.concat(chunks)), size }); }
        catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end(write && JSON.stringify(write.body));
  });
}

// Rebuild the URL from the fixed endpoint and only the two cursor parameters.
function nextPage(link, path, reflected) {
  const href = link?.href;
  if (typeof href !== 'string' || href.length > 512 || !href.startsWith(path + '?')
      || /[\s#\\]/.test(href)) return null;
  const params = new URL(href).searchParams;
  const from = params.get('from');
  const limit = params.get('limit') ?? '50';
  if (!refundId(from) || reflected(from) || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 250
      || params.size !== (params.has('limit') ? 2 : 1)) return null;
  const url = new URL(path);
  url.search = new URLSearchParams({ from, limit });
  return url;
}

async function scan(base, readKey, signal, operationId, key, reflected) {
  const path = endpoint(base, key.paymentId);
  let url = new URL(path + '?limit=250');
  const seen = new Set();
  const expected = minorUnits(key.amount, key.currency);
  let remaining = maxBytes;
  const found = { match: null, duplicate: false, unmarkedSameAmountCount: 0 };
  for (let page = 0; page < maxPages; page++) {
    const { body, size } = await request(url, readKey, signal, remaining);
    remaining -= size;
    const rows = body?._embedded?.refunds;
    if (signal.aborted || !Array.isArray(rows) || body.count !== rows.length
        || rows.length > Number(url.searchParams.get('limit')) || !isObject(body._links)
        || (page && rows[0]?.id !== url.searchParams.get('from'))) return null;
    for (const row of rows) {
      if (!refundId(row?.id) || seen.has(row.id) || row.resource !== 'refund'
          || !Object.hasOwn(row, 'metadata')) return null;
      seen.add(row.id);
      if (isObject(row.metadata) && Object.hasOwn(row.metadata, 'osuite_operation_id')
          && row.metadata.osuite_operation_id === operationId) {
        if (found.match) found.duplicate = true;
        else found.match = row;
      } else if (row.amount?.currency === key.currency && minorUnits(row.amount.value, key.currency) === expected) {
        found.unmarkedSameAmountCount++;
      }
    }
    // No decision, even a conflict, is valid until the last page.
    if (body._links.next !== null) {
      url = nextPage(body._links.next, path, reflected);
      if (!rows.length || !url || seen.has(url.searchParams.get('from')) || !remaining) return null;
      continue;
    }
    return project(found, operationId, key, reflected);
  }
  return null;
}

function project({ match, duplicate, unmarkedSameAmountCount }, operationId, key, reflected) {
  if (!match) return [{ missing: true, unmarkedSameAmountCount }];
  const conflict = [{ conflict: true, unmarkedSameAmountCount }];
  if (duplicate) return conflict;
  const { paymentId, amount, id, createdAt, status } = match;
  if (![paymentId, amount?.currency, amount?.value].every(v => typeof v === 'string' && v.length)) return null;
  if (paymentId !== key.paymentId || amount.currency !== key.currency) return conflict;
  const actual = minorUnits(amount.value, amount.currency);
  if (actual === null) return null;
  if (actual !== minorUnits(key.amount, key.currency)) return conflict;
  if (!validTime(createdAt) || typeof status !== 'string' || !status || status.length > 64
      || [id, createdAt, status].some(reflected)) return null;
  return [{ ...key, reference: id, operationId, state: status, createdAt,
    requestId: 'reader-' + randomUUID(), unmarkedSameAmountCount }];
}

function readerQuery(base, readKey, privateKey, reflected) {
  return async ({ signal, operationId, lookupKey, visibleAt, ...scope }) => {
    const records = await scan(base, readKey, signal, operationId, lookupKey, reflected);
    if (!records || signal.aborted) return { complete: false, records: [] };
    const result = inspectMollie(records, { operationId, lookupKey }, visibleAt);
    if (!result.outcome) return { complete: true, records };
    const claims = { ...scope, evidence_class: 'keyed_readback', readback: mollieFacts(records[0]),
      receipt_id: randomUUID(), observed_at: new Date().toISOString(), complete: true, final: true,
      outcome: result.outcome, resource_reference: result.reference };
    if (!validReadback(claims, { lookupKey })) return { complete: false, records: [] };
    const signature = sign(null, ownerReceiptPayload(claims), privateKey).toString('base64');
    return { complete: true, records, receipt: { claims, signature } };
  };
}

export function createMollieRefundTools({ apiBase = origin, readKey, readerPrivateKey, resourceId, reviewerId,
  visibilityMs = 30000, timeoutMs = 5000, ...executor } = {}) {
  if (!validOrigin(apiBase) || !credential(readKey) || readerPrivateKey?.type !== 'private'
      || readerPrivateKey.asymmetricKeyType !== 'ed25519' || 'writeKey' in executor) {
    reject('INVALID_CONFIGURATION');
  }
  const publicKey = createPublicKey(readerPrivateKey).export({ type: 'spki', format: 'der' }).toString('base64');

  // Keep only writer fingerprints for detecting reflected credentials.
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
  function params(operationId, input) {
    if (!validOperation(operationId)) reject('INVALID_OPERATION_ID');
    const key = mollieLookup(jsonSnapshot(input, 32768));
    if (!key || [operationId, resourceId, reviewerId, ...Object.values(key).map(String)].some(reflected)) {
      reject('INVALID_INPUT');
    }
    return { name, arguments: key };
  }
  const tools = createGovernedTools({ ...executor, bindings: { [name]: {
    revision: 'refund-v1-' + sha256(apiBase),
    describe: args => ({ action_type: 'refund', declared_goal: 'Refund a Mollie payment',
      systems_touched: ['Mollie'], reversible: false, input_summary: args }),
    ownerReceipt: { connector: name, resourceId, reviewerId, publicKey, visibilityMs, timeoutMs,
      query: readerQuery(apiBase, readKey, readerPrivateKey, reflected) },
  } } });
  return Object.freeze({
    async create(operationId, input, { writeKey, ...options } = {}) {
      if (!credential(writeKey) || writeKey === readKey) reject('INVALID_CONFIGURATION');
      if (!writers.has(writeKey.length)) writers.set(writeKey.length, new Set());
      writers.get(writeKey.length).add(sha256(writeKey));
      const original = params(operationId, input);
      let createReply = { kind: 'no_reply', httpStatus: null };
      try {
        await tools.run(operationId, original, async native => {
          const { paymentId, amount, currency } = native.arguments;
          const body = { amount: { value: amount, currency }, metadata: { osuite_operation_id: operationId } };
          const httpStatus = await request(new URL(endpoint(apiBase, paymentId)), writeKey,
            AbortSignal.timeout(timeoutMs), maxBytes, { operationId, body });
          createReply = { httpStatus, kind: 'unconfirmed' };
          return null;
        }, options);
      } catch (error) {
        if (error.code !== 'OUTCOME_UNKNOWN' || error.status?.state !== 'uncertain') throw error;
      }
      return Object.freeze({ ...await tools.reconcile(operationId, original, options), createReply });
    },
    reconcile: (operationId, input, options) => tools.reconcile(operationId, params(operationId, input), options),
    verifyUnresolved: (loadInput, options) => tools.verifyUnresolved(async item => params(item.operationId, await loadInput(item)), options),
    listUnresolved: tools.listUnresolved,
    status: tools.status,
    close: tools.close,
  });
}
