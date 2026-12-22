import { createPublicKey, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isObject, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { createGovernedTools } from './executor.mjs';
import { ownerReceiptPayload, validReadback } from './owner-receipt.mjs';
import { inspectPaystack, paystackFacts, paystackLookup, paystackReference, validIdentity } from './paystack-transfer.mjs';

const name = 'paystack_transfer';
const origin = 'https://api.paystack.co';
const credential = value => typeof value === 'string' && /^[!-~]+$/.test(value);
const validOrigin = base => base === origin || (typeof base === 'string'
  && /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(base) && validatedBaseUrl(base) === base);

// Node 24 provides the original numeric token. A rounded fraction or exponent
// must never masquerade as the exact integer authorized by the caller.
function parseField(key, value, context) {
  if ((key === 'amount' || key === 'id') && typeof value === 'number') {
    if (!/^-?\d{1,64}$/.test(context.source)) return null;
    if (key === 'amount') return BigInt(context.source);
  }
  return value;
}

function parseTransfer(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const body = JSON.parse(text, parseField);
  if (body?.status !== true || !isObject(body.data) || body.error || body.errors || body.code) return null;
  // JSON.parse accepts repeated fields. Reject ambiguous responses, including
  // escaped spellings of the same field, before considering either value.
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
  return body.data;
}

// One request, fixed paths, no redirects. Discard writer and error bodies.
function request(base, key, signal, reference, input) {
  const url = new URL(base + (input ? '/transfer' : '/transfer/verify/' + reference));
  const transport = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: 'Bearer ' + key, Accept: 'application/json' };
  if (input) headers['Content-Type'] = 'application/json';
  return new Promise((resolve, rejectRequest) => {
    const fail = () => rejectRequest(new Error('Transfer request unavailable'));
    const req = transport.request(url, { method: input ? 'POST' : 'GET', headers, signal, agent: false }, res => {
      res.on('error', fail);
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          res.destroy();
          return fail();
        }
        if (!input && res.statusCode === 200) chunks.push(chunk);
      });
      res.on('end', () => {
        if (input) return resolve(res.statusCode);
        if (res.statusCode !== 200) return fail();
        try {
          const data = parseTransfer(Buffer.concat(chunks));
          if (!data) return fail();
          resolve(data);
        } catch { fail(); }
      });
    });
    req.on('error', fail);
    req.end(input && JSON.stringify({ ...input, reference }));
  });
}

function readerQuery(base, readKey, privateKey, reflected) {
  return async ({ signal, operationId, lookupKey, visibleAt, ...scope }) => {
    // A local attempt ID. The API example's data.request is not a GET trace.
    const requestId = 'reader-' + randomUUID();
    const data = await request(base, readKey, signal, paystackReference(operationId));
    const recipient = data.recipient?.recipient_code;
    const id = String(data.id);
    if (signal.aborted || !Number.isSafeInteger(data.id) || !validIdentity(id, data.transfer_code, data.createdAt)
        || typeof data.amount !== 'bigint'
        || ![data.source, recipient, data.currency, data.reference, data.status].every(v => typeof v === 'string' && v.trim())
        || [id, data.transfer_code, data.createdAt].some(reflected)) return { complete: false, records: [] };
    if (data.amount !== BigInt(lookupKey.amount)) return { complete: true, records: [{ conflict: true }] };
    const records = [{ operationId, requestId, reference: id, transferReference: data.reference, transferCode: data.transfer_code,
      createdAt: data.createdAt, source: data.source, state: data.status, amount: lookupKey.amount, currency: data.currency, recipient }];
    const result = inspectPaystack(records, { operationId, lookupKey }, visibleAt);
    if (!result.outcome) return { complete: true, records };
    const claims = { ...scope, evidence_class: 'keyed_readback', readback: paystackFacts(records[0]),
      receipt_id: randomUUID(), observed_at: new Date().toISOString(), complete: true, final: true,
      outcome: result.outcome, resource_reference: result.reference };
    if (!validReadback(claims, { lookupKey })) return { complete: false, records: [] };
    const signature = sign(null, ownerReceiptPayload(claims), privateKey).toString('base64');
    return { complete: true, records, receipt: { claims, signature } };
  };
}

export function createPaystackTransferTools({ apiBase = origin, readKey, readerPrivateKey, resourceId, reviewerId,
  visibilityMs = 30000, timeoutMs = 5000, ...executor } = {}) {
  if (!validOrigin(apiBase) || !credential(readKey) || readerPrivateKey?.type !== 'private'
      || readerPrivateKey.asymmetricKeyType !== 'ed25519' || 'otp' in executor || 'writeKey' in executor) {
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
    const reference = paystackReference(operationId);
    if (!reference) reject('INVALID_OPERATION_ID');
    const key = paystackLookup(jsonSnapshot(input, 32768));
    if (!key || [operationId, reference, resourceId, reviewerId, ...Object.values(key).map(String)].some(reflected)) {
      reject('INVALID_INPUT');
    }
    return { name, arguments: key };
  }
  const tools = createGovernedTools({ ...executor, bindings: { [name]: {
    revision: 'transfer-v1-' + sha256(apiBase),
    describe: args => ({ action_type: 'payment', declared_goal: 'Initiate a Paystack transfer',
      systems_touched: ['Paystack'], reversible: false, input_summary: args }),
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
          const httpStatus = await request(apiBase, writeKey, AbortSignal.timeout(timeoutMs),
            paystackReference(operationId), native.arguments);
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
