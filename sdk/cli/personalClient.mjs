import { erase, load, save } from './keychain.mjs';
import { accountKey, locked, persist, profile, workspaceId } from './workspace.mjs';
import { usage } from './errors.mjs';

export const signIn = (code = 'NOT_SIGNED_IN') => Object.assign(new Error({
  NOT_SIGNED_IN: 'No personal session.',
  CLI_SESSION_REVOKED: 'Studio revoked this personal session.',
  CLI_SESSION_EXPIRED: 'The personal session expired.',
  REFRESH_UNCERTAIN: 'Could not confirm the session refresh. The previous token will not be reused.',
}[code] || 'The personal session changed.'), {
  code, exit: 3, hint: 'This command acts for a person. Project credentials are not enough. Sign in with osuite auth login.', next: ['osuite auth login'],
});

export function studioOrigin(input) {
  let url;
  try { url = new URL(input); } catch { throw usage('Use a Studio origin such as https://studio.osuite.ai.'); }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password
      || url.href !== url.origin + '/' || /[\\\s]/.test(input)) throw usage('Use a Studio HTTPS origin without credentials, path, query or fragment.');
  return url.origin;
}

function valid(pair) {
  if (!/^osuite_cli_at_[\w-]{43,}$/.test(pair?.access) || !/^osuite_cli_rt_[\w-]{43,}$/.test(pair?.refresh)
      || !/^cls_[\w-]+$/.test(pair?.sessionId) || typeof pair.userId !== 'string' || !/^[\w.:-]{1,160}$/.test(pair.userId)
      || !Number.isFinite(pair.expires)
      || studioOrigin(pair.origin) !== pair.origin) throw signIn('INVALID_SESSION');
  return pair;
}

export function credentials(origin, result, previous) {
  if (result.token_type !== 'Bearer' || !Number.isSafeInteger(result.expires_in) || result.expires_in < 1
      || (previous && (previous.sessionId !== result.session?.id || previous.refresh === result.refresh_token))) {
    throw signIn('INVALID_SESSION');
  }
  return valid({ origin, userId: previous?.userId || result.user?.id, sessionId: result.session?.id,
    access: result.access_token, refresh: result.refresh_token, expires: Date.now() + result.expires_in * 1000 });
}

const expired = code => ['CLI_SESSION_EXPIRED', 'CLI_SESSION_REVOKED'].includes(code);
async function failure(res, body) {
  if (body === undefined) body = await res.json().catch(() => null);
  const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(body?.code) ? body.code : undefined;
  if (expired(code)) return signIn(code);
  const exit = { WORKSPACE_REQUIRED: 2, CLI_CREDENTIAL_CONFLICT: 2, WORKSPACE_FORBIDDEN: 4,
    POSTURE_CHANGED: 1, INVALID_REQUEST: 2, EXPIRED_TOKEN: 3 }[code];
  // Error bodies are untrusted and may echo credentials. Only take the code
  // and the separately validated human handoff from the response.
  return Object.assign(new Error('Studio returned ' + (code || 'HTTP ' + res.status) + '.'), {
    status: res.status, code, exit, studioUrl: body?.studio_url, retryAfter: res.headers.get('retry-after'),
    ...(code === 'CLI_PERSONAL_AUTH_DISABLED'
      ? { hint: 'Personal CLI access is disabled on this Studio.', next: ['osuite help identities'] } : {}),
    ...(code === 'CLI_TOKEN_EXPIRED' || code === 'EXPIRED_TOKEN' || code === 'ACCESS_DENIED'
      ? { hint: 'Start a new personal sign-in.', next: ['osuite auth login'] } : {}),
    ...(code === 'WORKSPACE_FORBIDDEN' || code === 'WORKSPACE_REQUIRED'
      ? { hint: 'Select a current workspace with -w ID.', next: ['osuite workspace list'] } : {}),
  });
}

// A proxy can return its own login page or a generic authorization error
// before the request reaches Studio's personal sign-in handler.
const authCodes = new Set([
  'CLI_PERSONAL_AUTH_DISABLED', 'CLI_CREDENTIAL_CONFLICT', 'CLI_SESSION_EXPIRED', 'CLI_SESSION_REVOKED',
  'CLI_TOKEN_EXPIRED', 'INVALID_REQUEST', 'ACCESS_DENIED', 'EXPIRED_TOKEN', 'SLOW_DOWN',
]);
const unavailable = () => Object.assign(new Error('Personal CLI access is not available on this Studio yet.'), {
  code: 'CLI_PERSONAL_AUTH_UNAVAILABLE', exit: 1,
  hint: 'Project access still works with osuite login.', next: ['osuite help identities'],
});

