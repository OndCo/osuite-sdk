import { createHash, createPrivateKey, sign } from 'node:crypto';

export const HOOK_RECORDS_CAPABILITY = 'osuite.hook_records.v1';
export const HOOK_START_CAPABILITY = 'osuite.hook_start.v1';
// How long a hook waits for that one answer. The server gives no release late.
export const HOOK_START_TIMEOUT_MS = 3000;
export const RULE_ROLLOUT_CAPABILITY = 'osuite.scoped_rule_rollout.v1';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// JSON.parse rounds a number with many digits, so two IDs or amounts could look
// the same. As text it stays exact.
const digits = number => number.replace(/^-|[eE].*$|\./g, '').replace(/^0+|(?<!0)0+$/g, '');
function rounded(token) {
  const number = Number(token);
  return /^-?\d+$/.test(token) ? !Number.isSafeInteger(number) : !Number.isFinite(number) || digits(token) !== digits(String(number));
}
export const exactNumbers = (text, mark = '') => /\d[\d.]{15}|\d[eE]/.test(text)
  ? text.replace(/"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)|-?\d[\d.eE+-]*/g, token => token[0] !== '"' && rounded(token) ? `"${mark}${token}"` : token)
  : text;
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/.test(value) && !value.includes('..');

export function unconfirmedReason(response) {
  if (response.error === 'timeout') return 'server_timeout';
  if (['response_too_large', 'server_timeout'].includes(response.reasonCode)) return response.reasonCode;
  return null;
}

export const isTransientFailure = response => response?.ok === false && (
  (response.status === 0 && ['timeout', 'transport_failure'].includes(response.error))
  || (response.error === 'http_error' && [500, 502, 503, 504].includes(response.status))
);

const transientCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET']);
function transientTransport(error) {
  const cause = error?.cause || error;
  if (cause?.errors !== undefined) return Array.isArray(cause.errors) && cause.errors.length > 0
    && cause.errors.length <= 32 && (cause.code === undefined || transientCodes.has(cause.code))
    && cause.errors.every(item => transientCodes.has(item?.code) && item.errors === undefined);
  return transientCodes.has(cause?.code);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

export function hookActionId(orgId, { agent_id, runtime_session_id, tool_use_id }) {
  return `hact_${sha256(canonicalJson([orgId, agent_id, runtime_session_id, tool_use_id]))}`;
}

export function toolInputDigest(toolName, toolInput) {
  return sha256(canonicalJson({ tool_name: toolName || '', tool_input: toolInput ?? {} }));
}

export function validatedBaseUrl(value, { allowInsecureHttp = false } = {}) {
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (loopback || allowInsecureHttp))) return null;
    return url.href.replace(/\/$/, '');
  } catch { return null; }
}

async function readJsonBody(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      void reader.cancel().catch(() => {});
      return { reasonCode: 'response_too_large' };
    }
    chunks.push(Buffer.from(value));
  }
  try {
    return { body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) };
  } catch { return {}; }
}

// Studio has this very call already. That says nothing about access or settings.
export const ALREADY_RECORDED = 'HOOK_OPERATION_ALREADY_RECORDED';
// Neither does the answer that a rule blocks this call.
export const BLOCKED_BY_RULE = 'ACTION_BLOCKED_BY_RULE';

export const GUARD_REPLAY_CONFLICT = 'NATIVE_GUARD_REPLAY_CONFLICT';

export function actionConflict(body) {
  if (!isObject(body) || !['EFFECT_UNRESOLVED', 'ALREADY_COMMITTED'].includes(body.code)
      || !safeId(body.previous_action_id) || !safeId(body.action_id)) return null;
  return { code: body.code, previous_action_id: body.previous_action_id, action_id: body.action_id };
}

