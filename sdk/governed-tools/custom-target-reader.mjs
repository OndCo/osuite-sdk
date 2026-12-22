import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { KeyObject } from 'node:crypto';
import { sha256 } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject } from './contract.mjs';
import { keyPin } from './dsse.mjs';
import { evaluateLookup, exactKeys, open, parseUniqueJson, publicOrigin, timestamp } from './custom-target-engine.mjs';
import { approvedPlan, checkAction, readerKey, signTargetReceipt } from './custom-target-receipt.mjs';

const maxBytes = 8 * 1024 * 1024;
const timeout = () => open('verify_timeout', 'scan_timeout');
const unavailable = () => open('unconfirmed', 'lookup_failed');

function destination(spec, transport) {
  if (transport === undefined) return new URL(spec.origin);
  const test = jsonSnapshot(transport);
  if (!exactKeys(test, ['test', 'origin']) || test.test !== true || typeof test.origin !== 'string') {
    reject('INVALID_TEST_TRANSPORT');
  }
  const url = new URL(test.origin);
  if (url.origin !== test.origin || url.protocol !== 'http:' || url.port === '0'
      || !['127.0.0.1', '[::1]'].includes(url.hostname)) reject('INVALID_TEST_TRANSPORT');
  return url;
}

function allowed(address, local) {
  if (local) return address === '127.0.0.1' || address === '::1';
  const family = net.isIP(address);
  if (!family || address.includes('%')) return false;
  return publicOrigin(family === 6 ? 'https://[' + address + ']' : 'https://' + address);
}

function canonicalAddress(address) {
  return new net.SocketAddress({ address, family: net.isIP(address) === 6 ? 'ipv6' : 'ipv4' }).address;
}

// Resolve once, reject mixed answers and connect to a single numeric address.
// No socket is handed to HTTP until its actual peer and (for production) the
// certificate for the original authority have been verified.
async function connect(url, signal, checkBudget) {
  const local = url.protocol === 'http:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (local ? 80 : 443));
  const answers = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!answers.length || answers.some(({ address }) => !allowed(address, local))) reject('INVALID_TARGET_ADDRESS');
  const [{ address }] = answers;
  checkBudget();
  const socket = net.connect({ host: address, port, signal });
  try {
    await once(socket, 'connect', { signal });
    const peer = socket.remoteAddress;
    if (!allowed(peer, local) || canonicalAddress(peer) !== canonicalAddress(address)
        || socket.remotePort !== port) reject('INVALID_TARGET_ADDRESS');
    checkBudget();
    if (local) return socket;
    const secure = tls.connect({ socket, host, servername: net.isIP(host) ? undefined : host, signal,
      rejectUnauthorized: true, checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert) });
    await once(secure, 'secureConnect', { signal });
    if (!secure.authorized) reject('INVALID_TARGET_TLS');
    return secure;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function lookup(url, spec, operationId, token, signal, checkBudget) {
  const socket = await connect(url, signal, checkBudget);
  try {
    checkBudget();
    const client = url.protocol === 'https:' ? https : http;
    // A preconnected, one-use socket bypasses global agents and proxy settings.
    // Node's core request API does not follow redirects.
    const request = client.request(url, {
      createConnection: () => socket, signal, method: 'GET',
      path: spec.lookup.path.replace('{operationId}', encodeURIComponent(operationId)),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', Connection: 'close' },
    });
    request.maxHeadersCount = 0; // Never silently drop a late pagination header.
    const response = once(request, 'response');
    request.end();
    const [res] = await response;
    // Keep request errors handled even during a mid-body abort.
    request.on('error', () => res.destroy());
    if (res.statusCode !== 200) return { status: res.statusCode };
    if (Number(res.headers['content-length']) > maxBytes || res.headers['content-encoding']) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > maxBytes) return null;
      chunks.push(chunk);
    }
    if (!res.complete || res.rawTrailers.length) return null;
    const bytes = Buffer.concat(chunks, size);
    const body = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), maxBytes, spec.row.amount);
    const headers = Object.fromEntries(Object.entries(res.headersDistinct).map(([name, values]) => [name, values.join(',')]));
    return { status: 200, headers, body, digest: sha256(bytes) };
  } finally {
    socket.destroy();
  }
}

export function createTargetReader({ plan, pins, credential, signer, resource, now = Date.now, transport }) {
  const target = approvedPlan(plan, pins);
  const { spec } = target;
  const url = destination(spec, transport);
  const config = jsonSnapshot(resource);
  if (!exactKeys(config, ['org_id', 'resource_id', 'key_id', 'keys']) || config.org_id !== target.orgId
      || config.resource_id !== spec.resourceId || typeof credential !== 'function' || typeof now !== 'function'
      || !(signer instanceof KeyObject) || signer.type !== 'private' || signer.asymmetricKeyType !== 'ed25519'
      || keyPin(signer).id !== config.key_id) reject('INVALID_TARGET_READER');
  readerKey(config.keys, config.resource_id, config.key_id);

  async function read(input) {
    const request = jsonSnapshot(input);
    if (!exactKeys(request, ['action'])) reject('INVALID_TARGET_ACTION');
    const { action } = request;
    checkAction(target, action);
    if (action.keyId !== config.key_id) reject('INVALID_TARGET_ACTION');

    const controller = new AbortController();
    const { signal } = controller;
    const deadline = performance.now() + spec.timeoutMs;
    const expired = () => signal.aborted || performance.now() >= deadline;
    const checkBudget = () => { if (expired()) reject('TARGET_TIMEOUT'); };
    const timer = setTimeout(() => controller.abort(), spec.timeoutMs);
    try {
      const scanStartMs = now();
      if (!timestamp(scanStartMs) || scanStartMs < action.dispatchMs) return open('unconfirmed', 'invalid_timing');
      const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
      const token = await Promise.race([credential(), cancelled]);
      if (expired()) return timeout();
      if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) return unavailable();
      const response = await Promise.race([lookup(url, spec, action.operationId, token, signal, checkBudget), cancelled]);
      if (expired()) return timeout();
      if (!response) return unavailable();
      const observedMs = now();
      const { digest, ...wire } = response;
      const data = jsonSnapshot({ ...action, scanStartMs, observedMs, http: wire }, maxBytes);
      const result = evaluateLookup(spec, data);
      if (expired()) return timeout();
      if (result.kind === 'open') return result;
      const scan = { scan_start_ms: scanStartMs, observed_ms: observedMs, response_digest: digest,
        request_id: wire.headers[spec.requestIdHeader] };
      const receipt = signTargetReceipt(target, action, result, scan, signer, token);
      return expired() ? timeout() : { kind: 'signed', outcome: result.proposed, receipt };
    } catch {
      return expired() ? timeout() : unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({ read });
}