async function startResponse(res) {
  if (res.status === 404 || res.status === 405) {
    await res.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const data = await res.json().catch(error => {
    if (error instanceof SyntaxError) {
      if (res.status === 429 || res.status >= 500) throw Object.assign(unavailable(), {
        status: res.status, retryAfter: res.headers.get('retry-after'),
      });
      throw unavailable();
    }
    throw error; // Preserve transport failures while reading the body.
  });
  if ((res.status === 401 || res.status === 403) && !authCodes.has(data?.code)) throw unavailable();
  if (!res.ok) throw await failure(res, data);
  if (res.status !== 201) throw new Error('Unexpected response from Studio.');
  return data;
}

export async function authPost(origin, action, body, timeout = 15000) {
  const res = await fetch(origin + '/api/cli/auth/' + action, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (action === 'start') return startResponse(res);
  if (action === 'poll' && res.status === 429) {
    const result = await res.clone().json().catch(() => null);
    if (result?.code === 'SLOW_DOWN') return { status: 'pending', interval: Math.max(result.interval, Number(res.headers.get('retry-after')) || 0) };
  }
  if (!res.ok) throw await failure(res);
  if (res.status === 204 && action === 'logout') return;
  if (res.status !== 200 && !(action === 'poll' && res.status === 202)) {
    throw new Error('Unexpected response from Studio.');
  }
  return res.json().catch(() => { throw new Error('Invalid response from Studio.'); });
}

async function clear(state) {
  persist({ defaults: state.defaults });
  await erase(state.active);
}

async function current(state, active) {
  if (state.active !== active) throw signIn('SESSION_CHANGED');
  // Never reuse an interrupted refresh. A successful new login will erase
  // the old entry after Studio has confirmed the replacement session.
  if (state.refreshing) throw signIn('REFRESH_UNCERTAIN');
  return valid(await load(active));
}

export function signedIn() {
  return Boolean(profile().active);
}

// The transport closes over the pair. No caller receives it as client
// properties, OSuite options, process environment, or diagnostic data.
export async function personalClient(opts) {
  const { active } = profile();
  if (!active) throw signIn();
  const initial = await locked(async state => ({ pair: await current(state, active), defaults: state.defaults }));
  let pair = initial.pair;
  const baseUrl = pair.origin;
  if (opts['base-url'] && studioOrigin(opts['base-url']) !== baseUrl) {
    throw usage('This session belongs to a different Studio. Use osuite auth login --base-url URL.');
  }
  const account = accountKey(pair);
  let workspace = opts.workspace || initial.defaults[account];
  const userId = pair.userId;
  const sessionId = pair.sessionId;

  async function rotate(used) {
    return locked(async state => {
      const latest = await current(state, active);
      if (latest.access !== used.access) return latest; // Another process already rotated.
      persist({ ...state, refreshing: true });
      try {
        const result = await authPost(baseUrl, 'refresh', { refresh_token: latest.refresh });
        const fresh = credentials(baseUrl, result, latest);
        await save(active, fresh);
        persist(state);
        return fresh;
      } catch (err) {
        await clear(state);
        if (expired(err.code) || err.code === 'SECURE_STORE_UNAVAILABLE') throw err;
        throw signIn('REFRESH_UNCERTAIN');
      }
    });
  }

  async function request(path, options = {}, directory = false) {
    const url = new URL(path, baseUrl);
    if (url.origin !== baseUrl || !url.pathname.startsWith('/api/')) throw usage('Use a relative Studio API path.');
    if (!directory) workspaceId(workspace);
    const refreshed = Date.now() >= pair.expires;
    if (refreshed) pair = await rotate(pair);
    for (let attempt = 0; ; attempt++) {
      const used = pair;
      const headers = { Authorization: 'Bearer ' + used.access };
      if (!directory) headers['OSuite-Workspace'] = workspace;
      for (const key of ['Accept', 'Last-Event-ID', 'If-Match']) {
        if (options.headers?.[key]) headers[key] = options.headers[key];
      }
      if (options.body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(url, { method: options.method, headers, body: options.body, redirect: 'error',
        signal: options.signal ?? AbortSignal.timeout(15000) });
      if (res.ok) return res;
      if (res.status === 428 && ['POST', 'PATCH', 'DELETE'].includes(options.method)) {
        const body = await res.json().catch(() => null);
        const error = await failure(res, body);
        if (error.code === 'HUMAN_CONFIRMATION_REQUIRED') {
          const { confirmation_id, confirm_url, expires_in, summary } = body;
          const ignored_fields = url.pathname === '/api/policies' ? body.ignored_fields : undefined;
          error.confirmation = { confirmation_id, confirm_url, expires_in, summary, ignored_fields };
        }
        throw error;
      }
      let error = await failure(res);
      if (options.method && !['GET', 'HEAD'].includes(options.method)) error.retryable = false;
      // HEAD has no error body. Only /me with the same access token can
      // distinguish an expired access token from a revoked session.
      if (options.method === 'HEAD' && res.status === 401) {
        const probe = await fetch(baseUrl + '/api/cli/auth/me', {
          headers: { Authorization: headers.Authorization }, redirect: 'error', signal: AbortSignal.timeout(15000),
        });
        if (probe.status === 401) error = await failure(probe);
        else await probe.body?.cancel();
      }
      if (res.status === 401 && error.code === 'CLI_TOKEN_EXPIRED' && !refreshed && !attempt) {
        pair = await rotate(used);
        continue;
      }
      if (expired(error.code)) {
        // A late response for a rotated access token must never erase a
        // successor or a different login.
        const next = await locked(async state => {
          const latest = await current(state, active);
          if (latest.access !== used.access) return latest;
          await clear(state);
        });
        if (next && !attempt) { pair = next; continue; }
      }
      if (error.code === 'CLI_CONFIRMATIONS_DISABLED' && res.status === 503 && error.studioUrl == null) {
        const page = url.pathname.endsWith('/keys') ? '/settings/keys'
          : url.pathname === '/api/policies/export-preapprovals' ? '/policies#export-preapprovals'
          : url.pathname === '/api/policies' ? '/policies'
          : url.pathname.startsWith('/api/runtimes/') ? '/runtimes' : '/cli/sessions';
        error.studioUrl = baseUrl + page;
      }
      if ((error.code === 'HUMAN_IN_STUDIO_REQUIRED' && res.status === 403)
          || (error.code === 'CLI_CONFIRMATIONS_DISABLED' && res.status === 503)) {
        let link;
        try { link = new URL(error.studioUrl); } catch { /* invalid link */ }
        if (link?.origin !== baseUrl || link.username || link.password || link.pathname === '/'
            || link.pathname.startsWith('/api/') || /[\s\\\x00-\x1f]|osuite_cli_/i.test(error.studioUrl)) {
          throw new Error('Studio returned an invalid review link.');
        }
        error.handoff = link.href;
      }
      throw error;
    }
  }

  async function json(path, method = 'GET', body, query = {}, headers) {
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(query)) if (value != null) url.searchParams.set(key, value);
    const response = await request(url, { method, body: body == null ? undefined : JSON.stringify(body), headers });
    if (response.status === 204) return {};
    return response.json().catch(() => { throw new Error('Invalid Studio response.'); });
  }

  return {
    baseUrl, userId, get workspace() { return workspace; },
    async me() {
      const response = await request('/api/cli/auth/me', {}, true);
      const data = await response.json().catch(() => null);
      if (data?.user?.id !== userId || data?.session?.id !== sessionId || !Array.isArray(data.workspaces)) throw signIn('INVALID_SESSION');
      return data;
    },
    async use(id) {
      workspaceId(id);
      await locked(state => {
        if (state.active !== active) throw signIn('SESSION_CHANGED');
        state.defaults[account] = id;
        persist(state);
      });
      workspace = id;
    },
    async logout() {
      await locked(async state => {
        const latest = await current(state, active);
        try { await authPost(baseUrl, 'logout', { refresh_token: latest.refresh }); }
        catch (err) {
          err.hint = 'Local credentials removed. Check the session in Studio at ' + baseUrl + '/cli/sessions.';
          err.next = [];
          throw err;
        } finally { await clear(state); }
      });
    },
    http: (path, options) => request(path, options), _request: json,
    getActions: filters => json('/api/actions', 'GET', null, filters),
    getAction: id => json('/api/actions/' + encodeURIComponent(id)),
    getApprovalStatus: id => json('/api/actions/' + encodeURIComponent(id) + '/approval-status'),
    getActionTrace: id => json('/api/actions/' + encodeURIComponent(id) + '/trace'),
    getPendingApprovals: (limit, offset) => json('/api/actions', 'GET', null, { status: 'pending_approval', limit, offset }),
    getExternalVerifierConfig: () => json('/api/external-verifiers/config'),
  };
}
