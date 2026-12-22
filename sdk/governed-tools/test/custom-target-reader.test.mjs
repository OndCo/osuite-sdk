import assert from 'node:assert/strict';
import { randomInt, randomUUID, sign } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { createTargetReader } from '../custom-target-reader.mjs';
import { isClosureSchema, ownerReceiptPayload, verifyOwnerReceipt } from '../owner-receipt.mjs';
import { verifyNativeOwnerClosure } from '../../native-proof.mjs';
import { sha256 } from '../../runtime/protocol.mjs';
import { fixture, listen } from './custom-target-reader.fixture.mjs';

async function setup(t, ...args) {
  const f = await fixture(...args);
  t.after(f.close);
  return f;
}

function open(result, state) {
  assert.deepEqual(Object.keys(result).sort(), ['kind', 'reason', 'state']);
  assert.equal(result.kind, 'open');
  assert.ok(result.reason);
  if (state) assert.equal(result.state, state);
}

async function lostReply(f, apply) {
  f.state.apply = apply;
  f.state.row = null;
  await assert.rejects(new Promise((resolve, reject) => {
    const req = http.request(f.options.transport.origin, { method: 'POST', agent: false }, resolve);
    req.on('error', reject);
    req.end();
  }), { code: 'ECONNRESET' });
  assert.equal(f.state.writes, 1);
}

test('a lost reply that was applied is read back once and signed', async t => {
  const f = await setup(t);
  await lostReply(f, true);
  const proxy = t.mock.method(http.globalAgent, 'addRequest', () => { throw Error('unexpected agent'); });
  const result = await f.read();
  assert.equal(result.kind, 'signed');
  assert.equal(result.outcome, 'committed');
  const { receipt } = result;
  assert.equal(f.verify(receipt), true);
  assert.equal(receipt.claims.response_digest, sha256(JSON.stringify(f.state.row)));
  assert.equal(receipt.claims.resource_reference, 'pay_17');
  assert.equal(receipt.claims.evidence_class, 'keyed_readback');
  assert.equal(receipt.claims.tool_name, 'atlas.pay');
  assert.equal(f.state.authorized, 1);
  assert.equal(proxy.mock.callCount(), 0);
  assert.equal(f.state.writes, 1);
  assert.deepEqual(f.state.calls, [['GET', '/v1/payments/by-external-id/op_17', new URL(f.options.transport.origin).host]]);
});

test('a lost reply that was not applied stays open and is never signed', async t => {
  const f = await setup(t);
  await lostReply(f, false);
  for (const time of [1600, 90000]) {
    f.state.time = time;
    open(await f.read());
  }
  assert.equal(f.state.calls.length, 2);
  assert.equal(f.state.writes, 1);
});

test('processing and unknown states stay open without a receipt', async t => {
  const f = await setup(t);
  for (const [status, state] of [['processing', 'pending'], ['PROCESSED', 'unconfirmed'], ['disputed', 'conflict']]) {
    f.state.row.status = status;
    open(await f.read(), state);
  }
  f.state.row.status = 'posted';
  assert.equal((await f.read()).outcome, 'committed');
});

test('an exact failure is signed only by a fresh read after both cutoffs', async t => {
  const { state, expected, read, verify } = await setup(t);
  state.row.status = 'declined_final';
  for (const [studio, later] of [[32000, 32000], [31000, 31500]]) {
    expected.action.studioDeadlineMs = studio;
    state.time = later;
    state.respond = res => {
      state.time += 10; // Response after the deadline cannot rescue the old scan.
      res.writeHead(200, state.headers);
      res.end(JSON.stringify(state.row));
    };
    open(await read(), 'waiting_visibility');
    const result = await read();
    assert.equal(result.outcome, 'absent');
    assert.equal(result.receipt.claims.resource_reference, null);
    assert.equal(result.receipt.claims.facts.id, 'pay_17');
    assert.equal(result.receipt.claims.scan_start_ms, later + 10);
    assert.ok(verify(result.receipt));
  }
  assert.equal(state.calls.length, 4);
});

