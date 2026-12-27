import { pending } from './workspace.mjs';
import { handoff, scoped, waitMs } from './handoff.mjs';
import { http } from './api.mjs';
import { redactTokens, usage } from './errors.mjs';

const root = '/api/cli/confirmations';
const validId = id => typeof id === 'string' && /^clc_[\w-]{22,}$/.test(id);
const states = ['pending', 'executing', 'done', 'declined', 'failed', 'expired', 'cancelled'];
const clean = text => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
function ignoredFields(names) {
  return Array.isArray(names) && names.length && names.every(name => typeof name === 'string')
    ? { ignored_fields: names.map(clean) } : {};
}
const invalid = () => new Error('Studio returned an invalid confirmation.');
const outcomeError = (code, message, next) => Object.assign(new Error(code + '  ' + message), {
  code, exit: 1, hint: 'Check the current state in Studio.', next: [next],
});

export function shouldWait(args, opts) {
  return !opts.json && process.stdin.isTTY && process.stdout.isTTY && !args['no-wait'] && !opts['no-input'];
}

// Compare the entire wire string. URL parsing alone normalizes aliases such
// as dot segments, empty queries, embedded whitespace and backslashes.
export function proposal(origin, data) {
  const { confirmation_id, confirm_url, expires_in, summary } = data;
  const prefix = origin + '/cli/confirm#code=';
  if (typeof confirm_url !== 'string' || !confirm_url.startsWith(prefix)
      || !/^[\w-]{43,}$/.test(confirm_url.slice(prefix.length)) || /osuite_cli_/i.test(confirm_url)) {
    throw outcomeError('CONFIRMATION_LINK_INVALID', 'Studio returned an invalid confirmation link.', 'osuite confirmations list');
  }
  if (!validId(confirmation_id) || !Number.isSafeInteger(expires_in) || expires_in < 1 || expires_in > 600
      || typeof summary !== 'string' || !summary.trim()) throw invalid();
  return { status: 'needs_human', confirmation_id, confirm_url, expires_in, summary, ...ignoredFields(data.ignored_fields) };
}

// Never pass a route response through to stdout. A key creation can return
// only the safe outcome metadata, even when extra fields arrive from Studio.
function record(data, expected) {
  const row = data?.confirmation ?? data;
  if (!validId(row?.id) || (expected && row.id !== expected) || !states.includes(row.state)) throw invalid();
  const safe = { id: row.id, state: row.state };
  for (const key of ['operation', 'summary', 'created_at', 'expires_at', 'decided_at']) {
    if (typeof row[key] === 'string') safe[key] = clean(row[key]);
  }
  if (row.result) {
    const { status, code, resource_id, id, key_id, policy_id, scope_id } = row.result;
    const resource = resource_id ?? id ?? key_id ?? policy_id ?? scope_id;
    safe.result = ['policy.create', 'policy.edit'].includes(row.operation) ? ignoredFields(row.result.ignored_fields) : {};
    if (Number.isInteger(status)) safe.result.status = status;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)) safe.result.code = code;
    if (typeof resource === 'string' && /^[\w.:-]+$/.test(resource)) safe.result.resource_id = resource;
  }
  return safe;
}

function retryDelay(header) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  return Math.max(0, Date.parse(header) - Date.now()) || 0;
}

