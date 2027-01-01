import { runtimeId } from './api.mjs';
import { choice, policyTypes } from './parser.mjs';
import { usage } from './errors.mjs';
import { isObject, safeId } from '../runtime/protocol.mjs';

const scopes = '/api/policies/export-preapprovals';
const modes = ['observe', 'enforce', 'strict'];

function parseJson(value) {
  try { return JSON.parse(value); } catch { return undefined; } // Never echo request contents.
}

function requestBody({ _, body, 'no-wait': noWait, wait, ...fields }) {
  if (body !== undefined) {
    if (Object.keys(fields).length) throw usage('Use --body or individual fields, not both.');
    const data = parseJson(body);
    if (!isObject(data)) throw usage('Use a JSON object for --body.');
    return data;
  }
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name.replaceAll('-', '_'), value]));
}

function fieldsOnly(data, fields) {
  for (const key of Object.keys(data)) choice('field in --body', key, fields);
}

// POST requires JSON text. PATCH accepts the same representation. Preserve
// already encoded fields, including numeric literals in the original rules.
function policyJson(value, valid, message, limit = 4000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text || text.length > limit || !valid(parseJson(text))) throw usage(message);
  return text;
}

function policyBody(args, userId) {
  const [id] = args._;
  const data = requestBody(args);
  const edit = id !== undefined;
  const fields = ['name', 'policy_type', 'rules', 'active', 'agent_ids', edit ? 'id' : 'created_by'];
  if (!edit) {
    for (const [alias, field] of [['policyType', 'policy_type'], ['agentIds', 'agent_ids']]) {
      if (!Object.hasOwn(data, alias)) continue;
      if (Object.hasOwn(data, field)) throw usage('Supply only one spelling of ' + field + '.');
      data[field] = data[alias];
      delete data[alias];
    }
    fieldsOnly(data, fields);
    if (data.created_by != null && data.created_by !== userId) throw usage('The creator must be the signed-in user.');
    if (data.name == null || data.policy_type == null || data.rules == null) {
      throw usage('Supply --name, --policy-type and --rules or a --body containing all three fields.');
    }
  } else {
    fieldsOnly(data, fields);
    if (!id.trim() || (Object.hasOwn(data, 'id') && data.id !== id)) throw usage('The policy IDs must match.');
    data.id = id;
    if (data.name == null && data.rules == null && data.active == null && data.agent_ids === undefined) {
      throw usage('Edit at least one of --name, --rules, --active or --agent-ids.');
    }
  }
  if (data.name !== undefined && (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 256)) {
    throw usage('Supply a policy name of 1 to 256 characters.');
  }
  choice('policy type', data.policy_type, policyTypes);
  if (args.active !== undefined) data.active = Number(args.active);
  if (data.active != null && ![0, 1].includes(data.active) && !(edit && typeof data.active === 'boolean')) {
    throw usage('Use 0 or 1 for --active.');
  }
  if (data.rules !== undefined) {
    // An edit can omit its type. The API checks the stored rule in that case.
    const checks = ['webhook_check', 'earlier_result'].includes(data.policy_type) && Array.isArray(
      (typeof data.rules === 'string' ? parseJson(data.rules) : data.rules)?.checks);
    const limit = data.policy_type === 'own_rules' || (edit && !data.policy_type) ? 56000 : data.policy_type === 'allowed_values' || checks ? 40000 : 4000;
    data.rules = policyJson(data.rules, isObject, `Use a JSON object of at most ${limit} characters for --rules.`, limit);
  }
  if (data.agent_ids != null) {
    const validIds = ids => Array.isArray(ids) && ids.every(name => typeof name === 'string' && name.trim() && name.length <= 128);
    data.agent_ids = policyJson(data.agent_ids, validIds,
      'Use a JSON array of agent IDs (up to 128 characters each, 4000 total) for --agent-ids.');
  }
  return data;
}

