import { accessSync, closeSync, constants, linkSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { usage } from './errors.mjs';
import { shell } from './handoff.mjs';
import { formatMoney, readInput } from './refundInput.mjs';

const messages = {
  not_found: 'No refund matched in this period.',
  id_missing_in_stripe: 'No ID matched. The following refunds match only by payment, amount and currency.',
  stripe_refund_differs: 'No linked refund has the Stripe refund ID in the file.',
  failed: 'All linked refunds failed or were canceled.',
  still_pending: 'A refund is pending or needs action.',
  unknown_status: 'A refund has an unknown status and is excluded from the total.',
  refunded_more_than_once: 'Stripe shows more than one active refund.',
  amount_differs: 'The refund total differs from the recorded amount.',
  currency_differs: 'The currency differs.',
  payment_differs: 'The payment differs.',
  over_limit: 'The refund total exceeds the approved limit.',
  recorded_more_than_once: 'The file repeats this refund ID or its Stripe refund ID.',
  not_in_file: 'This Stripe refund has no entry in the file.',
};

const pending = r => r.status === 'pending' || r.status === 'requires_action';
const active = r => pending(r) || r.status === 'succeeded';
const failed = r => r.status === 'failed' || r.status === 'canceled';
const candidateKey = (payment, r) => [payment, r.currency, r.amount].join(':');

function summarize(linked) {
  const findings = [];
  if (linked.every(failed)) findings.push('failed');
  if (linked.some(pending)) findings.push('still_pending');
  if (linked.some(r => !active(r) && !failed(r))) findings.push('unknown_status');
  const valid = linked.filter(active);
  if (!valid.length) return { findings };
  if (valid.length > 1) findings.push('refunded_more_than_once');
  const currency = valid.every(r => r.currency === valid[0].currency) ? valid[0].currency : null;
  const total = currency ? valid.reduce((sum, r) => sum + r.amount, 0n) : null;
  const payments = [valid[0].charge, valid[0].payment_intent].filter(id =>
    id && valid.every(r => r.charge === id || r.payment_intent === id));
  return { findings, currency, total, payments };
}

function compare(row, summary) {
  const { currency, total, payments } = summary;
  const findings = [...summary.findings];
  if (!payments) return findings;
  if (row.payment && !payments.includes(row.payment)) findings.push('payment_differs');
  if (currency !== row.currency) findings.push('currency_differs');
  else {
    if (total !== row.amount) findings.push('amount_differs');
    if (row.limit !== null && total > row.limit) findings.push('over_limit');
  }
  return findings;
}

function reconcile(rows, refunds) {
  const counts = { matched: 0, ...Object.fromEntries(Object.keys(messages).map(code => [code, 0])) };
  const items = [];
  const frequencies = new Map(), owners = new Map(), linked = new Map(), candidates = new Map();
  const remaining = new Set(), suggested = new Set();
  function append(index, key, refund) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(refund);
  }
  for (const row of rows) {
    frequencies.set(row.refund_id, (frequencies.get(row.refund_id) ?? 0) + 1);
    if (row.stripe_refund_id) {
      if (!owners.has(row.stripe_refund_id)) owners.set(row.stripe_refund_id, new Set());
      owners.get(row.stripe_refund_id).add(row.refund_id);
    }
  }
  // An explicit Stripe ID takes precedence over conflicting metadata. Additional
  // attempts with the same customer ID still count, even on later pages.
  for (const r of refunds) {
    const ids = owners.get(r.id);
    if (ids) for (const id of ids) append(linked, id, r);
    else if (frequencies.has(r.refund_id)) append(linked, r.refund_id, r);
    else {
      remaining.add(r);
      if (active(r)) for (const payment of [r.payment_intent, r.charge]) {
        if (payment) append(candidates, candidateKey(payment, r), r);
      }
    }
  }
  function add(refund_id, row, findings, stripe) {
    for (const code of findings) counts[code]++;
    const recorded = row ? { amount: formatMoney(row.amount, row.currency), currency: row.currency, payment: row.payment,
      limit: row.limit === null ? null : formatMoney(row.limit, row.currency), stripe_refund_id: row.stripe_refund_id } : null;
    items.push({ refund_id, line: row?.line ?? null, findings, recorded, stripe });
  }
  const summaries = new Map();
  for (const row of rows) {
    const id = row.refund_id;
    let stripe = linked.get(id) ?? [];
    let findings;
    if (stripe.length) {
      if (!summaries.has(id)) summaries.set(id, summarize(stripe));
      findings = compare(row, summaries.get(id));
      if (row.stripe_refund_id && !stripe.some(r => r.id === row.stripe_refund_id)) findings.push('stripe_refund_differs');
    } else {
      stripe = candidates.get(candidateKey(row.payment, row)) ?? [];
      if (stripe.length) suggested.add(stripe);
      findings = [stripe.length ? 'id_missing_in_stripe' : 'not_found'];
    }
    if (frequencies.get(id) > 1 || owners.get(row.stripe_refund_id)?.size > 1) findings.push('recorded_more_than_once');
    if (findings.length) add(id, row, findings, stripe);
    else counts.matched++;
  }
  for (const group of suggested) for (const r of group) remaining.delete(r);
  for (const r of remaining) add(r.refund_id, null, ['not_in_file'], [r]);
  // Refunds can be shared by several rows. Project each one only once.
  for (const r of refunds) {
    delete r.refund_id;
    r.amount = formatMoney(r.amount, r.currency);
  }
  return { counts, items };
}

