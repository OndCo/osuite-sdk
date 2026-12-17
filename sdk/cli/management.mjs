import { runtimeId } from './api.mjs';
import { usage } from './errors.mjs';

const scopes = '/api/policies/export-preapprovals';
const modes = ['observe', 'enforce', 'strict'];

function jsonObject(value, flag) {
  let data;
  try { data = JSON.parse(value); } catch { /* Do not echo request contents. */ }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw usage('Use a JSON object for --' + flag + '.');
  return data;
}

function requestBody({ _, body, 'no-wait': noWait, ...fields }) {
  if (body !== undefined) {
    if (Object.keys(fields).length) throw usage('Use --body or individual fields, not both.');
    return jsonObject(body, 'body');
  }
  if (fields.rules) fields.rules = jsonObject(fields.rules, 'rules');
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name.replaceAll('-', '_'), value]));
}

function scopeBody(args) {
  const data = requestBody(args);
  if (Object.values(data).some(value => typeof value === 'string' && /\*|%2a/i.test(value))) {
    throw usage('Export scopes cannot contain wildcards.');
  }
  if (data.destination !== undefined) {
    let url;
    try { url = new URL(data.destination); } catch { /* Report the field only. */ }
    if (url?.protocol !== 'https:' || url.pathname === '/' || url.username || url.password
        || /[\s\\?#]/.test(data.destination)) throw usage('Supply an explicit HTTPS destination path.');
  }
  if (data.key_fingerprint !== undefined && !/^[a-f\d]{64}$/i.test(data.key_fingerprint)) {
    throw usage('Supply a 64-hex key fingerprint.');
  }
  if (data.expires_at != null && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/.test(data.expires_at)
      || !(Date.parse(data.expires_at) > Date.now()))) throw usage('Supply a future UTC expiry.');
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
  process.stderr.write((opts.json ? JSON.stringify(change) : 'Posture  ' + diff(before, posture)) + '\n');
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
    case 'policies create': await request('/api/policies', 'POST', requestBody(args)); break;
    case 'policies edit': {
      const fields = requestBody(args);
      if (Object.hasOwn(fields, 'id') && fields.id !== id) throw usage('The policy IDs must match.');
      await request('/api/policies', 'PATCH', { ...fields, id });
      break;
    }
    case 'policies delete': await request('/api/policies?id=' + encoded, 'DELETE'); break;
    case 'policies export-preapprovals add': await request(scopes, 'POST', scopeBody(args)); break;
    case 'keys create': await request('/api/keys', 'POST', requestBody(args)); break;
    default: throw usage(entry.usage);
  }
  // A liberal server response must not expose a key or claim a human vote.
  throw new Error('Expected a Studio review link. Check this operation in Studio.');
}
