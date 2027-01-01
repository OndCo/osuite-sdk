import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expiryMessage } from '../approvalStatus.mjs';
import { actionAdmission, admitAction, cavaFingerprint, matchesAction } from './admission.mjs';
import { loadRuntimeConfig } from './config.mjs';
import { buildActionContext, hiddenPaymentCodes, summarizeToolInput, withPaymentCodes, withPaymentLines } from './context.mjs';
import { emitRuntimeEvent, openSession } from './hook.mjs';
import { recordOutcome, resultFields, resultValues } from './outcome.mjs';
import { canonicalJson, createApiClient, exactNumbers, isObject, sha256, validatedBaseUrl } from './protocol.mjs';
import { createStateStore } from './state.mjs';

const LIMIT = 4 * 1024 * 1024;
const UNKNOWN = 'Execution outcome unknown. Verify the result in the target system before retrying. Do not resend automatically.';
const UNCONFIRMED = 'OSuite could not confirm admission for this input. The tool was not sent.';
const PENDING = Symbol('pending');
const MISSING_ID = 'Tool calls require a request ID.';
const OVERSIZE = 'MCP message exceeds 4 MiB.';
// The review and the reported fields read a number with many digits as text. The
// other side gets the number as it was written.
const exact = new WeakMap(), mark = randomUUID(), marked = new RegExp(`"${mark}([^"]+)"`, 'g');
function parse(text) {
  const message = JSON.parse(text), kept = exactNumbers(text);
  if (isObject(message) && kept !== text) {
    exact.set(message, { value: JSON.parse(kept), wire: JSON.stringify(JSON.parse(exactNumbers(text, mark))).replace(marked, '$1') });
  }
  return message;
}
const wire = message => exact.get(message)?.wire ?? JSON.stringify(message);
const output = message => process.stdout.write(wire(message) + '\n');
const error = (id, message, code = -32600) => output({ jsonrpc: '2.0', id, error: { code, message } });
const stopped = (id, text) => output(stoppedMessage(id, text));
const stoppedMessage = (id, text) => ({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });

// Same key predicate as app/lib/policies/policyRedaction.js (private to Studio).
function reviewInput(key, value) {
  const name = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (/secret|token|password|passwd|authorization|apikey|privatekey|accesskey|cookie|trustmaterials|credential(?!id$)/.test(name)
      || ['pwd', 'auth', 'bearer', 'headers'].includes(name)) return undefined;
  return value;
}

// What a server says about a tool decides when an agent reaches for it. OSuite
// gets a digest of all of it, and the part that a reviewer can read.
function toolDefinition({ title, description, inputSchema, outputSchema, annotations }) {
  const names = isObject(inputSchema?.properties) ? Object.keys(inputSchema.properties) : [];
  return {
    digest: sha256(canonicalJson({ title, description, inputSchema, outputSchema, annotations })),
    ...(typeof description === 'string' ? { description: description.slice(0, 1000) } : {}),
    parameters: names.filter(name => name.trim() && name.length <= 200).sort().slice(0, 50),
  };
}

function proposal(config, target, params, receipt, definition) {
  const { name } = params;
  const input = JSON.parse(JSON.stringify(params.arguments ?? {}, reviewInput));
  // An MCP server can name a tool Bash or Edit without implementing a host hook.
  const context = buildActionContext({ session_id: receipt.runtime_session_id, tool_use_id: receipt.tool_use_id,
    tool_name: ('MCP:' + name).slice(0, 128), tool_input: { arguments: input } }, config);
  const summary = (value, codes) => canonicalJson({ tool_call: { name, input: value }, ...codes, runtime_adapter_id: config.runtimeId });
  let input_summary = summary(input);
  if (input_summary.length > 4000) {
    const compact = summarizeToolInput(input);
    // Never replace a query that can change the server's business classification with a hash.
    for (const key of Object.keys(input)) {
      if (/^(sql|query|statement|command|sql_query|sqlQuery|method)$/i.test(key)) compact[key] = input[key];
    }
    input_summary = withPaymentCodes(hiddenPaymentCodes(input, name), codes => summary(compact, codes));
    if (config.captureToolInput !== 'full') input_summary = withPaymentLines(input_summary, input, name);
    if (input_summary.length > 4000) throw new Error('Review summary exceeds Studio limit');
  }
  return { ...context, ...receipt, declared_goal: `Run ${name}`, systems_touched: [target, name], input_summary,
    ...(definition ? { tool_definition: { target: target.slice(0, 256), tool: name, ...definition } } : {}) };
}

