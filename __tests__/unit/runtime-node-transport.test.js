import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, verify } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const cleanups = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()(); });

async function runtime() {
  expect(existsSync(path.resolve('sdk/runtime/protocol.mjs')), 'Node transport is packaged').toBe(true);
  return import('../../sdk/runtime/protocol.mjs');
}

async function stub(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = { url: req.url, method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    requests.push(request);
    res.setHeader('content-type', 'application/json');
    handler(request, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKeyBase64 = Buffer.from(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');

describe('dependency-free Node runtime transport', () => {
  it.each(['bad\nkey', 'bad\u0000key', '\u4e2d\u6587', 123])('invalid API-key configuration is never transport availability: %j', async apiKey => {
    const { createApiClient, isTransientFailure } = await runtime();
    const server = await stub((_req, res) => res.end('{}'));
    const result = await createApiClient({ ...server, apiKey }).request('POST', '/api/guard', {});
    expect(result).toMatchObject({ ok: false, error: 'invalid_request' });
    expect(isTransientFailure(result)).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it.each(['CERT_HAS_EXPIRED', 'ENOTFOUND', 'ERR_INVALID_ARG_VALUE', undefined])('does not label permanent or unknown fetch errors transient: %s', async code => {
    const { createApiClient, isTransientFailure } = await runtime();
    const result = await createApiClient({ baseUrl: 'https://fixture.invalid', apiKey: 'test' }, {
      fetchImpl: async () => { throw new TypeError('fixture fetch error', { cause: Object.assign(new Error('fixture'), { code }) }); },
    }).request('GET', '/api/guard');
    expect(result.ok).toBe(false);
    expect(isTransientFailure(result)).toBe(false);
  });

  it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])('keeps classified transient fetch failure %s available only as an explicit gap', async code => {
    const { createApiClient, isTransientFailure } = await runtime();
    const result = await createApiClient({ baseUrl: 'https://fixture.invalid', apiKey: 'test' }, {
      fetchImpl: async () => { throw new TypeError('fixture fetch error', { cause: Object.assign(new Error('fixture'), { code }) }); },
    }).request('GET', '/api/guard');
    expect(isTransientFailure(result)).toBe(true);
  });
  it('signs the exact canonical request with Node crypto, without mutating its input', async () => {
    const { canonicalJson, createApiClient } = await runtime();
    const server = await stub((_req, res) => res.end('{"decision":"allow"}'));
    const api = createApiClient({ ...server, apiKey: 'test-not-a-secret', privateKeyBase64, signatureMode: 'required' });
    const body = { z: [{ nested: 'Unicode \u4e2d\u6587', a: 1 }], agent_id: 'agent', reversible: false };
    expect((await api.request('POST', '/api/guard', body)).ok).toBe(true);
    expect(body._signature).toBeUndefined();
    const { _signature, ...signed } = server.requests[0].body;
    expect(verify('sha256', Buffer.from(canonicalJson(signed)), pair.publicKey, Buffer.from(_signature, 'base64'))).toBe(true);
    expect(server.requests[0].headers['x-api-key']).toBe('test-not-a-secret');
  });

  it.each(['', 'invalid-key'])('never sends unsigned data when required signing is unavailable: %s', async key => {
    const { createApiClient } = await runtime();
    const server = await stub((_req, res) => res.end('{}'));
    const api = createApiClient({ ...server, apiKey: 'test-key', privateKeyBase64: key, signatureMode: 'required' });
    const result = await api.request('POST', '/api/guard', { agent_id: 'agent' });
    expect(result).toMatchObject({ ok: false, error: 'signing_unavailable' });
    expect(server.requests).toHaveLength(0);
  });

  it('signs the serialized JSON shape when optional properties are undefined', async () => {
    const { canonicalJson, createApiClient } = await runtime();
    const server = await stub((_req, res) => res.end('{}'));
    const api = createApiClient({ ...server, apiKey: 'test-key', privateKeyBase64, signatureMode: 'required' });
    const body = { agent_id: 'agent', optional: undefined, nested: { a: undefined, b: 1 }, list: [undefined, 1] };
    expect((await api.request('POST', '/api/actions', body)).ok).toBe(true);
    const { _signature, ...signed } = server.requests[0].body;
    expect(signed).toEqual({ agent_id: 'agent', nested: { b: 1 }, list: [null, 1] });
    expect(verify('sha256', Buffer.from(canonicalJson(signed)), pair.publicKey, Buffer.from(_signature, 'base64'))).toBe(true);
    expect(body).toHaveProperty('optional', undefined);
  });

  it('refuses non-JSON request values without signing or sending a different action', async () => {
    const { createApiClient } = await runtime();
    const server = await stub((_req, res) => res.end('{}'));
    const api = createApiClient({ ...server, apiKey: 'test-key', privateKeyBase64, signatureMode: 'required' });
    const cycle = {}; cycle.self = cycle;
    for (const body of [cycle, { input: 1n }]) {
      expect(await api.request('POST', '/api/actions', body)).toMatchObject({ ok: false, error: 'invalid_request' });
    }
    expect(server.requests).toHaveLength(0);
  });

  it('keeps explicitly optional legacy requests unsigned', async () => {
    const { createApiClient } = await runtime();
    const server = await stub((_req, res) => res.end('{}'));
    const api = createApiClient({ ...server, apiKey: 'test-key', signatureMode: 'workspace_key_optional' });
    expect((await api.request('POST', '/api/guard', { agent_id: 'agent' })).ok).toBe(true);
    expect(server.requests[0].body._signature).toBeUndefined();
  });

  it('never forwards credentials or retries requests on a redirect', async () => {
    const { createApiClient } = await runtime();
    const server = await stub((_req, res) => res.writeHead(302, { location: '/redirected' }).end());
    const api = createApiClient({ ...server, apiKey: 'test-key' });
    expect(await api.request('POST', '/api/actions', {})).toMatchObject({ ok: false, status: 302 });
    expect(server.requests.map(x => x.url)).toEqual(['/api/actions']);
  });

  it('bounds stalled requests and oversized JSON without exposing response bodies', async () => {
    const { createApiClient } = await runtime();
    const stalled = await stub(() => {});
    const start = Date.now();
    expect(await createApiClient({ ...stalled, apiKey: 'test-key' }, { timeoutMs: 60 }).request('GET', '/posture'))
      .toMatchObject({ ok: false, error: 'timeout' });
    expect(Date.now() - start).toBeLessThan(1000);
    const large = await stub((_req, res) => res.end(JSON.stringify({ output: 'secret'.repeat(60000) })));
    expect(await createApiClient({ ...large, apiKey: 'test-key' }).request('GET', '/posture'))
      .toMatchObject({ ok: false, error: 'invalid_response' });
  });

  it('rejects malformed UTF-8 rather than silently repairing a response, then accepts the next valid response', async () => {
    const { createApiClient } = await runtime();
    let malformed = true;
    const server = await stub((_req, res) => res.end(malformed
      ? Buffer.concat([Buffer.from('{"decision":"allow","evidence":"'), Buffer.from([0xff]), Buffer.from('"}')])
      : '{"decision":"block"}'));
    const api = createApiClient({ ...server, apiKey: 'test-key' });
    expect(await api.request('POST', '/api/guard', {})).toMatchObject({ ok: false, error: 'invalid_response' });
    malformed = false;
    expect(await api.request('POST', '/api/guard', {})).toMatchObject({ ok: true, body: { decision: 'block' } });
    expect(server.requests).toHaveLength(2);
  });

  it('rejects remote cleartext and credential-bearing base URLs before networking', async () => {
    const { createApiClient } = await runtime();
    for (const baseUrl of ['http://customer.example', 'https://user:password@example.com', 'https://example.com/?key=x']) {
      const api = createApiClient({ baseUrl, apiKey: 'test-key' });
      expect(await api.request('POST', '/api/guard', {})).toMatchObject({ ok: false, error: 'invalid_base_url' });
    }
  });

  it.each([
    { code: 'ECONNREFUSED', errors: [{ code: 'ECONNREFUSED' }, { code: 'EACCES' }] },
    { code: 'EACCES', errors: [{ code: 'ECONNREFUSED' }] },
    { code: 'ECONNRESET', errors: [] },
  ])('does not hide a permanent or unknown aggregate member behind a transient parent code: %j', async cause => {
    const { createApiClient } = await runtime();
    const api = createApiClient({ baseUrl: 'https://workspace.example', apiKey: 'test-key' }, {
      fetchImpl: async () => { throw new TypeError('fetch failed', { cause }); },
    });
    expect(await api.request('POST', '/api/guard', {})).toMatchObject({ ok: false, error: 'request_failed' });
  });
});

describe('Node runtime local state', () => {
  async function fixture() {
    expect(existsSync(path.resolve('sdk/runtime/state.mjs')), 'Node state helper is packaged').toBe(true);
    const { createStateStore } = await import('../../sdk/runtime/state.mjs');
    const dir = mkdtempSync(path.join(tmpdir(), 'osuite-node-state-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = { stateDir: dir, baseUrl: 'https://studio.example', apiKey: 'key-a', agentId: 'agent-a', runtimeId: 'claude_code_hooks' };
    return { dir, config, createStateStore, store: createStateStore(config) };
  }

  it('persists owner-only state atomically and isolates credential, tenant origin, agent and runtime', async () => {
    const { config, store, createStateStore } = await fixture();
    store.write('action:tool-one', { action_id: 'act-one' });
    expect(store.read('action:tool-one')).toEqual({ action_id: 'act-one' });
    expect(statSync(store.path('action:tool-one')).mode & 0o777).toBe(0o600);
    for (const variant of [{ apiKey: 'key-b' }, { baseUrl: 'https://other.example' }, { agentId: 'agent-b' }, { runtimeId: 'codex_hooks' }, { provider: 'different-connection' }]) {
      expect(createStateStore({ ...config, ...variant }).read('action:tool-one')).toBeNull();
    }
    expect(store.path('../../outside')).toContain(config.stateDir);
  });

  it('refuses symlinked state without reading or changing unrelated files', async () => {
    const { dir, store } = await fixture();
    const target = path.join(dir, 'other');
    writeFileSync(target, '{"private":"not-state"}');
    symlinkSync(target, store.path('action:tool-one'));
    expect(() => store.read('action:tool-one')).toThrow();
    expect(() => store.write('action:tool-one', { action_id: 'act-one' })).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('{"private":"not-state"}');
  });

  it.each(['read', 'write'])('rechecks an atomically replaced pathname before state %s', async operation => {
    const { dir, store } = await fixture();
    store.write('posture-storage-probe', { generation: 1 });
    const file = store.path('posture-storage-probe'), replacement = path.join(dir, 'replacement');
    writeFileSync(replacement, '{"generation":2}', { mode: 0o600 });
    const original = fs.lstatSync;
    let replaced = false, checks = 0;
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation((name, ...args) => {
      const result = original(name, ...args);
      if (name === file) {
        checks++;
        if (!replaced) {
          replaced = true;
          fs.renameSync(replacement, file);
          // Model the detached-inode lstat result observed during real process contention.
          result.nlink = 0;
        }
      }
      return result;
    });
    try {
      if (operation === 'read') expect(store.read('posture-storage-probe')).toEqual({ generation: 2 });
      else store.write('posture-storage-probe', { generation: 3 });
      expect(checks).toBeGreaterThanOrEqual(2);
    } finally { stat.mockRestore(); }
    expect(store.read('posture-storage-probe')).toEqual({ generation: operation === 'read' ? 2 : 3 });
  });

  it('closes a genuinely detached open descriptor and reads only its checked replacement', async () => {
    const { dir, store } = await fixture();
    store.write('posture', { generation: 1 });
    const replacement = path.join(dir, 'replacement');
    writeFileSync(replacement, '{"generation":2}', { mode: 0o600 });
    const original = fs.fstatSync;
    let replaced = false, detached;
    const stat = vi.spyOn(fs, 'fstatSync').mockImplementation((fd, ...args) => {
      if (!replaced) {
        replaced = true; detached = fd;
        fs.renameSync(replacement, store.path('posture'));
        expect(original(fd).nlink).toBe(0);
      }
      return original(fd, ...args);
    });
    try { expect(store.read('posture')).toEqual({ generation: 2 }); }
    finally { stat.mockRestore(); }
    expect(() => original(detached)).toThrow();
  });

  it('bounds repeated detached pathname observations instead of trusting them or looping forever', async () => {
    const { store } = await fixture();
    store.write('posture', { generation: 1 });
    const file = store.path('posture'), original = fs.lstatSync;
    let checks = 0;
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation((name, ...args) => {
      const result = original(name, ...args);
      if (name === file) { result.nlink = 0; checks++; }
      return result;
    });
    try { expect(() => store.read('posture')).toThrow(); expect(checks).toBe(3); }
    finally { stat.mockRestore(); }
  });

  it('bounds detached descriptor retries and closes every descriptor without reading detached bytes', async () => {
    const { store } = await fixture();
    store.write('posture', { generation: 1 });
    const original = fs.fstatSync;
    const stat = vi.spyOn(fs, 'fstatSync').mockImplementation((fd, ...args) => {
      const result = original(fd, ...args); result.nlink = 0; return result;
    });
    const close = vi.spyOn(fs, 'closeSync'), read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(() => store.read('posture')).toThrow();
      expect(stat).toHaveBeenCalledTimes(3);
      expect(close).toHaveBeenCalledTimes(3);
      expect(read).not.toHaveBeenCalled();
    } finally { stat.mockRestore(); close.mockRestore(); read.mockRestore(); }
  });

  it('still refuses real hardlinks without reading or overwriting their target', async () => {
    const { dir, store } = await fixture();
    const target = path.join(dir, 'target');
    writeFileSync(target, '{"private":"not-state"}', { mode: 0o600 });
    fs.linkSync(target, store.path('posture'));
    expect(() => store.read('posture')).toThrow();
    expect(() => store.write('posture', { generation: 2 })).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('{"private":"not-state"}');
  });

  it('rejects a symlink replacing a detached pathname rather than following the new target', async () => {
    const { dir, store } = await fixture();
    const target = path.join(dir, 'target'), file = store.path('posture');
    writeFileSync(target, '{"private":"not-state"}', { mode: 0o600 });
    store.write('posture', { generation: 1 });
    const original = fs.lstatSync;
    let replaced = false;
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation((name, ...args) => {
      const result = original(name, ...args);
      if (name === file && !replaced) {
        replaced = true; fs.unlinkSync(file); symlinkSync(target, file); result.nlink = 0;
      }
      return result;
    });
    try { expect(() => store.read('posture')).toThrow(); }
    finally { stat.mockRestore(); }
    expect(readFileSync(target, 'utf8')).toBe('{"private":"not-state"}');
  });

  it('serializes compare-and-update across independent stores without waiting indefinitely', async () => {
    const { config, store, createStateStore } = await fixture();
    const other = createStateStore(config);
    store.write('posture-counter', 1);
    expect(store.update('posture-counter', value => {
      expect(() => other.update('posture-counter', () => 0)).toThrow(/busy/i);
      return value + 1;
    })).toBe(2);
    expect(other.update('posture-counter', value => value + 1)).toBe(3);
    expect(() => store.update('posture-counter', () => { throw new Error('fixture'); })).toThrow('fixture');
    expect(other.update('posture-counter', value => value + 1)).toBe(4);
  });
});

it('keeps every number that JSON.parse would round, in any size of text', async () => {
  const { exactNumbers } = await runtime();
  for (const text of ['12345678901234567891', '1234567890.123456789', '100000.00000000000001', '9007199254740993.0', '1e400']) {
    expect(JSON.parse(exactNumbers(`{"n":${text}}`)).n).toBe(text);
  }
  for (const text of ['1234567890123456.0', '0.1', '1.50', '-12.25e3', '100000000000000.00', '"12345678901234567891"']) {
    expect(JSON.parse(exactNumbers(`[${text}]`))).toEqual(JSON.parse(`[${text}]`));
  }
  const size = 300_000, started = performance.now();
  exactNumbers('1.' + '0'.repeat(size) + '1');
  exactNumbers('1234567890123456 "' + '\\"'.repeat(size));
  expect(performance.now() - started).toBeLessThan(2000);
}, 120000);
