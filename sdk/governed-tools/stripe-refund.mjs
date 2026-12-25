import { createPublicKey, randomUUID, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { createGovernedTools } from './executor.mjs';
import { ownerReceiptPayload, validReadback, validRequestId } from './owner-receipt.mjs';
import { inspectStripeRefund, refundFacts, targetLookupKey } from './target-verification.mjs';

const name = 'stripe_refund';
const validKey = key => typeof key === 'string' && /^[!-~]+$/.test(key);
const params = args => ({ name, arguments: args });
const payment = key => key.payment_intent ? { payment_intent: key.payment_intent } : { charge: key.charge };

// One HTTP request, including on transport failure or redirect. Never follow
// a Location header or a list URL supplied by the remote service.
function request(url, key, signal, form, operationId) {
  const transport = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: 'Bearer ' + key };
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    headers['Idempotency-Key'] = operationId;
  }
  return new Promise((resolve, fail) => {
    const error = () => fail(new Error('Refund request unavailable'));
    const req = transport.request(url, { method: form ? 'POST' : 'GET', headers, signal, agent: false }, res => {
      res.on('error', error);
      if (!form && res.statusCode !== 200) {
        res.destroy();
        return error();
      }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          res.destroy();
          return error();
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const header = res.headers['request-id'];
        const requestId = validRequestId(header) && !header.includes(key) ? header : null;
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { if (!form) return error(); }
        resolve({ httpStatus: res.statusCode, requestId, body });
      });
    });
    req.on('error', error);
    req.end(form?.toString());
  });
}

// Returned to this caller only. Never return the response to the journaled callback.
function describeReply({ httpStatus, requestId, body }, readKey, writeKey) {
  const safe = value => typeof value === 'string' && /^[a-zA-Z0-9_]{1,200}$/.test(value)
    && !value.includes(readKey) && !value.includes(writeKey) ? value : null;
  const accepted = httpStatus === 200 && body?.object === 'refund';
  const refused = httpStatus >= 400 && httpStatus < 500;
  return { kind: accepted ? 'accepted' : refused ? 'refused' : 'no_reply', httpStatus,
    type: safe(body?.error?.type), code: safe(body?.error?.code), requestId: safe(requestId) };
}

async function listMatches(endpoint, readKey, { signal, lookupKey, operationId }) {
  const url = new URL(endpoint);
  // A refund carries no livemode. Its charge does, under the same read permission.
  url.search = new URLSearchParams({ ...payment(lookupKey), limit: '100', 'expand[]': 'data.charge' });
  const seen = new Set(), records = [];
  for (;;) {
    const { body: page, requestId } = await request(url, readKey, signal);
    if (!requestId || page?.object !== 'list' || !Array.isArray(page.data) || typeof page.has_more !== 'boolean'
        || page.data.length > 100 || (page.has_more && !page.data.length)) return null;
    for (const refund of page.data) {
      if (refund?.object !== 'refund' || typeof refund.id !== 'string' || !/^[A-Za-z0-9_]{1,200}$/.test(refund.id)
          || refund.id.includes(readKey) || seen.has(refund.id)) return null;
      seen.add(refund.id);
      const meta = refund.metadata;
      if (meta != null && (typeof meta !== 'object' || Array.isArray(meta))) return null;
      if (meta?.osuite_operation_id !== operationId) continue;
      if (!Number.isSafeInteger(refund.amount) || typeof refund.currency !== 'string'
          || typeof refund.status !== 'string') return null;
      // Two rows suffice to detect ambiguity. Still finish the scan.
      if (records.length < 2) records.push({
        operationId: meta.osuite_operation_id, action_id: meta.osuite_action_id ?? null,
        input_digest: meta.osuite_input_digest ?? null, reference: refund.id, state: refund.status,
        amount: refund.amount, currency: refund.currency, requestId, livemode: refund.charge?.livemode,
        payment_intent: refund.payment_intent ?? null, charge: refund.charge?.id ?? null,
      });
    }
    if (!page.has_more) return records;
    url.searchParams.set('starting_after', page.data.at(-1).id);
  }
}

function readerQuery(endpoint, readKey, readerPrivateKey) {
  return async ({ signal, operationId, lookupKey, visibleAt, ...scope }) => {
    const records = await listMatches(endpoint, readKey, { signal, operationId, lookupKey });
    if (!records || signal.aborted) return { complete: false, records: [] };
    const result = inspectStripeRefund(records, { ...scope, operationId, lookupKey }, visibleAt);
    if (!result.outcome) return { complete: true, records };
    const claims = { ...scope, evidence_class: 'keyed_readback', readback: refundFacts(records[0], lookupKey),
      receipt_id: randomUUID(), observed_at: new Date().toISOString(),
      complete: true, final: true, outcome: result.outcome, resource_reference: result.reference };
    if (!validReadback(claims, { lookupKey })) return { complete: false, records: [] };
    const signature = sign(null, ownerReceiptPayload(claims), readerPrivateKey).toString('base64');
    return { complete: true, records, receipt: { claims, signature } };
  };
}

// The reader signing key stays inside the trusted worker. Only create() accepts a
// write credential. Restarting a verifier requires no Stripe write access.
export function createStripeRefundTools({ apiBase = 'https://api.stripe.com',
  readKey = process.env.STRIPE_REFUND_READ_KEY, readerPrivateKey, resourceId, reviewerId,
  visibilityMs = 30000, timeoutMs = 5000, ...executor } = {}) {
  const base = validatedBaseUrl(apiBase);
  if (!base || base !== new URL(base).origin || !validKey(readKey)
      || readerPrivateKey?.type !== 'private' || readerPrivateKey.asymmetricKeyType !== 'ed25519') reject('INVALID_CONFIGURATION');
  const endpoint = base + '/v1/refunds';
  const publicKey = createPublicKey(readerPrivateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  const tools = createGovernedTools({ ...executor, bindings: { [name]: {
    revision: 'stripe-v1-' + sha256(base),
    describe: args => ({ action_type: 'refund', declared_goal: 'Refund a Stripe payment',
      systems_touched: ['Stripe'], reversible: false, input_summary: args }),
    ownerReceipt: { connector: name, resourceId, reviewerId, publicKey, visibilityMs, timeoutMs,
      query: readerQuery(endpoint, readKey, readerPrivateKey) },
  } } });

  return Object.freeze({
    async create(operationId, input, { writeKey, ...options } = {}) {
      if (!validKey(writeKey) || writeKey === readKey) reject('INVALID_CONFIGURATION');
      const original = jsonSnapshot(params(input), 32768);
      let createReply = { kind: 'no_reply', httpStatus: null, type: null, code: null, requestId: null };
      try {
        await tools.run(operationId, original, async (native, scope) => {
          const key = targetLookupKey(name, native.arguments);
          const form = new URLSearchParams({ ...payment(key), amount: String(key.amount),
            'metadata[osuite_operation_id]': operationId,
            'metadata[osuite_action_id]': scope.action_id,
            'metadata[osuite_input_digest]': scope.input_digest });
          const reply = await request(new URL(endpoint), writeKey, AbortSignal.timeout(timeoutMs), form, operationId);
          createReply = describeReply(reply, readKey, writeKey);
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