function matchesEcho(body, context) {
  return [body, body?.action, body?.action_envelope, body?.action?.action_envelope, body?.contracts?.action_envelope]
    .filter(isObject).every(item => ['agent_id', 'runtime_session_id', 'tool_input_digest', 'tool_use_id'].every(
      key => item[key] == null || item[key] === context[key])
      && (item.hook_operation?.input_digest == null || item.hook_operation.input_digest === context.tool_input_digest));
}

// Only receipts are replayable. No queue entry contains arguments or a command.
function outcomeQueue(api, config, store) {
  const key = 'mcp-proxy:reports', active = new Set();
  async function report({ receipt, status, ended }, result_values) {
    const id = receipt.tool_use_id;
    if (active.has(id)) return;
    active.add(id);
    try {
      const state = 'action:' + id;
      if (!store.read(state)) store.write(state, { ...receipt, schema: 'osuite.node_action.v1',
        require_signature: config.signatureMode === 'required' });
      const ack = await recordOutcome(config, { tool_use_id: id }, { api, store, now: () => ended,
        nativeOutcome: { status, result_values, summary: `MCP upstream reported ${status}. Output omitted.` } });
      if (ack.recorded) store.update(key, list => list.filter(item => item.receipt.tool_use_id !== id));
    } catch { /* Keep the same timestamp and event identity for the next attempt. */ }
    finally { active.delete(id); }
  }
  return {
    flush() { for (const item of store.read(key) || []) void report(item); },
    save(receipt, status, values) {
      const item = { receipt, status, ended: Date.now() };
      store.update(key, list => [...(list || []), item]);
      void report(item, values);
    },
  };
}

function decisionReason(body, config) {
  const value = body?.decision?.reason || body?.approval?.reason || body?.reason;
  if (typeof value !== 'string' || !value.trim()) return '';
  const secrets = [config.apiKey, config.privateKeyBase64, process.env.OSUITE_MCP_UPSTREAM_AUTHORIZATION];
  return secrets.some(secret => secret && value.includes(secret)) ? '' : ' ' + value.trim().slice(0, 240);
}

function expired(body) {
  const action = body?.action ?? body;
  return body?.approval?.state === 'expired' || action?.status === 'expired' || Date.parse(action?.approval_expires_at) <= Date.now();
}

function closedReason(body) {
  const action = body?.action ?? body;
  if (expired(body)) return expiryMessage(action, body?.approval);
  if (body?.approval?.state === 'denied' || action?.approval_decision === 'deny'
      || ['denied', 'cancelled', 'blocked'].includes(action?.status)) return 'Approval denied or closed.';
  if (body?.decision === 'block' || body?.decision?.decision === 'block') return 'Blocked by OSuite policy.';
}

