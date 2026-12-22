import { createPublicKey, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isObject, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { createGovernedTools } from './executor.mjs';
import { ownerReceiptPayload, validReadback } from './owner-receipt.mjs';
import { decimal, inspectTransfer, requestId, resourceId as uuid, transferFacts, transferKey, transferLookup } from './dwolla-transfer.mjs';

const name = 'dwolla_transfer';
const media = 'application/vnd.dwolla.v1.hal+json';
const credential = value => typeof value === 'string' && /^[!-~]+$/.test(value);
const funding = (base, id) => base + '/funding-sources/' + id;

function validOrigin(base) {
  return ['https://api.dwolla.com', 'https://api-sandbox.dwolla.com'].includes(base)
    || (typeof base === 'string' && /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(base)
      && validatedBaseUrl(base) === base);
}

// A single attempt. Discard writer bodies, error text and every redirect.
function request(url, token, signal, transfer) {
  const transport = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: 'Bearer ' + token, Accept: media };
  if (transfer) {
    headers['Content-Type'] = media;
    headers['Idempotency-Key'] = transfer.correlationId;
  }
  return new Promise((resolve, rejectRequest) => {
    const fail = () => rejectRequest(new Error('Transfer request unavailable'));
    const req = transport.request(url, { method: transfer ? 'POST' : 'GET', headers, signal, agent: false }, res => {
      res.on('error', fail);
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          res.destroy();
          return fail();
        }
        if (!transfer && res.statusCode === 200) chunks.push(chunk);
      });
      res.on('end', () => {
        if (transfer) return resolve(res.statusCode);
        const id = res.headers['x-request-id'];
        if (res.statusCode !== 200 || !requestId(id)) return fail();
        try {
          resolve({ body: JSON.parse(Buffer.concat(chunks).toString('utf8')), requestId: id });
        } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end(transfer && JSON.stringify(transfer));
  });
}

function project(row, base, key) {
  const value = decimal(row?.amount?.value);
  const { currency } = row?.amount ?? {};
  if (value === null || typeof currency !== 'string' || !currency || typeof row.status !== 'string') return null;
  if (currency !== key.currency || value !== decimal(key.amount)) return { conflict: true };
  const links = row._links;
  const parties = [links?.source?.href, links?.destination?.href];
  if (parties.every(Boolean) && !parties.includes(base + '/' + key.subject)) return { conflict: true };
  let missing = false;
  for (const side of ['source', 'destination']) {
    const href = links?.[side + '-funding-source']?.href;
    if (!href) missing = true;
    else if (href !== funding(base, key[side])) return { conflict: true };
  }
  return { missing, state: row.status };
}

// Ignore server-supplied URLs. Count every row, including unrelated transfers,
// and only consider the matching page once the entire scan is consistent.
async function scan(base, read, signal, operationId, key) {
  const correlationId = transferKey(operationId);
  const url = new URL(base + '/' + key.subject + '/transfers');
  url.search = new URLSearchParams({ correlationId, limit: '25' });
  const seen = new Set();
  let total, match, duplicate = false;
  do {
    url.searchParams.set('offset', String(seen.size));
    const { body, requestId } = await read(url, signal);
    const rows = body?._embedded?.transfers;
    if (!Array.isArray(rows) || rows.length > 25 || !Number.isSafeInteger(body.total)
        || body.total < seen.size + rows.length || body.total >= 10000
        || (total !== undefined && total !== body.total) || (!rows.length && body.total)) return null;
    total = body.total;
    for (const row of rows) {
      if (!uuid(row?.id) || seen.has(row.id)) return null;
      seen.add(row.id);
      if (row.correlationId !== correlationId) continue;
      if (match) duplicate = true;
      else match = { row, requestId };
    }
    if (seen.size === total && body._links?.next) return null;
  } while (seen.size < total);
  if (!match) return [];
  if (duplicate) return [{ conflict: true }];

  const reference = match.row.id;
  let result = project(match.row, base, key);
  let evidenceId = match.requestId;
  if (result?.missing) {
    const detail = await read(new URL(base + '/transfers/' + reference), signal);
    if (detail.body?.id !== reference || detail.body.correlationId !== correlationId) return null;
    const full = project(detail.body, base, key);
    if (full?.conflict) return [full];
    if (!full || full.missing || full.state !== result.state) return null;
    result = full;
    evidenceId = detail.requestId;
  }
  if (!result) return null;
  if (result.conflict) return [result];
  return [{ ...key, reference, operationId, correlationId, state: result.state, requestId: evidenceId }];
}

function readerQuery(base, read, privateKey) {
  return async ({ signal, operationId, lookupKey, visibleAt, ...scope }) => {
    const records = await scan(base, read, signal, operationId, lookupKey);
    if (!records || signal.aborted) return { complete: false, records: [] };
    const result = inspectTransfer(records, { operationId, lookupKey }, visibleAt);
    if (!result.outcome) return { complete: true, records };
    const claims = { ...scope, evidence_class: 'keyed_readback', readback: transferFacts(records[0]),
      receipt_id: randomUUID(), observed_at: new Date().toISOString(), complete: true, final: true,
      outcome: result.outcome, resource_reference: result.reference };
    if (!validReadback(claims, { lookupKey })) return { complete: false, records: [] };
    const signature = sign(null, ownerReceiptPayload(claims), privateKey).toString('base64');
    return { complete: true, records, receipt: { claims, signature } };
  };
}

export function createDwollaTransferTools({ apiBase = 'https://api-sandbox.dwolla.com', customerId, accountId,
  readKey, readerPrivateKey, resourceId, reviewerId, visibilityMs = 30000, timeoutMs = 5000, ...executor } = {}) {
  if (!validOrigin(apiBase) || !credential(readKey) || readerPrivateKey?.type !== 'private'
      || readerPrivateKey.asymmetricKeyType !== 'ed25519'
      || !(uuid(customerId) && accountId === undefined || uuid(accountId) && customerId === undefined)) {
    reject('INVALID_CONFIGURATION');
  }
  const subject = customerId ? 'customers/' + customerId : 'accounts/' + accountId;
  const publicKey = createPublicKey(readerPrivateKey).export({ type: 'spki', format: 'der' }).toString('base64');

  // Retain only lengths and fingerprints to reject reflected writer credentials.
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
    if (!safeId(operationId) || operationId.length > 128) reject('INVALID_OPERATION_ID');
    const args = jsonSnapshot(input, 32768);
    if (!isObject(args) || Object.hasOwn(args, 'subject')) reject('INVALID_INPUT');
    const key = transferLookup({ ...args, subject });
    if (!key || [operationId, transferKey(operationId), resourceId, reviewerId, ...Object.values(key)].some(reflected)) {
      reject('INVALID_INPUT');
    }
    return { name, arguments: key };
  }
  const read = async (url, signal) => {
    if (url.origin !== apiBase || reflected(url.pathname)) throw new Error('Invalid transfer lookup');
    const reply = await request(url, readKey, signal);
    const rows = reply.body?._embedded?.transfers ?? [reply.body];
    if (!isObject(reply.body) || reply.body.code || reflected(reply.requestId) || !Array.isArray(rows)
        || rows.length > 25 || rows.some(row => uuid(row?.id) && reflected(row.id))) {
      throw new Error('Invalid transfer response');
    }
    return reply;
  };
  const tools = createGovernedTools({ ...executor, bindings: { [name]: {
    revision: 'transfer-v1-' + sha256(apiBase + '/' + subject),
    describe: args => ({ action_type: 'payment', declared_goal: 'Initiate a Dwolla transfer',
      systems_touched: ['Dwolla'], reversible: false, input_summary: args }),
    ownerReceipt: { connector: name, resourceId, reviewerId, publicKey, visibilityMs, timeoutMs,
      query: readerQuery(apiBase, read, readerPrivateKey) },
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
          const { source, destination, amount, currency } = native.arguments;
          const transfer = { _links: { source: { href: funding(apiBase, source) },
            destination: { href: funding(apiBase, destination) } },
            amount: { value: amount, currency }, correlationId: transferKey(operationId) };
          const httpStatus = await request(new URL(apiBase + '/transfers'), writeKey, AbortSignal.timeout(timeoutMs), transfer);
          createReply = { httpStatus, kind: httpStatus === 201 ? 'accepted' : 'unconfirmed' };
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
