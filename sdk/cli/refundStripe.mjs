import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { isObject } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';
import { currencyCode, jsonFields, limits, whole } from './refundInput.mjs';

export function timestamp(value, end) {
  const match = /^(\d{4}-\d\d-\d\d)(?:T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))?$/.exec(value);
  const ms = Date.parse(value);
  if (!match || !Number.isFinite(ms) || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
    throw usage('Use a valid UTC date or a full timestamp with a time zone for --from and --to.');
  }
  if (end && !match[2]) return ms + 86_399_000;
  // Date.parse discards sub-millisecond digits. Never include the preceding
  // whole second when the lower bound is just after it.
  return !end && /\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(value) ? ms + 1 : ms;
}

export function stripeOptions(args) {
  if (!args.from) throw usage('Choose a start date with --from.');
  const from = timestamp(args.from, false), to = args.to ? timestamp(args.to, true) : Date.now();
  if (from > to) throw usage('Choose a start time at or before the end time.');
  const key = process.env.STRIPE_REFUND_READ_KEY;
  const mode = /^rk_(test|live)_[!-~]+$/.exec(key)?.[1];
  if (!mode) throw usage('Set STRIPE_REFUND_READ_KEY to a restricted rk_test_ or rk_live_ key with charge_read. Full access sk_ keys can move money.');
  const base = process.env.OSUITE_STRIPE_API_BASE;
  if (base !== undefined) {
    const port = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{1,5})$/.exec(base)?.[1];
    if (!Number(port) || Number(port) > 65535) throw usage('Use a loopback HTTP address with an explicit port for OSUITE_STRIPE_API_BASE.');
  }
  return { key, mode, from, to, base: base ?? 'https://api.stripe.com', field: args['id-field'] ?? 'refund_id' };
}

function failure(message, details = {}) {
  return Object.assign(new Error(message), { code: 'STRIPE_READ_FAILED', next: ['osuite help refunds check'],
    hint: 'Check the Stripe connection and date range.', ...details });
}
const invalid = () => failure('Stripe returned an incomplete or invalid refund list.');

// A single GET, including the response body, has one deadline. Never follow a
// Location header or send the credential to a URL supplied in a response.
function request(url, key) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(failure('Could not read the Stripe refund list.', { retryable: true }));
    const headers = { Authorization: 'Bearer ' + key };
    transport.get(url, { headers, agent: false, signal: AbortSignal.timeout(limits.timeoutMs) }, res => {
      res.on('error', unavailable);
      const status = res.statusCode;
      if (status !== 200) {
        resolve({ status, retryAfter: res.headers['retry-after'] });
        res.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > limits.pageBytes) {
          reject(invalid());
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          const page = JSON.parse(text);
          for (const { name, number, duplicate } of jsonFields(text)) {
            if (duplicate || (number && (name === 'amount' || name === 'created') && !/^\d+$/.test(number))) throw invalid();
          }
          resolve({ status, page });
        } catch { reject(invalid()); }
      });
    }).on('error', unavailable);
  });
}

async function getPage(url, key) {
  for (let attempt = 0; ; attempt++) {
    const { status, page, retryAfter } = await request(url, key);
    if (status === 200) return page;
    if (status === 401 || status === 403) {
      throw failure('Stripe rejected access. Use a restricted key with Charges read permission (charge_read).',
        { status, code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', hint: 'Check the key in the Stripe Dashboard.' });
    }
    if (status !== 429 && (status < 500 || status > 599)) throw failure('Stripe did not return the refund list.');
    const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    const wait = Math.max(250 * 2 ** attempt, delay || 0);
    if (attempt >= limits.retries || wait > limits.maxWaitMs) {
      throw failure('Stripe could not return the refund list. Try again later.', { status, retryAfter, retryable: true });
    }
    await sleep(wait);
  }
}

function paymentId(value, type) {
  if (value == null) return null;
  const id = value.object === type ? value.id : value;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_]+$/.test(id)) throw invalid();
  return id;
}

// https://docs.stripe.com/api/refunds/object — keep only the requested metadata value.
// The status can be null. A new or missing status never contributes to a total.
function refund(raw, field, start, end) {
  if (raw?.object !== 'refund') throw invalid();
  const { id, amount, created, metadata, status = null } = raw;
  const currency = currencyCode(raw.currency);
  if (!currency) {
    if (!/^[a-z]{3}$/.test(raw.currency)) throw invalid();
    throw usage('This period has a refund in ' + raw.currency.toUpperCase() + ', which this command cannot compare. Choose a period without it.');
  }
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_]+$/.test(id)
    || !Number.isSafeInteger(amount) || amount <= 0 || (whole(currency) && amount % 100 !== 0)
    || !Number.isSafeInteger(created) || created < start || created > end
    || (status !== null && typeof status !== 'string')
    || (metadata != null && !isObject(metadata))) throw invalid();
  const hasId = metadata && Object.hasOwn(metadata, field);
  if (hasId && typeof metadata[field] !== 'string') throw invalid();
  const refund_id = hasId ? metadata[field] : null;
  return { id, refund_id, status, amount: BigInt(amount), currency, created: new Date(created * 1000).toISOString(),
    charge: paymentId(raw.charge, 'charge'), payment_intent: paymentId(raw.payment_intent, 'payment_intent') };
}

// Stripe timestamps are integer seconds. Use one fixed, inclusive window for all pages and retries.
export async function readStripe({ key, mode, from, to, base, field }, studio = false) {
  const start = Math.ceil(from / 1000), end = Math.floor(to / 1000);
  const url = new URL('/v1/refunds', base);
  url.search = new URLSearchParams({ 'created[gte]': start, 'created[lte]': end, limit: limits.page });
  const refunds = [], seen = new Set();
  for (;;) {
    const page = await getPage(url, key);
    if (page?.object !== 'list' || !Array.isArray(page.data) || typeof page.has_more !== 'boolean'
      || page.data.length > limits.page || (page.has_more && !page.data.length)) throw invalid();
    for (const raw of page.data) {
      const item = refund(raw, field, start, end);
      if (studio && typeof raw.metadata?.osuite_action_id === 'string') item.actionId = raw.metadata.osuite_action_id;
      if (seen.has(item.id) || Object.values(item).some(value => typeof value === 'string' && value.includes(key))) throw invalid();
      seen.add(item.id);
      refunds.push(item);
    }
    if (refunds.length > limits.refunds || (refunds.length === limits.refunds && page.has_more)) {
      throw failure('The list exceeds 20,000 refunds. Choose a shorter date range.');
    }
    if (!page.has_more) break;
    url.searchParams.set('starting_after', refunds.at(-1).id);
  }
  return { refunds, source: { system: 'stripe', mode, from: new Date(from).toISOString(), to: new Date(to).toISOString(),
    read_at: new Date().toISOString(), refunds_read: refunds.length } };
}
