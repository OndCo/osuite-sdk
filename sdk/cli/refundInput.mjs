import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { isObject, sha256 } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';

export const limits = {
  bytes: 20 * 1024 * 1024, records: 50_000, refunds: 20_000,
  page: 100, pageBytes: 8 * 1024 * 1024, timeoutMs: 5_000, retries: 2, maxWaitMs: 30_000,
};

// https://docs.stripe.com/currencies — presentment currencies across countries,
// zero-decimal currencies and special cases. HUF/TWD payout rules don't apply.
// ISK and UGX are whole units encoded as hundredths in Stripe's API.
// BGN and HRK gave way to the euro, but older refunds still carry them.
const currencies = new Set((
  'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BWP BYN BZD CAD CDF CHF ' +
  'CLP CNY COP CRC CVE CZK DJF DKK DOP DZD EGP ETB EUR FJD FKP GBP GEL GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF ' +
  'IDR ILS INR ISK JMD JOD JPY KES KGS KHR KMF KRW KWD KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT ' +
  'MOP MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF ' +
  'SAR SBD SCR SEK SGD SHP SLE SOS SRD STD SZL THB TJS TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VND VUV ' +
  'WST XAF XCD XCG XOF XPF YER ZAR ZMW').split(' '));
const zero = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '));
const three = new Set('BHD JOD KWD OMR TND'.split(' '));
const scale = code => zero.has(code) ? 0 : three.has(code) ? 3 : 2;
export const whole = code => code === 'ISK' || code === 'UGX';
export function currencyCode(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z]{3}$/.test(value)) return null;
  const code = value.toUpperCase();
  return currencies.has(code) ? code : null;
}

export function formatMoney(amount, code) {
  return formatUnits(amount, scale(code), whole(code));
}

export function formatUnits(amount, digits, omitFraction = false) {
  const s = String(amount).padStart(digits + 1, '0');
  if (!digits) return s;
  if (omitFraction) return s.slice(0, -digits);
  return s.slice(0, -digits) + '.' + s.slice(-digits);
}

function invalid(line, column) {
  throw usage('Check line ' + line + ', column ' + column + '.');
}

export function minorUnits(value, digits, integersOnly = false) {
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const [units, fraction = ''] = value.split('.');
  if (fraction.length > digits || (integersOnly && /[1-9]/.test(fraction))) return null;
  return BigInt(units + fraction.padEnd(digits, '0'));
}

function money(value, code, line, column) {
  const amount = minorUnits(value, scale(code), whole(code));
  if (!amount) invalid(line, column);
  return amount;
}

const required = ['refund_id', 'amount', 'currency'];
const fields = [...required, 'payment', 'limit', 'stripe_refund_id'];

function columns(mapping, fields) {
  const names = new Map();
  if (mapping !== undefined) for (const pair of mapping.split(',')) {
    const index = pair.indexOf('=');
    const key = pair.slice(0, index), name = pair.slice(index + 1);
    if (index < 1 || !fields.includes(key) || !name || names.has(key)) throw usage('Use --columns field=header,field=header.');
    names.set(key, name);
  }
  const result = fields.map(key => names.get(key) ?? key);
  if (new Set(result).size !== fields.length) throw usage('Use a different column for each field.');
  return result;
}

function record(values, line) {
  const [refund_id, amount, rawCode, payment, limit, stripe_refund_id] = values.map((value, i) => {
    if (value == null || value === '') return null;
    if (typeof value !== 'string') invalid(line, fields[i]);
    return value;
  });
  if (!refund_id?.trim()) invalid(line, 'refund_id');
  const currency = currencyCode(rawCode);
  if (!currency) invalid(line, 'currency');
  if (payment && !/^(pi|ch)_[a-zA-Z0-9_]+$/.test(payment)) invalid(line, 'payment');
  if (stripe_refund_id && !/^[a-zA-Z]+_[a-zA-Z0-9_]+$/.test(stripe_refund_id)) invalid(line, 'stripe_refund_id');
  return { line, refund_id, currency, payment, stripe_refund_id, amount: money(amount, currency, line, 'amount'),
    limit: limit === null ? null : money(limit, currency, line, 'limit') };
}

