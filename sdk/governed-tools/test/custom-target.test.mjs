import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileTarget, previewTarget } from '../custom-target.mjs';
import { makeInvocation } from '../contract.mjs';
import { canonicalJson, sha256 } from '../../runtime/protocol.mjs';

const fixture = name => readFileSync(new URL('./fixtures/custom-target/example1.' + name + '.json', import.meta.url), 'utf8');
const text = fixture('spec');
const spec = JSON.parse(text);
const plan = compileTarget(text);
const committed = JSON.parse(fixture('committed.sample'));
const absent = JSON.parse(fixture('absent.sample'));
const compile = value => compileTarget(JSON.stringify(value));
const changed = (source, edit) => {
  const copy = structuredClone(source);
  edit(copy);
  return copy;
};
function rejects(edit, code, pointer) {
  assert.throws(() => compile(changed(spec, edit)), { code, pointer });
}
function checkOpen(sample, state, target = plan) {
  const result = previewTarget(target, sample);
  assert.equal(result.kind, 'open');
  assert.ok(result.reason);
  if (state) assert.equal(result.state, state);
}
const withRow = (sample, changes) => changed(sample, s => Object.assign(s.http.body, changes));

test('compiles the direct lookup example into a frozen plan', () => {
  const { visibilityMs, timeoutMs, requestIdHeader, recheck, ...required } = spec;
  assert.deepEqual(compile(required), plan);
  assert.deepEqual(plan.spec, changed(spec, s => s.states.pending.sort()));
  assert.deepEqual(plan.ref, { templateId: spec.templateId, version: 1, engine: 'reader.v1',
    digest: sha256('osuite.custom-target.v1\0' + canonicalJson({ engine: 'reader.v1', spec: plan.spec })) });
  assert.match(plan.ref.digest, /^[a-f0-9]{64}$/);
  function frozen(value) {
    if (typeof value !== 'object') return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(frozen);
  }
  frozen(plan);
  assert.throws(() => plan.spec.row.subject.push('other'), TypeError);
});

test('digest ignores key order and whitespace', () => {
  const shuffled = Object.fromEntries(Object.entries(spec).reverse());
  shuffled.row = Object.fromEntries(Object.entries(spec.row).reverse());
  shuffled.states = { ...spec.states, pending: [...spec.states.pending].reverse() };
  assert.equal(compileTarget('\n' + JSON.stringify(shuffled) + '\t').ref.digest, plan.ref.digest);
});

test('digest changes when any declared field changes', () => {
  const changes = { templateId: 'custom_other', version: 2, tool: 'atlas.send', resourceId: 'west',
    reviewerId: 'review', tenant: 'south', environment: 'test', origin: 'https://other.example.com',
    lookup: { kind: 'direct', path: '/v2/{operationId}' }, visibilityMs: 1, timeoutMs: 1, requestIdHeader: 'request-id' };
  for (const [key, value] of Object.entries(changes)) {
    assert.notEqual(compile({ ...spec, [key]: value }).ref.digest, plan.ref.digest, key);
  }
  for (const key of Object.keys(spec.row)) {
    const path = spec.row[key].length > 1 ? [...spec.row[key]].reverse() : ['other'];
    assert.notEqual(compile({ ...spec, row: { ...spec.row, [key]: path } }).ref.digest, plan.ref.digest, key);
  }
  for (const key of Object.keys(spec.states)) {
    assert.notEqual(compile(changed(spec, s => s.states[key].push('other'))).ref.digest, plan.ref.digest, key);
  }
});

test('rejects duplicate keys and unknown keys', () => {
  for (const [json, pointer] of [
    [text.replace('"version"', '"version": 1, "version"'), '/version'],
    [text.replace('"kind"', '"k\\u0069nd": "direct", "kind"'), '/lookup/kind'],
    ['{"a/b~":[{},{"x":1,"x":2}]}', '/a~1b~0/1/x'],
  ]) assert.throws(() => compileTarget(json), { code: 'DUPLICATE_KEY', pointer });
  assert.doesNotThrow(() => compile({ ...spec, tenant: '}"x":{ "x":,' }));
  for (const key of ['query', 'sign', 'veto', 'extensions', 'inspect', 'facts', 'validate']) {
    rejects(s => { s[key] = 'secret'; }, 'UNKNOWN_KEY', '/' + key);
  }
  rejects(s => { s.lookup.items = []; }, 'UNKNOWN_KEY', '/lookup/items');
  rejects(s => { s.states.default = []; }, 'UNKNOWN_KEY', '/states/default');
  rejects(s => { s.row.extra = []; }, 'UNKNOWN_KEY', '/row/extra');
  rejects(s => { delete s.tenant; }, 'MISSING_KEY', '/tenant');
  rejects(s => { delete s.row.subject; }, 'MISSING_KEY', '/row/subject');
  for (const bad of ['{', text + '{}', '// secret\n' + text, '{"secret":1,}', 'NaN']) {
    assert.throws(() => compileTarget(bad), { code: 'INVALID_JSON', message: 'INVALID_JSON', pointer: '' });
  }
});

