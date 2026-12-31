import { sha256 } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';
import { changeProfiles } from './changeProfiles.mjs';
import { loadProfile, printable, readChanges } from './changeInput.mjs';
import { timestamp } from './refundStripe.mjs';
import { approved, checkLabel, readActions, sendReport, studioClient } from './reconciliation.mjs';

const hash = s => sha256(s.trim().toLowerCase()).slice(0, 32);
const clean = s => s?.trim() ? s.replace(/[\p{Cc}\p{Cs}]/gu, '\uFFFD') : null;
const clip = (s, max) => s?.length > max ? s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : s;
const itemFields = ['external_id', 'kind', 'operation', 'target', 'actor', 'grants_access', 'occurred_at', 'action_id'];
const kinds = ['no_approval', 'denied_but_happened', 'outside_time', 'target_differs', 'twice', 'possible_match', 'not_found'];

function actionIndex(actions) {
  const ids = new Map(), targets = new Map();
  for (const a of actions) {
    ids.set(a.action_id, a);
    for (const key of a.values) {
      if (!targets.has(key)) targets.set(key, []);
      targets.get(key).push(a);
    }
  }
  let sorted;
  function byId({ action_id: id, marked }) {
    if (ids.has(id) || !marked || id.length < 20) return ids.get(id);
    sorted ??= [...ids.keys()].sort();
    let lo = 0, hi = sorted.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (sorted[mid] < id) lo = mid + 1;
      else hi = mid;
    }
    if (sorted[lo]?.startsWith(id) && !sorted[lo + 1]?.startsWith(id)) return ids.get(sorted[lo]);
  }
  return { byId, targets };
}

const start = a => Date.parse(a.released_at ?? a.approved_at ?? a.registered_at);
function inTime(a, time, direct = false) {
  // The agent reports the end. It must not keep an old approval open.
  const end = Math.min(a.ended_at ? Date.parse(a.ended_at) : Infinity, start(a) + (direct || a.ended_at ? 24 : 1) * 3600000);
  return time >= start(a) - 60000 && time <= end + 300000;
}

function compare({ rows, filtered }, actions, period, types, mapping, profile, once) {
  const { byId, targets } = actionIndex(actions);
  const used = new Set(), linked = new Set(), differences = new Map();
  for (const row of filtered) {
    const action = byId(row);
    if (action) linked.add(action.action_id);
  }
  let matched = 0, id_only = 0, no_person = 0, unknown = 0;
  const rank = a => !approved(a) ? 2 : used.has(a) ? 1 : 0;
  const order = once ? rows.filter(r => r.action_id !== null).concat(rows.filter(r => r.action_id === null)) : rows;
  for (const row of order) {
    const { external_id, operation, target, actor, occurred_at, grants_access, action_id } = row;
    const time = Date.parse(occurred_at);
    const names = row.targets ?? (target ? [target] : []), keys = names.map(hash);
    const covers = a => keys.length > 0 && keys.every(key => a.values.includes(key));
    let action, kind;
    if (action_id !== null) {
      action = byId(row);
      if (!action) unknown++;
    } else if (target) {
      const candidates = (targets.get(keys[0]) ?? []).filter(a => covers(a) && inTime(a, time));
      const allowed = mapping.get(operation);
      for (const a of candidates) {
        if (!allowed?.includes(a.action_type)) continue;
        if (!action || rank(a) < rank(action) || (rank(a) === rank(action)
            && Math.abs(start(a) - time) < Math.abs(start(action) - time))) action = a;
      }
      if (!action) {
        const tails = names.map(name => hash(name.trim().split(/[/:]/).at(-1)));
        const possible = new Set();
        for (const key of [keys[0], tails[0]]) {
          for (const a of targets.get(key) ?? []) {
            if (approved(a) && inTime(a, time) && keys.every((k, i) => a.values.includes(k) || a.values.includes(tails[i]))) possible.add(a);
          }
        }
        if (possible.size === 1) {
          [action] = possible;
          kind = 'possible_match';
        }
      }
    }
    if (action) linked.add(action.action_id);
    if (!action) kind = 'no_approval';
    else if (!kind) {
      const includesTarget = action.values_complete && covers(action);
      if (!approved(action)) kind = 'denied_but_happened';
      else if (!inTime(action, time, true)) kind = 'outside_time';
      else if (action_id && target && profile.compare_target && action.values.length && action.values_complete && !includesTarget) kind = 'target_differs';
      else if (once && used.has(action)) kind = 'twice';
      else {
        matched++;
        if (!action.by_person) no_person++;
        if (action_id && !includesTarget) id_only++;
        used.add(action);
        continue;
      }
    }
    differences.set(row, { external_id, kind, operation: clip(clean(operation), 200), target: clip(clean(target), 300), actor: clip(clean(actor), 300),
      grants_access, occurred_at, action_id: action?.action_id ?? null });
  }
  const items = rows.filter(r => differences.has(r)).map(r => differences.get(r));
  for (const a of actions) {
    if (types.includes(a.action_type) && a.state === 'completed' && !linked.has(a.action_id)
        && a.registered_at >= period.period_from && a.registered_at <= period.period_to) {
      items.push({ external_id: null, kind: 'not_found', operation: clip(clean(a.action_type), 200), target: null, actor: null,
        grants_access: false, occurred_at: a.registered_at, action_id: a.action_id });
    }
  }
  if (types.length) items.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  return { matched, id_only, no_person, items, linked, unknown };
}

