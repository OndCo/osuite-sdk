import { canonicalJson, createApiClient, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';
import { readStripe, stripeOptions } from './refundStripe.mjs';
import { accountKey, readStatements } from './camt.mjs';
import { distinct } from './payments.mjs';

const endpoint = '/api/reconciliation';
export const approved = a => ['released', 'completed', 'unknown'].includes(a.state);
const money = a => a.currency + ':' + a.amount_minor;
const iso = ms => new Date(ms).toISOString();
const digest = key => sha256(canonicalJson(key));
const fields = ['external_id', 'kind', 'amount_minor', 'currency', 'occurred_at', 'action_id', 'account_last4'];

function group(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(row);
  }
  return groups;
}

export function compareActions(rows, actions, period, types = []) {
  const ids = new Map(actions.map(a => [a.action_id, a]));
  const keys = group(actions.filter(a => a.key_digest), a => a.key_digest);
  const used = new Set(), results = new Map(), notes = [];
  let matched = 0;
  function record(r, kind, action) {
    const { external_id, amount_minor, currency, occurred_at, account_last4 = null } = r;
    results.set(r, { external_id, kind, amount_minor, currency, occurred_at, action_id: action?.action_id ?? null, account_last4 });
  }
  const linked = new Map(), missing = [];
  for (const r of rows) if (ids.has(r.id)) linked.set(r, ids.get(r.id));
  const reserved = new Set(linked.values());
  const indirect = rows.filter(r => !linked.has(r));
  for (const [key, entries] of group(indirect, r => r.key && digest(r.key))) {
    const candidates = keys.get(key);
    if (!candidates) continue;
    const grants = candidates.filter(approved);
    const available = grants.filter(a => !reserved.has(a));
    const exact = group(available, money);
    const rest = [];
    // Reserve equal amounts before pairing differences within this business ID.
    for (const r of entries.slice(0, available.length)) {
      const a = exact.get(money(r))?.pop();
      if (a) linked.set(r, a);
      else rest.push(r);
    }
    const unused = Array.from(exact.values()).flat();
    for (const r of rest) linked.set(r, unused.pop());
    for (const r of entries.slice(available.length)) linked.set(r, grants[0] ?? candidates[0]);
  }
  // ID precedence assigns the action. Only time order decides which occurrence is a repeat.
  for (const r of rows) {
    const a = linked.get(r);
    if (!a) { missing.push(r); continue; }
    if (!approved(a)) record(r, 'denied_but_happened', a);
    else if (used.has(a)) record(r, 'twice', a);
    else if (money(r) !== money(a)) record(r, 'amount_differs', a);
    else matched++;
    used.add(a);
  }
  const remaining = group(actions.filter(a => approved(a) && !used.has(a)), money);
  for (const r of missing) {
    const same = remaining.get(money(r)) ?? [];
    if (same.length === 1) {
      const a = same.pop();
      used.add(a);
      record(r, 'possible_match', a);
    } else {
      record(r, 'no_approval');
      if (same.length) notes.push(JSON.stringify(r.external_id) + ' has ' + same.length + ' approvals with this amount and currency.');
    }
  }
  const items = rows.filter(r => results.has(r)).map(r => results.get(r));
  const unchecked = period.system === 'bank' && !types.length ? ['not_found'] : [];
  for (const a of actions) {
    if (used.has(a) || a.state !== 'completed' || a.registered_at < period.period_from
        || period.gaps.some(g => g.from <= a.registered_at && a.registered_at <= g.to)) continue;
    if (!types.includes(a.action_type) && !(period.system === 'stripe' && a.systems.includes('stripe'))) continue;
    items.push({ external_id: null, kind: 'not_found', amount_minor: a.amount_minor, currency: a.currency,
      occurred_at: a.registered_at, action_id: a.action_id, account_last4: null });
  }
  return { matched, items, unchecked, notes };
}

async function stripe(args) {
  const options = stripeOptions(args);
  if (/^\d{4}-\d\d-\d\d$/.test(args.to)) options.to += 999;
  const { refunds, source } = await readStripe(options, true).catch(error => {
    error.message = 'Not checked. ' + error.message;
    throw error;
  });
  const rows = [];
  for (const r of refunds) {
    if (['failed', 'canceled', 'cancelled'].includes(r.status)) continue;
    if (!['pending', 'requires_action', 'succeeded'].includes(r.status)) throw usage('Not checked. Unknown Stripe status.');
    rows.push({ external_id: r.id, id: r.actionId, key: r.refund_id, amount_minor: Number(r.amount),
      currency: r.currency, occurred_at: r.created, pending: r.status !== 'succeeded' });
  }
  return { system: 'stripe', period_from: source.from, period_to: source.to, gaps: [], rows,
    source: options.mode + '-' + digest(options.key).slice(0, 16) };
}

