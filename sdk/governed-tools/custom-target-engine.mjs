import { validNativePath } from './amount.mjs';
import { exactFields as exactKeys } from './dsse.mjs';
import { jsonSnapshot, validCustomArgs } from './contract.mjs';
import { canonicalJson, isObject, safeId, sha256, toolInputDigest } from '../runtime/protocol.mjs';

const engine = 'reader.v1';
const defaults = { recheck: 'historical', visibilityMs: 30000, timeoutMs: 5000, requestIdHeader: 'x-request-id' };
const required = ['schema', 'templateId', 'version', 'tool', 'resourceId', 'reviewerId', 'tenant',
  'environment', 'origin', 'lookup', 'row', 'states'];
const rowFields = ['id', 'operationId', 'actionId', 'inputDigest', 'tenant', 'environment',
  'subject', 'amount', 'currency', 'status'];
const groups = ['committed', 'absent', 'pending', 'conflict'];
const nonempty = value => typeof value === 'string' && value.isWellFormed() && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;

function fail(code, pointer = '') {
  throw Object.assign(new Error(code), { code, pointer });
}

const escapeKey = key => key.replaceAll('~', '~0').replaceAll('/', '~1');

export function parseUniqueJson(text, limit, amountPath) {
  if (typeof text !== 'string') fail('INVALID_INPUT');
  if (Buffer.byteLength(text) > limit) fail('INPUT_TOO_LARGE');
  let value;
  try { value = JSON.parse(text); } catch { fail('INVALID_JSON'); }

  // The grammar is already checked. Walk the original tokens because JSON.parse
  // retains only the last value of a repeated (possibly escaped) member name.
  const stack = [];
  let members = 0;
  for (const [token, quoted, colon, number] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d[\d.eE+-]*)|[{}[\],]/g)) {
    if (stack.length > 16 || ++members > 65536) fail('INVALID_INPUT');
    const frame = stack.at(-1);
    // Do not let a fractional amount round to an approved integer during parsing.
    if (number && amountPath?.length === stack.length && /[.eE]/.test(number)
        && stack.every((f, i) => f.key === amountPath[i])) fail('INVALID_INPUT');
    if (colon) {
      frame.key = JSON.parse(quoted);
      if (frame.keys.has(frame.key)) fail('DUPLICATE_KEY', '/' + stack.map(f => escapeKey(String(f.key))).join('/'));
      frame.keys.add(frame.key);
    } else if (token === '{') stack.push({ keys: new Set() });
    else if (token === '[') stack.push({ key: 0 });
    else if (token === ']' || token === '}') stack.pop();
    else if (token === ',' && !frame.keys) frame.key++;
  }
  return value;
}

function fields(value, pointer, names, optional = []) {
  if (!isObject(value)) fail('INVALID_FIELD', pointer);
  for (const key of Object.keys(value)) {
    if (!names.includes(key) && !optional.includes(key)) fail('UNKNOWN_KEY', pointer + '/' + escapeKey(key));
  }
  for (const key of names) {
    if (!Object.hasOwn(value, key)) fail('MISSING_KEY', pointer + '/' + key);
  }
}

export function publicOrigin(value) {
  if (typeof value !== 'string') return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.origin !== value || url.port === '0') return false;
  const host = url.hostname;
  // URL canonicalizes numeric aliases. Limit IPv6 to global unicast literals
  // and exclude transition and documentation prefixes.
  if (host.startsWith('[')) {
    return /^\[[23][a-f0-9]{3}:/.test(host) && !/^\[(?:2001:(?:0|db8)?:|2002:|3fff:)/.test(host);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || (b === 88 && c === 99) || (b === 0 && [0, 2].includes(c))))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113));
  }
  return host.length <= 253 && host.includes('.') && !/(^|\.)(localhost|local|internal)$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function validateLookup(lookup) {
  if (isObject(lookup) && Object.hasOwn(lookup, 'kind') && lookup.kind !== 'direct') {
    fail('UNSUPPORTED_CAPABILITY', '/lookup/kind');
  }
  fields(lookup, '/lookup', ['kind', 'path']);
  const { path } = lookup;
  if (typeof path !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+\/)*\{operationId\}$/.test(path)
      || path.split('/').some(segment => segment === '.' || segment === '..')) fail('INVALID_ROUTE', '/lookup/path');
}

