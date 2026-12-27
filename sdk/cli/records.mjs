import { extname } from 'node:path';
import { validDay } from './camt.mjs';
import { usage } from './errors.mjs';
import { shell } from './handoff.mjs';
import { argumentHash, invalid, isDictionary, Numeric, readRows, trustedKeys, verifier } from './recordInput.mjs';
import { checkOutput, reportCheck } from './refunds.mjs';

const messages = {
  signature_invalid: 'The signature or payload hash is missing or invalid.',
  key_not_trusted: 'The signature is valid, but the signer is outside the supplied set of keys.',
  chain_broken: 'The parent hash is wrong or the receipt ID is repeated.',
  arguments_unknown: 'No logged call to this tool has the signed argument hash.',
  call_without_record: 'The log contains a call without a corresponding receipt.',
  allowed_not_found: 'The export shows fewer actions than the receipts allowed.',
  no_record: 'The export shows an action with no corresponding valid receipt.',
  denied_but_found: 'The export shows an action that the receipts only denied.',
  found_more_than_once: 'The export shows more actions than the receipts allowed.',
  value_differs: 'The exported values differ from the allowed arguments.',
  found_before_decision: 'An action occurred more than one second before the earliest allowance.',
};

function mapping(spec) {
  const names = new Set(), columns = new Set();
  return spec.split(',').map(pair => {
    const [name, column, extra] = pair.split('=').map(s => s.trim());
    const path = name.split('.');
    if (!column || extra !== undefined || path.some(k => !k.trim()) || names.has(name) || columns.has(column)) {
      throw usage('Use --match argument=column,argument=column with distinct names and columns.');
    }
    names.add(name);
    columns.add(column);
    return { name, path, column };
  });
}

// Compare a signed coefficient and decimal exponent without rounding or
// constructing a string padded to the size of an untrusted exponent.
function comparable(s) {
  const parts = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  // Codes such as 007 and account numbers with leading zeros are text.
  if (!parts || /^[+-]?0\d/.test(s)) return 's' + s;
  const [, sign, whole = '', decimal, leadingPoint, exponent = '0'] = parts;
  const fraction = decimal ?? leadingPoint ?? '';
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/, '');
  const scale = BigInt(exponent) + BigInt(digits.length - significant.length - fraction.length);
  return (sign === '-' ? '-' : '') + significant + 'e' + scale;
}

function project(file, line, fields, read) {
  return Object.fromEntries(fields.map((field, i) => {
    const v = read(field);
    if (!(v instanceof Numeric) && typeof v !== 'string' && typeof v !== 'boolean') invalid(file, line, 'Check the --match fields.');
    const text = v instanceof Numeric ? v.raw : String(v).trim();
    if ((!i && !text) || (text.length > 1000 && /^[+\d.eE-]+$/.test(text) && text.replace(/\D/g, '').length > 1000)) {
      invalid(file, line, 'Check the mapped value.');
    }
    return [field.name, text];
  }));
}

function readCalls(args, fields, calls) {
  return readRows(args.calls, '.jsonl', (row, line) => {
    let call = row;
    if ('method' in row) {
      if (typeof row.method !== 'string' || !row.method.trim()) invalid(args.calls, line);
      if (row.method !== 'tools/call') return;
      call = row.params;
    }
    if (!isDictionary(call) || typeof call.name !== 'string' || !call.name.trim() || !isDictionary(call.arguments)) invalid(args.calls, line);
    if (call.name !== args.tool) return;
    const values = project(args.calls, line, fields, ({ path }) =>
      path.reduce((v, k) => isDictionary(v) ? v[k] : undefined, call.arguments));
    const hash = argumentHash(call.arguments);
    if (!calls.has(hash)) calls.set(hash, { rows: [], receipts: 0 });
    calls.get(hash).rows.push({ line, values });
  });
}

function effectTime(file, line, value) {
  const iso = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d+))?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/;
  const match = typeof value === 'string' && iso.exec(value);
  if (!match || match[2]?.length > 1000 || !validDay(match[1]) || !Number.isFinite(Date.parse(value))) {
    invalid(file, line, 'Use an ISO 8601 timestamp with a time zone.');
  }
  return value;
}