function bankTime(time) {
  return iso(Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(time) ? time : time + 'Z'));
}

function bank(args) {
  if (!args.statement?.length || args.statement.length > 31) throw usage('Supply one to 31 --statement files.');
  const { statements, transactions } = readStatements(args.statement, true);
  const owner = statements[0].owner;
  const label = accountKey(args.source);
  if (statements.some(s => s.owner !== owner)) throw usage('Check one bank account at a time.');
  if (label?.includes(owner) || transactions.some(t => t.bank.account && label?.includes(t.bank.account))) {
    throw usage('Keep account numbers out of --source.');
  }
  for (const s of statements) {
    s.start = bankTime(s.fromTime ?? s.from + 'T00:00:00Z');
    const end = s.toTime ?? s.to + 'T23:59:59Z';
    s.end = bankTime(end.replace(/T23:59:59(?=Z|[+-]|$)/, 'T23:59:59.999'));
    if (s.start > s.end) throw usage('Check the statement period.');
  }
  statements.sort((a, b) => a.start.localeCompare(b.start));
  const period_from = statements[0].start;
  let period_to = period_from;
  const gaps = [], rows = [], seen = new Map();
  for (const s of statements) {
    if (Date.parse(s.start) > Date.parse(period_to) + 1) {
      gaps.push({ from: iso(Date.parse(period_to) + 1), to: iso(Date.parse(s.start) - 1) });
    }
    if (s.end > period_to) period_to = s.end;
  }
  for (const { bank: b, bookedTime, credit, batch, overlap, statement } of distinct(transactions)) {
    if (credit) continue;
    const s = statement.summary;
    if (!b.booked || !Number.isSafeInteger(Number(b.amount))) throw usage('Not checked. Verify booked amounts and dates.');
    const occurred_at = bankTime(bookedTime ?? b.booked + 'T00:00:00Z');
    if (occurred_at < s.start || occurred_at > s.end) throw usage('Not checked. Verify booking times against the statement period.');
    if (batch || overlap || b.status !== 'BOOK') {
      s.incomplete = true;
      continue;
    }
    const ref = b.bank_reference;
    const id = ref && ![owner, b.account, b.end_to_end_id].some(v => v && accountKey(ref).includes(accountKey(v)))
      ? ref : 'bank_' + digest([occurred_at, b.currency, String(b.amount), ref, b.end_to_end_id, b.account]);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    rows.push({ external_id: n === 1 ? id : id + '#' + n, key: b.end_to_end_id, amount_minor: Number(b.amount),
      currency: b.currency, occurred_at, account_last4: b.account?.length > 4 ? b.account.slice(-4) : null });
  }
  for (const s of statements) if (s.incomplete || s.balance === 'differs') gaps.push({ from: s.start, to: s.end });
  return { system: 'bank', period_from, period_to, gaps, rows, source: 'bank-' + digest(owner).slice(0, 16) };
}

function validMoney(a) {
  return (a.key_digest === null || /^[0-9a-f]{64}$/.test(a.key_digest)) && a.amount_minor > 0
    && Array.isArray(a.systems) && Number.isSafeInteger(a.amount_minor) && /^[A-Z]{3}$/.test(a.currency);
}

const instant = t => typeof t === 'string' && Number.isFinite(Date.parse(t));
function validChange(a) {
  return typeof a.by_person === 'boolean' && [a.approved_at, a.released_at, a.ended_at].every(t => t === null || instant(t))
    && instant(a.registered_at) && typeof a.values_complete === 'boolean' && Array.isArray(a.values)
    && a.values.length <= 64 && a.values.every(v => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v));
}

export async function readActions(client, period, view) {
  const query = new URLSearchParams({ from: iso(Date.parse(period.period_from) - 7 * 86400000), to: period.period_to });
  if (view) query.set('view', view);
  const actions = [], cursors = new Set(), ids = new Set();
  for (;;) {
    const { ok, body } = await client.request('GET', endpoint + '/actions?' + query);
    const cursor = body?.next_cursor;
    const failed = () => usage('Not checked. Could not read the full Studio action list.');
    if (view && ok && body?.view !== view) throw usage('Not checked. Studio did not return view=changes.');
    if ((view && !ok) || !Array.isArray(body?.items) || (cursor !== null && (!cursor || typeof cursor !== 'string' || cursors.has(cursor)))) throw failed();
    for (const a of body.items) {
      if (typeof a?.action_id !== 'string' || !a.action_id || ids.has(a.action_id)
          || typeof a.action_type !== 'string' || !Number.isFinite(Date.parse(a.registered_at))
          || !(view ? validChange(a) : validMoney(a))
          || !(approved(a) || ['waiting', 'denied', 'revoked', 'expired'].includes(a.state))) throw failed();
      ids.add(a.action_id);
      actions.push({ ...a, registered_at: iso(Date.parse(a.registered_at)) });
    }
    if (cursor === null) return actions;
    cursors.add(cursor);
    query.set('cursor', cursor);
  }
}

