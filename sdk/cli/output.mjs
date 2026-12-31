import { closest } from './registry.mjs';
import { scoped } from './handoff.mjs';
import { redactTokens, usage } from './errors.mjs';

export function selectFields(data, selection) {
  if (typeof selection !== 'string') return data;
  const fields = selection.split(',');
  const rows = Array.isArray(data) ? data : [data];
  const available = [...new Set(rows.flatMap(row => Object.keys(row ?? {})))];
  const unknown = fields.find(field => !available.includes(field));
  if (unknown && available.length) {
    throw Object.assign(usage(`Unknown field "${unknown}". Did you mean "${closest(unknown, available)}"? Available fields are ${available.join(', ')}.`),
      { available_fields: available });
  }
  const pick = row => row && typeof row === 'object'
    ? Object.fromEntries(fields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]))
    : row;
  return Array.isArray(data) ? data.map(pick) : pick(data);
}

// Records carry whole evidence envelopes, hundreds of kilobytes for one action.
// Print what is needed to act on, name what was left out and how to get it.
const brief = ['id', 'verdict', 'agent', 'summary', 'status', 'action_type', 'risk_score', 'reversible', 'systems_touched', 'error_message',
  'timestamp_start', 'timestamp_end', 'approval_expires_at', 'review_url', 'action_id', 'agent_id', 'declared_goal'];
const isList = path => ['approvals', 'approvals list', 'decisions list'].includes(path);
const isRecord = path => ['approvals show', 'decisions show'].includes(path);
const plain = value => value === null || typeof value !== 'object' && !(typeof value === 'string' && value.length > 2000);
const omitted = (rows, kept, full) => {
  const fields = [...new Set(rows.flatMap(row => Object.keys(row)))].filter(key => !kept.has(key)).sort();
  return fields.length ? { omitted: { fields, full } } : {};
};
function record(row, full) {
  const keep = Object.entries(row).filter(([key, value]) => value != null && (plain(value) || key === 'rules'));
  const kept = new Set([...keep.map(([key]) => key), ...Object.keys(row).filter(key => row[key] == null)]);
  return { ...Object.fromEntries(keep), ...omitted([row], kept, full) };
}

function shorten(row, full, index, truncated) {
  const fields = [];
  function visit(value, name) {
    if (typeof value === 'string' && value.length > 512) {
      fields.push(name);
      return value.slice(0, 512).replace(/[\uD800-\uDBFF]$/, '') + '…';
    }
    if (Array.isArray(value)) return value.map((item, i) => visit(item, name + '[' + i + ']'));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, name ? name + '.' + key : key)]));
  }
  const result = visit(row, '');
  if (fields.length) truncated.push({ index, fields, full });
  return result;
}

function page(rows, opts, entry, args, more) {
  const name = entry.path === 'approvals' ? 'approvals list' : entry.path;
  const short = isList(name) && typeof opts.json !== 'string' && !args.full;
  const selected = short ? rows.map(row => Object.fromEntries(brief.filter(key => row[key] !== undefined).map(key => [key, row[key]])))
    : selectFields(rows, opts.json);
  const truncated = [];
  const items = selected.map((row, index) => {
    const id = rows[index].action_id ?? (entry.handler === 'agents' ? rows[index].agent_id : null) ?? rows[index].id;
    if (args.full || !id || String(id).startsWith('-') || !['approvals', 'decisions', 'agents', 'policies', 'runtimes', 'confirmations'].some(group => name === group + ' list')) return row;
    return shorten(row, scoped(opts, entry.handler, 'show', id, ...(isRecord(entry.handler + ' show') ? ['--full'] : [])), index, truncated);
  });
  const filters = ['status', 'agent', 'since'].flatMap(key => args[key] ? ['--' + key, args[key]] : []);
  const next = more ? scoped(opts, ...name.split(' '), ...filters, '--limit', args.limit ?? 20,
    '--offset', Number(args.offset ?? 0) + rows.length, ...(args.full ? ['--full'] : [])) + (typeof opts.json === 'string' ? '=' + opts.json : '') : null;
  return { items, has_more: Boolean(more), next, ...(truncated.length && { truncated }),
    ...(short && rows.length && omitted(rows, new Set(brief), scoped(opts, ...name.split(' '), ...filters, '--limit', args.limit ?? 20,
      '--offset', args.offset ?? 0, '--full'))),
    ...(name === 'policies list' && { note: 'Studio also applies built-in controls. osuite decisions explain ID names the ones that matched.' }) };
}

export function output(opts, entry, args = {}) {
  const lines = [];
  let sent = false;
  const print = value => {
    // Keep JSON round-trippable without letting log values change terminal direction.
    if (entry?.path === 'changes check' && opts.json) value = value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    process.stdout.write(redactTokens(value) + '\n');
  };
  return {
    // Automation must receive the full handoff even with field selection.
    handoff(value) {
      process.exitCode = 5;
      sent = true;
      print(JSON.stringify(value));
    },
    data(value, text, more = false) {
      sent = true;
      if (opts.json && Array.isArray(value) && (entry?.path === 'approvals' || entry?.path.endsWith(' list'))) {
        return print(JSON.stringify(page(value, opts, entry, args, more)));
      }
      if (opts.json && typeof opts.json !== 'string' && !args.full && isRecord(entry?.path) && value && typeof value === 'object') {
        return print(JSON.stringify(record(value, scoped(opts, ...entry.path.split(' '), value.action_id ?? value.id, '--full'))));
      }
      print(opts.json ? JSON.stringify(selectFields(value, opts.json))
        : text ?? (typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
    },
    progress(line = '') {
      if (!opts.quiet && !opts.json) process.stderr.write(redactTokens(line) + '\n');
    },
    // Existing offline and presentation handlers already produce a complete report.
    line(line = '') {
      if (opts.json) lines.push(line);
      else print(line);
    },
    flush(entry) {
      if (!opts.json || sent) return;
      let result;
      try { result = JSON.parse(lines.join('\n')); }
      catch { result = { ok: !process.exitCode, lines }; }
      if (entry?.handler === 'receipts' && result?.code === 'usage_error') throw usage(`Usage: ${entry.usage}`);
      this.data(result);
    },
  };
}