function describe(report, total, output) {
  const { input, counts, source, items, next } = report;
  const quantity = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
  const lines = ['Checked ' + quantity(input.records, 'record') + ' against ' + quantity(source.refunds_read, 'Stripe refund') + '. ' +
    counts.matched + ' matched. ' + total + (total === 1 ? ' entry needs review.' : ' entries need review.')];
  for (const { line, refund_id, recorded, findings, stripe } of items) {
    const label = [line && 'Line ' + line, refund_id && JSON.stringify(refund_id)].filter(Boolean).join(' · ');
    lines.push('', (label ? label + '  ' : '') + findings.map(code => messages[code]).join(' '));
    if (recorded) {
      const r = recorded;
      lines.push('  The file shows ' + r.amount + ' ' + r.currency + (r.payment ? ' for ' + r.payment : '') +
        (r.limit ? ' with a limit of ' + r.limit + ' ' + r.currency : '') + (r.stripe_refund_id ? ' (' + r.stripe_refund_id + ')' : '') + '.');
    }
    for (const r of stripe) {
      const status = active(r) || failed(r) ? r.status.replaceAll('_', ' ') : 'unknown';
      lines.push('  Stripe shows ' + r.id + ' for ' + r.amount + ' ' + r.currency + ' (' +
        [status, r.payment_intent, r.charge, r.created].filter(Boolean).join(', ') + ').');
    }
  }
  if (output) lines.push('', 'The full report was saved to ' + JSON.stringify(output) + '.');
  else if (next) lines.push('', 'Save all findings with ' + next);
  lines.push('', 'This report is unsigned. It shows only what this ' + source.mode + ' key could read at ' + source.read_at + '.',
    'A successful refund does not prove that the money reached the customer’s account.');
  return lines.join('\n');
}

const outputError = () => usage('Choose a new report file in a writable directory.');

function save(path, report, command) {
  // Publish the complete file without replacing a path created during the read.
  const temp = join(dirname(path), '.' + command + '-' + randomUUID());
  let fd;
  try {
    fd = openSync(temp, 'wx', 0o600);
    // Repeated rows can share many refunds. Avoid one huge JSON string.
    const { items, ...header } = report;
    try {
      writeFileSync(fd, JSON.stringify(header).slice(0, -1) + ',"items":[');
      items.forEach((item, i) => writeFileSync(fd, (i ? ',' : '') + JSON.stringify(item)));
      writeFileSync(fd, ']}\n');
    } finally { closeSync(fd); }
    linkSync(temp, path);
  } catch { throw outputError(); }
  finally {
    if (fd !== undefined) try { unlinkSync(temp); } catch {}
  }
}

function nextCommand(args, opts, source) {
  const options = ['columns', 'id-field', 'limit'].flatMap(k => args[k] ? ['--' + k, args[k]] : []);
  const file = args._[0];
  return shell('osuite', 'refunds', 'check', ...(opts.project ? ['-C', process.cwd()] : []),
    '--from', source.from, '--to', source.to, ...options, '-o', 'refunds-' + Date.now() + '.json',
    ...(opts.json ? ['--json'] : []), '--', file);
}

export async function checkRefunds({ args, entry, opts }, io) {
  const limit = Number(args.limit ?? 20);
  if (args._.length !== 1 || !limit || typeof opts.json === 'string' || opts.workspace || opts['base-url']) throw usage(entry.usage);
  const { readStripe, stripeOptions } = await import('./refundStripe.mjs');
  const options = stripeOptions(args);
  const { input, rows } = readInput(args._[0], args.columns);
  checkOutput(args.output);
  const { source, refunds } = await readStripe(options);
  const { counts, items } = reconcile(rows, refunds);
  reportCheck({ args, opts, io, source, input, counts, items }, 'refunds', nextCommand, describe);
}

export function checkOutput(output) {
  if (output) {
    let existing;
    try {
      existing = lstatSync(output, { throwIfNoEntry: false });
      accessSync(dirname(output), constants.W_OK);
    }
    catch { throw outputError(); }
    if (existing) throw usage('The report file already exists. Choose a new file.');
  }
}

export function reportCheck({ args, opts, io, source, input, counts, items, ok = !items.length, order }, command, nextCommand, describe) {
  const limit = Number(args.limit ?? 20);
  const report = { ok, source, input, counts, items, has_more: false, next: null };
  if (args.output) save(args.output, report, command);
  if (order && !opts.json) items.sort(order);
  if (items.length > limit) {
    report.items = items.slice(0, limit);
    report.has_more = true;
    report.next = nextCommand(args, opts, source);
  }
  if (!report.ok) process.exitCode = 1;
  io.data(report, opts.json ? undefined : describe(report, items.length, args.output));
}