async function readSettled(client, system, source, rows, items, linked) {
  const results = new Map(rows.map(r => [r.external_id, null]));
  for (const i of items) if (i.external_id) results.set(i.external_id, i.kind);
  const query = new URLSearchParams({ system, source, status: 'open', limit: '200' });
  const seen = new Set(), settled = [];
  const failed = () => usage('Not checked. Could not read all open differences from Studio.');
  let total;
  do {
    query.set('offset', seen.size);
    const { ok, body } = await client.request('GET', '/api/reconciliation?' + query);
    total ??= body?.total;
    if (!ok || !Number.isSafeInteger(total) || total < 0 || total !== body?.total || !Array.isArray(body.items)
        || seen.size + body.items.length > total || (seen.size < total && !body.items.length)) throw failed();
    for (const item of body.items) {
      if (item?.system !== system || item.source !== source || item.status !== 'open' || !kinds.includes(item.kind)) throw failed();
      const { kind } = item, missing = kind === 'not_found', id = missing ? item.action_id : item.external_id;
      const key = kind + ':' + id;
      if (typeof id !== 'string' || !id || seen.has(key)) throw failed();
      seen.add(key);
      if (missing ? linked.has(id) : results.has(id) && results.get(id) !== kind) settled.push({ kind, id });
    }
  } while (seen.size < total);
  return settled;
}

function profiles(names, io) {
  if (names.length > 1 || (names.length && !Object.hasOwn(changeProfiles, names[0]))) throw usage('Choose one built-in profile.');
  if (names.length) return io.data(changeProfiles[names[0]]);
  const list = Object.entries(changeProfiles).map(([name, p]) => ({ name, docs: p.docs ?? 'https://docs.osuite.ai/docs/reference/change-records' }));
  io.data(list, list.map(p => p.name + ' · ' + p.docs).join('\n'));
}