// Date.parse drops sub-millisecond digits. At the one-second boundary compare
// the full fraction against the signed timestamp at a common decimal scale.
function tooEarly(timestamp, earliest) {
  const seconds = Math.floor(Date.parse(timestamp) / 1000) + 1;
  if (seconds !== Math.floor(earliest)) return seconds < Math.floor(earliest);
  const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? '';
  const [coefficient, exponent = '0'] = comparable(String(earliest)).split('e');
  const digits = Math.max(fraction.length, -Number(exponent));
  const observed = BigInt(seconds) * 10n ** BigInt(digits) + BigInt(fraction.padEnd(digits, '0'));
  return observed < BigInt(coefficient) * 10n ** (BigInt(digits) + BigInt(exponent));
}

function differences(missing, excess, fields) {
  const changed = [], varying = [];
  for (const { name, column } of fields) {
    const expected = missing.map(r => r.values[name]), actual = excess.map(e => e.values[name]);
    const left = expected.map(comparable).sort(), right = actual.map(comparable).sort();
    if (left[0] === left.at(-1) && left[0] === right[0] && left[0] === right.at(-1)) continue;
    const detail = { argument: name, column, expected, actual };
    varying.push(detail);
    if (left.length !== right.length || left.some((value, i) => value !== right[i])) changed.push(detail);
  }
  // Every column can agree separately while their combinations differ.
  return changed.length ? changed : varying;
}

function compare({ records, effects, broken }, fields, counts, add) {
  // A signed receipt at a gap explains why an effect is present, but cannot
  // authorize it. Keep the evidence with the gap and give no match credit.
  if (!records.length && broken) {
    broken.effects = effects;
    return;
  }
  const allowed = records.filter(r => r.decision === 'allow');
  const evidence = { records, effects };
  if (!allowed.length) {
    if (effects.length) add([records.length ? 'denied_but_found' : 'no_record'], evidence);
    return;
  }

  const findings = [];
  if (effects.length < allowed.length) findings.push('allowed_not_found');
  if (effects.length > allowed.length) findings.push('found_more_than_once');
  const earliest = allowed.reduce((t, r) => Math.min(t, r.timestamp), Infinity);

  // Cancel equal tuples regardless of export order. Only describe the
  // residual values, without assigning an excess row to a particular call.
  const rest = fields.slice(1);
  const tuple = row => JSON.stringify(rest.map(f => comparable(row.values[f.name])));
  const pending = new Map(), excess = [];
  for (const row of allowed) {
    const key = tuple(row);
    if (!pending.has(key)) pending.set(key, []);
    pending.get(key).push(row);
  }
  let matched = 0;
  for (const row of effects) {
    if (row.timestamp && tooEarly(row.timestamp, earliest)) row.before_decision = true;
    if (!pending.get(tuple(row))?.pop()) excess.push(row);
    else if (!row.before_decision) matched++;
  }
  if (effects.some(e => e.before_decision)) findings.push('found_before_decision');
  if (allowed.length === effects.length) counts.matched += matched;
  const missing = excess.length ? [...pending.values()].flat() : [];
  if (missing.length) {
    findings.push('value_differs');
    evidence.differences = differences(missing, excess, rest);
  }
  if (findings.length) add(findings, evidence);
}

function reconcile(args, fields) {
  const counts = { matched: 0, ...Object.fromEntries(Object.keys(messages).map(k => [k, 0])) };
  const items = [], calls = new Map(), groups = new Map();
  function add(findings, evidence) {
    for (const code of findings) counts[code]++;
    const item = { findings, ...evidence };
    items.push(item);
    return item;
  }
  function group(values) {
    // An identifier such as 12E3 is a code, not a number in exponent notation.
    const text = values[fields[0].name], id = /e/i.test(text) ? 's' + text : comparable(text);
    if (!groups.has(id)) groups.set(id, { records: [], effects: [] });
    return groups.get(id);
  }

  const file = args._[0], { trusted, files, fingerprints } = trustedKeys(args.key);
  const check = verifier(file, trusted);
  const source = { system: 'mcp-receipt-governed', tool: args.tool, key_files: files, key_fingerprints: fingerprints,
    calls: readCalls(args, fields, calls), allowed: 0, denied: 0, externally_authorized: 0, external_authorization_checked: false,
    earliest: Infinity, latest: -Infinity };
  let selected = 0;
  source.records = readRows(file, 'receipts', (r, line, locations) => {
    const findings = check(r, line, locations);
    const { tool_name, receipt_id, cedar_decision: decision } = r;
    const timestamp = Number(r.timestamp.raw);
    source.earliest = Math.min(source.earliest, timestamp);
    source.latest = Math.max(source.latest, timestamp);
    if (r.assurance_level === 'externally_authorized') source.externally_authorized++;
    if (decision === 'allow') source.allowed++;
    else source.denied++;
    const record = { line, receipt_id, tool_name, decision, timestamp };
    if (tool_name === args.tool) {
      selected++;
      const call = calls.get(r.args_hash);
      if (!call) findings.push('arguments_unknown');
      else {
        const row = call.rows[call.receipts++] ?? call.rows[0];
        record.call_line = row.line;
        record.values = row.values;
        if (!findings.length) group(row.values).records.push(record);
      }
    }
    if (findings.length) {
      const item = add(findings, { records: [record] });
      if (record.values && findings.length === 1 && findings[0] === 'chain_broken') group(record.values).broken ??= item;
    }
  });
  if (!selected && !calls.size) throw usage('Choose a --tool present in the receipts or calls.');
  for (const { rows, receipts } of calls.values()) {
    if (rows.length > receipts) add(['call_without_record'], { calls: rows, missing: rows.length - receipts });
  }

  const format = extname(args.effects).toLowerCase();
  const columns = fields.map(f => f.column);
  if (args.time) columns.push(args.time);
  source.effects = readRows(args.effects, format, (row, line) => {
    const values = project(args.effects, line, fields, f => row[f.column]);
    const effect = { line, values };
    if (args.time) effect.timestamp = effectTime(args.effects, line, row[args.time]);
    group(values).effects.push(effect);
  }, columns);
  for (const entry of groups.values()) compare(entry, fields, counts, add);
  return { source, counts, items };
}