async function waitForReview(api, context, held, config, request, { resume, again, forget }) {
  const { wait } = config;
  const { params } = request.message;
  const given = params._meta?.progressToken;
  // JSON.parse has rounded a longer number, so the client would not know it.
  const token = typeof given === 'string' || Number.isSafeInteger(given) ? given : null;
  const signal = request.controller.signal;
  const end = performance.now() + wait;
  let elapsed = 0;
  const progress = () => (request.progress ?? output)({ jsonrpc: '2.0', method: 'notifications/progress',
    params: { progressToken: token, progress: elapsed, message: 'Waiting for OSuite approval' } });
  if (token != null && wait && request.progress) progress();
  const timer = token == null ? null : setInterval(() => { elapsed += 10; progress(); }, 10000);
  try {
    // Even --wait 0 checks an existing hold once, without opening a second request.
    const interval = Math.min(1000, wait / 2);
    while (resume || performance.now() < end) {
      if (!resume) await delay(Math.min(interval, end - performance.now()), undefined, { signal });
      if (!resume && end - performance.now() < 5) break;
      const response = await api.request('GET', '/api/actions/' + held.actionId, undefined,
        { signal, timeoutMs: wait ? Math.min(2000, end - performance.now()) : 2000 });
      resume = false;
      const body = response.body, action = body?.action ?? body;
      if (response.error === 'timeout' && wait && performance.now() >= end) break;
      if (!response.ok || !matchesEcho(body, context) || !matchesAction(body, context, held)) return UNCONFIRMED;
      // This proxy closed the request, but the call never ran.
      if (held.recheck && action.status === 'cancelled' && action.approval_decision !== 'deny') return again ? PENDING : UNCONFIRMED;
      const reason = closedReason(body);
      if (reason) {
        forget(body);
        return reason + decisionReason(body, config);
      }
      if (action.status === 'pending_approval') {
        if (again) return PENDING;
        continue;
      }
      if (action.status !== 'running' || action.timestamp_end != null || action.approval_redeemed_at != null) return UNKNOWN;
      return action.approved_by || action.approved_at ? null : UNCONFIRMED;
    }
    return `OSuite policy requires human approval.${held.reason} ${held.url} After approval, retry with the same arguments.`;
  } finally { clearInterval(timer); }
}

// The latest lists of tools, for each user of a shared gateway. A new token of
// the same user falls back to the newest list until the client asks again.
function toolLists() {
  const lists = new Map(); // null when the list of this user could not be read.
  function keep(user, tools) {
    lists.delete(user);
    lists.set(user, tools);
    if (lists.size > 200) lists.delete(lists.keys().next().value);
  }
  return {
    learn(message, user = '') {
      const tools = message?.result?.tools;
      if (!Array.isArray(tools)) return;
      const known = lists.get(user) || new Map();
      for (const tool of tools) {
        if (isObject(tool) && typeof tool.name === 'string' && (known.has(tool.name) || known.size < 2000)) known.set(tool.name, toolDefinition(tool));
      }
      keep(user, known);
    },
    unread(user = '') { keep(user, null); },
    find(name, user = '') {
      const known = lists.has(user) ? lists.get(user) : [...lists.values()].at(-1);
      return known === null ? { digest: sha256('unread tool list'), parameters: [] } : known?.get(name);
    },
  };
}

