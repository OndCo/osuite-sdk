import { createPublicKey, verify } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { isLowOrderKey } from '../governed-tools/dsse.mjs';
import { sha256 } from '../runtime/protocol.mjs';
import { maxBytes } from './camt.mjs';
import { csvRows, limits } from './refundInput.mjs';
import { usage } from './errors.mjs';

export function invalid(file, line, message = 'Check the record format.') {
  throw usage(JSON.stringify(basename(file)) + ', line ' + line + '. ' + message);
}

function read(file) {
  let bytes;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error();
    bytes = readFileSync(file);
    if (bytes.length !== stat.size) throw new Error();
  } catch { invalid(file, 1, 'Choose a readable file of at most 50 MB.'); }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), file: basename(file), sha256: sha256(bytes) };
  } catch {
    // Locate the bad line only on the error path.
    let start = 0, line = 1;
    for (let i = 0; i <= bytes.length; i++) {
      if (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) continue;
      try { new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, i)); }
      catch { invalid(file, line, 'Use UTF-8.'); }
      if (bytes[i] === 13 && bytes[i + 1] === 10) i++;
      start = i + 1;
      line++;
    }
    invalid(file, 1, 'Use UTF-8.');
  }
}

// jsonFields only sees numbers immediately following a field name. Here even
// array elements need their original token, both for signing and comparison.
export class Numeric {
  constructor(raw) { this.raw = raw; }
}
// Parsed dictionaries have no inherited keys, even for paths like constructor.name.
export const isDictionary = v => v != null && Object.getPrototypeOf(v) === null;