test('rejects unsafe or shared row paths', () => {
  for (const path of [[], 'status', Array(9).fill('x'), ['__proto__'], ['a', 'prototype'], ['constructor'],
    ['*'], ['a.b'], ['items[0]'], ['0'], [0], ['']]) {
    rejects(s => { s.row.id = path; }, 'INVALID_PATH', '/row/id');
  }
  rejects(s => { s.row.status = [...s.row.inputDigest]; }, 'SHARED_PATH', '/row/status');
  assert.doesNotThrow(() => compile(changed(spec, s => { s.row.id = Array(8).fill('part'); })));
});

test('rejects overlapping, repeated or empty committed states', () => {
  rejects(s => { s.states.committed = []; }, 'INVALID_STATES', '/states/committed');
  rejects(s => s.states.committed.push('posted'), 'DUPLICATE_STATE', '/states/committed/1');
  rejects(s => s.states.conflict.push('processing'), 'DUPLICATE_STATE', '/states/conflict/1');
  rejects(s => s.states.pending.push(''), 'INVALID_STATES', '/states/pending/2');
  for (const key in spec.states) rejects(s => { delete s.states[key]; }, 'MISSING_KEY', '/states/' + key);
  const noNegative = compile(changed(spec, s => { s.states.absent = []; s.states.pending.push('POSTED'); }));
  checkOpen(absent, 'unconfirmed', noNegative);
  checkOpen(withRow(committed, { status: 'POSTED' }), 'pending', noNegative);
});

test('rejects cursor lookup and reconcile recheck in this phase', () => {
  rejects(s => { s.lookup = { kind: 'cursor', items: ['data'], path: '/list' }; }, 'UNSUPPORTED_CAPABILITY', '/lookup/kind');
  rejects(s => { s.recheck = 'onReconcile'; }, 'UNSUPPORTED_CAPABILITY', '/recheck');
});

test('requires an absolute fixed route ending in a single operation segment', () => {
  for (const path of ['/', '/{operationId}/', '/by-{operationId}', '/{operationId}/{operationId}',
    '/{other}/{operationId}', '//host/{operationId}', '/./{operationId}', '/../{operationId}',
    '/%7Bother%7D/{operationId}', '/?q=/{operationId}', 'https://other.example/{operationId}']) {
    rejects(s => { s.lookup.path = path; }, 'INVALID_ROUTE', '/lookup/path');
  }
});

test('rejects origins that are not an exact public https origin', () => {
  for (const origin of ['http://a.example', 'https://user@a.example', 'https://@a.example', 'https://a.example/',
    'https://a.example/path', 'https://a.example?', 'https://a.example#fragment', 'https://a.example:0',
    ...['localhost', 'a.localhost', 'localhost.', '127.1', '0x7f000001', '2130706433', '0.0.0.0', '127.0.0.3',
      '10.0.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '[::1]', '[::]', '[fc00::1]',
      '[fd80::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[::ffff:a00:1]'].map(host => 'https://' + host)]) {
    rejects(s => { s.origin = origin; }, 'INVALID_ORIGIN', '/origin');
  }
  for (const origin of ['https://a.example:8443', 'https://8.8.8.8', 'https://[2606:4700:4700::1111]']) {
    assert.doesNotThrow(() => compile({ ...spec, origin }));
  }
});

test('rejects oversized or non-text input', () => {
  for (const value of [spec, Buffer.from(text), null, () => {}, 1]) {
    assert.throws(() => compileTarget(value), { code: 'INVALID_INPUT' });
  }
  assert.doesNotThrow(() => compileTarget(text.padEnd(32768)));
  assert.throws(() => compileTarget(text.padEnd(32769)), { code: 'INPUT_TOO_LARGE' });
  assert.throws(() => compileTarget('币'.repeat(11000)), { code: 'INPUT_TOO_LARGE' });
});

test('checks schema, identifiers, version, environment, headers and millisecond limits', () => {
  for (const [key, invalid] of Object.entries({
    schema: ['osuite.target.v2'], templateId: ['stripe_refund', 'custom_', 'custom_?'], tool: [''],
    tenant: [' '], resourceId: [null], reviewerId: [1], version: [0, -1, 1.5, 2 ** 53, '1'],
    environment: ['prod'], requestIdHeader: ['authorization'], visibilityMs: [0, 86400001, 0.1, null],
    timeoutMs: [0, 5001, '1', 1.1],
  })) for (const value of invalid) rejects(s => { s[key] = value; }, 'INVALID_FIELD', '/' + key);
  assert.doesNotThrow(() => compile({ ...spec, version: Number.MAX_SAFE_INTEGER, visibilityMs: 86400000 }));
});

