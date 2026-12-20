import { http } from './api.mjs';
import { redactTokens, usage } from './errors.mjs';

const root = '/api/cli/confirmations';
const validId = id => typeof id === 'string' && /^clc_[\w-]{22,}$/.test(id);
const states = ['pending', 'executing', 'done', 'declined', 'failed', 'expired', 'cancelled'];
const clean = text => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const invalid = () => new Error('Studio returned an invalid confirmation.');
const outcomeError = (code, message, next) => Object.assign(new Error(code + '  ' + message), {
  code, exit: 1, hint: 'Check the current state in Studio.', next: [next],
});

export function shouldWait(args, opts) {
  return process.stdin.isTTY && process.stdout.isTTY && !args['no-wait'] && !opts['no-input'];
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
  return { status: 'needs_human', confirmation_id, confirm_url, expires_in, summary };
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
    safe.result = {};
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
async function poll(client, path, inspect, expired, { deadline = Infinity, retryAfter } = {}) {
  let interval = 2000;
  let delay = deadline === Infinity ? 0 : Math.max(interval, retryDelay(retryAfter));
  while (Date.now() < deadline) {
    // A timer can fire early. Honor both the next poll time and the expiry.
    const wakeAt = Math.min(deadline, Date.now() + delay);
    for (let wait = wakeAt - Date.now(); wait > 0; wait = wakeAt - Date.now()) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let result;
    try {
      const response = await http(client, path, { signal: AbortSignal.timeout(Math.min(15000, remaining)) });
      const data = await response.json();
      if (Date.now() >= deadline) break;
      result = inspect(data);
      retryAfter = response.headers.get('retry-after');
    } catch (error) {
      if (error.name === 'TimeoutError' && Date.now() >= deadline) break;
      if (error instanceof SyntaxError) throw new Error('Studio returned invalid status data.');
      if (error.status !== 429 && !(error.status === 503 && error.retryAfter && !error.handoff)) throw error;
      retryAfter = error.retryAfter;
    }
    if (result?.done) return result.done;
    if (result?.expires != null) {
      const end = Date.parse(result.expires);
      if (!Number.isFinite(end)) throw invalid();
      deadline = Math.min(deadline, end);
    }
    if (delay) interval = Math.min(interval * 2, 10000);
    delay = Math.max(interval, retryDelay(retryAfter));
    if (Math.min(delay, deadline - Date.now()) > 2 ** 31 - 1) throw new Error('Studio requested an invalid retry interval.');
  }
  throw expired();
}

export async function waitForConfirmation(client, id, io, onWait, options) {
  onWait(`osuite confirmations wait ${id} -w ${client.workspace}`);
  const failed = code => outcomeError(code, 'Confirmation ' + id + ' did not complete.', 'osuite confirmations show ' + id);
  const row = await poll(client, root + '/' + id, data => {
    const current = record(data, id);
    if (['pending', 'executing'].includes(current.state)) {
      if (!current.expires_at) throw invalid();
      return { expires: current.expires_at };
    }
    if (current.state === 'done') return { done: current };
    if (current.state === 'failed') throw failed(current.result?.code || 'CONFIRMATION_FAILED');
    throw failed('CONFIRMATION_' + current.state.toUpperCase());
  }, () => failed('CONFIRMATION_EXPIRED'), options);
  const resource_id = row.result?.resource_id;
  io.data({ status: 'done', confirmation_id: id, resource_id }, 'Confirmed  ' + (resource_id || id));
}

export async function handleProposal(client, error, { entry, args, opts, onWait, openBrowser }, io) {
  const info = proposal(client.baseUrl, error.confirmation);
  if (entry.path === 'keys create') process.stderr.write('The key secret is shown once in the confirming browser only.\n');
  if (!shouldWait(args, opts)) {
    process.exitCode = 5;
    return io.handoff(info);
  }
  const deadline = Date.now() + info.expires_in * 1000;
  process.stderr.write(redactTokens(clean(info.summary) + '\nOpen  ' + info.confirm_url + '\nWaiting for confirmation with your passkey…\n'));
  openBrowser(info.confirm_url);
  return waitForConfirmation(client, info.confirmation_id, io, onWait, { deadline, retryAfter: error.retryAfter });
}

export async function confirmations(client, op, id, io, onWait) {
  if (op === 'list') {
    const data = await client._request(root);
    const rows = data?.confirmations ?? data;
    if (!Array.isArray(rows)) throw invalid();
    return io.data(rows.map(row => record(row)));
  }
  if (!validId(id)) throw usage('Use a confirmation ID from osuite confirmations list.');
  if (op === 'wait') return waitForConfirmation(client, id, io, onWait);
  const data = await client._request(root + '/' + id, op === 'cancel' ? 'DELETE' : 'GET');
  const row = record(op === 'cancel' ? { id, ...data } : data, id);
  if (op === 'cancel' && row.state !== 'cancelled') throw invalid();
  return io.data(row);
}

export async function waitForApproval(client, id, io) {
  const failed = state => outcomeError('APPROVAL_' + state.toUpperCase(), 'Review ' + state + '.', 'osuite approvals list');
  await poll(client, '/api/actions/' + encodeURIComponent(id) + '/approval-status', data => {
    if (data?.action_id !== id) throw new Error('Studio returned a different approval.');
    const state = data.approval?.state;
    if (['expired', 'denied', 'cancelled'].includes(state)) throw failed(state);
    if (data.business?.decision === 'deny') throw failed('denied');
    if (state === 'approved' && data.business?.decision === 'allow') return { done: true };
    if (!['pending', 'open'].includes(state)) throw new Error('Studio returned an unknown approval status.');
    return { expires: data.approval.expires_at };
  }, () => failed('expired'));
  io.data({ action_id: id, decision: 'allow' }, 'Approved  ' + id);
}