function describe({ source, counts, items, next }, total, output) {
  const quantity = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
  const lines = ['The receipts report ' + quantity(source.allowed, 'approval') + ' and ' + quantity(source.denied, 'denial') + '.',
    counts.matched + (counts.matched === 1 ? ' allowed action matched' : ' allowed actions matched') +
    ' the export for ' + JSON.stringify(source.tool) + '. ' +
    total + (total === 1 ? ' entry needs review.' : ' entries need review.')];
  if (source.externally_authorized) lines.push('The check skipped external authorizer signatures on ' +
    source.externally_authorized + (source.externally_authorized === 1 ? ' receipt.' : ' receipts.'));
  const values = row => Object.entries(row.values).map(([k, v]) => JSON.stringify(k) + ' = ' + JSON.stringify(v)).join(', ');
  for (const item of items) {
    lines.push('', item.findings.map(code => messages[code]).join(' '));
    for (const r of item.records ?? []) lines.push('  Receipt ' + JSON.stringify(r.receipt_id) + ' on line ' + r.line +
      ' reports ' + JSON.stringify(r.decision) + ' for ' + JSON.stringify(r.tool_name) +
      (r.values ? ' with ' + values(r) : '') + (item.findings.includes('found_before_decision') ? ' at Unix time ' + r.timestamp : '') + '.');
    for (const c of item.calls ?? []) lines.push('  Call log line ' + c.line + ' shows ' + values(c) + '.');
    for (const e of item.effects ?? []) lines.push('  Export line ' + e.line + ' shows ' + values(e) +
      (e.timestamp ? ' at ' + e.timestamp : '') + '.');
  }
  if (output) lines.push('', 'The full report was saved to ' + JSON.stringify(output) + '.');
  else if (next) lines.push('', 'Run the following command to save all findings.', next);
  lines.push('', 'This report is not signed.',
    'The chain alone cannot reveal receipts removed from the end. Their actions may appear as extra entries in the export.',
    'Your team supplied the target system export. This check does not establish that it is complete.');
  return lines.join('\n');
}

function nextCommand(args, opts) {
  const flags = [];
  for (const k of ['calls', 'effects', 'key', 'tool', 'match', 'time', 'limit']) {
    if (!args[k]) continue;
    for (const v of k === 'key' ? args.key : [args[k]]) {
      if (v.startsWith('-')) flags.push('--' + k + '=' + v);
      else flags.push('--' + k, v);
    }
  }
  return shell('osuite', 'records', 'check', ...(opts.project ? ['-C', process.cwd()] : []),
    ...flags, '-o', 'records-' + Date.now() + '.json', ...(opts.json ? ['--json'] : []), '--', args._[0]);
}

export function checkRecords({ args, entry, opts }, io) {
  if (args._.length !== 1 || !args.calls || !args.effects || !args.key?.length || args.key.length > 8 ||
      !args.tool?.trim() || !args.match || !Number(args.limit ?? 20) || typeof opts.json === 'string' ||
      opts.workspace || opts['base-url']) throw usage(entry.usage);
  const fields = mapping(args.match);
  checkOutput(args.output);
  reportCheck({ args, opts, io, ...reconcile(args, fields) }, 'records', nextCommand, describe);
}