function validateRow(row) {
  fields(row, '/row', rowFields);
  const used = new Set();
  for (const name of rowFields) {
    const path = row[name];
    if (!validNativePath(path)) fail('INVALID_PATH', '/row/' + name);
    const key = JSON.stringify(path);
    if (used.has(key)) fail('SHARED_PATH', '/row/' + name);
    used.add(key);
  }
}

function normalizeStates(states) {
  fields(states, '/states', groups);
  const seen = new Set();
  const sorted = {};
  for (const group of groups) {
    const tokens = states[group];
    const pointer = '/states/' + group;
    if (!Array.isArray(tokens) || (group === 'committed' && !tokens.length)) fail('INVALID_STATES', pointer);
    for (const [i, token] of tokens.entries()) {
      if (!nonempty(token)) fail('INVALID_STATES', pointer + '/' + i);
      if (seen.has(token)) fail('DUPLICATE_STATE', pointer + '/' + i);
      seen.add(token);
    }
    sorted[group] = tokens.toSorted();
  }
  return sorted;
}

export function buildPlan(input) {
  fields(input, '', required, Object.keys(defaults));
  const spec = { ...defaults, ...input };
  if (spec.schema !== 'osuite.target.v1') fail('INVALID_FIELD', '/schema');
  if (!safeId(spec.templateId) || !/^custom_[A-Za-z0-9_]/.test(spec.templateId)) fail('INVALID_FIELD', '/templateId');
  if (!positive(spec.version)) fail('INVALID_FIELD', '/version');
  if (!safeId(spec.tool) || spec.tool.length > 128) fail('INVALID_FIELD', '/tool');
  for (const key of ['resourceId', 'reviewerId', 'tenant']) {
    if (!nonempty(spec[key])) fail('INVALID_FIELD', '/' + key);
  }
  if (!['test', 'live'].includes(spec.environment)) fail('INVALID_FIELD', '/environment');
  if (!publicOrigin(spec.origin)) fail('INVALID_ORIGIN', '/origin');
  if (spec.recheck !== 'historical') fail('UNSUPPORTED_CAPABILITY', '/recheck');
  if (!positive(spec.visibilityMs) || spec.visibilityMs > 86400000) fail('INVALID_FIELD', '/visibilityMs');
  if (!positive(spec.timeoutMs) || spec.timeoutMs > 5000) fail('INVALID_FIELD', '/timeoutMs');
  if (!['x-request-id', 'request-id'].includes(spec.requestIdHeader)) fail('INVALID_FIELD', '/requestIdHeader');
  validateLookup(spec.lookup);
  validateRow(spec.row);
  spec.states = normalizeStates(spec.states);

  const digest = sha256('osuite.custom-target.v1\0' + canonicalJson({ engine, spec }));
  const ref = { templateId: spec.templateId, version: spec.version, digest, engine };
  return { ref, spec };
}

// Allow for materialized defaults and the reference beyond the raw text limit.
export const planSnapshot = plan => jsonSnapshot(plan, 65536, 16384);

export function checkedPlan(plan) {
  const copy = planSnapshot(plan);
  if (canonicalJson(copy) !== canonicalJson(buildPlan(copy.spec))) fail('INVALID_PLAN');
  const minimal = { ...copy.spec };
  for (const [key, value] of Object.entries(defaults)) if (minimal[key] === value) delete minimal[key];
  if (Buffer.byteLength(canonicalJson(minimal)) > 32768) fail('INPUT_TOO_LARGE');
  return copy;
}

export const open = (state, reason) => ({ kind: 'open', state, reason });
const unconfirmed = reason => open('unconfirmed', reason);
const conflict = reason => open('conflict', reason);
export const timestamp = value => Number.isSafeInteger(value) && value >= 0;
export { exactKeys };

// Even a terminal-looking page cannot stand in for a unique object.
const pageKeys = new Set([
  'more', 'hasmore', 'hasmorepages', 'moreresults', 'hasnext', 'hasnextpage', 'haspreviouspage',
  'cursor', 'startcursor', 'endcursor', 'after', 'before', 'offset', 'startingafter', 'endingbefore',
  'page', 'pageinfo', 'pagesize', 'pagenumber', 'pagecount', 'pagetoken', 'pagecursor', 'pages',
  'link', 'links', 'contentrange', 'totalpages', 'totalcount', 'truncated', 'istruncated', 'partial', 'incomplete',
]);