test('previews a committed candidate from a matching terminal row', () => {
  const expected = { kind: 'candidate', proposed: 'committed', id: 'pay_17' };
  assert.deepEqual(previewTarget(plan, committed), expected);
  assert.deepEqual(previewTarget(plan, { ...committed, scanStartMs: 1600, observedMs: 1700 }), expected);
  const custom = compile(changed(spec, s => { s.row.id = ['payment', 'id']; s.states.committed = ['POSTED']; }));
  assert.deepEqual(previewTarget(custom, withRow(committed, { payment: { id: 'pay_18' }, status: 'POSTED' })),
    { ...expected, id: 'pay_18' });
});

test('previews an absent candidate only from a matching terminal row after both deadlines', () => {
  const expected = { kind: 'candidate', proposed: 'absent', id: 'pay_17' };
  assert.deepEqual(previewTarget(plan, absent), expected);
  for (const [reportedEndMs, studioDeadlineMs, later] of [[1500, 32000, 32000], [1500, 31000, 31500],
    [null, 30000, 31000], [900, 30000, 31000]]) {
    const sample = { ...absent, reportedEndMs, studioDeadlineMs, observedMs: later + 100 };
    for (const scanStartMs of [later - 1, later]) checkOpen({ ...sample, scanStartMs }, 'waiting_visibility');
    assert.deepEqual(previewTarget(plan, { ...sample, scanStartMs: later + 1 }), expected);
  }
  for (const times of [{ observedMs: 32999 }, { scanStartMs: null }, { dispatchMs: -1 },
    { studioDeadlineMs: 1.1 }, { reportedEndMs: 2 ** 53 }]) checkOpen({ ...absent, ...times });
});

test('keeps pending and unknown statuses open', () => {
  for (const [status, state] of [['processing', 'pending'], ['received', 'pending'], ['disputed', 'conflict'],
    ['POSTED', 'unconfirmed'], ['new_code', 'unconfirmed'], [null, 'unconfirmed']]) {
    checkOpen(withRow(committed, { status }), state);
  }
});

test('treats subject, amount, currency, tenant or digest mismatch as conflict', () => {
  for (const sample of [committed, absent]) {
    const { meta } = sample.http.body;
    for (const row of [{ beneficiary_id: 'other' }, { amount_minor: 100 }, { amount_minor: '1250' },
      { currency: 'CAD' }, { account: 'west' }, { mode: 'test' }, { external_id: 'op_18' },
      { meta: { ...meta, action_id: 'act_other' } }, { meta: { ...meta, input_digest: meta.input_digest.slice(0, 24) } }]) {
      checkOpen(withRow(sample, row), 'conflict');
    }
    checkOpen(sample, 'conflict', compile({ ...spec, tool: 'atlas.refund' }));
    checkOpen(changed(sample, s => { delete s.http.body.meta.input_digest; }), 'conflict');
    checkOpen(changed(sample, s => { delete s.http.body.payment_id; }));
    checkOpen(changed(sample, s => { s.args.extra = 1; }), 'conflict');
    for (const amount of [0, -1, 2 ** 53, 1.1, '1250']) {
      checkOpen(changed(sample, s => { s.args.amount = s.http.body.amount_minor = amount; }), 'conflict');
    }
  }
});

test('compares the full executor digest for the actual tool and exact inputs', () => {
  const tool = 'wire.send';
  const target = compile({ ...spec, tool });
  const args = { currency: 'CAD', subject: 'payee_9', amount: 2345 };
  const { record } = makeInvocation({
    config: { baseUrl: 'https://studio.example', orgId: 'org-a', agentId: 'agent-a', runtimeId: 'sdk' },
    namespace: 'preview', operationId: committed.operationId, params: { name: tool, arguments: args },
    bindings: { [tool]: { revision: '1', describe: () => ({ action_type: 'api', declared_goal: 'Pay beneficiary' }) } },
  });
  const sample = withRow({ ...committed, args, actionId: record.actionId }, {
    meta: { action_id: record.actionId, input_digest: record.inputDigest },
    beneficiary_id: args.subject, amount_minor: args.amount, currency: args.currency,
  });
  assert.equal(previewTarget(target, sample).proposed, 'committed');
  checkOpen(changed(sample, s => { s.args.amount = s.http.body.amount_minor = 2000; }), 'conflict', target);
});