// Read one field at a time. Only a newline outside quotes ends a record.
export function* csvRows(text, fail = invalid) {
  let pos = 0, line = 1;
  const delimiter = /[",\r\n]/g;
  while (pos < text.length) {
    const start = line, row = [], blank = /[\r\n]/.test(text[pos]);
    for (;;) {
      const first = pos;
      if (text[pos] === '"') {
        for (;;) {
          pos = text.indexOf('"', pos + 1);
          if (pos < 0) fail(start, row.length + 1);
          if (text[++pos] !== '"') break;
        }
        const value = text.slice(first + 1, pos - 1).replaceAll('""', '"');
        line += value.match(/\r\n?|\n/g)?.length ?? 0;
        row.push(value);
      } else {
        delimiter.lastIndex = pos;
        pos = delimiter.exec(text)?.index ?? text.length;
        row.push(text.slice(first, pos));
      }
      if (text[pos] !== ',') break;
      pos++;
    }
    if (pos < text.length && !/[\r\n]/.test(text[pos])) fail(start, row.length);
    if (text[pos] === '\r') pos++;
    if (text[pos] === '\n') pos++;
    line++;
    if (!blank) yield { row, line: start };
  }
}

function* csv(text, names, { fields, required, record }) {
  let header, indexes;
  for (const { row, line: start } of csvRows(text)) {
    if (row.length === 1 && !row[0]) continue;
    if (!header) {
      header = row;
      const seen = new Set();
      row.forEach((name, i) => {
        if (seen.has(name)) invalid(start, i + 1);
        seen.add(name);
      });
      indexes = names.map(name => header.indexOf(name));
      fields.forEach((key, i) => {
        if (indexes[i] < 0 && (required.includes(key) || names[i] !== key)) {
          throw usage('Line ' + start + ' has no column named ' + JSON.stringify(names[i]) + '. Map your column with --columns ' + key + '=NAME.');
        }
      });
    } else {
      if (row.length !== header.length) invalid(start, Math.min(header.length, row.length) + 1);
      yield record(indexes.map(i => row[i]), start);
    }
  }
}

// JSON.parse checks the grammar but loses duplicate keys and numeric spelling.
// Inspect field tokens after parsing so even Node 18 can distinguish 1, 1.000 and 1e0.
export function* jsonFields(text) {
  const stack = [];
  for (const [token, quoted, colon, number] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:\s*)?([-\d.eE+]+)?|[{}]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (colon) {
      const name = JSON.parse(quoted);
      const keys = stack.at(-1);
      yield { name, number, duplicate: keys.has(name), depth: stack.length };
      keys.add(name);
    }
  }
}

function* jsonLines(contents, names, { fields, record }) {
  const found = new Set();
  let line = 0;
  for (const [text] of contents.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    if (!text) break;
    line++;
    if (!text.trim()) continue;
    let row;
    try { row = JSON.parse(text); } catch { invalid(line, 1); }
    if (!isObject(row)) invalid(line, 1);
    for (const { name, number, duplicate, depth } of jsonFields(text)) {
      if (depth !== 1 || !names.includes(name)) continue;
      found.add(name);
      if (duplicate) invalid(line, fields[names.indexOf(name)]);
      if (number) row[name] = number;
    }
    yield record(names.map(name => Object.hasOwn(row, name) ? row[name] : null), line);
  }
  // A mapped name that never appears is a typo. Skipping it would skip its check.
  fields.forEach((key, i) => {
    if (names[i] !== key && found.size && !found.has(names[i])) throw usage('No record has the field mapped to ' + key + '.');
  });
}

const refundSchema = { fields, required, record, bytes: limits.bytes, noun: 'refund' };

export function readInput(file, mapping, schema = refundSchema) {
  const format = extname(file).toLowerCase();
  if (!['.csv', '.jsonl'].includes(format)) throw usage('Choose a .csv or .jsonl file.');
  const names = columns(mapping, schema.fields);
  let bytes, text;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > schema.bytes) throw new Error();
    bytes = readFileSync(file);
    if (bytes.length > schema.bytes) throw new Error();
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { throw usage('Choose a readable UTF-8 file of at most ' + schema.bytes / 1024 / 1024 + ' MB.'); }
  const rows = [];
  for (const row of (format === '.csv' ? csv : jsonLines)(text, names, schema)) {
    if (rows.length >= limits.records) throw usage('Use at most 50,000 ' + schema.noun + ' records.');
    rows.push(row);
  }
  if (!rows.length) throw usage('Include at least one ' + schema.noun + ' record.');
  return { rows, input: { file: basename(file), sha256: sha256(bytes), records: rows.length } };
}