// A hook runs for one tool call, and loading fetch takes it longer than a
// request does. This returns the parts of a response that are read below.
export async function hookFetch(url, { body, ...options }) {
  // Only fetch knows the proxy that this process should use, and a module
  // loaded before the hook may have replaced or configured it.
  if (process.env.NODE_USE_ENV_PROXY
      || /(^|\s)(--use-env-proxy|--import|--require|-r|--loader|--experimental-loader)\b/.test([process.env.NODE_OPTIONS, ...process.execArgv].join(' '))) {
    return fetch(url, { body, ...options });
  }
  const { Agent, request } = await (url.startsWith('https:') ? import('node:https') : import('node:http'));
  // The service of a computer sends the next event over the same connection. An
  // idle one goes before Studio is likely to close it. A request is never repeated
  // here: the first one may have arrived.
  const agent = (hookFetch.agents ??= {})[new URL(url).protocol] ??= new Agent({ keepAlive: true, timeout: 30_000 });
  options.headers = { ...options.headers, 'user-agent': 'node', 'accept-encoding': 'identity', ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) };
  return new Promise((resolve, reject) => {
    const sent = request(url, { ...options, agent }, response => {
      hookFetch.answered = true;
      const chunks = response.on('error', () => {})[Symbol.asyncIterator]();
      const cancel = async () => { response.destroy(); };
      resolve({ status: response.statusCode, headers: { get: name => response.headers[name] ?? null },
        body: { cancel, getReader: () => ({ read: () => chunks.next(), cancel }) } });
      // It also closes without an answer, for example when the server switches protocols.
    }).on('error', error => reject(Object.assign(error, { reused: sent.reusedSocket })))
      .on('close', () => reject(Object.assign(new Error('The connection closed without a response'), { reused: sent.reusedSocket })));
    sent.end(body);
  });
}

// Posture resolution can replace the client within one invocation. Retain
// only the current key in memory and evict it before attempting a rotation.
let signingKey;
function privateKeyFor(material) {
  if (signingKey?.material !== material) {
    signingKey = undefined;
    if (material) {
      if (typeof material !== 'string') throw new Error('Invalid signing material');
      signingKey = { material, key: createPrivateKey(Buffer.from(material, 'base64')) };
    }
  }
  return signingKey?.key;
}

