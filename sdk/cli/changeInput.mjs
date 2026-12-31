import { createReadStream } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, isObject, sha256 } from '../runtime/protocol.mjs';
import { parseUniqueJson } from '../governed-tools/custom-target-engine.mjs';
import { usage } from './errors.mjs';
import { csvRows } from './refundInput.mjs';
import { changeProfiles } from './changeProfiles.mjs';

const string = x => typeof x === 'string' && x.length > 0;
const list = x => Array.isArray(x) && x.length > 0;
const scalar = x => string(x) || typeof x === 'boolean' || Number.isFinite(x);
const choices = x => Array.isArray(x) ? x : [x];
export const printable = s => s.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '');

function check(ok, key) {
  if (!ok) throw usage('Invalid change profile field ' + printable(key) + '.');
}

function keys(obj, allowed) {
  check(isObject(obj), allowed);
  for (const key of Object.keys(obj)) check(allowed.split(' ').includes(key), key);
}

function validate(profile) {
  keys(profile, 'schema_version system docs records expand only skip timezone fields same_id begins read_only failed grants_access action_types compare_target');
  check(profile.schema_version === 'osuite.change_profile.v1', 'schema_version');
  check(string(profile.system) && /^[a-z0-9][a-z0-9-]{0,39}$/.test(profile.system) && !['stripe', 'bank'].includes(profile.system), 'system');
  if ('docs' in profile) check(string(profile.docs), 'docs');
  if ('timezone' in profile) check(profile.timezone === 'UTC', 'timezone');
  if ('same_id' in profile) check(profile.same_id === 'merge', 'same_id');
  if ('compare_target' in profile) check(typeof profile.compare_target === 'boolean', 'compare_target');
  const columns = new Set();
  function path(p, wildcard = false) {
    check(list(p) && p.length <= 12 && p.every(k => (string(k) && (wildcard || k !== '*'))
      || (Number.isSafeInteger(k) && k >= 0)), 'path');
    columns.add(p[0]);
  }
  function validateCondition(c, key) {
    keys(c, 'path in not_in starts_with ends_with exists at_least');
    path(c.path, true);
    check(Object.keys(c).length === 2, key);
    const op = Object.keys(c).find(k => k !== 'path'), v = c[op];
    if (op === 'exists') check(typeof v === 'boolean', op);
    else if (op === 'at_least') check(Number.isFinite(v), op);
    else check(list(v) && v.length <= 200 && v.every(op === 'in' || op === 'not_in' ? scalar : string), op);
  }
  function paths(arr, key, wildcard = false) {
    check(list(arr), key);
    for (const p of arr) path(p, wildcard);
  }
  if ('records' in profile) paths(profile.records, 'records');
  const fields = profile.fields;
  keys(fields, 'id time operation target actor action_id');
  for (const key of ['id', 'time', 'operation']) check(Object.hasOwn(fields, key), key);
  for (const [key, field] of Object.entries(fields)) {
    check(choices(field).length, key);
    for (const rule of choices(field)) {
      if (isObject(rule) && 'when' in rule) validateCondition(rule.when, 'when');
      if (key === 'action_id') {
        keys(rule, 'exact marked when');
        check(rule.exact || rule.marked, key);
        if ('exact' in rule) paths(rule.exact, 'exact');
        if ('marked' in rule) paths(rule.marked, 'marked', true);
      } else if (isObject(rule) && 'first' in rule) {
        keys(rule, 'first when');
        paths(rule.first, 'first', key === 'target');
      } else {
        keys(rule, 'join with all when');
        paths(rule.join, 'join');
        check(typeof rule.with === 'string', 'with');
        if ('all' in rule) check(typeof rule.all === 'boolean', 'all');
      }
    }
  }
  for (const key of ['skip', 'only', 'read_only', 'grants_access', 'failed', 'begins']) {
    if (!(key in profile)) continue;
    check(Array.isArray(profile[key]), key);
    for (const group of profile[key]) {
      check(!Array.isArray(group) || (key !== 'only' && list(group)), key);
      for (const c of choices(group)) validateCondition(c, key);
    }
  }
  if ('expand' in profile) {
    check(Array.isArray(profile.expand), 'expand');
    for (const e of profile.expand) {
      keys(e, 'path as after columns name replace');
      path(e.path);
      check(['json', 'csv'].includes(e.as), 'as');
      if ('after' in e) check(string(e.after), 'after');
      if ('replace' in e) check(typeof e.replace === 'boolean', 'replace');
      check(e.replace ? !('name' in e) : string(e.name), 'name');
      if (e.as === 'csv') check(list(e.columns) && e.columns.every(string) && new Set(e.columns).size === e.columns.length, 'columns');
      else check(!('columns' in e), 'columns');
    }
  }
  if ('action_types' in profile) {
    check(isObject(profile.action_types), 'action_types');
    for (const [op, types] of Object.entries(profile.action_types)) check(op && list(types) && types.every(string), 'action_types');
  }
  return columns;
}

