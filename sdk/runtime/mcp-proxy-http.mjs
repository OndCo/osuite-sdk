import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { exactNumbers, isObject, sha256 } from './protocol.mjs';
import { proxySetup, LIMIT, UNKNOWN, UNCONFIRMED, OVERSIZE, MISSING_ID,
  stoppedMessage, parse, wire, frames, events, responseTo, validReply } from './mcp-proxy.mjs';

function address(value) {
  const match = /^(?:(\[[\da-f:]+\]|[\w.-]+):)?(\d+)$/i.exec(value);
  if (!match || Number(match[2]) > 65535) throw new Error('Use --listen HOST:PORT or PORT.');
  return { host: match[1]?.replace(/^\[|\]$/g, '') ?? '127.0.0.1', port: Number(match[2]) };
}

const hop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEnd(message) {
  const headers = Object.assign(Object.create(null), message.headersDistinct);
  for (const name of [...hop, ...(message.headers.connection || '').toLowerCase().split(',')]) {
    delete headers[name.trim()];
  }
  return headers;
}

// Servers often route /MCP, /mcp/, //mcp or /%6dcp to the same handler. Compare
// paths the most lenient way, so another spelling cannot skip the review.
function route(path) {
  let name = decodeURIComponent(path);
  for (let previous; previous !== name;) {
    previous = name;
    try { name = decodeURIComponent(name); } catch { break; } // A literal percent sign.
  }
  name = name.replace(/\\/g, '/').replace(/;[^/]*/g, '').replace(/\/{2,}/g, '/');
  return new URL(name.replace(/[?#]/g, '_'), 'http://proxy').pathname.replace(/(?<=.)\/+$/, '').toLowerCase();
}

function requestHeaders(req, fallback) {
  const headers = endToEnd(req);
  const { host, authorization } = req.headers;
  if (host) headers.host = host;
  if (authorization !== undefined) headers.authorization = authorization;
  else if (fallback) headers.authorization = fallback;
  function append(key, value) {
    const name = 'x-forwarded-' + key;
    headers[name] = [...(headers[name] || []), value].join(', ');
  }
  append('for', req.socket.remoteAddress);
  append('proto', 'http');
  if (host) append('host', host);
  append('port', /:(\d+)$/.exec(host)?.[1] ?? req.socket.localPort);
  return headers;
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function invalid(res, message, status = 400) {
  json(res, status, { jsonrpc: '2.0', id: null, error: { code: -32600, message } });
}

const event = message => 'data: ' + wire(message) + '\n\n';

function stop(res, id, text) {
  if (res.destroyed || res.writableEnded) return;
  const reply = stoppedMessage(id, text);
  if (!res.headersSent) return json(res, 200, reply);
  if (res.getHeader('content-type')?.toString().toLowerCase().startsWith('text/event-stream')) {
    return res.end('\n\n' + event(reply));
  }
  // A partially streamed JSON document cannot be replaced with another response.
  process.stderr.write(UNKNOWN + '\n');
  res.destroy();
}

const DUPLICATE = 'Duplicate key';
// JSON.parse checks the grammar but collapses duplicate members. Walk only object
// boundaries and string tokens, decoding escapes in keys before comparing them.
function parseMessage(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(text);
  const objects = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') objects.push(new Set());
    if (text[i] === '}') objects.pop();
    if (text[i] !== '"') continue;
    const start = i;
    while (text[++i] !== '"') if (text[i] === '\\') i++;
    let next = i + 1;
    while (next < text.length && /\s/.test(text[next])) next++;
    if (text[next] !== ':') continue;
    const name = JSON.parse(text.slice(start, i + 1));
    const keys = objects.at(-1);
    if (keys.has(name)) throw new SyntaxError(DUPLICATE);
    keys.add(name);
  }
  return value;
}

async function readPost(req, res, mcp) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > LIMIT) {
      res.setHeader('connection', 'close');
      invalid(res, OVERSIZE, 413);
      req.resume();
      return;
    }
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  let message;
  try { message = parseMessage(bytes); }
  catch (error) {
    // Outside the MCP path, only valid JSON could carry a tool call.
    if (!mcp && error.message !== DUPLICATE) return { bytes };
    return invalid(res, 'Invalid JSON or duplicate key.');
  }
  const calls = [message].flat().filter(item => item?.method === 'tools/call').length;
  if (!calls) return { bytes };
  if (!mcp) return invalid(res, 'Tool calls are only accepted at the configured MCP path.', 403);
  if (Array.isArray(message)) return invalid(res, 'Batch tool calls are not supported.');
  if (typeof message.id !== 'string' && !Number.isSafeInteger(message.id)) {
    return invalid(res, MISSING_ID);
  }
  if (message.jsonrpc !== '2.0') return invalid(res, 'Invalid Request');
  // The server gets these bytes, so the review must not see a rounded number.
  const exact = JSON.parse(exactNumbers(new TextDecoder().decode(bytes))).params?.arguments;
  if (exact) message.params.arguments = exact;
  return { bytes, message };
}

function progressWriter(req, res) {
  const accepts = req.headers.accept?.split(',').some(part =>
    /^\s*text\/event-stream\s*(;|$)/i.test(part) && !/;\s*q=0(?:\.0*)?\s*(;|$)/i.test(part));
  return message => {
    const token = message.params.progressToken;
    if (!accepts || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    if (typeof token !== 'string' && typeof token !== 'number') return;
    if (!res.headersSent) {
      res.setHeader('content-type', 'text/event-stream');
      res.setHeader('cache-control', 'no-cache');
    }
    res.write(event(message));
  };
}

function relayHeaders(upstream, res, stream = false) {
  const headers = endToEnd(upstream);
  if (stream) delete headers['content-length'];
  for (const [name, values] of Object.entries(headers)) res.setHeader(name, values);
  res.writeHead(upstream.statusCode, upstream.statusMessage);
}

// Start streaming a JSON result once its envelope identifies this request.
// If the ID follows the result, wait for the bounded frame before committing
// HTTP headers. This lets a missing or different ID return UNKNOWN instead.
function startsReply(bytes, id) {
  const head = bytes.toString();
  const end = head.search(/,\s*"(?:result|error)"\s*:/);
  if (end < 0) return false;
  try {
    const envelope = JSON.parse(head.slice(0, end) + '}');
    return envelope.jsonrpc === '2.0' && responseTo(envelope, id);
  } catch { return false; }
}

async function toolReply(upstream, res, call, guard, timer) {
  const { id, params } = call.message;
  const sse = /^text\/event-stream/i.test(upstream.headers['content-type'] || '');
  const started = res.headersSent;
  let done = false, streaming = false;
  if (sse && !started) {
    // An unknown outcome may need a final event even on a fixed-length stream.
    relayHeaders(upstream, res, true);
  }
  async function write(chunk) {
    if (!res.headersSent) relayHeaders(upstream, res);
    if (!res.write(chunk)) await once(res, 'drain', { signal: call.controller.signal });
  }
  // Pull from upstream only as fast as the downstream drains. The scanner sees
  // the same chunks, including SSE comments, event IDs and multi-line data.
  async function* relay() {
    let prefix = Buffer.alloc(0);
    for await (const chunk of upstream) {
      yield chunk;
      if (sse) {
        await write(chunk);
        if (done) return;
      } else if (streaming) {
        await write(chunk);
      } else if (!started && !upstream.complete && prefix.length < 8192) {
        const bytes = Buffer.concat([prefix, chunk]);
        prefix = bytes.subarray(0, 8192);
        if (startsReply(prefix, id)) {
          streaming = true;
          await write(bytes);
        }
      }
    }
  }
  for await (const frame of sse ? events(relay()) : frames(relay(), null)) {
    if (done || frame.large || !frame.text.trim()) continue;
    let reply;
    try { reply = parse(frame.text); } catch { continue; }
    if (!isObject(reply) || reply.jsonrpc !== '2.0') continue;
    if (sse) guard.tools.learn(reply, call.authorizationDigest);
    const token = reply.params?.progressToken;
    if (reply.method === 'notifications/progress' && token != null && token === params._meta?.progressToken) timer.refresh();
    if (!responseTo(reply, id) || !validReply(reply, true)) continue;
    if (upstream.statusCode >= 400 && !reply.error) continue;
    done = true;
    clearTimeout(timer);
    guard.finish(call, reply);
    if (!sse && started) res.end(event(reply));
    else if (!sse && !streaming) await write(Buffer.from(frame.text));
  }
  if (!done) return stop(res, id, UNKNOWN);
  if (!res.writableEnded) res.end();
}

// A client takes a list of tools from any reply or stream of the server, so each
// is read on its way through. The client gets nothing before it has been read.
// Beyond the limit a reply only passes through, and its list counts as unread.
async function serverReply(upstream, res, tools, user, signal) {
  const sse = /^text\/event-stream/i.test(upstream.headers['content-type'] || '');
  const held = [];
  let size = 0;
  async function write(chunk) {
    if (!res.write(chunk)) await once(res, 'drain', { signal });
  }
  async function release() {
    while (held.length) await write(held.shift());
  }
  async function* relay() {
    for await (const chunk of upstream) {
      yield chunk;
      held.push(chunk);
      if (sse || (size += chunk.length) > LIMIT) await release();
    }
  }
  relayHeaders(upstream, res);
  res.flushHeaders();
  for await (const frame of sse ? events(relay()) : frames(relay(), null)) {
    if (frame.large) { tools.unread(user); continue; }
    try { for (const reply of [JSON.parse(frame.text)].flat()) tools.learn(reply, user); } catch { /* Not a message. The client gets it as it is. */ }
  }
  await release();
  res.end();
}

const userOf = req => req.headers.authorization ? sha256(req.headers.authorization) : '';
const carriesMessages = upstream => upstream.statusCode >= 200 && upstream.statusCode < 300
  && /^(?:text\/event-stream|application\/json)/i.test(upstream.headers['content-type'] || '');

async function forward(req, res, setup, headers, path, bytes, call, mcp) {
  const { endpoint, timeout, guard } = setup;
  const transport = endpoint.protocol === 'https:' ? https : http;
  const read = mcp && (req.method === 'GET' || req.method === 'POST');
  if (call || read) headers['accept-encoding'] = 'identity';
  if (bytes) headers['content-length'] = bytes.length;
  const options = { path, method: req.method, headers };
  if (transport === https) options.servername = isIP(endpoint.hostname.replace(/^\[|\]$/g, '')) ? '' : endpoint.hostname;
  const outgoing = transport.request(endpoint.origin, options);
  const timer = call && setTimeout(() => outgoing.destroy(new Error('Timeout')), timeout * 1000);
  const closed = new AbortController();
  const disconnect = () => {
    closed.abort();
    outgoing.destroy(new Error('Disconnected'));
  };
  res.on('close', disconnect);
  try {
    const response = once(outgoing, 'response');
    outgoing.on('error', () => res.off('close', disconnect));
    if (bytes) outgoing.end(bytes);
    else req.pipe(outgoing);
    const [upstream] = await response;
    if (call && !(upstream.statusCode >= 300 && upstream.statusCode < 400 && !res.headersSent)) {
      return await toolReply(upstream, res, call, guard, timer);
    }
    if (read && carriesMessages(upstream)) {
      if (/^(?!identity$)./i.test(upstream.headers['content-encoding'] || '')) guard.tools.unread(userOf(req));
      else return await serverReply(upstream, res, guard.tools, userOf(req), closed.signal);
    }
    relayHeaders(upstream, res);
    res.flushHeaders();
    await pipeline(upstream, res);
  } finally {
    clearTimeout(timer);
    res.off('close', disconnect);
    outgoing.destroy();
  }
}

export async function runMcpProxy(args, env) {
  const bind = address(args.listen);
  const setup = proxySetup(args, env, args['allow-http-upstream']);
  const { endpoint, guard } = setup;
  const waiting = new Set();
  let closing = false;

  async function handle(req, res) {
    const pathname = req.url.split('?', 1)[0];
    if (pathname === '/__osuite/health') {
      if (req.method === 'GET') return json(res, 200, { ok: true });
      return res.writeHead(405).end();
    }
    if (closing) return res.writeHead(503).end();
    if (!req.url.startsWith('/') || req.headersDistinct.authorization?.length > 1) return res.writeHead(400).end();
    const headers = requestHeaders(req, env.OSUITE_MCP_UPSTREAM_AUTHORIZATION);
    let mcp;
    try { mcp = route(pathname) === route(endpoint.pathname); } catch { return res.writeHead(400).end(); }
    const path = mcp && endpoint.search ? req.url + (req.url.includes('?') ? '&' : '?') + endpoint.search.slice(1) : req.url;
    const form = /^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(req.headers['content-type'] || '');
    if (req.method !== 'POST' || (!mcp && form)) return forward(req, res, setup, headers, path, undefined, undefined, mcp);
    const post = await readPost(req, res, mcp);
    if (!post || res.destroyed) return;
    const { bytes, message } = post;
    if (!message) return forward(req, res, setup, headers, path, bytes, undefined, mcp);
    const controller = new AbortController();
    const call = { message, controller, progress: progressWriter(req, res),
      authorizationDigest: userOf(req) };
    const cancel = () => {
      controller.abort();
      stop(res, message.id, UNCONFIRMED);
    };
    if (closing) return cancel();
    waiting.add(cancel);
    res.on('close', () => controller.abort());
    try {
      const failure = await guard.review(call).catch(() => UNCONFIRMED);
      waiting.delete(cancel);
      if (controller.signal.aborted || res.destroyed) return;
      if (failure) return stop(res, message.id, failure);
      await forward(req, res, setup, headers, path, bytes, call).catch(() => stop(res, message.id, UNKNOWN));
    } finally {
      waiting.delete(cancel);
      guard.release(call);
    }
  }

  const server = http.createServer((req, res) => {
    res.on('finish', () => { if (closing) server.closeIdleConnections(); });
    req.on('error', () => res.destroy());
    res.on('error', () => res.destroy());
    void handle(req, res).catch(() => {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.writeHead(502).end();
    });
  });
  server.maxHeadersCount = 0;
  server.listen(bind);
  await once(server, 'listening');
  const { address: host, port } = server.address();
  process.stderr.write(`Listening on ${host.includes(':') ? '[' + host + ']' : host}:${port} -> ${endpoint.origin}${endpoint.pathname}\n`);
  function shutdown() {
    if (closing) return;
    closing = true;
    server.close();
    for (const cancel of waiting) cancel();
    setTimeout(() => process.exit(0), 10000).unref();
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