function pageSignal(key) {
  const name = key.toLowerCase().replace(/[-_]/g, '');
  return pageKeys.has(name) || /^(?:next|previous|pagination|continuation)/.test(name);
}

function singleRow(value, idPath, root = true) {
  return isObject(value) && (root || readPath(value, idPath) === undefined)
    && Object.entries(value).every(([key, item]) =>
      !pageSignal(key) && !['errors', 'error', 'timeout', 'timedOut'].includes(key)
      && !(key === 'complete' && item !== true) && !Array.isArray(item)
      && (!isObject(item) || singleRow(item, idPath, false)));
}

export const validRequestId = value => typeof value === 'string' && /^[^\s,\x00-\x1f\x7f]+$/.test(value);

function validHeaders(headers, requestIdHeader) {
  if (!isObject(headers)) return false;
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (typeof value !== 'string' || pageSignal(name.replace(/^x-/, ''))) return false;
    if (name === requestIdHeader) {
      if (!validRequestId(value)) return false;
      count++;
    }
  }
  return count === 1;
}

function readPath(row, path) {
  for (const key of path) {
    if (!isObject(row) || !Object.hasOwn(row, key)) return undefined;
    row = row[key];
  }
  return row;
}

export function validInput({ args, operationId, actionId }) {
  return validCustomArgs(args) && nonempty(operationId) && nonempty(actionId);
}

export function validActionTimes({ dispatchMs, reportedEndMs, studioDeadlineMs }) {
  return timestamp(dispatchMs) && timestamp(studioDeadlineMs) && (reportedEndMs === null || timestamp(reportedEndMs));
}

// The wire lookup and the preflight both enter here with a JSON snapshot.
// Only the reader retains the projection for a terminal decision.
export function evaluateLookup(spec, data) {
  const { http } = data;
  if (!exactKeys(http, ['status', 'headers', 'body']) || http.status !== 200) return unconfirmed('http_response');
  if (!validHeaders(http.headers, spec.requestIdHeader)) return unconfirmed('response_headers');
  if (!singleRow(http.body, spec.row.id)) return unconfirmed('incomplete_lookup');
  const facts = Object.fromEntries(rowFields.map(name => [name, readPath(http.body, spec.row[name])]));
  const result = evaluateFacts(spec, data, facts);
  return result.kind === 'candidate' ? { ...result, facts } : result;
}

// Offline verification starts here with the signed projection. Neither path
// takes an outcome, a visibility decision or an expected binding from the row.
export function evaluateFacts(spec, data, facts) {
  const { operationId, actionId, args, dispatchMs, reportedEndMs, studioDeadlineMs, scanStartMs, observedMs } = data;
  if (!validActionTimes(data) || !timestamp(scanStartMs) || !timestamp(observedMs)
      || scanStartMs < dispatchMs || observedMs < scanStartMs) return unconfirmed('invalid_timing');
  if (observedMs - scanStartMs > spec.timeoutMs) return open('verify_timeout', 'scan_timeout');
  if (!validInput(data)) return conflict('invalid_input');
  if (!exactKeys(facts, rowFields)) return unconfirmed('invalid_facts');
  const { id, status } = facts;
  if (!nonempty(id)) return unconfirmed('missing_id');
  const expected = { operationId, actionId, inputDigest: toolInputDigest(spec.tool, args),
    tenant: spec.tenant, environment: spec.environment, ...args };
  for (const [field, value] of Object.entries(expected)) {
    if (facts[field] !== value) return conflict(field + '_mismatch');
  }

  const { states } = spec;
  if (states.conflict.includes(status)) return conflict('conflicting_status');
  if (states.pending.includes(status)) return open('pending', 'pending_status');
  if (states.committed.includes(status)) return { kind: 'candidate', proposed: 'committed', id };
  if (!states.absent.includes(status)) return unconfirmed('unknown_status');

  const visibleAfter = Math.max(dispatchMs, reportedEndMs ?? dispatchMs) + spec.visibilityMs;
  if (scanStartMs <= visibleAfter || scanStartMs <= studioDeadlineMs) {
    return open('waiting_visibility', 'scan_started_too_early');
  }
  return { kind: 'candidate', proposed: 'absent', id };
}