// Only GETs are retried. A server deadline may shorten the original wait,
// never extend it. Retry-After is a lower bound even above the backoff cap.
async function poll(client, path, inspect, expired, { deadline = Infinity, retryAfter, maxWait = Infinity, onTimeout } = {}) {
  let interval = 2000;
  let delay = deadline === Infinity ? 0 : Math.max(interval, retryDelay(retryAfter));
  const limit = maxWait === 0 && deadline === Infinity ? Infinity : Date.now() + maxWait;
  while (Date.now() < Math.min(deadline, limit)) {
    // A timer can fire early. Honor both the next poll time and the expiry.
    const wakeAt = Math.min(limit, deadline, Date.now() + delay);
    for (let wait = wakeAt - Date.now(); wait > 0; wait = wakeAt - Date.now()) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    const remaining = Math.min(limit, deadline) - Date.now();
    if (remaining <= 0) break;
    let result;
    try {
      const response = await http(client, path, { signal: AbortSignal.timeout(Math.min(15000, remaining)) });
      const data = await response.json();
      if (Date.now() >= deadline) break;
      result = inspect(data);
      retryAfter = response.headers.get('retry-after');
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('Studio returned invalid status data.');
      if (maxWait === 0) throw error;
      if (error.name === 'TimeoutError' && Date.now() >= Math.min(limit, deadline)) break;
      if (error.status !== 429 && !(error.status === 503 && error.retryAfter && !error.handoff)) throw error;
      retryAfter = error.retryAfter;
    }
    if (result?.done) return result.done;
    if (result?.expires != null) {
      const end = Date.parse(result.expires);
      if (!Number.isFinite(end)) throw invalid();
      deadline = Math.min(deadline, end);
    }
    if (maxWait === 0) break;
    if (delay) interval = Math.min(interval * 2, 10000);
    delay = Math.max(interval, retryDelay(retryAfter));
    if (Math.min(delay, deadline - Date.now()) > 2 ** 31 - 1) throw new Error('Studio requested an invalid retry interval.');
  }
  if (onTimeout && Date.now() < deadline) return onTimeout();
  throw expired();
}

export async function waitForConfirmation(client, id, io, onWait, options) {
  onWait(`osuite confirmations wait ${id} -w ${client.workspace}`);
  const failed = code => outcomeError(code, 'Confirmation ' + id + ' did not complete.', 'osuite confirmations show ' + id);
  let latest;
  const key = confirmationKey(client, id);
  const row = await poll(client, root + '/' + id, data => {
    const current = latest = record(data, id);
    if (['pending', 'executing'].includes(current.state)) {
      if (!current.expires_at) throw invalid();
      return { expires: current.expires_at };
    }
    if (current.state === 'done') return { done: current };
    if (current.state === 'failed') throw failed(current.result?.code || 'CONFIRMATION_FAILED');
    throw failed('CONFIRMATION_' + current.state.toUpperCase());
  }, () => failed('CONFIRMATION_EXPIRED'), { ...options, onTimeout() {
    const saved = pending(key);
    if (!saved) throw outcomeError('CONFIRMATION_LINK_UNAVAILABLE',
      'Use the original private confirmation link. Studio cannot issue it again.', confirmationResume(client, id));
    const info = proposal(client.baseUrl, saved);
    if (info.confirmation_id !== id) throw invalid();
    return handoff('Review the proposed change in Studio.', info.confirm_url,
      confirmationResume(client, id), latest?.expires_at ?? saved.expires_at, info);
  } });
  if (row.status === 'needs_human') return io.handoff(row);
  if (client.baseUrl) pending(key, null);
  const { resource_id, ignored_fields } = row.result || {};
  const warning = ignored_fields ? '\nIgnored fields: ' + ignored_fields.join(', ') : '';
  io.data({ status: 'done', confirmation_id: id, resource_id, ignored_fields }, 'Confirmed  ' + (resource_id || id) + warning);
}

const confirmationKey = (client, id) => [client.baseUrl, client.userId, client.workspace, id].join('/');
const confirmationResume = (client, id) => scoped({ workspace: client.workspace, 'base-url': client.baseUrl },
  'confirmations', 'wait', id);

export async function handleProposal(client, error, { entry, args, opts, onWait, openBrowser }, io) {
  const fields = proposal(client.baseUrl, error.confirmation);
  const deadline = Date.now() + fields.expires_in * 1000;
  const info = handoff('Review the proposed change in Studio.', fields.confirm_url,
    confirmationResume(client, fields.confirmation_id), deadline, fields);
  // The status endpoint does not return the private fragment a second time.
  // A read-only home must not cost the person the only copy of the link.
  try { pending(confirmationKey(client, fields.confirmation_id), info); }
  catch { process.stderr.write('Could not save this link locally. Keep it until the review is done.\n'); }
  if (entry.path === 'keys create') process.stderr.write('The key secret is shown once in the confirming browser only.\n');
  if (!shouldWait(args, opts)) return io.handoff(info);

  process.stderr.write(redactTokens(clean(info.summary) + '\nOpen  ' + info.confirm_url + '\nResume with ' + info.resume + '\nWaiting for confirmation with your passkey…\n'));
  if (info.ignored_fields) io.progress('Ignored fields: ' + info.ignored_fields.join(', '));
  openBrowser(info.confirm_url);
  return waitForConfirmation(client, info.confirmation_id, io, onWait, { deadline, retryAfter: error.retryAfter, maxWait: waitMs(args, Infinity) });
}