test('a second object or a paging signal is a conflict or open and never signed', async t => {
  const { state, read } = await setup(t);
  const row = state.row, other = { ...row, payment_id: 'pay_18' };
  for (const body of [[row, other], { ...row, other }, { ...row, has_more: false }, { ...row, errors: {} },
    { ...row, meta: { ...row.meta, next: null } }]) {
    state.row = body;
    open(await read());
  }
  state.row = row;
  for (const headers of [{ link: '</more>' }, { 'x-next-page': '1' }, { 'x-request-id': ['a', 'b'] }]) {
    state.headers = { 'x-request-id': 'req_1', ...headers };
    open(await read());
  }
  for (const raw of [JSON.stringify(row) + JSON.stringify(other),
    JSON.stringify(row).replace('1250', '1250.00000000000001'),
    '{"status":"processing",' + JSON.stringify(row).slice(1)]) {
    state.respond = res => { res.setHeader('x-request-id', 'req_1'); res.end(raw); };
    open(await read());
  }
});

test('every mismatched fact is a conflict even when the state is a failure', async t => {
  const { state, read } = await setup(t);
  const row = { ...state.row, status: 'declined_final' };
  for (const patch of [{ external_id: 'op_18' }, { account: 'south' }, { mode: 'test' }, { beneficiary_id: 'other' },
    { currency: 'CAD' }, { amount_minor: 1251 }, { amount_minor: '1250' }, { amount_minor: 2 ** 53 },
    { meta: { ...row.meta, action_id: 'act_other' } }, { meta: { ...row.meta, input_digest: '0'.repeat(64) } }]) {
    state.row = { ...row, ...patch };
    open(await read(), 'conflict');
  }
});

test('throttling server errors and late replies stay open', async t => {
  const { state, read, options, expected } = await setup(t, { timeoutMs: 100 });
  for (const status of [429, 503, 206]) {
    state.status = status;
    open(await read());
  }
  state.respond = res => {
    res.writeHead(200, state.headers);
    res.flushHeaders();
    setTimeout(() => res.end(JSON.stringify(state.row)), 150);
  };
  open(await read(), 'verify_timeout');
  const slow = createTargetReader({ ...options, credential: () => delay(150, state.token) });
  open(await slow.read({ action: expected.action }), 'verify_timeout');
  await delay(80);
  assert.equal(state.calls.length, 4);
});

test('a redirect is refused and the second listener receives no request', async t => {
  let hits = 0;
  const second = await listen((req, res) => { hits++; res.end(); });
  t.after(second.close);
  const { state, read } = await setup(t);
  state.headers.location = second.origin;
  state.status = 307;
  open(await read());
  assert.equal(hits, 0);
  assert.equal(state.calls.length, 1);
});

test('private loopback link local and rebound addresses are refused in production mode', async t => {
  const f = await setup(t);
  const { transport, ...production } = f.options;
  const reader = createTargetReader(production);
  const read = () => reader.read({ action: f.expected.action });
  let answers;
  t.mock.method(dns, 'lookup', async host => {
    assert.equal(host, 'ledger.example.com');
    return answers.map(address => ({ address, family: net.isIP(address) }));
  });
  const actual = net.connect;
  const dial = t.mock.method(net, 'connect', options => {
    // Simulate a connection landing on a different peer without external traffic.
    return actual({ ...options, host: '127.0.0.1', port: Number(new URL(transport.origin).port) });
  });
  for (const address of ['10.1.2.3', '172.16.0.1', '192.168.0.1', '127.0.0.1', '169.254.169.254', '::1',
    'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::']) {
    answers = ['8.8.8.8', address];
    open(await read());
  }
  assert.equal(dial.mock.callCount(), 0);
  answers = ['8.8.8.8'];
  open(await read());
  assert.equal(dial.mock.callCount(), 1);
  assert.equal(dial.mock.calls[0].arguments[0].host, '8.8.8.8');
  assert.equal(f.state.calls.length, 0);
  for (const override of [{ origin: transport.origin }, { test: true, origin: 'http://localhost' },
    { test: true, origin: 'http://192.168.0.1' }, { test: true, origin: 'https://public.example' },
    { ...transport, request: () => ({}) }, { ...transport, origin: transport.origin + '/x' }]) {
    assert.throws(() => createTargetReader({ ...production, transport: override }));
  }
});

