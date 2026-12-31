import { readFileSync } from 'node:fs';
import { holders, keyKinds, statuses, validIdentifier, validReaches } from '../inventoryFields.mjs';
import { canonicalJson, sha256 } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';
import { csvRows } from './refundInput.mjs';
import { timestamp } from './refundStripe.mjs';
import { studioClient } from './reconciliation.mjs';

const columns = ['external_id', 'kind', 'status', 'agent_id', 'label', 'reaches', 'held_by', 'credential_id', 'public_key_fingerprint'];
function checkColumns(names) {
  const unknown = names.filter(name => !columns.includes(name));
  if (unknown.length) throw usage('Unknown columns ' + JSON.stringify(unknown) + '. Allowed columns are ' + columns.join(', '));
  if (new Set(names).size !== names.length) throw usage('Remove duplicate columns.');
  for (const name of ['external_id', 'kind']) if (!names.includes(name)) throw usage('Missing ' + name + '.');
}

function csvItems(text) {
  const rows = csvRows(text, line => { throw usage('Invalid CSV quoting on line ' + line); });
  const header = rows.next().value?.row ?? [];
  checkColumns(header);
  const items = [];
  for (const { row, line } of rows) {
    if (row.length !== header.length) throw usage('Wrong number of columns on line ' + line);
    const item = Object.fromEntries(header.map((name, i) => [name, row[i]]).filter(([, value]) => value !== ''));
    if (item.reaches) item.reaches = item.reaches.split(';');
    items.push(item);
  }
  return items;
}

export function inventoryItems(text) {
  let items;
  if (/^\s*[\[{]/.test(text)) {
    try { items = JSON.parse(text); } catch { throw usage('Expected a JSON array of keys.'); }
  } else items = csvItems(text);
  if (!Array.isArray(items) || !items.length || items.length > 5000) throw usage('Supply 1 to 5000 keys.');
  const ids = new Set();
  for (const [i, item] of items.entries()) {
    const invalid = field => { throw usage('Invalid ' + field + ' in item ' + (i + 1)); };
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalid('key');
    checkColumns(Object.keys(item));
    if (item.status === undefined) item.status = 'active';
    for (const field of ['external_id', 'label', 'agent_id', 'credential_id']) {
      if (item[field] !== undefined && !validIdentifier(item[field])) invalid(field);
    }
    if (!keyKinds.includes(item.kind)) invalid('kind');
    if (!statuses.includes(item.status)) invalid('status');
    if (item.held_by !== undefined && !holders.includes(item.held_by)) invalid('held_by');
    if (item.reaches !== undefined && !validReaches(item.reaches)) invalid('reaches');
    const fingerprint = item.public_key_fingerprint;
    if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(fingerprint))) invalid('public_key_fingerprint');
    if (ids.has(item.external_id)) throw usage('Duplicate external_id ' + item.external_id);
    ids.add(item.external_id);
  }
  return items;
}

export async function importInventory(args, io) {
  if (args._.length || !args.file) throw usage('Use --file to select a CSV or JSON file.');
  if (!validIdentifier(args.source)) throw usage('Choose a list name with --source.');
  let generated_at;
  try {
    generated_at = new Date(args.at ? timestamp(args.at) : Date.now()).toISOString();
    if (!/^(?!0000)\d{4}-/.test(generated_at)) throw new Error();
  } catch { throw usage('Use an ISO date or timestamp with a time zone for --at.'); }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(args.file)); }
  catch { throw usage('Cannot read ' + args.file + ' as UTF-8.'); }
  const items = inventoryItems(text);
  const body = { source: args.source, source_kind: args.kind ?? 'saas', generated_at, items };
  body.snapshot_id = sha256(canonicalJson(body));
  if (Buffer.byteLength(JSON.stringify(body)) > 8388608) throw usage('The list exceeds 8 MiB.');
  const keys = items.filter(item => item.status === 'active');
  const active = keys.length, unplaced = keys.filter(item => !item.reaches).length;
  const summary = { read: items.length, active, unplaced };
  const counts = active + ' active, ' + unplaced + ' without a listed system.';
  if (args['dry-run']) return io.data(summary, 'Read ' + items.length + ' keys. ' + counts);

  const response = await studioClient().request('POST', '/api/identity-inventory', body);
  if (response.status === 409) throw new Error('Studio has a newer or conflicting list. Check the export time.');
  if (response.status === 403) throw new Error('Use an Admin API key to import a list.');
  if (!response.ok || response.body?.snapshot_id !== body.snapshot_id) throw new Error('Could not confirm the key list in Studio.');
  return io.data({ ...summary, page: '/systems' }, counts + ' View the list at /systems.');
}