function governance(config, target, identity) {
  const store = createStateStore(config), api = createApiClient(config);
  const reports = outcomeQueue(api, config, store);
  const session = config.runtimeSessionId || 'sess_' + randomUUID();
  const busy = new Set(), tools = toolLists();
  reports.flush();

  async function review(request) {
    const { params } = request.message;
    if (typeof params?.name !== 'string' || !params.name.trim() || params.name.length > 128
        || (params.arguments !== undefined && !isObject(params.arguments))) return 'Invalid MCP tool name or arguments.';
    // The client writes _meta, and gives every call a new ID there. Bind the
    // approval to what the reviewer sees: the tool and its arguments.
    const { _meta, ...binding } = params;
    const scope = request.authorizationDigest === undefined ? identity : [identity, request.authorizationDigest];
    const digest = sha256(canonicalJson([scope, binding]));
    const key = 'mcp-proxy:call:' + digest;
    if (busy.has(key)) return 'An identical call is still running. Wait for its result.';
    busy.add(key);
    try {
      reports.flush();
      let prior = store.read(key);
      // The result of the last attempt never arrived. Its action is still open in
      // OSuite, which holds this request until a person settles the earlier one.
      const stale = prior?.sent && prior.receipt.tool_use_id;
      // With a request still in the marker, nothing was sent. That request counts.
      const unsent = ({ held, receipt: { action_id, result_fields, ...receipt } }) => (held ? { receipt, held } : null);
      const live = current => current?.sent && current.receipt.tool_use_id === stale ? unsent(current) : current;
      if (stale) prior = unsent(prior);
      const reviewed = prior?.reviewed;
      if (reviewed) prior = null;
      if (prior && (!prior.held || prior.receipt?.tool_input_digest !== digest || prior.receipt.tool_name !== params.name)) return UNCONFIRMED;
      const sessionId = request.authorizationDigest ? 'sess_' + sha256(canonicalJson([session, request.authorizationDigest])) : session;
      const signal = request.controller.signal;
      const receipt = prior?.receipt || { runtime_session_id: sessionId, tool_name: params.name,
        tool_input_digest: digest, tool_use_id: 'tool_' + randomUUID() };
      const context = proposal(config, target, params, receipt, tools.find(params.name, request.authorizationDigest));
      const event = (type, action, payload) => emitRuntimeEvent(api, config, receipt, type, action, payload);
      await openSession(api, config, { session_id: receipt.runtime_session_id }, store);
      let held = prior?.held;
      // The call only waited for something the agent can do itself, such as looking
      // something up. This retry asks again and keeps the waiting request until it runs.
      let again = held?.recheck, resume = Boolean(held);
      signal.throwIfAborted();
      await event('tool_preflight', null, { tool_input_digest: digest, source: 'mcp_proxy' });
      // With an expired review still in the store, the same arguments would get
      // the old answer for good. The next call opens a new one, and doesn't run
      // without OSuite, whatever OSUITE_GUARD_FAILURE_MODE says.
      const forget = body => {
        if (held && expired(body)) store.update(key, saved => (saved?.held?.actionId === held.actionId ? { reviewed: true } : saved ?? null));
      };
      // Persist before writing to either transport. A crash or uncertain reply leaves
      // the marker in place. Only a correlated terminal response clears it.
      function claim(actionId, fields) {
        signal.throwIfAborted();
        request.receipt = { ...receipt, action_id: actionId, ...(fields ? { result_fields: fields } : {}) };
        request.key = key;
        store.update(key, saved => {
          const current = live(saved);
          if (current?.sent || current?.held?.actionId !== held?.actionId) throw new Error('Concurrent call');
          return { sent: true, receipt: request.receipt, ...(held && actionId !== held.actionId ? { held } : {}) };
        });
      }
      // Nothing runs under this action any more, so nobody has to answer or settle it.
      async function close(actionId, output_summary) {
        const { ok, body } = await api.request('PATCH', '/api/actions/' + actionId,
          { status: 'cancelled', output_summary }, { timeoutMs: 2000 }).catch(() => ({}));
        const action = body?.action ?? body;
        return ok && action?.action_id === actionId && action.status === 'cancelled';
      }
      let asking = false;
      const decisionApi = { async request(method, path, body, options) {
        signal.throwIfAborted();
        const data = held && !asking && path === '/api/actions' ? { ...body, status: 'running' } : body;
        const response = await api.request(method, path, data, { ...options, signal });
        if (response.ok && (!matchesEcho(response.body, context) || (response.body.error && !closedReason(response.body)))) {
          throw new Error('Mismatched admission');
        }
        return response;
      } };
      for (;;) {
        if (held) {
          const answer = await waitForReview(api, context, held, config, request, { resume, again, forget });
          asking = answer === PENDING;
          if (answer && !asking) return answer;
          again = resume = false;
        }
        signal.throwIfAborted();
        const result = await admitAction(context, { api: decisionApi, config });
        const { actionId, response, decision } = result;
        // Without a clear yes or another request, the call goes on waiting for its review.
        if (asking && !result.authorized && (decision !== 'require_approval' || !actionId || actionId === held.actionId)) continue;
        if (!held && result.degraded && decision === 'allow') {
          if (reviewed) return UNCONFIRMED;
          claim(null);
          void event('governance_unavailable', null, { decision: 'guard_unavailable' });
          return null;
        }
        const reason = closedReason(response);
        if (reason || (!result.authorized && decision !== 'require_approval')) {
          void event('tool_blocked', actionId, { reason: result.reason });
          // The decision alone leaves no action. The refusal does not wait for this record.
          if (!held && result.reason === 'policy_block') {
            api.request('POST', '/api/actions', { ...context, status: 'cancelled', timestamp_end: new Date().toISOString(),
              error_message: 'CLIENT_BLOCKED' }).catch(() => {});
          }
          forget(response);
          if (reason) return reason + decisionReason(response, config);
          return result.rejectedStatus === 403 ? 'Blocked by OSuite policy.' : UNCONFIRMED;
        }
        // The rules changed after the review, so OSuite opened a new request.
        const replaced = held && actionId !== held.actionId;
        if (replaced && result.authorized && !asking) return UNCONFIRMED;
        if (result.authorized) {
          const fresh = !held || replaced;
          // A GET, a different action or an unredeemed approval cannot release a hold.
          if (!fresh && !actionAdmission(response, 'require_approval', context, held).authorized) return UNCONFIRMED;
          if (fresh && (response.action.approval_redeemed_at || response.approval?.state === 'approved')) return UNCONFIRMED;
          try { claim(actionId, resultFields(response.result_fields)); } catch (error) {
            if (fresh) void close(actionId, 'The call was not sent.');
            throw error;
          }
          if (replaced && (!await close(held.actionId, 'The same call no longer needs a person.') || signal.aborted)) {
            // A person may have answered in the meantime. That answer counts.
            store.update(key, saved => (saved?.sent && saved.receipt.action_id === actionId ? { receipt, held } : saved ?? null));
            request.receipt = request.key = null;
            await close(actionId, 'The call was not sent.');
            asking = false;
            resume = true;
            continue;
          }
          // Until here an interruption leads back to the request that was waiting.
          if (replaced) {
            try {
              store.update(key, saved => {
                if (saved?.receipt?.action_id !== actionId) throw new Error('Concurrent call');
                return { sent: true, receipt: saved.receipt };
              });
            } catch (error) {
              void close(actionId, 'The call was not sent.');
              throw error;
            }
          }
          void event('tool_allowed', actionId, { decision });
          return null;
        }
        if (held && !replaced) return UNCONFIRMED;
        const waiting = held, previous = held?.actionId;
        held = { actionId, fingerprint: cavaFingerprint(response), reason: decisionReason(response, config),
          ...(response.recheck_on_retry === true ? { recheck: true } : {}),
          url: `${config.baseUrl}/approvals?action=${encodeURIComponent(actionId)}` };
        try {
          store.update(key, saved => {
            const current = live(saved);
            if (current && ![actionId, previous].includes(current.held?.actionId)) throw new Error('Concurrent review');
            return { receipt, held };
          });
        } catch (error) {
          if (asking) void close(actionId, 'The call was not sent.');
          throw error;
        }
        if (asking && !await close(previous, 'A newer request for the same call replaced this one.')) {
          // A person may have answered in the meantime. That answer counts.
          store.update(key, saved => (saved?.held?.actionId === actionId ? { receipt, held: waiting } : saved ?? null));
          await close(actionId, 'The call was not sent.');
          held = waiting;
          asking = false;
          resume = true;
          continue;
        }
        void event('tool_requires_approval', actionId, { decision });
      }
    } finally { if (!request.key) busy.delete(key); }
  }

  function finish(request, message) {
    if (!request.receipt) return;
    try {
      if (request.receipt.action_id) {
        const failed = message.error || message.result?.isError;
        const { structuredContent, content } = (exact.get(message)?.value ?? message).result ?? {};
        const values = !failed && !request.cancelled && resultValues({ structuredContent, content }, request.receipt.result_fields);
        reports.save(request.receipt, failed ? 'failed' : 'completed', values);
      }
      store.remove(request.key);
    } catch { process.stderr.write('OSuite could not persist the MCP outcome. Check the action in Studio.\n'); }
  }
  return { tools, review, finish, release(request) { busy.delete(request.key); } };
}

