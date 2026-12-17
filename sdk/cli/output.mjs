import { redactTokens, usage } from './errors.mjs';

export function selectFields(data, selection) {
  if (typeof selection !== 'string') return data;
  const fields = selection.split(',');
  const pick = row => row && typeof row === 'object'
    ? Object.fromEntries(fields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]))
    : row;
  return Array.isArray(data) ? data.map(pick) : pick(data);
}

export function output(opts) {
  const lines = [];
  let sent = false;
  const print = value => process.stdout.write(redactTokens(value) + '\n');
  return {
    // Automation must receive the full handoff even with field selection.
    handoff(value) {
      sent = true;
      print(JSON.stringify(value));
    },
    data(value, text) {
      sent = true;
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
