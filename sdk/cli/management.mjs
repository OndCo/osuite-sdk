import { runtimeId } from './api.mjs';
import { usage } from './errors.mjs';

const scopes = '/api/policies/export-preapprovals';
const modes = ['observe', 'enforce', 'strict'];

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
  if (!modes.includes(mode) || (guard && guard !== 'block')) throw usage('Choose observe, enforce or strict and optionally --on-guard-unavailable block.');
  const path = '/api/runtimes/' + encodeURIComponent(runtimeId(runtime)) + '/posture';
  const doc = await client._request(path);
  const before = effective(doc);
  const posture = { ...before, mode, on_guard_unavailable: guard || (mode === 'strict' ? 'block' : before.on_guard_unavailable) };
  const change = { before, proposed: posture };
  process.stderr.write((opts.json ? JSON.stringify(change) : 'Posture  ' + diff(before, posture)) + '\n');
  try {
    const headers = doc.revision ? { 'If-Match': doc.revision } : undefined;
    const result = await client._request(path, 'POST', { posture }, {}, headers);
    return { ...change, result };
  } catch (err) {
    if (err.status !== 409) throw err;
    const current = effective(await client._request(path));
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
    case 'approvals deny':
    case 'approvals approve': {
      const reasoning = args.reason ?? args.reasoning;
      if (reasoning?.length > 1000) throw usage('Limit --reason to 1000 characters.');
      const decision = entry.path === 'approvals deny' ? 'deny' : 'allow';
      const result = await request('/api/approvals/' + encoded, 'POST', { decision, reasoning });
      if (decision === 'deny') return done(result);
      break;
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
    case 'policies create': await request('/api/policies', 'POST', {}); break;
    case 'policies edit': await request('/api/policies', 'PATCH', { id }); break;
    case 'policies delete': await request('/api/policies?id=' + encoded, 'DELETE'); break;
    case 'policies export-preapprovals add': await request(scopes, 'POST', {}); break;
    case 'keys create': await request('/api/keys', 'POST', {}); break;
    default: throw usage(entry.usage);
  }
  // A liberal server response must not expose a key or claim a human vote.
  throw new Error('Expected a Studio review link. Check this operation in Studio.');
}