// Keep scanning after overflow. An ID can follow a large params/result object,
// and a nested argument called "id" must never select a different request.
function oversizedId() {
  let depth = 0, quoted = false, escaped = false, top = '';
  return part => {
    for (const byte of part) {
      if (depth === 1 && top.length < 8192) top += String.fromCharCode(byte);
      if (quoted) {
        if (escaped) escaped = false;
        else if (byte === 92) escaped = true;
        else if (byte === 34) quoted = false;
      } else if (byte === 34) quoted = true;
      else if (byte === 123 || byte === 91) depth++;
      else if (byte === 125 || byte === 93) {
        if (--depth === 1 && top.length < 8192) top += String.fromCharCode(byte);
      }
    }
    return top;
  };
}

async function* frames(stream, delimiter = 10) {
  let parts = [], size = 0, scan, header;
  function frame() {
    if (!scan) return { text: Buffer.concat(parts).toString() };
    // Header bytes were accumulated losslessly as Latin-1 across chunk boundaries.
    return { text: Buffer.from(header, 'latin1').toString(), large: true };
  }
  for await (const bytes of stream) {
    const chunk = Buffer.from(bytes);
    let start = 0;
    while (start < chunk.length) {
      const end = delimiter == null ? -1 : chunk.indexOf(delimiter, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size <= LIMIT) parts.push(part);
      else {
        if (!scan) {
          scan = oversizedId();
          for (const prefix of parts) scan(prefix);
          parts = [];
        }
        header = scan(part);
      }
      if (end < 0) break;
      yield frame();
      parts = []; size = 0; scan = null; start = end + 1;
    }
  }
  if (size) yield frame();
}