test('blocks invalid arguments even when the row and input digest agree', () => {
  for (const [field, value] of [['amount', 2 ** 53], ['amount', 0], ['amount', 1.5], ['amount', '1250'],
    ['subject', ''], ['currency', 'usd'], ['currency', 'US'], ['extra', true]]) {
    const sample = structuredClone(absent);
    sample.args[field] = value;
    if (field !== 'extra') sample.http.body[spec.row[field][0]] = value;
    sample.http.body.meta.input_digest = sha256(canonicalJson({ tool_name: spec.tool, tool_input: sample.args }));
    checkOpen(sample, 'conflict');
  }
});

test('never proposes absent from 404, empty, timeout or array responses', () => {
  for (const sample of [committed, absent]) {
    for (const status of [404, 204, 206, 302, 429, 500]) checkOpen(changed(sample, s => { s.http.status = status; }));
    for (const body of [null, '', {}, [], [sample.http.body], [sample.http.body, sample.http.body]]) {
      checkOpen(changed(sample, s => { s.http.body = body; }));
    }
    checkOpen({ ...sample, observedMs: sample.scanStartMs + spec.timeoutMs + 1 }, 'verify_timeout');
    checkOpen(changed(sample, s => { s.http.timeout = true; }));
  }
});

test('blocks continuation, truncation, partial errors and missing or repeated request IDs', () => {
  for (const row of [{ has_more: false }, { next: null }, { cursor: 'p2' }, { nextPageToken: 'p2' },
    { pageInfo: { hasNextPage: true } }, { nextLink: 'next' }, { continuation_token: 'token' },
    { truncated: true }, { complete: false }, { errors: ['partial'] },
    { items: [absent.http.body], complete: true }, { meta: { ...absent.http.body.meta, more: true } }]) {
    checkOpen(withRow(absent, row));
  }
  for (const extra of [{ Link: '<next>; rel="next"' }, { 'X-Next-Cursor': 'p2' }, { 'X-Request-Id': 'second' },
    { 'x-request-id': 'a,b' }, { 'X-Has-More': 'true' }]) {
    checkOpen(changed(absent, s => Object.assign(s.http.headers, extra)));
  }
  const alt = compile({ ...spec, requestIdHeader: 'request-id' });
  checkOpen(absent, 'unconfirmed', alt);
  const sample = changed(absent, s => { s.http.headers = { 'Request-ID': 'req_2' }; });
  assert.equal(previewTarget(alt, sample).proposed, 'absent');
});

test('does not read the clock, network, files or environment', () => {
  const source = readFileSync(new URL('../custom-target.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:Date|performance|fetch|process|console|setTimeout|XMLHttpRequest|WebSocket)\b|node:(?:fs|net|http)|import\s*\(/);
  const env = process.env;
  const clock = Date.now;
  const fetch = globalThis.fetch;
  const calls = [];
  const trap = name => () => { calls.push(name); throw new Error(name); };
  try {
    Date.now = trap('clock');
    globalThis.fetch = trap('network');
    process.env = new Proxy(env, { get: trap('environment') });
    const target = compileTarget(text);
    assert.deepEqual(previewTarget(target, absent), { kind: 'candidate', proposed: 'absent', id: 'pay_17' });
  } finally {
    process.env = env;
    Date.now = clock;
    globalThis.fetch = fetch;
  }
  assert.deepEqual(calls, []);
});

test('rejects sample accessors and proxies without executing them or mutating the sample', () => {
  let calls = 0;
  const sample = structuredClone(absent);
  const proxy = new Proxy(sample, { get() { calls++; } });
  checkOpen(proxy);
  Object.defineProperty(sample.http.body, 'status', { get() { calls++; return 'posted'; } });
  checkOpen(sample);
  assert.equal(calls, 0);
  const original = structuredClone(absent);
  previewTarget(plan, original);
  assert.deepEqual(original, absent);
  assert.equal(Object.isFrozen(original.http.body), false);
});

test('keeps modified plans open without invoking plan getters', () => {
  let calls = 0;
  checkOpen(committed, 'unconfirmed', { get spec() { calls++; return spec; }, ref: plan.ref });
  assert.equal(calls, 0);
  checkOpen(committed, 'unconfirmed', changed(plan, p => { p.ref.engine = 'reader.v2'; }));
  checkOpen(absent, 'unconfirmed', changed(plan, p => { p.spec.visibilityMs = 1; }));
  assert.equal(previewTarget(structuredClone(plan), committed).proposed, 'committed');
});

test('preview output carries no receipt, signature or verified field', () => {
  for (const sample of [committed, absent, withRow(absent, { status: 'processing' }), withRow(absent, { account: 'other' })]) {
    const result = previewTarget(plan, withRow(sample, { receipt: 'secret', signature: 'secret', verified: true }));
    assert.deepEqual(Object.keys(result).sort(), result.kind === 'candidate' ? ['id', 'kind', 'proposed'] : ['kind', 'reason', 'state']);
    assert.doesNotMatch(JSON.stringify(result), /receipt|signature|verified|secret/);
  }
});