export async function confirmations(client, op, id, io, onWait, args, opts) {
  if (op === 'list') {
    const data = await client._request(root);
    const rows = data?.confirmations ?? data;
    if (!Array.isArray(rows)) throw invalid();
    return io.data(rows.map(row => record(row)));
  }
  if (!validId(id)) throw usage('Use a confirmation ID from osuite confirmations list.');
  if (op === 'wait') return waitForConfirmation(client, id, io, onWait, { maxWait: waitMs(args, opts.json ? 0 : Infinity) });
  const data = await client._request(root + '/' + id, op === 'cancel' ? 'DELETE' : 'GET');
  const row = record(op === 'cancel' ? { id, ...data } : data, id);
  if (op === 'cancel' && row.state !== 'cancelled') throw invalid();
  if (op === 'cancel') pending(confirmationKey(client, id), null);
  return io.data(row);
}

export async function waitForApproval(client, id, io, args, opts, deny) {
  const url = client.baseUrl + '/approvals?action=' + encodeURIComponent(id);
  const resume = scoped({ ...opts, workspace: client.workspace, 'base-url': client.baseUrl }, 'approvals', deny ? 'deny' : 'approve', id);
  let info;
  const maxWait = waitMs(args, shouldWait(args, opts) ? Infinity : 0);
  const failed = state => outcomeError('APPROVAL_' + state.toUpperCase(), 'Review ' + state + '.', 'osuite approvals list');
  const result = await poll(client, '/api/actions/' + encodeURIComponent(id) + '/approval-status', data => {
    if (data?.action_id !== id) throw new Error('Studio returned a different approval.');
    const state = data.approval?.state;
    const denied = state === 'denied' || data.business?.decision === 'deny';
    if (denied && deny) return { done: 'deny' };
    if (denied) throw failed('denied');
    if (['expired', 'cancelled'].includes(state)) throw failed(state);
    if (state === 'approved' && data.business?.decision === 'allow') {
      if (deny) throw failed('approved');
      return { done: 'allow' };
    }
    if (!['pending', 'open'].includes(state)) throw failed(state === 'not_required' ? 'not_required' : 'unknown');
    // A person let the agent that holds this key decide this request.
    if (client.apiKey && data.approval.can_decide === true) return { done: 'permitted' };
    if (!info && !opts.json) process.stderr.write('Open  ' + url + '\nResume with ' + resume + '\n');
    info = handoff(deny ? 'Review the request for denial in Studio.' : 'Review this action and decide in Studio.',
      url, resume, data.approval.expires_at, { review_url: url });
    return { expires: data.approval.expires_at };
  }, () => failed('expired'), { maxWait, onTimeout() {
    if (!info) throw failed('unavailable');
    return info;
  } });
  if (result.status === 'needs_human') return io.handoff(result);
  if (result === 'permitted') {
    const decision = deny ? 'deny' : 'allow';
    await client._request('/api/approvals/' + encodeURIComponent(id), 'POST', { decision, reasoning: args.reason ?? args.reasoning });
    return io.data({ action_id: id, status: deny ? 'denied' : 'approved', decision, decided_by: 'permission' },
      (deny ? 'Denied  ' : 'Approved  ') + id + ' under the permission a person gave this agent');
  }
  io.data({ action_id: id, status: result === 'deny' ? 'denied' : 'approved', decision: result }, (deny ? 'Denied  ' : 'Approved  ') + id);
}
