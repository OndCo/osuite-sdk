// What the SDK and Studio have to read alike. Studio also uses it in the browser,
// so nothing here may need Node.
export const MIN_GUARD_WEBHOOK_TIMEOUT_MS = 1000;
export const DEFAULT_GUARD_WEBHOOK_TIMEOUT_MS = 5000;
export const MAX_GUARD_WEBHOOK_TIMEOUT_MS = 10000;

// Currencies with a hundred minor units, and those that have none.
const CENTS = new Set(['AED', 'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'COP', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'IDR', 'ILS', 'INR', 'MOP', 'MXN',
  'MYR', 'NOK', 'NZD', 'PEN', 'PHP', 'PLN', 'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'USD', 'ZAR']);
const WHOLE = new Set(['CLP', 'JPY', 'KRW', 'VND']);
export const CURRENCIES = [...new Set(['USD', ...CENTS, ...WHOLE])];
export const knownCurrency = value => typeof value === 'string' && (CENTS.has(value) || WHOLE.has(value));

export const minorUnits = currency => (WHOLE.has(currency) ? 1 : 100);

export function minorToMajor(value, currency) {
  // At this bound the major-unit number still distinguishes adjacent cents.
  return Number.isSafeInteger(value) && value > 0 && value <= 10 ** 15 ? value / minorUnits(currency) : null;
}

// The text behind a merchant's QR code: Pix "copia e cola" in Brazil, PayNow in
// Singapore, FPS in Hong Kong. All follow the EMVCo merchant-presented format.

// The standard counts characters. Some banks count bytes instead, and the
// checksum tells which one was meant.
const MEASURES = [
  { split: text => text.split(''), join: units => units.join('') },
  { split: text => Array.from(text), join: units => units.join('') },
  { split: text => Array.from(new TextEncoder().encode(text), byte => String.fromCharCode(byte)),
    join: units => new TextDecoder().decode(Uint8Array.from(units, unit => unit.charCodeAt(0))) },
];

// Two digits for the field, two for its length, then the value. Reads up to the
// checksum, the last field of a code, or to the end of a field inside another.
function codeFields(text, { split, join }, last) {
  const found = {}, units = split(text);
  for (let at = 0; at < units.length;) {
    const [, id, size] = /^(\d\d)(\d\d)$/.exec(units.slice(at, at + 4).join('')) || [];
    const value = units.slice(at + 4, at + 4 + Number(size));
    if (!id || value.length !== Number(size) || Object.hasOwn(found, id)) return null;
    found[id] = join(value);
    at += 4 + value.length;
    if (id === last) return { found, text: join(units.slice(0, at)) };
  }
  return last ? null : { found };
}

function checksum(text) {
  let sum = 0xffff;
  for (const byte of new TextEncoder().encode(text)) {
    sum ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) sum = (sum & 0x8000 ? (sum << 1) ^ 0x1021 : sum << 1) & 0xffff;
  }
  return sum.toString(16).toUpperCase().padStart(4, '0');
}

const CODE_START = '000201';
// The end of a code without the code. A hook sends it for one that it can't read
// or that doesn't fit, so nobody takes the other codes for all there are.
export const UNREAD_CODE = '00020163040000';
// What is left of a code that was cut or changed, by its start or by its end.
const LOOKS_LIKE_CODE = /^000201(?:0102\d\d)?(?:(?:2[6-9]|[34]\d|5[01])\d\d00\d\d[a-z]|(?:0[2-9]|1\d|2[0-5])\d\d[^]{0,600}5802[a-z]{2}59)|^000201(?:\d{4}[^]*)?6304\s*[0-9a-f]{4}\s*$/i;
const ENDS_LIKE_CODE = /5802[a-z]{2}59\d\d[^|]{1,99}?60\d\d/i;
// The start may have quotes, spaces or line breaks in it.
const GAP = String.raw`[^\p{L}\p{N}]{0,40}`;
const MAY_HOLD_CODE = new RegExp([...CODE_START].join(GAP) + '|5802[a-z]{2}59', 'iu');
const MOST_CODES = 50, MOST_STARTS = 2000;

function readCode(text) {
  for (const measure of /[^\0-\x7f]/.test(text) ? MEASURES : MEASURES.slice(0, 1)) {
    const read = codeFields(text, measure, '63');
    if (!read || !/^[0-9a-f]{4}$/i.test(read.found[63]) || checksum(read.text.slice(0, -4)) !== read.found[63].toUpperCase()) continue;
    return { text: read.text, fields: read.found, inside: value => codeFields(value || '', measure)?.found };
  }
  return null;
}

// Holds the codes that a hook found in what it doesn't send to Studio.
export const SENT_CODES = Symbol('sent payment codes');

// Every text in a value, and which entries of which lists it is in.
function* textsIn(value, sent) {
  const left = [[value, '']];
  while (left.length) {
    const [part, place] = left.pop();
    if (typeof part === 'string') yield [part, place];
    else if (part && typeof part === 'object') {
      if (part[SENT_CODES]) sent.push(...part[SENT_CODES]);
      const parts = Object.values(part), list = Array.isArray(part);
      for (let at = parts.length - 1; at >= 0; at--) left.push([parts[at], list ? `${place}${at}/` : place]);
    }
  }
}

// The codes in the arguments of a call, however deep they are. Only a code with a
// correct checksum counts. `unread` says that there is one more that can't be read.
// A code that a description repeats is one payment. It is there `again` if two
// fields, two entries of a list or two parts of one text hold it.
export function findPaymentCodes(value) {
  const codes = new Map();
  const sent = [];
  let unread = false, starts = 0;
  const scan = (text, place, last) => {
    let rest = '', from = 0;
    const here = new Set();
    for (let at = text.indexOf(CODE_START); at >= 0; at = text.indexOf(CODE_START, at)) {
      // Too many to read them all, so nobody can say what this pays.
      if (++starts > MOST_STARTS || codes.size > MOST_CODES) { unread = true; break; }
      const part = text.slice(at, at + 1024), read = readCode(part);
      if (read) {
        const code = codes.get(read.text) || { ...read, again: false, seen: [] }, alone = text.trim().length === read.text.length;
        code.again ||= here.has(read.text) || code.seen.some(other => (alone && other.alone) || !(other.place.startsWith(place) || place.startsWith(other.place)));
        if (!code.again) code.seen.push({ place, alone });
        here.add(read.text);
        codes.set(read.text, code);
        rest += `${text.slice(from, at)}|`;
        at = from = at + read.text.length;
        continue;
      }
      if (last && LOOKS_LIKE_CODE.test(part)) unread = true;
      at += CODE_START.length;
    }
    return rest + text.slice(from);
  };
  for (const [text, place] of value && typeof value === 'object' ? textsIn(value, sent) : []) {
    if (!MAY_HOLD_CODE.test(text)) continue;
    // What is left may hold a code in the quotes of a shell, one with spaces or
    // line breaks in it, or a part of one.
    const rest = scan(scan(scan(text, place).replace(/\\\r?\n|['"\\]+/g, ''), place).replace(/[\s\p{C}]+/gu, ''), place, true);
    if (ENDS_LIKE_CODE.test(rest)) unread = true;
  }
  // The hook has compared these with the rest of the call and sends a code twice
  // if it is there again.
  const known = new Set();
  for (const text of sent) {
    const read = typeof text === 'string' && text !== UNREAD_CODE && text.length <= 1024 ? readCode(text) : null;
    if (!read) { unread = true; continue; }
    const code = codes.get(read.text) || { ...read, again: false };
    code.again ||= known.has(read.text);
    known.add(read.text);
    codes.set(read.text, code);
  }
  return { codes: [...codes.values()], unread };
}

// A summary may have room only for the identities of the scripts.
export function readPackageScripts(value) {
  if (value === undefined || value === 'unknown') return value;
  if (!Array.isArray(value) || !value.length || value.length > 8) return 'unknown';
  let left = 1500;
  const scripts = [];
  for (const item of value) {
    const { name, text, sha256, cut, more, secret } = item ?? {};
    if (typeof name !== 'string' || !name || name.length > 300
        || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
        || (secret !== undefined && (typeof secret !== 'boolean' || !cut || text !== undefined))
        || (more !== undefined && typeof more !== 'boolean')
        || (cut !== undefined && typeof cut !== 'boolean')
        || (text !== undefined && (typeof text !== 'string' || text.length > Math.min(left, 600)))) return 'unknown';
    if (scripts.some(script => script.name === name)) return 'unknown';
    left -= text?.length ?? 0;
    scripts.push({ name, ...(text !== undefined && { text }), sha256, ...(cut && { cut }), ...(secret && { secret }), ...(more && { more }) });
  }
  return scripts;
}

export function readPackageRoot(value) {
  if (typeof value === 'string' && value.length <= 4000 && /^(?:\/|[A-Za-z]:[\\/])/.test(value) && !value.includes('\0')) return value;
}

export function packageScriptIdentity(value) {
  const scripts = readPackageScripts(value);
  return Array.isArray(scripts) ? scripts.map(({ name, sha256, more }) => ({ name, sha256, ...(more && { more }) })) : scripts;
}

export const SECURITY_PATTERNS = [
  { name: 'api_key_generic', pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*['"]?([A-Za-z0-9_\-]{16,})['"]?/gi, category: 'api_key', severity: 'critical' },
  { name: 'aws_access_key', pattern: /AKIA[0-9A-Z]{16}/g, category: 'cloud_credential', severity: 'critical' },
  { name: 'aws_secret_key', pattern: /(?:aws)?[_-]?secret[_-]?(?:access)?[_-]?key\s*[:=]\s*['"]?([A-Za-z0-9/+=]{40})['"]?/gi, category: 'cloud_credential', severity: 'critical' },
  { name: 'osuite_key', pattern: /nd_im_[A-Za-z0-9_-]{20,}/g, category: 'api_key', severity: 'critical' },
  { name: 'github_token', pattern: /(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{36,})/g, category: 'token', severity: 'critical' },
  { name: 'gitlab_token', pattern: /glpat-[A-Za-z0-9_-]{20,}/g, category: 'token', severity: 'critical' },
  { name: 'npm_token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, category: 'token', severity: 'critical' },
  { name: 'google_key', pattern: /AIza[A-Za-z0-9_-]{35}/g, category: 'api_key', severity: 'critical' },
  { name: 'openai_key', pattern: /(?<![A-Za-z0-9])sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})/g, category: 'api_key', severity: 'critical' },
  { name: 'anthropic_key', pattern: /sk-ant-[A-Za-z0-9_\-]{20,}/g, category: 'api_key', severity: 'critical' },
  { name: 'stripe_key', pattern: /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{24,}/g, category: 'api_key', severity: 'critical' },
  { name: 'slack_token', pattern: /xox[bpsar]-[A-Za-z0-9\-]{10,}/g, category: 'token', severity: 'critical' },
  { name: 'jwt_token', pattern: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, category: 'token', severity: 'high' },
  { name: 'private_key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, category: 'private_key', severity: 'critical' },
  { name: 'password_field', pattern: /(?:password|passwd|pwd)\s*[:=]\s*['"]([^'"]{6,})['"]?/gi, category: 'password', severity: 'high' },
  { name: 'bearer_token', pattern: /Bearer\s+[A-Za-z0-9_\-\.]{20,}/g, category: 'token', severity: 'high' },
  { name: 'database_url', pattern: /(?:postgres|mysql|mongodb|redis):\/\/[^\s'"]{10,}/gi, category: 'connection_string', severity: 'critical' },
];

// SQL that changes data, for Studio and for a hook that sends only a digest of it.
export const SQL_FIELD = /^(?:sql|query|statement|sql_?query|sql_?statement)$/i;
export const WRITES_DATA = new RegExp(String.raw`\b(?:(?:insert|merge|replace)\s+into|update\s+(?:"[^"]*"|\S+)\s+(?:as\s+\S+\s+)?set|delete\s+from`
  + String.raw`|(?:create|alter|drop|truncate)\s+(?:or\s+replace\s+)?(?:(?:temp|temporary|unique|materialized|external)\s+)?(?:table|view|index|database|schema|user|role|function|procedure|trigger|extension|type|sequence|policy)`
  + String.raw`|grant\s+[\w,][\w, ]{0,199}\s(?:on|to)|revoke\s+[\w,][\w, ]{0,199}\s(?:on|from))\s`, 'i');
export const changesData = sql => WRITES_DATA.test(sql + ' ') || /(?:^|;)\s*(?:insert|update|merge|replace|create)\s+\S/i.test(sql);
// A question for a search can start with "create" or "update" as well, so more
// than the first word of a statement has to look like SQL.
const STARTS = String.raw`(?:^|;|\n|\bbegin\s)[\s(]{0,20}`, NAME = '[\\w."`[\\]$@#-]{1,200}';
const SQL_CHANGE = new RegExp(STARTS + String.raw`(?:(?:create|alter|drop|undrop|truncate|rename|purge|refresh|attach|detach)\s+(?:(?:or|replace|if|not|exists|temp|temporary|unique|materialized|external|global|local|bitmap|clustered)\s+){0,5}`
  + String.raw`(?:table|view|index|database|schema|user|role|login|function|procedure|trigger|extension|type|sequence|policy|warehouse|tablespace|collection|keyspace|catalog|stage|stream|pipe|synonym|partition|publication|subscription|system|recyclebin)\b`
  + String.raw`|truncate\s+${NAME}\s*(?:;|$|,|cascade\b|restart\b)|insert\s+${NAME}\s*(?:\(|values\b|select\b)|insert\s+overwrite\s|upsert\s+into\s|update\s[^;]{1,300}\sset\s+${NAME}\s*=|merge\s[^;]{1,300}\susing\s`
  + String.raw`|delete\s+(?:top\s*\(|${NAME}\s+(?:where|from)\s)|(?:grant|revoke)\s+(?:["\x60[]|(?:all|select|insert|update|delete|execute|usage|ownership|role)\b)[^;]{1,300}\s(?:on|to|from)\s|deny\s+[\w, ]{1,200}\son\s|call\s+${NAME}\s*\(|exec(?:ute)?\s+${NAME}\s*(?:;|$|\(|@|'|n'|\d[\d.]{0,30}\s*(?:[;,]|$))`
  + String.raw`|do\s+(?:language\s+\w+\s+)?[$']|copy\s[^;]{1,300}\s(?:from|to)\s+(?:'|@|stdin\b|stdout\b|program\b)|load\s+data\s|unload\s*\(|attach\s+'|put\s+file:|(?:remove|rm)\s+@|import\s+(?:foreign\s+schema|into|table)\s`
  + String.raw`|kill\s+(?:(?:query|connection)\s+)?\d|shutdown\s*(?:;|$|immediate\b|abort\b)|restore\s+(?:database|log)\s|flush\s+(?:privileges|tables)\b)`
  + String.raw`|\bdetach\s+delete\s|^\s*(?:optional\s+)?match\s*\([^]*\b(?:set|create|merge|delete|remove)\s`, 'i');
const SQL_TEXT = /^(?:raw_?|full_?)?(?:sql|query|statements?|queries)(?:_?(?:text|string|query|statement))?$/i;
export function saysChange(key, value) {
  const text = Array.isArray(value) && value.every(item => typeof item === 'string') ? value.join(';\n') : value;
  if (typeof text !== 'string' || !SQL_TEXT.test(key)) return false;
  const bare = text.replace(/--[^\n]*|\/\*(?!M?!)[^]*?(?:\*\/|$)/g, ' ');
  return [text, bare].some(sql => WRITES_DATA.test(sql + ' ') || SQL_CHANGE.test(sql)
    || sql.split(';').some(part => /^[\s(]*(?:select|with)\b/i.test(part) && /\binto\s+(?:(?:outfile|dumpfile)\s|["`\w.#@[\]]{1,200}\s+from\b)/i.test(part)));
}