async function readFile(file, limit) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of file === '-' ? process.stdin : createReadStream(file)) {
      size += chunk.length;
      if (size > limit) throw usage('File exceeds ' + limit + ' bytes.');
      chunks.push(chunk);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch (error) {
    if (error.code === 'USAGE') throw error;
    throw usage('Cannot read file as UTF-8.');
  }
}

export async function loadProfile(name) {
  if (Object.hasOwn(changeProfiles, name)) return changeProfiles[name];
  if (!name?.endsWith('.json')) throw usage('Supply a built-in name or .json file with --profile.');
  const text = await readFile(name, 65536);
  try { return parseUniqueJson(text, 65536); }
  catch (error) {
    if (error.code === 'DUPLICATE_KEY') throw usage('Repeated profile key ' + printable(error.pointer) + '.');
    throw usage('Invalid change profile JSON.');
  }
}

function at(obj, path) {
  for (const k of path) {
    if (obj === null || typeof obj !== 'object' || !Object.hasOwn(obj, k)) return;
    obj = obj[k];
  }
  return obj;
}

function* values(obj, path, start = 0) {
  for (let i = start; i < path.length; i++) {
    const k = path[i];
    if (k === '*') {
      if (Array.isArray(obj)) for (const el of obj) yield* values(el, path, i + 1);
      return;
    }
    if (obj === null || typeof obj !== 'object' || !Object.hasOwn(obj, k)) return;
    obj = obj[k];
  }
  if (obj != null && obj !== '') yield obj;
}

const lower = value => typeof value === 'string' ? value.toLowerCase() : value;
function condition(record, c) {
  for (const value of values(record, c.path)) {
    if (c.exists !== undefined) return c.exists;
    if (!scalar(value)) continue;
    const v = lower(value);
    if (c.not_in?.some(x => lower(x) === v)) return false;
    if (c.in?.some(x => lower(x) === v)) return true;
    if (string(v) && (c.starts_with?.some(x => v.startsWith(lower(x))) || c.ends_with?.some(x => v.endsWith(lower(x))))) return true;
    if (c.at_least !== undefined && typeof v !== 'boolean' && String(v).trim() && Number.isFinite(+v) && +v >= c.at_least) return true;
  }
  return c.exists === false || !!c.not_in;
}

const present = v => scalar(v) && String(v).trim() !== '';

function first(obj, paths = []) {
  for (const path of paths) {
    const value = at(obj, path);
    if (present(value)) return String(value);
  }
  return null;
}

function targets(obj, paths) {
  for (const path of paths) {
    const names = new Set();
    for (const value of values(obj, path)) if (present(value)) names.add(String(value));
    if (!names.size) continue;
    if (names.size === 1) return [...names];
    for (const name of names) {
      for (let i = 1; i < name.length; i++) {
        if (name[i] === '/' || name[i] === ':') names.delete(name.slice(0, i));
      }
    }
    return [...names];
  }
  return null;
}