test('TLS verifies the original host before issuing a request on a pinned connection', async t => {
  const f = await setup(t, { origin: 'https://ledger.example.com:8443' });
  const { transport, ...production } = f.options;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  const actual = net.connect;
  const dial = t.mock.method(net, 'connect', options => {
    const socket = actual({ ...options, host: '127.0.0.1', port: Number(new URL(transport.origin).port) });
    Object.defineProperties(socket, { remoteAddress: { value: options.host }, remotePort: { value: options.port } });
    return socket;
  });
  const handshake = t.mock.method(tls, 'connect', () => { throw Error('stop before TLS'); });
  open(await createTargetReader(production).read({ action: f.expected.action }));
  assert.equal(dial.mock.calls[0].arguments[0].port, 8443);
  const [options] = handshake.mock.calls[0].arguments;
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.servername, 'ledger.example.com');
  const cert = { subjectaltname: 'DNS:ledger.example.com' };
  assert.equal(options.checkServerIdentity('8.8.8.8', cert), undefined);
  assert.ok(options.checkServerIdentity('8.8.8.8', { subjectaltname: 'IP Address:8.8.8.8' }));
  assert.equal(f.state.calls.length, 0);
});

test('credentials never appear in receipts errors or logs', async t => {
  const { state, options, expected, read } = await setup(t);
  const logs = [];
  for (const method of ['log', 'info', 'error', 'warn', 'debug']) t.mock.method(console, method, (...args) => logs.push(args));
  for (let i = 0; i < 2; i++) {
    state.token = randomUUID();
    state.row.extra = state.token;
    const result = await read();
    assert.equal(result.kind, 'signed');
    assert.equal(JSON.stringify(result).includes(state.token), false);
  }
  assert.equal(state.loads, 2);
  assert.equal(state.authorized, 2);
  state.headers['x-request-id'] = 'req_' + state.token;
  open(await read());
  state.headers['x-request-id'] = 'req_1';
  state.row.payment_id = state.token;
  open(await read());
  const failed = createTargetReader({ ...options, credential: () => { throw Error(state.token); } });
  const result = await failed.read({ action: expected.action });
  open(result);
  assert.equal(JSON.stringify([result, logs]).includes(state.token), false);
});

test('an unapproved version or digest is refused before any request', async t => {
  const { options, state } = await setup(t);
  for (const patch of [{ org_id: 'other' }, { template_id: 'custom_other' }, { version: 2 }, { digest: 'a'.repeat(64) }]) {
    assert.throws(() => createTargetReader({ ...options, pins: { ...options.pins, ...patch } }));
  }
  const plan = structuredClone(options.plan);
  plan.spec.origin = 'https://other.example';
  assert.throws(() => createTargetReader({ ...options, plan }));
  assert.equal(state.calls.length, 0);
  assert.equal(state.loads, 0);
});

test('only authenticated action fields and recomputed identifiers reach the network', async t => {
  const { reader, expected: { action }, state } = await setup(t);
  for (const patch of [{ scope: '0'.repeat(64) }, { actionId: 'act_fake' }, { args: { ...action.args, amount: 1 } },
    { inputDigest: '0'.repeat(64) }, { orgId: 'other' }, { operationId: '../other' }, { tool: 'other' },
    { scanStartMs: 33000 }, { observedMs: 33000 }, { http: {} }, { candidate: 'committed' }]) {
    await assert.rejects(reader.read({ action: { ...action, ...patch } }));
  }
  await assert.rejects(reader.read({ action, response: {} }));
  assert.equal(state.loads, 0);
  assert.equal(state.calls.length, 0);
});