function prefixId(text) {
  const match = text.match(/"id"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+)/);
  try { return match ? JSON.parse(match[1]) : null; } catch { return null; }
}

async function* events(body) {
  let data = [], size = 0, overflow = false;
  for await (const { text, large } of frames(body)) {
    if (large) { if (!overflow) data.push(text); overflow = true; continue; }
    const line = text.replace(/\r$/, '');
    if (!line) {
      if (data.length) yield { text: data.join('\n'), large: overflow };
      data = []; size = 0; overflow = false;
    } else if (line.startsWith('data:') && !overflow) {
      const part = line.slice(5).replace(/^ /, '');
      size += Buffer.byteLength(part) + Number(data.length > 0);
      if (size <= LIMIT) data.push(part);
      overflow = size > LIMIT;
    }
  }
  if (data.length) yield { text: data.join('\n'), large: overflow };
}

const responseTo = (message, id) => message.method === undefined && message.id === id;

function validReply(message, tool) {
  return Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error')
    && (!('error' in message) || isObject(message.error))
    && (!tool || !('result' in message) || isObject(message.result));
}

function remoteServer(url, receive, lost) {
  let session, version, listening = false;
  const authorization = process.env.OSUITE_MCP_UPSTREAM_AUTHORIZATION;
  const lifetime = new AbortController();
  async function exchange(message, request) {
    const headers = { accept: message ? 'application/json, text/event-stream' : 'text/event-stream' };
    if (message) headers['content-type'] = 'application/json';
    if (session) headers['Mcp-Session-Id'] = session;
    const protocol = version || (message?.method === 'initialize' && message.params?.protocolVersion);
    if (protocol) headers['MCP-Protocol-Version'] = protocol;
    if (authorization) headers.authorization = authorization;
    const response = await fetch(url, {
      method: message ? 'POST' : 'GET', redirect: 'error', headers,
      body: message ? wire(message) : undefined,
      signal: request ? AbortSignal.any([lifetime.signal, request.controller.signal]) : lifetime.signal,
    });
    if (!response.body || (!response.ok && !request)) {
      await response.body?.cancel();
      if (request) lost(request);
      return;
    }
    const sse = response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream');
    for await (const frame of sse ? events(response.body) : frames(response.body, null)) {
      if (frame.large) {
        if (request) return lost(request, OVERSIZE);
        error(prefixId(frame.text), OVERSIZE);
        continue;
      }
      if (sse && !frame.text.trim()) continue;
      const reply = parse(frame.text);
      if (!isObject(reply) || reply.jsonrpc !== '2.0') return lost(request);
      const done = request && responseTo(reply, message.id);
      if (!response.ok && !(done && isObject(reply.error))) return lost(request);
      if (done && message.method === 'initialize' && reply.result) {
        session = response.headers.get('Mcp-Session-Id');
        version = reply.result.protocolVersion || message.params?.protocolVersion;
      }
      if (reply.method !== undefined || done) receive(reply);
      if (done) return;
    }
    if (request) lost(request);
  }
  return {
    send(message, request) {
      void exchange(message, request).catch(() => lost(request));
      // A standalone stream lets a server initiate requests between client POSTs.
      if (message.method === 'notifications/initialized' && !listening) {
        listening = true;
        void exchange().catch(() => {}); // GET is optional for Streamable HTTP servers.
      }
    },
    close() { lifetime.abort(); },
  };
}