function field(obj, rules = [], multiple = false) {
  for (const rule of choices(rules)) {
    if (rule.when && !condition(obj, rule.when)) continue;
    if (rule.first) {
      const value = multiple ? targets(obj, rule.first) : first(obj, rule.first);
      if (value) return value;
    } else {
      const parts = rule.join.map(path => at(obj, path));
      if (present(parts[0]) && (!rule.all || parts.every(present))) {
        const value = parts.filter(present).join(rule.with);
        return multiple ? [value] : value;
      }
    }
  }
  return null;
}

function marker(obj, paths = []) {
  for (const path of paths) for (const value of values(obj, path)) {
    if (!string(value)) continue;
    const match = /osuite=([A-Za-z0-9_.~-]{0,100})/.exec(value);
    if (!match) continue;
    // A malformed marker must also block matching by target.
    const next = value[match.index + match[0].length];
    return !next || /[\s"',;()[\]{}\/*|&<>]/.test(next) ? match[1] : '';
  }
  return null;
}

function actionId(record, rules = []) {
  for (const rule of choices(rules)) {
    if (rule.when && !condition(record, rule.when)) continue;
    const exact = first(record, rule.exact);
    const action_id = exact ?? marker(record, rule.marked);
    if (action_id !== null) return { action_id, marked: !exact };
  }
  return { action_id: null, marked: false };
}

const submillisDigits = time => +time >= 1e17 ? 6 : +time >= 1e14 ? 3 : 0;

function recordTime(s, timezone) {
  let ms;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const digits = submillisDigits(s);
    ms = digits ? Number(s.split('.')[0].slice(0, -digits)) : +s >= 1e11 ? +s : +s * 1000;
  } else {
    const m = /^(\d{4}-\d\d-\d\d)[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-]\d\d:?\d\d| UTC| GMT)?$/i.exec(s);
    if (!m || (!m[3] && !timezone) || !Number.isFinite(Date.parse(m[1])) || new Date(m[1]).toISOString().slice(0, 10) !== m[1]) return null;
    ms = Date.parse(m[1] + 'T' + m[2] + (/^[+-]/.test(m[3]) ? m[3] : 'Z'));
  }
  return ms >= Date.UTC(2000, 0, 1) && ms <= Date.now() + 86400000 ? new Date(ms).toISOString() : null;
}

function invalid() { throw usage('Supply valid JSON, JSON Lines or CSV with a header used by this profile.'); }
function asObject(header, row) {
  if (row.length !== header.length) invalid();
  return Object.fromEntries(header.map((key, i) => [key, row[i]]));
}

function expand(obj, rules = []) {
  for (const rule of rules) {
    const value = at(obj, rule.path);
    if (value == null) continue;
    if (typeof value !== 'string') invalid();
    if (rule.after && !value.startsWith(rule.after)) continue;
    const text = value.slice(rule.after?.length ?? 0);
    let result;
    if (rule.as === 'json') result = JSON.parse(text);
    else {
      const rows = csvRows(text, invalid);
      const row = rows.next().value;
      if (!row || !rows.next().done) invalid();
      result = asObject(rule.columns, row.row);
    }
    obj = rule.replace ? result : { ...obj, [rule.name]: result };
  }
  return obj;
}

function* records(text, profile, columns) {
  const input = text.trimStart();
  if (!input) invalid();
  if (input.startsWith('{') || input.startsWith('[')) {
    let data;
    try { data = JSON.parse(input); }
    catch { if (input[0] === '[') invalid(); }
    if (Array.isArray(data)) { yield* data; return; }
    if (isObject(data)) {
      for (const p of profile.records ?? []) {
        const array = at(data, p);
        if (Array.isArray(array)) { yield* array; return; }
      }
      yield data;
      return;
    }
  }
  if (!input.startsWith('{')) {
    const csv = csvRows(text, invalid);
    let header;
    try { header = csv.next().value?.row; } catch { /* The first JSON line may be damaged. */ }
    if (header?.some(k => columns.has(k))) {
      if (new Set(header).size !== header.length) invalid();
      for (const { row } of csv) yield asObject(header, row);
      return;
    }
  }
  for (const line of input.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { /* Count the line below. */ }
    yield record;
  }
}