export function studioClient() {
  const { OSUITE_BASE_URL: baseUrl, OSUITE_API_KEY: apiKey } = process.env;
  if (!validatedBaseUrl(baseUrl) || !apiKey || apiKey === process.env.STRIPE_REFUND_READ_KEY) throw usage('Set OSUITE_BASE_URL and OSUITE_API_KEY.');
  let refused = null;
  const client = createApiClient({ baseUrl, apiKey }, { timeoutMs: 15000, maxResponseBytes: 1048576, async fetchImpl(url, init) {
    const response = await fetch(url, init);
    // The shared client drops the body of a refused request. Keep the name of the refused field.
    refused = response.status === 400 ? (await response.clone().json().catch(() => null))?.field : null;
    return response;
  } });
  return { request: client.request, refusedField: () => refused };
}

export function checkLabel(label) {
  const apiKey = process.env.OSUITE_API_KEY;
  if (!label.trim() || label.length > 80 || label.includes(apiKey) || label.includes(process.env.STRIPE_REFUND_READ_KEY || '\0')) {
    throw usage('Choose a short account label without credentials.');
  }
}

export async function sendReport(client, body) {
  const response = await client.request('POST', endpoint, body);
  if (response.status === 403) throw usage('Nothing was reported. Use an Admin API key. Agents hold Member keys, which cannot report a check.');
  const field = client.refusedField?.();
  if (typeof field === 'string' && /^[\w./-]{1,128}$/.test(field)) throw usage('Invalid report field ' + field + '.');
  if (!response.ok || !response.body?.run_id) throw usage('Could not confirm the report in Studio.');
  return response.body;
}

export async function checkStudio({ command, args, opts }, io) {
  const client = studioClient();
  const { rows, source, ...period } = command === 'refunds' ? await stripe(args) : bank(args);
  const label = args.source ?? source;
  checkLabel(label);
  const actions = await readActions(client, period);
  rows.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  const { matched, items, unchecked, notes } = compareActions(rows, actions, period, args['action-type']);
  const complete = !period.gaps.length, ok = complete && !items.length;
  const result = { ...period, read: rows.length, matched, complete, items };
  for (const r of rows) if (r.pending) notes.push(r.external_id + ' is still processing.');
  for (const g of period.gaps) notes.push('Not checked from ' + g.from + ' through ' + g.to + '.');
  if (unchecked.length) notes.push('Not checked for completed OSuite actions missing from the statement.');
  let reported_fields = null, run = null;
  if (args.report) {
    if (items.length > 1000) throw usage('More than 1,000 items. Check a shorter period to report.');
    const body = { schema_version: 'osuite.reconciliation.v1', source: label, ...result, action_types: args['action-type'] ?? [] };
    reported_fields = [...Object.keys(body), ...fields.map(f => 'items.' + f), 'gaps.from', 'gaps.to'];
    if (!opts.json) io.line('Sending to Studio: ' + reported_fields.join(', '));
    run = await sendReport(client, body);

  }
  process.exitCode = !complete ? 2 : ok ? 0 : 1;
  if (opts.json) {
    for (const note of notes) process.stderr.write(note + '\n');
    return io.data({ ok, ...result, unchecked, reported_fields, run });
  }
  io.line(period.system + ' · ' + period.period_from + ' – ' + period.period_to + ' · ' + rows.length + ' read, ' + matched + ' matched.');
  for (const i of items.slice(0, Number(args.limit ?? 20))) {
    io.line([i.occurred_at, i.external_id && JSON.stringify(i.external_id), i.amount_minor, i.currency + ' minor units',
      i.kind, i.action_id, i.account_last4 && '…' + i.account_last4].filter(Boolean).join(' · '));
  }
  if (items.length > Number(args.limit ?? 20)) io.line(items.length + ' differences. Use --json to see all.');
  if (run) io.line('Reported to Studio. ' + run.new_items + ' new, ' + run.known_items + ' known, ' + run.resolved_items + ' no longer reported.');
  for (const note of notes) io.line(note);
}