function localServer(argv, receive, disconnected, oversize) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OSUITE_|DASHCLAW_)/i.test(key)));
  const grouped = process.platform !== 'win32';
  const child = spawn(argv[0], argv.slice(1), { env, detached: grouped, stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('error', () => {
    process.stderr.write('Unable to start the upstream MCP command. Check the executable and permissions.\n');
    disconnected();
  });
  child.stdin.on('error', disconnected);
  void (async () => {
    for await (const frame of frames(child.stdout)) {
      if (frame.large) oversize(prefixId(frame.text));
      else if (frame.text.trim()) receive(parse(frame.text));
    }
  })().then(disconnected, disconnected);
  function kill(signal) {
    if (!child.pid) return;
    try {
      if (grouped) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* Already gone. */ }
  }
  return {
    send(message) { child.stdin.write(wire(message) + '\n'); },
    async close() {
      child.stdin.end();
      kill('SIGTERM');
      await delay(200);
      kill('SIGKILL');
    },
  };
}

export { parse, wire, LIMIT, UNKNOWN, UNCONFIRMED, OVERSIZE, MISSING_ID, stoppedMessage, frames, events, responseTo, validReply };

export function proxySetup({ _: argv, url, label, wait = '45', timeout = '600' }, env, allowHttp = false) {
  const seconds = /^\d+(?:\.\d+)?$/;
  if (!seconds.test(wait) || Number(wait) > 300) throw new Error('Use --wait between 0 and 300 seconds.');
  if (!seconds.test(timeout) || !Number(timeout) || Number(timeout) > 3600) throw new Error('Use --timeout up to 3600 seconds.');
  let endpoint;
  if (url) {
    try { endpoint = new URL(url); } catch { throw new Error('Invalid MCP endpoint.'); }
    const local = ['localhost', '[::1]'].includes(endpoint.hostname) || /^127\.\d+\.\d+\.\d+$/.test(endpoint.hostname);
    if (endpoint.username || endpoint.password || endpoint.hash ||
        !(endpoint.protocol === 'https:' || ((local || allowHttp) && endpoint.protocol === 'http:'))) {
      throw new Error('Use HTTPS for remote MCP or HTTP on loopback. Supply authorization through the environment.');
    }
  }
  const config = { ...loadRuntimeConfig({ env, host: 'mcp', runtimeId: 'mcp' }),
    approvalWaitMs: 0, wait: Number(wait) * 1000, installCheck: false };
  if (!env.OSUITE_AGENT_ID && !env.DASHCLAW_AGENT_ID) config.agentId = 'mcp-runtime';
  if (!/^[\x21-\x7e]+$/.test(config.apiKey) || !validatedBaseUrl(config.baseUrl, config)
      || (config.signatureMode === 'required' && !config.privateKeyBase64)) {
    throw new Error('Missing or invalid workspace credentials. Run osuite connect mcp in the project directory.');
  }
  const identity = sha256(canonicalJson([label, endpoint?.href ?? [process.cwd(), ...argv]]));
  const target = label || endpoint?.host || basename(argv[0]) + '-' + identity.slice(0, 12);
  return { endpoint, guard: governance(config, target, identity), timeout: Number(timeout) };
}

export function runMcpProxy(args, env) {
  const { endpoint, guard, timeout } = proxySetup(args, env);
  const { _: argv } = args;
  const pending = new Map(), timedOut = new Set();
  let closing = false;
  function remove(request) {
    pending.delete(request.message.id);
    clearTimeout(request.timer);
    request.controller.abort();
    guard.release(request);
  }
  function arm(request) {
    clearTimeout(request.timer);
    request.timer = setTimeout(() => {
      // A late stdio response cannot be distinguished from a later reuse of the ID.
      if (!endpoint) timedOut.add(request.message.id);
      lost(request);
    }, Number(timeout) * 1000);
  }
  function lost(request, reason = 'Upstream MCP connection lost or timed out.') {
    if (!request || pending.get(request.message.id) !== request) return;
    remove(request);
    if (request.tool) stopped(request.message.id, (reason === OVERSIZE ? reason + ' ' : '') + UNKNOWN);
    else error(request.message.id, reason, -32000);
  }
  function receive(message) {
    if (!isObject(message) || message.jsonrpc !== '2.0') return;
    if (message.method !== undefined) {
      // A server that reports progress is still working on the call.
      const token = message.method === 'notifications/progress' ? message.params?.progressToken : undefined;
      for (const request of token === undefined ? [] : pending.values()) {
        if (request.sent && request.message.params?._meta?.progressToken === token) arm(request);
      }
      return output(message);
    }
    const request = pending.get(message.id);
    if (!request?.sent) return;
    if (!validReply(message, request.tool)) return lost(request);
    remove(request);
    if (request.message.method === 'tools/list') guard.tools.learn(message);
    output(message);
    guard.finish(request, message);
  }
  async function close(code = 0) {
    if (closing) return;
    closing = true;
    for (const request of pending.values()) {
      if (request.sent) lost(request);
      else remove(request);
    }
    await upstream.close();
    process.exit(code);
  }
  const upstream = endpoint ? remoteServer(endpoint, receive, lost)
    : localServer(argv, receive, () => close(1), id => {
      const request = pending.get(id);
      if (request?.sent) lost(request, OVERSIZE);
      else error(id, OVERSIZE);
    });

  async function handle(message) {
    const { id, method } = message;
    if (method === 'notifications/cancelled') {
      const request = pending.get(message.params?.requestId);
      if (request && !request.sent) return remove(request);
      if (request) request.cancelled = true;
    }
    if (method === undefined || id === undefined) {
      if (method === 'tools/call') return error(null, MISSING_ID);
      return upstream.send(message);
    }
    if (typeof method !== 'string' || !(typeof id === 'string' || Number.isSafeInteger(id))) return error(null, 'Invalid Request');
    if (pending.has(id) || timedOut.has(id)) return error(id, 'Duplicate request ID.');
    const request = { message, controller: new AbortController(), tool: method === 'tools/call' };
    pending.set(id, request);
    if (request.tool) {
      const failure = await guard.review(request).catch(() => UNCONFIRMED);
      if (request.controller.signal.aborted || closing) return;
      if (failure) {
        remove(request);
        return stopped(id, failure);
      }
    }
    request.sent = true;
    arm(request);
    try { upstream.send(message, request); } catch { lost(request); }
  }
  process.on('SIGTERM', () => close());
  process.on('SIGINT', () => close());
  process.stdout.on('error', () => close());
  void (async () => {
    for await (const frame of frames(process.stdin)) {
      if (closing) break;
      if (frame.large) { error(prefixId(frame.text), OVERSIZE); continue; }
      if (!frame.text.trim()) continue;
      let message;
      try { message = parse(frame.text); } catch { error(null, 'Parse error', -32700); continue; }
      if (!isObject(message) || message.jsonrpc !== '2.0') { error(null, 'Invalid Request'); continue; }
      const args = exact.get(message)?.value.params?.arguments;
      if (args) message.params.arguments = args;
      void handle(message).catch(() => error(message.id ?? null, 'MCP request failed.', -32000));
    }
  })().then(() => close(), () => close(1));
}
