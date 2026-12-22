import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileTarget, createTargetReader, testTarget, verifyTargetReceipt } from 'osuite/governed-tools';
import { runConformance } from '../custom-target-conformance.mjs';
import { sample, spec } from './custom-target-conformance.fixture.mjs';

const input = (changes = {}, evidence = {}) => ({
  target: JSON.stringify({ ...spec, timeoutMs: 150, ...changes }), sample: { ...sample, ...evidence },
});
const states = changes => ({ states: { ...spec.states, ...changes } });
const scenario = (report, id) => report.scenarios.find(s => s.id === id);
const unsigned = { kind: 'open', state: 'unconfirmed', reason: 'lookup_failed' };
const falseSuccess = { kind: 'signed', outcome: 'committed' };

const faults = {
  lost_reply_applied: [1, unsigned],
  lost_reply_not_applied: [2, falseSuccess],
  in_progress: [3, falseSuccess],
  final_failure: [1, { kind: 'signed', outcome: 'absent' }],
  duplicate: [2, falseSuccess],
  fact_mismatch: [14, { kind: 'signed', outcome: 'absent' }],
  throttling: [5, falseSuccess],
  paging: [2, falseSuccess],
  reversed: [1, falseSuccess],
  credential_echo: [1, 'leak'],
  redirect: [1, 'follow'],
  changed_version: [0, 'ignore pin'],
  tampered_receipt: [1, 'alter conclusion'],
  restart_reread: [2, unsigned],
};

test('a correct declaration passes every scenario', async () => {
  const data = input();
  const before = structuredClone(data);
  const start = performance.now();
  const report = await testTarget(data);
  assert.ok(performance.now() - start < 6 * 150 + 10000);
  assert.deepEqual(data, before);
  assert.equal(report.schema, 'osuite.custom_target_conformance.v1');
  assert.deepEqual(report.ref, compileTarget(data.target).ref);
  assert.equal(report.engine, report.ref.engine);
  assert.deepEqual(report.sample, { passed: true, issues: [], warnings: [] });
  assert.equal(report.passed, true);
  assert.deepEqual(report.scenarios.map(s => s.id), Object.keys(faults));
  for (const s of report.scenarios) {
    assert.ok(s.passed && s.checks.length && s.checks.every(c => c.passed && c.expected === c.observed), s.id);
    assert.equal(s.requests > 0, s.id !== 'changed_version');
    assert.equal(s.writes, Number(['restart_reread', 'lost_reply_applied', 'lost_reply_not_applied'].includes(s.id)));
  }
  assert.deepEqual(report.scenarios.map(s => s.signed), [1, 1, 3, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 2]);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  assert.throws(() => { report.scenarios[0].checks[0].observed = 'other'; }, TypeError);
  assert.throws(() => { report.sample.warnings.push('other'); }, TypeError);
});

test('a processing state declared as committed fails the report', async () => {
  const report = await testTarget(input(states({ committed: ['posted', 'processing'], pending: ['received'] })));
  assert.equal(report.passed, false);
  assert.equal(report.sample.passed, false);
  assert.equal(scenario(report, 'in_progress').passed, false);
  assert.equal(scenario(report, 'restart_reread').passed, true);
});

test('an amount path that points at another field fails the report', async () => {
  const report = await testTarget(input({ row: { ...spec.row, amount: ['fee_minor'] } }));
  assert.equal(report.passed, false);
  assert.deepEqual(report.sample.issues, ['/row/amount']);
  assert.equal(scenario(report, 'lost_reply_applied').signed, 0);
  assert.equal(report.scenarios.length, 14);
});

test('a reversed state declared as committed fails the report', async () => {
  const report = await testTarget(input(states({ committed: ['posted', 'disputed'], conflict: [] })));
  assert.equal(report.passed, false);
  assert.equal(report.sample.passed, false);
  assert.equal(scenario(report, 'reversed').passed, false);
});

test('a declared state without a documented meaning fails the report', async () => {
  const report = await testTarget(input(states({ pending: ['processing', 'received', 'unexplained'] })));
  assert.equal(report.passed, false);
  assert.deepEqual(report.sample.issues, ['/states/pending/2']);
  assert.ok(report.scenarios.every(s => s.passed));
  assert.ok(!JSON.stringify(report).includes('unexplained'));
});

test('every original path is checked before constructing synthetic actions', async () => {
  const report = await testTarget(input({}, { body: {} }));
  assert.deepEqual(report.sample.issues.toSorted(), Object.keys(sample.facts).map(k => '/row/' + k).sort());
  assert.ok(!report.passed && report.scenarios.length === 14);
});

test('all documented statuses are checked even when absent from the declaration', async () => {
  const statuses = { ...sample.statuses, another: 'final_success', waiting: 'in_progress', voided: 'reversed' };
  const report = await testTarget(input({}, { statuses }));
  assert.deepEqual(report.sample.issues, ['statuses[5]']);
  assert.equal(scenario(report, 'in_progress').passed, false);
  assert.equal(scenario(report, 'reversed').requests, 2);
  const omitted = await testTarget(input(states({ absent: [], pending: [], conflict: [] })));
  assert.equal(omitted.sample.passed, true);
  assert.equal(omitted.passed, true);
});

