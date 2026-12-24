import { setTimeout as wait } from 'node:timers/promises';
import { http, when, writeFile } from './api.mjs';
import { isRevoked, redactTokens, revoked, usage } from './errors.mjs';

async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = '', data = [], type = '', id;
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (!line) {
        if (data.length) yield { id, type: type || 'message', data: data.join('\n') };
        data = [];
        type = '';
        id = undefined;
        continue;
      }
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'data') data.push(value);
      if (field === 'event') type = value;
      if (field === 'id' && !value.includes('\0')) id = value;
    }
  }
}

export async function tail(client, args, io, signal) {
  let cursor, connected = false, retries = 0;
  while (true) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let response;
      try {
        response = await http(client, '/api/stream', {
          signal: controller.signal, headers: { Accept: 'text/event-stream', ...(cursor ? { 'Last-Event-ID': cursor } : {}) },
        });
      } finally { clearTimeout(timeout); }
      if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('Studio did not return an event stream.');
      connected = true;
      for await (const event of events(response.body)) {
        let row;
        try { row = JSON.parse(event.data); } catch { row = { message: event.data }; }
        if (isRevoked(row)) throw revoked();
        if (event.type === 'connected') {
          if (row?.replayError) throw new Error('Studio could not replay missed events.');
          continue;
        }
        if (event.id && event.id === cursor) continue;
        if (event.id !== undefined) cursor = event.id;
        retries = 0;
        if (args.type && args.type !== event.type) continue;
        if (args.agent && args.agent !== (row?.agent_id ?? row?.agent)) continue;
        const item = { ...row, type: event.type, event_id: event.id };
        const line = [item.created_at, item.type, item.decision || item.status, item.agent_id,
          item.declared_goal || item.message, item.action_id].filter(Boolean).join('  ');
        io.data(item, line);
      }
    } catch (error) {
      if (signal?.aborted || !connected || error.status || error.code === 'AGENT_IDENTITY_REVOKED' || !(error instanceof TypeError || error.name === 'AbortError')) throw error;
    }
    if (++retries > 5) throw new Error('Studio stream disconnected repeatedly.');
    io.progress('Stream disconnected. Resuming…');
    await wait(Math.min(500 * 2 ** (retries - 1), 5000), undefined, { signal });
  }
}

function csv(rows) {
  const columns = ['id', 'source', 'scope', 'created_at', 'actor_label', 'resource_label', 'title', 'subtitle', 'status', 'severity'];
  const field = value => {
    const text = String(value ?? '');
    return /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return [columns.join(','), ...rows.map(row => columns.map(k => field(row[k])).join(','))].join('\n');
}

export async function exportLogs(client, args, io, opts) {
  const format = args.format ?? (opts.json ? 'json' : 'csv');
  if (!['csv', 'json'].includes(format)) throw usage('Use --format csv or json.');
  const since = when(args.since), until = when(args.until);
  if (since !== null && until !== null && since > until) throw usage('--since must precede --until.');
  // Studio exports its most recent window and ignores date parameters.
  const rawCsv = format === 'csv' && since === null && until === null && (!opts.json || args.output);
  let rows, text;
  if (rawCsv) text = await (await http(client, '/api/activity/export?format=csv')).text();
  else {
    const { events } = await client._request('/api/activity/export?format=json');
    rows = events.filter(event => {
      const timestamp = Date.parse(event.created_at || event.timestamp);
      return (since === null || timestamp >= since) && (until === null || timestamp <= until);
    });
    text = format === 'csv' ? csv(rows) : JSON.stringify(rows, null, 2);
  }
  text = redactTokens(text);
  if (args.output) {
    writeFile(args.output, text);
    return io.data({ file: args.output, format }, `Saved ${args.output}`);
  }
  if (opts.json) return io.data(rows);
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}