// Check the raw path before URL parsing can hide dot segments or a default port.
function exportDestination(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\%?#@]/u.test(value)) return false;
  const parts = /^https:\/\/([^/:]+)(\/[a-z0-9._~/-]*)$/i.exec(value);
  if (!parts || parts[2].includes('//') || parts[2].split('/').some(s => s === '.' || s === '..')) return false;
  try {
    const { hostname } = new URL(value);
    return hostname.length <= 253 && hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch { return false; }
}

function scopeBody(args) {
  const data = requestBody(args);
  const ids = ['tool_name', 'agent_id', 'credential_id'];
  const fields = [...ids, 'data_classification', 'key_fingerprint', 'destination', 'destination_tenant_id', 'expires_at'];
  fieldsOnly(data, fields);
  if (data.destination_tenant_id != null) ids.push('destination_tenant_id');
  for (const key of ids) {
    if (!safeId(data[key])) throw usage('Supply an exact ID for --' + key.replaceAll('_', '-') + '.');
  }
  const { data_classification: classification, key_fingerprint: fingerprint, expires_at: expiry } = data;
  if (!safeId(classification) || classification.length > 64 || /^(unknown|unspecified|unclassified|none|null)$/i.test(classification)) {
    throw usage('Supply a known --data-classification of up to 64 characters.');
  }
  if (!exportDestination(data.destination)) throw usage('Supply an explicit HTTPS destination path.');
  if (typeof fingerprint !== 'string' || !/^[a-f\d]{64}$/.test(fingerprint)) {
    throw usage('Supply a 64-character lowercase hex key fingerprint.');
  }
  // Personal CLI proposals require an expiry even though the session route allows null.
  if (typeof expiry !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(expiry)
      || !(Date.parse(expiry) > Date.now()) || new Date(expiry).toISOString().slice(0, 19) !== expiry.slice(0, 19)) {
    throw usage('Supply a future UTC --expires-at, e.g. 2030-01-01T00:00:00Z.');
  }
  return data;
}

function effective(doc) {
  const p = doc.effective_posture ?? doc.posture;
  if (!modes.includes(p?.mode) || !['allow', 'block'].includes(p.on_guard_unavailable)
      || typeof p.require_signature !== 'boolean' || typeof p.require_assumption_capture !== 'boolean'
      || !Number.isSafeInteger(p.approval_timeout_seconds) || p.approval_timeout_seconds < 1) {
    throw new Error('Studio did not provide the full effective posture. Nothing was sent.');
  }
  return { mode: p.mode, on_guard_unavailable: p.on_guard_unavailable, require_signature: p.require_signature,
    require_assumption_capture: p.require_assumption_capture, approval_timeout_seconds: p.approval_timeout_seconds };
}

function diff(before, after) {
  return Object.keys(before).map(k => k + ' ' + before[k] + (before[k] === after[k] ? '' : ' → ' + after[k])).join(' · ');
}

async function setPosture(client, args, opts) {
  const [runtime, mode] = args._;
  const guard = args['on-guard-unavailable'];
  if (!modes.includes(mode) || (guard && guard !== 'block' && !(guard === 'allow' && mode !== 'strict'))) {
    throw usage('Choose observe, enforce or strict. Strict requires --on-guard-unavailable block.');
  }
  const timeout = args['approval-timeout-seconds'];
  if (Number(timeout) < 1) throw usage('Choose a positive approval timeout.');
  const target = { agent_id: args['agent-id'], provider: args.provider };
  const path = '/api/runtimes/' + encodeURIComponent(runtimeId(runtime)) + '/posture';
  const read = () => client._request(path, 'GET', null, target);
  const doc = await read();
  const before = effective(doc);
  const posture = { mode, on_guard_unavailable: guard || (mode === 'strict' ? 'block' : before.on_guard_unavailable),
    require_signature: args['require-signature'] ?? before.require_signature,
    require_assumption_capture: args['require-assumption-capture'] ?? before.require_assumption_capture,
    approval_timeout_seconds: Number(timeout ?? before.approval_timeout_seconds) };
  const change = { before, proposed: posture };
  if (!opts.json) process.stderr.write('Posture  ' + diff(before, posture) + '\n');
  try {
    const headers = doc.revision ? { 'If-Match': doc.revision } : undefined;
    const result = await client._request(path, 'POST', { posture, ...target }, target, headers);
    return { ...change, result };
  } catch (err) {
    if (err.status !== 409) throw err;
    const current = effective(await read());
    throw Object.assign(new Error('Studio posture changed. ' + diff(before, current)), {
      code: 'POSTURE_CHANGED', exit: 1, hint: 'Review the new posture before deciding again.', next: ['osuite runtimes posture get ' + runtime],
    });
  }
}

export async function manage(client, { entry, args, opts }, io) {
  const [id] = args._;
  const encoded = encodeURIComponent(id);
  const request = client._request;
  const identity = { user_id: client.userId, workspace_id: client.workspace };
  const text = identity.user_id + ' · ' + identity.workspace_id;
  io.progress('Personal  ' + text);
  const done = result => io.data({ ...identity, ...result }, '✓ ' + entry.path + ' ' + id + ' · ' + text);
  switch (entry.path) {
    case 'approvals deny': {
      const reasoning = args.reason ?? args.reasoning;
      if (reasoning?.length > 1000) throw usage('Limit --reason to 1000 characters.');
      return done(await request('/api/approvals/' + encoded, 'POST', { decision: 'deny', reasoning }));
    }
    case 'agents identities revoke':
      return done(await request('/api/identities/' + encoded, 'DELETE'));
    case 'keys revoke':
      return done(await request('/api/keys?id=' + encoded, 'DELETE'));
    case 'policies export-preapprovals list':
      return io.data((await request(scopes)).scopes);
    case 'policies export-preapprovals revoke': {
      let version = Number(args.version);
      if (args.version === undefined) {
        const rows = (await request(scopes)).scopes.filter(row => row.id === id && !row.revoked_at);
        if (rows.length !== 1) throw usage('Choose one active scope from osuite policies export-preapprovals list.');
        version = rows[0].version;
      }
      if (!Number.isSafeInteger(version) || version < 1) throw usage('Use a positive integer for --version.');
      return done(await request(scopes, 'DELETE', { id, version }));
    }
    case 'runtimes posture set':
      return done(await setPosture(client, args, opts));
    case 'policies create': await request('/api/policies', 'POST', policyBody(args, client.userId)); break;
    case 'policies edit': await request('/api/policies', 'PATCH', policyBody(args, client.userId)); break;
    case 'policies delete': {
      const { policies } = await request('/api/policies');
      if (!policies.some(row => (row.id || row.policy_id) === id)) {
        throw Object.assign(new Error('Policy not found.'), { status: 404, next: ['osuite policies list --json'] });
      }
      await request('/api/policies?id=' + encoded, 'DELETE');
      break;
    }
    case 'policies export-preapprovals add': await request(scopes, 'POST', scopeBody(args)); break;
    case 'keys create': {
      const body = requestBody(args);
      fieldsOnly(body, ['label', 'role']);
      // Without a role Studio would propose an admin key. Make the caller say so.
      if (!body.role) throw usage('Choose a key role with --role member, readonly or admin.');
      choice('key role', body.role, ['admin', 'member', 'readonly']);
      await request('/api/orgs/' + encodeURIComponent(client.workspace) + '/keys', 'POST', body);
      break;
    }
    default: throw usage(entry.usage);
  }
  // A liberal server response must not expose a key or claim a human vote.
  throw new Error('Expected a Studio review link. Check this operation in Studio.');
}