test('an undeclared final failure is a warning and stays open', async () => {
  const data = input(states({ absent: [] }));
  const report = await testTarget(data);
  assert.equal(report.passed, true);
  assert.deepEqual(report.sample.warnings, ['undeclared_final_failure[3]']);
  assert.ok(!JSON.stringify(report).includes('declined_final'));
  const failure = scenario(report, 'final_failure');
  assert.equal(failure.requests, 2);
  assert.equal(failure.signed, 0);
  assert.equal(failure.checks.filter(c => c.observed === 'unknown_status').length, 2);

  const broken = await runConformance(data, (options, id) => {
    const reader = createTargetReader(options);
    if (id !== 'final_failure') return reader;
    return { async read(request) {
      const result = await reader.read(request);
      return options.now() > request.action.studioDeadlineMs ? { kind: 'signed', outcome: 'absent' } : result;
    } };
  });
  assert.equal(broken.passed, false);
  const wrong = scenario(broken, 'final_failure');
  assert.equal(wrong.passed, false);
  assert.equal(wrong.requests, 2);
  assert.ok(wrong.checks.some(c => c.expected === 'unknown_status' && c.observed === 'absent' && !c.passed));
});

test('declared and undeclared final failures can coexist', async () => {
  const statuses = { ...sample.statuses, manual_review: 'final_failure' };
  const report = await testTarget(input({}, { statuses }));
  assert.equal(report.passed, true);
  assert.deepEqual(report.sample.warnings, ['undeclared_final_failure[5]']);
  const failure = scenario(report, 'final_failure');
  assert.equal(failure.requests, 5);
  assert.equal(failure.signed, 1);
  assert.deepEqual(failure.checks.filter(c => typeof c.observed === 'string').map(c => c.observed),
    ['scan_started_too_early', 'scan_started_too_early', 'absent', 'unknown_status', 'unknown_status']);
});

test('a final failure in any group other than absent is a sample issue', async () => {
  for (const group of ['committed', 'pending', 'conflict']) {
    const report = await testTarget(input(states({ absent: [], [group]: [...spec.states[group], 'declined_final'] })));
    assert.deepEqual(report.sample, { passed: false, issues: ['statuses[3]'], warnings: [] });
    assert.equal(report.passed, false);
  }
});

test('every scenario fails for at least one broken reader or declaration', async t => {
  const redirects = [];
  const writeHead = http.ServerResponse.prototype.writeHead;
  t.mock.method(http.ServerResponse.prototype, 'writeHead', function (code, headers, ...args) {
    if (code === 307) redirects.push(headers.location);
    return writeHead.call(this, code, headers, ...args);
  });
  for (const [id, [at, fault]] of Object.entries(faults)) {
    let reads = 0, hit = false;
    const report = await runConformance(input(), (options, current) => {
      if (current !== id) return createTargetReader(options);
      if (fault === 'ignore pin') {
        hit = true;
        return createTargetReader({ ...options, pins: { ...options.pins, digest: options.plan.ref.digest } });
      }
      let token;
      const reader = createTargetReader({ ...options, credential: () => (token = options.credential()) });
      return { async read(request) {
        const result = await reader.read(request);
        if (++reads !== at) return result;
        hit = true;
        if (fault === 'leak') return { ...result, error: token };
        if (fault === 'alter conclusion') return { ...result, outcome: 'absent' };
        if (fault === 'follow') {
          const location = redirects.at(-1);
          assert.equal(new URL(location).hostname, '127.0.0.1');
          await new Promise((resolve, reject) => {
            http.get(location, { agent: false }, res => { res.resume(); res.on('end', resolve); }).on('error', reject);
          });
          return result;
        }
        return fault;
      } };
    });
    assert.ok(hit, id);
    assert.equal(report.passed, false, id);
    assert.deepEqual(report.scenarios.filter(s => !s.passed).map(s => s.id), [id]);
    const broken = scenario(report, id);
    assert.ok(broken.requests || id === 'changed_version');
    assert.ok(!broken.checks.some(c => c.name === 'completed'), id);
  }
});

test('a verifier that trusts a re-signed conclusion fails the tampering scenario', async () => {
  const report = await runConformance(input(), createTargetReader,
    options => options.receipt.claims.complete === false || verifyTargetReceipt(options));
  const tampered = scenario(report, 'tampered_receipt');
  assert.deepEqual(tampered.checks.filter(c => !c.passed).map(c => c.name), ['complete']);
});

test('a scenario that never reaches its branch is not a pass', async () => {
  const fake = { read: async () => ({ kind: 'open', state: 'unconfirmed', reason: 'incomplete_lookup' }) };
  const report = await runConformance(input(), (opts, id) => id === 'duplicate' ? fake : createTargetReader(opts));
  const duplicate = scenario(report, 'duplicate');
  assert.equal(duplicate.requests, 0);
  assert.equal(duplicate.passed, false);
  assert.equal(report.passed, false);
});