test('the offline verifier recomputes the conclusion and rejects a re-signed false one', async t => {
  const { options, expected, read, verify } = await setup(t);
  const { receipt } = await read();
  assert.ok(verify(receipt));
  const { facts } = receipt.claims;
  for (const change of [{ outcome: 'absent', resource_reference: null }, { facts: { ...facts, status: 'processing' } },
    { facts: { ...facts, amount: 1 } }, { version: 2 }, { complete: false }, { extra: true },
    { scan_start_ms: 31000, outcome: 'absent', resource_reference: null, facts: { ...facts, status: 'declined_final' } }]) {
    const claims = { ...receipt.claims, ...change };
    const signature = sign(null, ownerReceiptPayload(claims), options.signer).toString('base64');
    assert.equal(verify({ claims, signature }), false);
  }
  for (const key of Object.keys(expected)) assert.equal(verify(receipt, { [key]: undefined }), false);
  for (const field of ['pins', 'action']) for (const key of Object.keys(expected[field])) {
    const partial = { ...expected[field] };
    delete partial[key];
    assert.equal(verify(receipt, { [field]: partial }), false);
  }
  assert.equal(verify(receipt, { action: { ...expected.action, dispatchMs: 999 } }), false);
});

test('one public key cannot hold both the owner and the reader role', async t => {
  const { options, expected, read, verify } = await setup(t);
  const { receipt } = await read();
  const [pin] = expected.keys;
  const owner = { public_key: pin.public_key, resource_id: 'other' };
  for (const keys of [[pin, owner], [pin, { ...owner, evidence_class: 'resource_signed' }], [pin, pin],
    [{ ...pin, evidence_class: 'resource_signed' }], [pin.public_key]]) {
    assert.equal(verify(receipt, { keys }), false);
    assert.throws(() => createTargetReader({ ...options, resource: { ...options.resource, keys } }));
  }
});

test('v2 is a closure only the custom verifier accepts', async t => {
  const { expected, read } = await setup(t);
  const { receipt } = await read();
  const { schema_version, resource_id, input_digest, key_id, action_id, org_id } = receipt.claims;
  assert.equal(schema_version, 'osuite.keyed_readback_receipt.v2');
  assert.equal(isClosureSchema(schema_version), true);
  const [pin] = expected.keys;
  assert.equal(verifyOwnerReceipt(receipt, receipt.claims, pin.public_key), false);
  const envelope = { schema_version: 'osuite.action_envelope.v1', action_id, org_id, runtime_family: 'sdk_tool_runtime',
    adapter_mode: 'sdk_wrapper', native_resource: { resource_id, input_digest, key_id, receipt_schema: schema_version },
    input_summary: JSON.stringify({ osuite_native_call: { schema_version: 'osuite.native_tool_call.v1', input_digest } }) };
  const proof = { schema_version: 'osuite.proof_bundle.v1', action_envelope: envelope,
    outcome: { native_owner_receipt: receipt, native_owner_closure: { source: 'keyed_readback' } } };
  assert.deepEqual(verifyNativeOwnerClosure(proof, pin), { verified: false, code: 'CUSTOM_TARGET_RECEIPT_UNSUPPORTED' });
});

test('500 random single-field mutations of valid signed receipts all fail verification', async t => {
  const { state, read, verify } = await setup(t);
  for (let i = 0; i < 500; i++) {
    state.row.status = i % 2 ? 'posted' : 'declined_final';
    const { receipt } = await read();
    assert.equal(verify(receipt), true);
    const copy = structuredClone(receipt);
    const fields = [copy, copy.claims, copy.claims.facts].flatMap(obj => Object.keys(obj).map(key => [obj, key]));
    const [obj, key] = fields[randomInt(fields.length)];
    const value = obj[key];
    obj[key] = typeof value === 'string' ? value + 'x' : typeof value === 'number' ? value + 1 : !value;
    assert.equal(verify(copy), false, key);
  }
});

test('responses over eight MiB are refused even without a length header', async t => {
  const { state, read } = await setup(t);
  state.respond = res => {
    res.writeHead(200, state.headers);
    res.write(' '.repeat(8 * 1024 * 1024));
    res.end(JSON.stringify(state.row));
  };
  open(await read());
});
