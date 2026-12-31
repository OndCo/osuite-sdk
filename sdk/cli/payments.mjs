import { basename } from 'node:path';
import { usage } from './errors.mjs';
import { shell } from './handoff.mjs';
import { readInput } from './refundInput.mjs';
import { checkOutput, reportCheck } from './refunds.mjs';
import { accountKey, amountOf, currencyCode, display, maxBytes, readStatements, shift, validDay } from './camt.mjs';

const messages = {
  not_in_file: ['unrecorded debits', 'This booked debit has no entry in the file.'],
  paid_more_than_once: ['repeated payments', 'The statements show more than one booked debit that was not returned in full.'],
  amount_differs: ['amount differences', 'The amount differs from the amount in the file.'],
  currency_differs: ['currency differences', 'The currency differs from the currency in the file.'],
  account_differs: ['account differences', 'The recipient account differs from the one in the file.'],
  returned: ['full returns', 'The payment was returned in full.'],
  partly_returned: ['return amount differences', 'The returned amount does not equal the full payment.'],
  return_not_linked: ['unlinked returns', 'This return could not be linked to a payment.'],
  still_pending: ['pending payments', 'The payment is still pending.'],
  batch_not_itemised: ['incomplete batch details', 'The transaction details do not account for the entire batch.'],
  unknown_status: ['unknown statuses', 'The statement gives no recognised booking status for this entry.'],
  statement_overlaps: ['statement overlaps', 'Overlapping statements lack enough identifying information to tell whether these are separate entries.'],
  recorded_more_than_once: ['duplicate records', 'The file repeats this payment ID.'],
  id_missing_in_statement: ['possible matches', 'No ID matched. These are possible matches by account, amount and currency only.'],
  outside_period: ['dates outside coverage', 'The payment date falls outside the supplied statement periods.'],
  not_found: ['payments without a match', 'No payment matched in the supplied statements.'],
  account_not_shown: ['missing recipient accounts', 'The statement omits the recipient account.'],
};

const required = ['payment_id', 'amount', 'currency', 'account'];
const fields = [...required, 'reference', 'date'];
function record(values, line) {
  const invalid = key => { throw usage('Check line ' + line + ', column ' + key + '.'); };
  const [payment_id, raw, code, destination, reference, date] = values.map((v, i) => {
    if (v == null || v === '') return null;
    if (typeof v !== 'string') invalid(fields[i]);
    return v;
  });
  if (!payment_id?.trim()) invalid('payment_id');
  const currency = currencyCode(code);
  if (!currency) invalid('currency');
  const amount = amountOf(raw, currency);
  if (!amount) invalid('amount');
  const account = accountKey(destination);
  if (!account?.trim()) invalid('account');
  if (date && !validDay(date)) invalid('date');
  return { line, payment_id, amount, currency, account, reference, date };
}