export function createApiClient(config, { fetchImpl = config.fetchImpl ?? globalThis.fetch, timeoutMs = 2500,
  maxResponseBytes = config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY ? 1048576 : 262144 } = {}) {
  return {
    async request(method, endpoint, body, options = {}) {
      const baseUrl = validatedBaseUrl(config.baseUrl, config);
      if (!baseUrl) return { ok: false, status: 0, error: 'invalid_base_url' };
      if (!config.apiKey) return { ok: false, status: 0, error: 'not_configured' };
      if (typeof config.apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(config.apiKey)
          || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
        return { ok: false, status: 0, error: 'invalid_request' };
      }
      if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.startsWith('//')) {
        return { ok: false, status: 0, error: 'invalid_endpoint' };
      }
      const extension = {};
      let payload;
      if (body !== undefined) {
        if (!isObject(body)) return { ok: false, status: 0, error: 'invalid_request' };
        // Canonicalize the JSON wire shape, not properties JSON would omit.
        try { payload = JSON.parse(JSON.stringify(body)); } catch {
          return { ok: false, status: 0, error: 'invalid_request' };
        }
        if (!isObject(payload)) return { ok: false, status: 0, error: 'invalid_request' };
        delete payload._signature;
        try {
          const key = privateKeyFor(config.privateKeyBase64);
          if (key) {
            // Keep the v1 body and its signature intact. Sign the extended
            // acknowledgement separately, including the same issuance time.
            if (method === 'PUT' && options.mcp_destination_capability) {
              const mcp_destination_capability = options.mcp_destination_capability;
              extension['x-osuite-mcp-destination-capability'] = mcp_destination_capability;
              extension['x-osuite-mcp-destination-signature'] = sign(key.asymmetricKeyType === 'ed25519' ? null : 'sha256',
                Buffer.from(canonicalJson({ ...payload, mcp_destination_capability })), key).toString('base64');
            }
            payload._signature = sign(key.asymmetricKeyType === 'ed25519' ? null : 'sha256',
              Buffer.from(canonicalJson(payload)), key).toString('base64');
          } else if (config.signatureMode === 'required') {
            return { ok: false, status: 0, error: 'signing_unavailable' };
          }
        } catch {
          // A supplied but invalid key is never an instruction to send unsigned.
          return { ok: false, status: 0, error: 'signing_unavailable' };
        }
      }
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      const totalMs = Math.max(1, Math.min(options.timeoutMs ?? timeoutMs, 30000));
      const headMs = Math.max(1, Math.min(options.headersTimeoutMs ?? totalMs, totalMs));
      const started = performance.now();
      let timer = setTimeout(() => controller.abort(), headMs);
      let status = 0;
      try {
        const response = await fetchImpl(baseUrl + endpoint, {
          method, redirect: 'manual', signal,
          headers: { ...extension, 'content-type': 'application/json', 'x-api-key': config.apiKey,
            ...(options.confirmRegistration ? { 'x-osuite-hook-registration': 'v1' } : {}),
            ...(config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY ? { 'x-osuite-runtime-capability': RULE_ROLLOUT_CAPABILITY } : {}),
            ...(config.ruleRollout?.enabled ? { 'x-osuite-rule-rollout-version': String(config.ruleRollout.version) } : {}) },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
        status = response.status;
        if (headMs < totalMs) {
          const elapsed = performance.now() - started;
          if (controller.signal.aborted || elapsed >= headMs) {
            controller.abort();
            return { ok: false, status, error: 'timeout' };
          }
          // A timely header buys only the remainder of the original total, never a fresh timeout per chunk.
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), Math.max(1, totalMs - elapsed));
        }
        const ok = status >= 200 && status < 300;
        if (!ok && !(status === 403 && options.readForbiddenBody === true)) {
          const retryAfter = response.headers?.get('retry-after');
          const retryAfterSeconds = /^\d{1,4}$/.test(retryAfter || '') && Number(retryAfter) <= 3600 ? Number(retryAfter) : null;
          const failure = { ok: false, status, error: 'http_error', ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}) };
          if (status === 409 && method === 'POST' && (endpoint === '/api/guard'
              || (endpoint === '/api/actions' && options.readActionConflict === true))) {
            // A missing, unreadable or oversized explanation is still the original HTTP rejection.
            const { body } = await readJsonBody(response, Math.min(4096, maxResponseBytes)).catch(() => ({}));
            if (endpoint === '/api/guard') {
              return !signal.aborted && body?.code === GUARD_REPLAY_CONFLICT ? { ...failure, body: { code: body.code } } : failure;
            }
            if (!signal.aborted && ['mcp_binding_changed', ALREADY_RECORDED].includes(body?.code)) return { ...failure, body: { code: body.code } };
            const conflict = actionConflict(body);
            return conflict && !signal.aborted ? { ...failure, body: conflict, actionBlocked: body.decision === 'block' } : failure;
          }
          if (status === 403 && method === 'POST' && endpoint === '/api/actions' && options.readActionConflict === true) {
            const { body } = await readJsonBody(response, maxResponseBytes).catch(() => ({}));
            // A limit names its own code, once here and once in its decision. A refused credential or agent has no decision like this.
            return !signal.aborted && body?.decision?.decision === 'block' && body.code === body.decision.code && safeId(body.action_id) && body.action_id === payload.action_id
              ? { ...failure, body: { code: BLOCKED_BY_RULE } } : failure;
          }
          await response.body?.cancel();
          return failure;
        }
        const { body: parsed, reasonCode } = await readJsonBody(response, maxResponseBytes);
        if (parsed === undefined) return { ok: false, status, error: 'invalid_response', ...(reasonCode ? { reasonCode } : {}) };
        if (headMs < totalMs && (controller.signal.aborted || performance.now() - started >= totalMs)) {
          return { ok: false, status, error: 'timeout' };
        }
        if (!isObject(parsed)) return { ok: false, status, error: 'invalid_response' };
        return ok ? { ok, status, body: parsed } : { ok, status, body: parsed, error: 'http_error' };
      } catch (error) {
        if (signal.aborted && !controller.signal.aborted) return { ok: false, status, error: 'aborted' };
        return { ok: false, status, error: controller.signal.aborted ? 'timeout' : status ? 'invalid_response'
          : transientTransport(error) ? 'transport_failure' : 'request_failed' };
      } finally { clearTimeout(timer); }
    },
  };
}