function externalId(id) {
  if (id.length <= 200) return id;
  return id.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') + '~' + sha256(id).slice(0, 32);
}

const details = ['operation', 'target', 'actor', 'action_id'];

function submillis(time) {
  const fraction = /\.(\d+)/.exec(time)?.[1] ?? '';
  const digits = submillisDigits(time);
  const rest = digits ? time.split('.')[0].slice(-digits) + fraction : fraction.slice(+time >= 1e11 ? 0 : 3);
  return rest.replace(/0+$/, '');
}

function byTime(a, b) {
  if (a.time === b.time) return 0;
  return a.row.occurred_at.localeCompare(b.row.occurred_at) || submillis(a.time).localeCompare(submillis(b.time));
}

function signature(row) {
  return [lower(row.operation), row.target && JSON.stringify((row.targets ?? [row.target]).map(lower).sort()), lower(row.actor)];
}

function splitStages(stages) {
  const groups = new Map();
  for (const stage of stages) {
    const parts = signature(stage.row), key = JSON.stringify(parts);
    if (!groups.has(key)) groups.set(key, { parts, stages: [] });
    groups.get(key).stages.push(stage);
  }
  const all = [...groups.values()];
  if (all.every(g => g.parts.every((v, i) => !!v === !!all[0].parts[i]))) {
    return { groups: all.map(g => g.stages), unread: 0 };
  }
  const compatible = (a, b) => a.every((v, i) => !v || !b[i] || v === b[i]);
  const subset = (a, b) => a.every((v, i) => !v || v === b[i]);
  // A stage missing a field must not bridge two different changes. Only the most
  // specific combinations are candidates, including ones still missing a field.
  const candidates = all.filter(g => !g.parts.includes(null) || !all.some(h => h !== g && subset(g.parts, h.parts)));
  function resolve(parts) {
    if (!parts.includes(null)) return parts;
    const known = [...parts];
    for (const candidate of candidates) {
      if (!compatible(parts, candidate.parts)) continue;
      if (!compatible(known, candidate.parts)) return null;
      for (let i = 0; i < parts.length; i++) known[i] ??= candidate.parts[i];
    }
    return known;
  }
  const result = new Map();
  let unread = 0;
  for (const g of all) {
    const known = resolve(g.parts);
    if (!known) { unread += g.stages.length; continue; }
    const key = JSON.stringify(known);
    if (!result.has(key)) result.set(key, []);
    for (const stage of g.stages) result.get(key).push(stage);
  }
  return { groups: [...result.values()], unread };
}