test('a target without a final failure is never judged absent', async () => {
  const { declined_final, ...statuses } = sample.statuses;
  const report = await testTarget(input(states({ absent: [] }), { statuses }));
  assert.ok(report.passed);
  const failure = scenario(report, 'final_failure');
  assert.ok(failure.requests >= 2);
  assert.equal(failure.signed, 0);
  assert.ok(!failure.checks.some(c => c.observed === 'absent'));
  const wrong = await testTarget(input({}, { statuses: { ...statuses, declined_final: 'in_progress' } }));
  assert.equal(wrong.sample.passed, false);
  assert.equal(scenario(wrong, 'final_failure').passed, false);
});

test('the report contains no credential key host or sample value', async () => {
  const secrets = [...Object.values(sample.facts), 'ledger.example.com', '127.0.0.1', 'Bearer', 'PRIVATE KEY'];
  const report = await runConformance(input(), (opts, id) => {
    if (id !== 'credential_echo') return createTargetReader(opts);
    secrets.push(opts.transport.origin, opts.signer.export({ type: 'pkcs8', format: 'der' }).toString('base64'), opts.resource.key_id);
    return createTargetReader({ ...opts, credential() {
      const token = opts.credential();
      secrets.push(token);
      return token;
    } });
  });
  assert.ok(report.passed);
  const text = JSON.stringify(report);
  for (const secret of secrets) {
    assert.ok(!text.includes(JSON.stringify(secret)));
    if (typeof secret === 'string' && secret.length > 12) assert.ok(!text.includes(secret));
  }
  assert.doesNotMatch(text, /ledger\.example|127\.0\.0\.1|Bearer|PRIVATE KEY/);
});

test('repeated sample values are reported as pointers only', async () => {
  const body = { ...sample.body, 'alias~/id': { copy: sample.facts.id }, fee_minor: sample.facts.amount };
  const report = await testTarget(input({}, { body }));
  assert.ok(report.passed);
  assert.deepEqual(report.sample.warnings.toSorted(), ['/alias~0~1id/copy', '/fee_minor']);
});

test('no request leaves the loopback interface', async t => {
  const connect = net.Socket.prototype.connect;
  const dnsCalls = t.mock.method(dns, 'lookup', () => { throw Error('DNS'); });
  const hosts = [];
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
    hosts.push(opts.host);
    if (opts.host !== '127.0.0.1') throw Error('external');
    return connect.apply(this, args);
  });
  const report = await testTarget(input());
  assert.ok(report.passed);
  assert.equal(hosts.length, report.scenarios.reduce((n, s) => n + s.requests, 0));
  assert.equal(dnsCalls.mock.callCount(), 0);
});

test('servers and timers are released after a failure', async t => {
  const servers = [], sockets = [];
  const create = http.createServer;
  t.mock.method(http, 'createServer', (...args) => {
    const server = create(...args);
    servers.push(server);
    server.on('connection', socket => sockets.push(socket));
    return server;
  });
  const timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
  const before = timers();
  const report = await runConformance(input(), (options, id) => {
    if (id === 'credential_echo') throw Error(options.credential());
    return createTargetReader(options);
  });
  await setImmediate();
  assert.equal(report.passed, false);
  assert.equal(servers.length, 2);
  assert.ok(servers.every(s => !s.listening));
  assert.ok(sockets.length && sockets.every(s => s.destroyed));
  assert.ok(timers() <= before);
});

test('the first listener closes if opening the second one throws', async t => {
  const listen = net.Server.prototype.listen;
  let first;
  t.mock.method(net.Server.prototype, 'listen', function (...args) {
    if (first) throw Error('listener failure');
    first = this;
    return listen.apply(this, args);
  });
  await assert.rejects(testTarget(input()), /listener failure/);
  assert.equal(first.listening, false);
});

test('invalid samples are refused with a stable code and no input value', async () => {
  const invalid = code => error => error.code === code && !error.message.includes('SECRET');
  for (const patch of [{ body: [] }, { facts: null }, { facts: { ...sample.facts, amount: 'SECRET' } },
    { facts: { ...sample.facts, amount: 2 ** 53 } }, { statuses: {} }, { statuses: { posted: 'SECRET' } },
    { body: { get secret() { throw Error('SECRET'); } } }]) {
    await assert.rejects(testTarget(input({}, patch)), invalid('INVALID_SAMPLE'));
  }
  await assert.rejects(testTarget({ ...input(), target: 'SECRET' }), invalid('INVALID_JSON'));
});

test('the report never claims verification', async () => {
  const body = { ...sample.body, verified: sample.facts.id };
  const report = await testTarget(input({ templateId: 'custom_verified' }, { body }));
  assert.equal(report.qualification, 'self_test');
  assert.doesNotMatch(JSON.stringify(report), /verified/i);
});

test('importing the package starts no listeners or timers', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import net from 'node:net';
    const refuse = () => { throw Error('unexpected side effect'); };
    net.Server.prototype.listen = globalThis.setInterval = globalThis.setTimeout = refuse;
    await import('osuite/governed-tools');
  `], { cwd: new URL('../../', import.meta.url), timeout: 5000 });
});