function json(text, file, line, emit) {
  let pos = 0;
  const fail = message => invalid(file, line, message);
  const special = /["\\\x00-\x1f]/g;
  const scalar = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  function space() {
    while (pos < text.length) {
      const c = text[pos];
      if (c === '\r' || c === '\n') {
        line++;
        if (c === '\r' && text[pos + 1] === '\n') pos++;
      } else if (c !== ' ' && c !== '\t') break;
      pos++;
    }
  }
  function take(c) {
    if (text[pos] !== c) return false;
    pos++;
    space();
    return true;
  }
  function string() {
    if (text[pos] !== '"') fail();
    const start = pos++;
    special.lastIndex = pos;
    while (special.exec(text)) {
      const c = text[special.lastIndex - 1];
      if (c === '"') {
        pos = special.lastIndex;
        try { return JSON.parse(text.slice(start, pos)); } catch { fail(); }
      }
      if (c !== '\\') fail();
      special.lastIndex++;
    }
    fail();
  }
  function value(depth, locations) {
    if (text[pos] === '"') return string();
    const array = text[pos] === '[';
    if (array || text[pos] === '{') {
      if (depth >= 64) fail('Use at most 64 levels of nesting.');
      const out = array ? [] : Object.create(null), end = array ? ']' : '}';
      pos++;
      space();
      if (take(end)) return out;
      do {
        if (array) out.push(value(depth + 1));
        else {
          const key = string();
          if (Object.hasOwn(out, key)) fail('Remove the duplicate JSON key.');
          space();
          if (!take(':')) fail();
          locations?.set(key, line);
          out[key] = value(depth + 1);
        }
        space();
      } while (take(','));
      if (!take(end)) fail();
      return out;
    }
    scalar.lastIndex = pos;
    const token = scalar.exec(text)?.[0];
    if (!token) fail();
    pos += token.length;
    if (/^[tfn]/.test(token)) return JSON.parse(token);
    if (token.length > 1005 || token.replace(/\D/g, '').length > 1000) fail('Use at most 1,000 digits per number.');
    if (/[.eE]/.test(token) && !Number.isFinite(Number(token))) fail();
    return new Numeric(token);
  }

  space();
  let row;
  if (emit) {
    if (!take('[') || text[pos] === ']') fail('Supply a nonempty JSON array of receipts.');
    do {
      const start = line, locations = new Map();
      emit(value(1, locations), start, locations);
      space();
    } while (take(','));
    if (!take(']')) fail();
  } else {
    row = value(0);
    space();
  }
  if (pos !== text.length) fail();
  return row;
}

export function readRows(file, format, visit, columns = []) {
  const { text, ...source } = read(file);
  source.records = 0;
  function emit(row, line, locations) {
    if (!isDictionary(row)) invalid(file, line);
    if (++source.records > limits.records) invalid(file, line, 'Use at most 50,000 records.');
    visit(row, line, locations);
  }
  if (format === 'receipts') json(text, file, 1, emit);
  else if (format === '.jsonl') {
    let line = 0;
    for (const [, s] of text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
      line++;
      if (/[^ \t\r\n]/.test(s)) emit(json(s, file, line), line);
    }
  } else if (format === '.csv') {
    let header;
    for (const { row, line } of csvRows(text, line => invalid(file, line, 'Check the CSV quoting.'))) {
      if (!header) {
        header = new Map(row.map((name, i) => [name, i]));
        if (header.size !== row.length) invalid(file, line, 'Use distinct column names.');
        if (columns.some(k => !header.has(k))) invalid(file, line, 'Check the names in --match and --time.');
        continue;
      }
      if (row.length !== header.size) invalid(file, line);
      const data = Object.create(null);
      for (const name of columns) data[name] = row[header.get(name)];
      emit(data, line);
    }
    if (!header) invalid(file, 1, 'Include a header row.');
  } else invalid(file, 1, 'Choose a .csv or .jsonl file.');
  return source;
}

// Python and JS use shortest round-trip digits but switch notation at
// different exponents. A decimal point or exponent makes the token a float.
function pythonNumber(raw) {
  if (!/[.eE]/.test(raw)) return raw === '-0' ? '0' : raw;
  const n = Number(raw);
  if (Object.is(n, -0)) return '-0.0';
  if (n && (Math.abs(n) < 1e-4 || Math.abs(n) >= 1e16)) {
    return n.toExponential().replace(/e-(\d)$/, 'e-0$1');
  }
  return String(n) + (Number.isInteger(n) ? '.0' : '');
}

function byCodePoint(a, b) {
  let i = 0;
  for (const c of a) {
    if (i === b.length) return 1;
    const diff = c.codePointAt(0) - b.codePointAt(i);
    if (diff) return diff;
    i += c.length;
  }
  return i - b.length;
}

function canonical(v) {
  if (v instanceof Numeric) return pythonNumber(v.raw);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort(byCodePoint).map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export function argumentHash(args) {
  // Escape individual UTF-16 units, including both halves of non-BMP characters.
  return sha256(canonical(args).replace(/[\x7f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
}

const hex = v => typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v);
const prefix = '302a300506032b6570032100'; // Ed25519 SubjectPublicKeyInfo
const publicKey = raw => createPublicKey({ format: 'der', type: 'spki', key: Buffer.from(prefix + raw, 'hex') });

export function trustedKeys(keys) {
  const trusted = new Map(), files = [];
  for (const key of keys) {
    let raw = key;
    if (!hex(key)) {
      const { text, ...file } = read(key);
      files.push(file);
      raw = text.trim();
      if (!hex(raw)) {
        const body = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z\d+/=\r\n]+)\r?\n-----END PUBLIC KEY-----$/.exec(raw)?.[1];
        const der = Buffer.from(body ?? '', 'base64');
        if (der.length !== 44 || !der.toString('hex').startsWith(prefix) ||
            der.toString('base64') !== body.replace(/[\r\n]/g, '')) invalid(key, 1, 'Supply an Ed25519 public key in hex or PEM.');
        raw = der.subarray(-32).toString('hex');
      }
    }
    if (isLowOrderKey(Buffer.from(raw, 'hex'))) invalid(key, 1, 'Supply an Ed25519 public key in hex or PEM.');
    trusted.set(raw.toLowerCase(), publicKey(raw));
  }
  return { trusted, files, fingerprints: [...trusted.keys()].map(k => sha256(Buffer.from(k, 'hex'))) };
}

export function verifier(file, trusted) {
  const seen = new Set();
  let previous = null;
  return (r, line, locations) => {
    const { receipt_id, tool_name, args_hash, agent_did, cedar_policy_id, cedar_decision, timestamp,
      session_id, parent_receipt_hash, signature, signer_public_key } = r;
    const bad = field => invalid(file, locations.get(field) ?? line, 'Check the receipt field ' + field + '.');
    for (const key of ['receipt_id', 'tool_name', 'agent_did', 'cedar_policy_id']) {
      if (typeof r[key] !== 'string' || ((key === 'receipt_id' || key === 'tool_name') && !r[key].trim())) bad(key);
    }
    for (const key of ['session_id', 'parent_receipt_hash', 'authorizer_id', 'authorization_nonce',
      'authorization_signature', 'authorizer_public_key', 'error']) {
      if (r[key] != null && typeof r[key] !== 'string') bad(key);
    }
    if (!hex(args_hash)) bad('args_hash');
    if (!['allow', 'deny'].includes(cedar_decision)) bad('cedar_decision');
    if (!(timestamp instanceof Numeric) || !Number.isFinite(Number(timestamp.raw))) bad('timestamp');
    if (r.authorization_expires_at != null && !(r.authorization_expires_at instanceof Numeric)) bad('authorization_expires_at');
    if (r.assurance_level !== undefined && !['self_attested', 'externally_authorized'].includes(r.assurance_level)) bad('assurance_level');
    const data = { receipt_id, tool_name, args_hash, agent_did, cedar_policy_id, cedar_decision, timestamp };
    if (session_id != null) data.session_id = session_id;
    if (parent_receipt_hash != null) data.parent_receipt_hash = parent_receipt_hash;
    const payload = Buffer.from(canonical(data)), hash = sha256(payload), findings = [];
    if ((parent_receipt_hash ?? null) !== previous || seen.has(receipt_id)) findings.push('chain_broken');
    previous = hash;
    seen.add(receipt_id);

    const key = hex(signer_public_key) && signer_public_key.toLowerCase();
    const issuer = trusted.get(key);
    // An unknown key can only distinguish a bad signature from an untrusted signer.
    const signed = key && typeof signature === 'string' && /^[a-f0-9]{128}$/i.test(signature) &&
      !isLowOrderKey(Buffer.from(key, 'hex')) && verify(null, payload, issuer ?? publicKey(key), Buffer.from(signature, 'hex'));
    if (!signed || r.payload_hash !== hash) findings.push('signature_invalid');
    else if (!issuer) findings.push('key_not_trusted');
    return findings;
  };
}