export async function changes({ args, opts, entry }, io) {
  if (entry.path === 'changes profiles') return profiles(args._, io);
  if (args._.length || !args.profile || !args.file?.length || !args.from || !args.to || Number(args.limit) === 0
      || typeof opts.json === 'string' || opts.workspace || opts['base-url'] || (args.report && !args.source)) throw usage(entry.usage);
  const profile = await loadProfile(args.profile);
  const from = timestamp(args.from, false), to = timestamp(args.to, true) + (args.to.length === 10 ? 999 : 0);
  if (from > to) throw usage('Choose a start time at or before the end time.');
  const period = { system: profile?.system, period_from: new Date(from).toISOString(), period_to: new Date(to).toISOString() };
  const actors = args.actor ?? [], action_types = args['action-type'] ?? [], source = args.source;
  if (actors.some(a => a.slice(0, -1).includes('*'))) throw usage('Use * only at the end of --actor.');
  if (action_types.some(t => !t.trim() || t.length > 128) || action_types.length > 100) throw usage('Check --action-type.');
  const mapping = new Map(Object.entries(profile?.action_types ?? {}));
  for (const value of args.map ?? []) {
    const parts = value.split('=');
    if (parts.length !== 2 || !parts.every(x => x.trim())) throw usage('Use --map operation=action_type.');
    const [op, type] = parts;
    const existing = mapping.get(op) ?? [];
    if (!Array.isArray(existing)) throw usage('Invalid change profile field action_types.');
    mapping.set(op, [...existing, type]);
  }
  const { rows, filtered, ...counts } = await readChanges(profile, args.file, actors, period);
  const { outside_period, read_only, failed, other_actors } = counts.skipped;
  const dates = 'Records in files: ' + counts.first_record + ' – ' + counts.last_record + '.';
  if (outside_period && !rows.length && !read_only && !failed && !other_actors) {
    throw usage('No records in the selected period. Check --from and --to. ' + dates);
  }
  const client = studioClient();
  if (source) checkLabel(source);
  const actions = await readActions(client, period, 'changes');
  const { matched, id_only, no_person, items, linked, unknown } = compare({ rows, filtered }, actions, period, action_types, mapping, profile, args.once);
  const result = { ...period, ...counts, read: rows.length, matched, id_only, no_person, items };
  const complete = counts.unread === 0, ok = complete && !items.length, unchecked = action_types.length ? [] : ['not_found'];
  let reported_fields = null, run = null;
  if (args.report) {
    const settled = await readSettled(client, profile.system, source, rows, items, linked);
    const body = { schema_version: 'osuite.reconciliation.v2', source, ...result, settled, action_types };
    if (items.length > 1000 || settled.length > 1000 || Buffer.byteLength(JSON.stringify(body)) > 1048576) {
      throw usage('Report too large. Check a shorter period to report.');
    }
    reported_fields = [...Object.keys(body), ...itemFields.map(f => 'items.' + f), 'settled.kind', 'settled.id',
      ...Object.keys(counts.skipped).map(f => 'skipped.' + f)];
    run = await sendReport(client, body);
  }
  process.exitCode = !complete ? 2 : ok ? 0 : 1;
  const note = unknown + (unknown === 1 ? ' record has' : ' records have') + ' an action ID that could not be found in this workspace.';
  if (opts.json) {
    if (unknown) process.stderr.write(note + '\n');
    return io.data({ ok, ...result, complete, unchecked, reported_fields, run });
  }
  io.line(period.system + ' · ' + period.period_from + ' – ' + period.period_to + ' · ' + rows.length + ' read, ' + matched + ' matched.');
  if (counts.first_record) io.line(dates);
  io.line(no_person + (no_person === 1 ? ' matched action' : ' matched actions') + ' that no person approved.');
  const totals = Object.entries({ ...counts.skipped, unread: counts.unread }).filter(([, n]) => n);
  if (totals.length) io.line(totals.map(([key, n]) => n + ' ' + key.replaceAll('_', ' ')).join(', '));
  const limit = Number(args.limit ?? 20);
  for (const i of items.slice(0, limit)) {
    io.line(printable([i.occurred_at, i.external_id, i.operation, i.target, i.actor, i.grants_access && 'New access',
      i.kind, i.action_id].filter(Boolean).join(' · ')));
  }
  if (items.length > limit) io.line(items.length + ' differences. Use --json to see all.');
  if (reported_fields) io.line('Sent to Studio: ' + reported_fields.join(', '));
  if (run) io.line('Reported to Studio. ' + run.new_items + ' new, ' + run.known_items + ' known, ' + run.resolved_items + ' resolved.');
  if (id_only) io.line(id_only + ' matched by ID only. Their target is not in the approved request.');
  if (unknown) io.line(note);
  if (unchecked.length) io.line('Not checked for completed OSuite actions missing from the records.');
  io.line('This covers the records in these files. A log that was off or a file you left out does not show here.');
}