function mergeStages(stages) {
  stages.sort((a, b) => {
    const order = byTime(a, b);
    if (order) return order;
    // Some systems stamp every stage with the request time. Break ties independently of file order.
    for (const key of [...details, 'marked']) {
      const x = a.row[key] ?? '', y = b.row[key] ?? '';
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  });
  const { row, time } = stages[0];
  for (const key of details) {
    const source = stages.find(s => s.row[key] != null);
    if (!source) continue;
    row[key] = source.row[key];
    if (key === 'target' && source.row.targets) row.targets = source.row.targets;
    if (key === 'action_id') row.marked = source.row.marked;
  }
  row.grants_access = stages.some(s => s.row.grants_access);
  const outcomes = stages.filter(s => s.failed !== null);
  return { time, row, readOnly: stages.every(s => s.readOnly), failed: outcomes.length > 0 && outcomes.every(s => s.failed) };
}

export async function readChanges(profile, files, actors, { period_from, period_to }) {
  const columns = validate(profile), fields = profile.fields, seen = new Map(), changes = [], filtered = [];
  const merge = profile.same_id === 'merge';
  const skipped = { read_only: 0, failed: 0, other_actors: 0, outside_period: 0, other: 0 };
  let unread = 0, first_record = null, last_record = null;
  for (const file of files) {
    const text = await readFile(file, 64 * 1024 * 1024);
    let hasRecords = false, recognized = false;
    for (const raw of records(text, profile, columns)) {
      hasRecords = true;
      let record;
      try { record = expand(raw, profile.expand); } catch { /* Preserve the outer time. */ }
      const time = field(record ?? raw, fields.time);
      const occurred_at = recordTime(time, profile.timezone);
      if (occurred_at && (!first_record || occurred_at < first_record)) first_record = occurred_at;
      if (occurred_at && (!last_record || occurred_at > last_record)) last_record = occurred_at;
      const id = field(record ?? raw, fields.id);
      const operation = field(record, fields.operation);
      if (id && time && operation) recognized = true;
      if (!isObject(record)) { unread++; continue; }
      const any = groups => groups?.some(group => choices(group).every(c => condition(record, c))) ?? false;
      if (any(profile.skip) || profile.only?.some(c => !condition(record, c))) { skipped.other++; continue; }
      if (!id || (merge && !occurred_at)) { unread++; continue; }
      const key = merge ? id.toLowerCase() : id;
      const names = field(record, fields.target, true);
      const row = { external_id: key, occurred_at, operation, target: names?.join(', ') ?? null,
        ...(names?.length > 1 && { targets: names }), actor: field(record, fields.actor), ...actionId(record, fields.action_id),
        grants_access: any(profile.grants_access) };
      const failed = any(profile.begins) ? null : any(profile.failed);
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push({ time, row, failed, readOnly: any(profile.read_only), raw: merge ? null : raw });
    }
    if (hasRecords && !recognized) throw usage(printable(file) + ': These records do not look like ' + profile.system + ' records.');
  }
  function count(change) {
    const { row, failed, readOnly } = change;
    const { occurred_at, actor } = row;
    if (!occurred_at || !row.operation) { unread++; return; }
    if (occurred_at < period_from || occurred_at > period_to) skipped.outside_period++;
    else if (failed) { skipped.failed++; return; }
    else if (readOnly && !row.grants_access) { skipped.read_only++; return; }
    else if (actors.length && !actors.some(a => a.endsWith('*') ? actor?.startsWith(a.slice(0, -1)) : actor === a)) skipped.other_actors++;
    else { changes.push(change); return; }
    if (row.action_id) filtered.push({ action_id: row.action_id, marked: row.marked });
  }
  for (const stages of seen.values()) {
    const first = stages[0];
    if (stages.length === 1) count(first);
    else if (!merge) {
      if (stages.some(s => s.time !== first.time || s.failed !== first.failed || s.readOnly !== first.readOnly
          || !isDeepStrictEqual(s.row, first.row))) {
        unread += stages.length;
        continue;
      }
      skipped.other += stages.length - new Set(stages.map(s => canonicalJson(s.raw))).size;
      count(first);
    } else {
      const split = splitStages(stages);
      unread += split.unread;
      for (const group of split.groups) {
        const change = mergeStages(group);
        if (split.groups.length > 1) change.row.external_id += '~' + sha256(JSON.stringify(signature(change.row))).slice(0, 16);
        count(change);
      }
    }
  }
  changes.sort((a, b) => byTime(a, b) || (merge ? a.row.external_id.localeCompare(b.row.external_id) : 0));
  const rows = changes.map(({ row }) => {
    row.external_id = externalId(row.external_id);
    return row;
  });
  return { rows, filtered, skipped, unread, first_record, last_record };
}