function lowerBound(list, before) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (before(list[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function coverage(statements) {
  const periods = [], gaps = [];
  for (const { from, to } of [...statements].sort((a, b) => a.from.localeCompare(b.from))) {
    const last = periods.at(-1);
    if (!last || Date.parse(from) > Date.parse(last.to) + 86_400_000) {
      if (last) gaps.push({ from: shift(last.to, 1), to: shift(from, -1) });
      periods.push({ from, to });
    } else if (to > last.to) last.to = to;
  }
  return { gaps, includes: date => periods[lowerBound(periods, p => p.to < date)]?.from <= date };
}

function append(map, key, item) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(item);
}

const key = (...parts) => JSON.stringify(parts);
const candidateKey = (r, account = r.account) => key(account, r.currency, String(r.amount));
const unknown = tx => !['BOOK', 'PDNG'].includes(tx.bank.status);

// Preserve multiplicity within one statement, including equal batch amounts.
// Only collapse the corresponding occurrence in a different statement.
export function distinct(transactions) {
  const seen = new Map(), ambiguous = new Map(), result = [];
  let previous, occurrences;
  for (const tx of transactions) {
    const { statement, bank: b } = tx;
    if (previous !== statement) {
      occurrences = new Map();
      previous = statement;
    }
    const group = key(statement.owner, b.booked, b.currency, b.booked_amount ?? display(b), tx.credit);
    if (b.bank_reference && b.booked) {
      const id = key(group, b.bank_reference);
      const n = (occurrences.get(id) ?? 0) + 1;
      occurrences.set(id, n);
      const occurrence = key(id, n);
      const earlier = seen.get(occurrence);
      if (earlier) {
        // The same transfer can appear first as pending and later as booked.
        if ((b.status === 'BOOK' && earlier.bank.status === 'PDNG') ||
            (b.status === earlier.bank.status && !earlier.paymentId && tx.paymentId)) Object.assign(earlier, tx);
        continue;
      }
      seen.set(occurrence, tx);
    }
    append(ambiguous, key(group, tx.paymentId ?? b.end_to_end_id ?? b.account), tx);
    result.push(tx);
  }
  for (const group of ambiguous.values()) {
    if (group.length < 2) continue;
    const uncertain = group.find(t => !t.bank.bank_reference || !t.bank.booked);
    if (!uncertain) continue;
    if (group.some(t => t.statement !== uncertain.statement)) {
      for (const tx of group) tx.overlap = true;
    }
  }
  return result;
}

// Apply each booked credit once. Keep the last debit available for excess
// credits when no further attempt has been booked.
const full = tx => tx.refunded === tx.bank.amount;
function pairReturns(transactions) {
  const open = new Map(), cursors = new Map();
  const byId = t => key(t.statement.owner, 'id', t.bank.end_to_end_id ?? t.paymentId, t.bank.currency);
  const byRef = t => key(t.statement.owner, 'ref', t.bank.bank_reference, t.bank.currency);
  // Only build queues for IDs or references that actually occur on credits.
  for (const tx of transactions) {
    if (!tx.credit || tx.bank.status !== 'BOOK' || tx.batch || tx.overlap) continue;
    if (tx.bank.end_to_end_id) tx.returnKey = byId(tx);
    else if (tx.returned && tx.bank.bank_reference) tx.returnKey = byRef(tx);
    if (tx.returnKey) open.set(tx.returnKey, []);
  }
  if (!open.size) return;
  function nextDebit(k, exact) {
    const queue = open.get(k);
    if (!queue) return;
    let next = cursors.get(queue) ?? 0;
    while (next < queue.length && (exact ? queue[next].refunds : queue[next].refunded >= queue[next].bank.amount)) next++;
    cursors.set(queue, next);
    return queue[next] ?? (exact ? undefined : queue.at(-1));
  }
  const booked = transactions.filter(t => t.returnKey || (!t.credit && t.bank.status === 'BOOK' && !t.batch && !t.overlap));
  booked.sort((a, b) => (a.bank.booked ?? '').localeCompare(b.bank.booked ?? '') || Number(a.credit) - Number(b.credit));
  for (const tx of booked) {
    const { bank: b, returnKey } = tx;
    if (!tx.credit) {
      for (const k of [byId(tx), byRef(tx)]) if (open.has(k)) {
        open.get(k).push(tx);
        append(open, key(k, String(b.amount)), tx);
      }
      continue;
    }
    const debit = nextDebit(key(returnKey, String(b.amount)), true) ?? nextDebit(returnKey, false);
    if (!debit) continue;
    (debit.refunds ??= []).push(tx);
    debit.refunded = (debit.refunded ?? 0n) + b.amount;
    tx.paired = true;
  }
}

// Keep whole tokens in a trie so invoices with a common prefix share the lookup.
const tokens = /[\p{L}\p{N}\p{M}_-]+|\s+|[^\s]/gu;
const amountsOf = tx => [tx.bank, ...tx.fx];
const keysOf = tx => amountsOf(tx).map(a => candidateKey(a, tx.bank.account));
function referenceOwner(index, tx) {
  if (!tx.notes.length || !index.size) return;
  let owner;
  for (const k of keysOf(tx)) {
    const root = index.get(k);
    if (!root) continue;
    for (const note of tx.notes) {
      const parts = note.match(tokens);
      for (let i = 0; i < parts.length; i++) {
        if (i && /[\p{L}\p{N}\p{M}_-]$/u.test(parts[i - 1])) continue;
        let refs = root;
        for (let j = i; (refs = refs.get(parts[j])); j++) {
          if (refs.id === undefined || (parts[j + 1] && /^[\p{L}\p{N}\p{M}_-]/u.test(parts[j + 1]))) continue;
          if (!refs.id || (owner && owner !== refs.id)) return null;
          owner = refs.id;
        }
      }
    }
  }
  return owner;
}

function identify(rows, transactions) {
  const frequencies = new Map(), references = new Map();
  for (const row of rows) {
    frequencies.set(row.payment_id, (frequencies.get(row.payment_id) ?? 0) + 1);
    if (!row.reference) continue;
    let refs = references;
    for (const token of [candidateKey(row), ...row.reference.match(tokens)]) {
      if (!refs.has(token)) refs.set(token, new Map());
      refs = refs.get(token);
    }
    refs.id = refs.id === undefined || refs.id === row.payment_id ? row.payment_id : null;
  }
  for (const tx of transactions) {
    if (tx.batch || tx.credit) continue;
    const id = tx.bank.end_to_end_id;
    tx.paymentId = frequencies.has(id) ? id : referenceOwner(references, tx);
  }
  return frequencies;
}

function project({ bank, fx, credit }, currency) {
  const foreign = fx.find(a => a.currency === currency);
  const item = { ...bank, amount: display(bank) };
  if (credit) item.credit = true;
  if (foreign) return { booked_amount: item.amount, booked_currency: bank.currency, ...item, amount: display(foreign), currency };
  return item;
}

function flags(group) {
  const findings = [];
  if (group.some(unknown)) findings.push('unknown_status');
  if (group.some(t => t.overlap)) findings.push('statement_overlaps');
  if (group.some(t => t.batch)) findings.push('batch_not_itemised');
  return findings;
}

function summarize(group) {
  const findings = flags(group), amounts = new Map(), accounts = new Set();
  const debits = group.filter(t => !t.batch && !t.credit);
  const booked = debits.filter(t => t.bank.status === 'BOOK');
  const active = booked.filter(t => !full(t));
  const pending = debits.filter(t => t.bank.status === 'PDNG');
  const credits = group.filter(t => t.credit && !t.batch);
  if (active.some(t => t.refunds)) findings.push('partly_returned');
  if (active.length > 1 && !findings.includes('statement_overlaps')) findings.push('paid_more_than_once');
  if (!active.length && !debits.some(unknown)) {
    if (pending.length) findings.push('still_pending');
    else if (booked.length && !credits.length) findings.push('returned');
  }
  // Once a retry succeeds, earlier returned attempts do not describe the payment.
  const comparable = active.length ? active : pending.length ? pending : booked;
  for (const tx of comparable) {
    accounts.add(tx.bank.account);
    for (const { currency, amount } of amountsOf(tx)) {
      const old = amounts.get(currency);
      amounts.set(currency, { count: (old?.count ?? 0) + 1, amount: !old || old.amount === amount ? amount : null });
    }
  }
  if (accounts.delete(null)) findings.push('account_not_shown');
  const returned = new Map();
  for (const { bank } of credits) returned.set(bank.currency, (returned.get(bank.currency) ?? 0n) + bank.amount);
  const evidence = group.flatMap(t => t.refunds ? [t, ...t.refunds] : t);
  return { findings, amounts, accounts, count: comparable.length, returned, evidence };
}

function compare(row, { findings, amounts, accounts, count, returned }) {
  const result = [...findings], match = amounts.get(row.currency);
  if (returned.size && !result.includes('partly_returned')) {
    result.push(!count && returned.size === 1 && returned.get(row.currency) === row.amount ? 'returned' : 'partly_returned');
  }
  if ((match?.count ?? 0) < count) result.push('currency_differs');
  if (match && match.amount !== row.amount) result.push('amount_differs');
  if (accounts.size > 1 || (accounts.size && !accounts.has(row.account))) result.push('account_differs');
  return result;
}

function reconcile(rows, transactions, includes) {
  const counts = { matched: 0, ...Object.fromEntries(Object.keys(messages).map(code => [code, 0])) };
  const items = [], fees = [], empty = new Map();
  function add(row, findings, evidence, fee = false) {
    if (!findings.length) { counts.matched++; return; }
    for (const code of findings) counts[code]++;
    const recorded = row && { amount: display(row), currency: row.currency, account: row.account, reference: row.reference, date: row.date };
    const bank = evidence.slice(0, 5).map(tx => project(tx, row?.currency));
    const item = { payment_id: row?.payment_id ?? bank[0]?.end_to_end_id ?? null, line: row?.line ?? null, findings, recorded, bank };
    if (evidence.length > 5 || findings.includes('id_missing_in_statement')) item.bank_total = evidence.length;
    if (findings.includes('statement_overlaps')) item.explanation = messages.statement_overlaps[1];
    if (findings.includes('not_found')) {
      const totals = empty.get(row.currency) ?? [];
      const n = totals.length - lowerBound(totals, a => a < row.amount);
      if (n) item.explanation = n + (n === 1 ? ' batch' : ' batches') + ' without details could include this payment.';
    }
    (fee ? fees : items).push(item);
  }

  const frequencies = identify(rows, transactions);
  const entries = distinct(transactions);
  pairReturns(entries);
  const candidates = new Map(), linked = new Map(), remaining = new Set();
  for (const tx of entries) {
    const { end_to_end_id: id, currency, amount, status } = tx.bank;
    if (tx.paired || (tx.credit && !tx.returned && !tx.batch && !frequencies.has(id) && !unknown(tx))) continue;
    if (tx.batch || tx.credit) {
      const ids = tx.batch ? [...tx.batch] : status === 'BOOK' ? [id] : [];
      const targets = ids.filter(k => frequencies.has(k));
      if (targets.length) {
        for (const target of targets) append(linked, target, tx);
        continue;
      }
      const findings = flags([tx]);
      if (tx.returned && !frequencies.has(id)) findings.push('return_not_linked');
      if (findings.length) add(null, findings, [tx]);
      if (tx.batch && tx.empty && !tx.credit && status === 'BOOK') append(empty, currency, amount);
    } else if (tx.paymentId) append(linked, tx.paymentId, tx);
    else {
      remaining.add(tx);
      if (!unknown(tx) && !full(tx)) for (const k of keysOf(tx)) append(candidates, k, tx);
    }
  }
  for (const totals of empty.values()) totals.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);

  const suggestions = new Map(), summaries = new Map();
  for (const row of rows) {
    const id = row.payment_id, group = linked.get(id), possible = candidates.get(candidateKey(row));
    let findings, evidence = [];
    if (group) {
      if (!summaries.has(id)) summaries.set(id, summarize(group));
      findings = compare(row, summaries.get(id));
      evidence = summaries.get(id).evidence;
    } else if (possible) {
      if (!suggestions.has(possible)) {
        for (const tx of possible) remaining.delete(tx);
        suggestions.set(possible, ['id_missing_in_statement', ...flags(possible)]);
      }
      evidence = possible;
      findings = [...suggestions.get(possible)];
    } else findings = [row.date && !includes(row.date) ? 'outside_period' : 'not_found'];
    if (frequencies.get(id) > 1) findings.push('recorded_more_than_once');
    add(row, findings, evidence);
  }
  for (const tx of remaining) {
    const findings = flags([tx]);
    if (tx.bank.status === 'BOOK') findings.push('not_in_file');
    if (findings.length) add(null, findings, [tx, ...(tx.refunds ?? [])], tx.fee);
  }
  return { counts, items: items.concat(fees), fees: new Set(fees) };
}

function priority(item, fees) {
  if (fees.has(item)) return 7;
  const has = code => item.findings.includes(code);
  if (has('not_in_file')) return 0;
  if (has('paid_more_than_once')) return 1;
  if (item.findings.some(code => code.endsWith('_differs'))) return 2;
  if (has('account_not_shown')) return 6;
  return has('not_found') || has('outside_period') ? 5 : 3;
}

function describe({ input, counts, items, source, next }, total, output, fees) {
  const lines = [];
  for (const s of source.statements) if (s.balance === 'differs') {
    const files = s.pages?.map(page => JSON.stringify(page.file)).join(', ') ?? JSON.stringify(s.file);
    lines.push('The booked entries in ' + files + ' for the account ending in ' + JSON.stringify(s.account) +
      ' imply a closing balance ' + s.difference.slice(1) +
      (s.difference.startsWith('+') ? ' above' : ' below') + ' the reported balance. Entries may be missing or duplicated.');
  }
  lines.push('The file contains ' + input.records + (input.records === 1 ? ' record. ' : ' records. ') +
    counts.matched + ' matched.' + (total ? ' ' + total + (total === 1 ? ' entry needs review.' : ' entries need review.') : ''));
  const types = Object.keys(messages).filter(k => counts[k]).map(k => messages[k][0] + ' (' + counts[k] + ')');
  if (types.length) lines.push('The findings include ' + types.join(', ') + '.');
  for (const gap of source.gaps) lines.push('No statement covers ' + gap.from + (gap.to === gap.from ? '' : ' through ' + gap.to) + '.');
  let section;
  for (const item of items) {
    const rank = priority(item, fees);
    if (rank !== section && rank === 6) lines.push('', 'The following entries omit the recipient account.');
    if (rank !== section && rank === 7) lines.push('', 'The following entries appear to be fees or account charges.');
    section = rank;
    const { line, payment_id, recorded, bank, findings } = item;
    lines.push('', (line ? 'Line ' + line + ' records payment ' + JSON.stringify(payment_id) + '. ' : '') +
      findings.map(code => messages[code][1]).join(' '));
    if (findings.includes('not_found') && item.explanation) lines.push('  ' + item.explanation);
    if (item.bank_total > bank.length) lines.push('  Only the first five of ' + item.bank_total + ' bank records are shown.');
    if (recorded) lines.push('  The file shows ' + recorded.amount + ' ' + recorded.currency + ' for account ' +
      JSON.stringify(recorded.account) + (recorded.date ? ' on ' + recorded.date : '') + '.');
    for (const b of bank) {
      const details = [b.credit && 'credit', b.charges && 'charges of ' + b.charges + ' ' + b.booked_currency,
        b.booked_amount && 'booked as ' + b.booked_amount + ' ' + b.booked_currency, b.end_to_end_id && 'ID ' + JSON.stringify(b.end_to_end_id),
        b.bank_reference && 'bank reference ' + JSON.stringify(b.bank_reference), b.status && 'status ' + JSON.stringify(b.status)];
      lines.push('  The statement shows ' + b.amount + ' ' + b.currency +
        (b.account ? ' for account ' + JSON.stringify(b.account) : '') + (b.booked ? ' on ' + b.booked : '') +
        (details.some(Boolean) ? ' (' + details.filter(Boolean).join(', ') + ')' : '') + '.');
    }
  }
  if (output) lines.push('', 'The full report was saved to ' + JSON.stringify(output) + '.');
  else if (next) lines.push('', 'Run the following command to save all findings.', next);
  lines.push('', 'This unsigned report shows only what the supplied files contain.',
    'A booked debit does not prove that the supplier received the money.');
  return lines.join('\n');
}

function nextCommand(args, opts) {
  return shell('osuite', 'payments', 'check', ...(opts.project ? ['-C', process.cwd()] : []),
    ...args.statement.flatMap(path => path.startsWith('-') ? ['--statement=' + path] : ['--statement', path]),
    ...['columns', 'limit'].flatMap(k => args[k] ? ['--' + k, args[k]] : []), '-o', 'payments-' + Date.now() + '.json',
    ...(opts.json ? ['--json'] : []), '--', args._[0]);
}

export function checkPayments({ args, entry, opts }, io) {
  if (args._.length !== 1 || !args.statement?.length || args.statement.length > 31 || !Number(args.limit ?? 20) ||
    typeof opts.json === 'string' || opts.workspace || opts['base-url']) throw usage(entry.usage);
  const file = args._[0];
  let data;
  try {
    data = readInput(file, args.columns, { required, fields, record, bytes: maxBytes, noun: 'payment' });
  } catch (error) {
    throw usage(JSON.stringify(basename(file)) + '. ' + (error.code === 'USAGE' ? error.message : 'Check the payment file.'));
  }
  checkOutput(args.output);
  const { statements, transactions } = readStatements(args.statement);
  const { gaps, includes } = coverage(statements);
  const source = { system: 'camt.053', statements, gaps };
  const { counts, items, fees } = reconcile(data.rows, transactions, includes);
  const ok = !items.length && !statements.some(s => s.balance === 'differs');
  const order = (a, b) => priority(a, fees) - priority(b, fees);
  reportCheck({ args, opts, io, source, input: data.input, counts, items, ok, order }, 'payments', nextCommand,
    (report, total, output) => describe(report, total, output, fees));
}
