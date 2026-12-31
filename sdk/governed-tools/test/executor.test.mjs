import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStateStore } from '../../runtime/state.mjs';
import { OperationJournal } from '../journal.mjs';
import { studioFixture, bindings, params } from './studio.fixture.mjs';
import { principalFixture } from './principal-delegation.fixture.mjs';

async function setup(t, overrides = {}) {
  const moduleUrl = new URL('../executor.mjs', import.meta.url);
  assert.ok(fs.existsSync(moduleUrl), 'governed native tool executor must be implemented');
  const { createGovernedTools } = await import(moduleUrl);
  const fixture = await studioFixture();
  const options = { config: fixture.config, namespace: 'billing', journalPath: fixture.journalPath, bindings, ...overrides };
  const instances = [];
  let first = true;
  const open = () => { const tools = createGovernedTools({ ...options, initializeJournal: first }); first = false; instances.push(tools); return tools; };
  t.after(async () => { for (const tools of instances) tools.close(); await fixture.close(); });
  return { ...fixture, options, open, tools: open() };
}

test('native name, arguments and returned result survive an admitted HTTP side effect', async t => {
  const f = await setup(t), original = params();
  const result = await f.tools.run('append-1', original, f.write);
  assert.deepEqual(result, { received: original, write: 1 });
  assert.equal(f.counts.writes, 1); assert.equal(f.counts.creates, 1);
  assert.equal(f.counts.invalidSignatures, 0);
  const status = await f.tools.status('append-1');
  assert.equal(status.state, 'completed'); assert.equal(status.reportState, 'confirmed');
  assert.equal(status.coverage, 'wrapped-call-only'); assert.equal(status.admissionPath, 'studio-current-action');
  assert.equal(status.resultRetained, false);
});

test('the resource callback receives the Studio action ID after a matching read-back', async t => {
  const f = await setup(t);
  const result = await f.tools.run('job-1', params(), ({ arguments: args }, studio) => {
    assert.equal(f.counts.reads, 1);
    assert.equal(Object.isFrozen(studio), true);
    assert.ok(f.actions.has(studio.action_id));
    return f.write({ ...args, decision_id: studio.action_id });
  }, { requireActionReadback: true });
  const [actionId] = f.actions.keys();
  assert.deepEqual(result.received, { ...params().arguments, decision_id: actionId });
  assert.equal(f.counts.writes, 1);
});

test('a held call confirms the same Studio record after redeeming approval', async t => {
  const f = await setup(t);
  const options = { requireActionReadback: true };
  f.control.decision = 'hold';
  let actionId;
  await assert.rejects(f.tools.run('held', params(), f.write, options), error => {
    actionId = error.status.actionId;
    return error.code === 'AWAITING_APPROVAL';
  });
  assert.equal(f.counts.writes, 0);
  f.approve();
  await f.tools.run('held', params(), (native, studio) => {
    assert.equal(f.counts.reads, 2);
    assert.equal(studio.action_id, actionId);
    return f.write(native);
  }, options);
  assert.equal(f.counts.creates, 1);
  assert.equal(f.counts.writes, 1);
});

test('only an exact, bounded Guard replay conflict explains a changed request before registration', async t => {
  const f = await setup(t);
  const cause = 'NATIVE_GUARD_REPLAY_CONFLICT';
  const body = JSON.stringify({ code: cause, error: 'private' }).padEnd(4096);
  for (const reply of ['', '{', body + ' ', '{"code":"OTHER"}', '{"code":"NATIVE_AMOUNT_INVALID"}']) {
    f.control.sendGuard = res => res.writeHead(409).end(reply);
    await assert.rejects(f.tools.run('payment', params(), f.write), { code: 'CURRENT_AUTHORITY_UNAVAILABLE' });
  }
  f.control.sendGuard = res => res.writeHead(409).end(body);
  await assert.rejects(f.tools.run('payment', params(), f.write), error => {
    assert.equal(error.code, 'CONFLICT');
    assert.equal(error.details.phase, 'guard');
    assert.equal(error.details.cause, cause);
    assert.equal(error.details.field, 'recordedRequest');
    assert.equal(error.recovery.preserveOperationId, true);
    assert.match(error.message, /Nothing was sent.*Studio.*different.*original.*business system/i);
    assert.doesNotMatch(error.message, /connection|private|bypass/i);
    return true;
  });
  assert.equal((await f.tools.status('payment')).state, 'prepared');
  assert.equal(f.counts.actionPosts, 0);
  assert.equal(f.counts.writes, 0);
});

const conflict = { code: 'EFFECT_UNRESOLVED', decision: 'block', previous_action_id: 'act_earlier' };

test('a blocked redemption preserves the original approval across restart and runs once after reconciliation', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('payment', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  const [action] = f.actions.values();
  f.control.conflict = conflict;
  await assert.rejects(f.tools.run('payment', params(), f.write), error => {
    assert.equal(error.code, conflict.code);
    assert.equal(error.details.previous_action_id, conflict.previous_action_id);
    assert.equal(error.status.state, 'held');
    assert.equal(error.retryAutomatically, false);
    return true;
  });
  f.tools.close();
  const tools = f.open();
  const held = await tools.status('payment');
  assert.equal(held.state, 'held');
  assert.equal(held.actionId, action.action_id);
  assert.equal(held.errorCode, conflict.code);
  assert.equal(held.recovery.nextStep, 'review_same_operation');
  assert.equal(action.approval_redeemed_at, null);
  assert.equal(f.counts.actionPosts, 2);
  assert.equal(f.counts.writes, 0);
  f.control.conflict = null;
  await tools.run('payment', params(), f.write);
  assert.ok(action.approval_redeemed_at);
  assert.equal((await tools.status('payment')).errorCode, undefined);
  await assert.rejects(tools.run('payment', params(), f.write), { code: 'ALREADY_COMPLETED' });
  assert.equal(f.counts.reviews, 1);
  assert.equal(f.counts.creates, 1);
  assert.equal(f.counts.writes, 1);
});

test('a confirmed earlier payment stops redemption without consuming approval', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('payment', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  f.control.conflict = { ...conflict, code: 'ALREADY_COMMITTED' };
  await assert.rejects(f.tools.run('payment', params(), f.write), { code: 'ALREADY_COMMITTED' });
  const held = await f.tools.status('payment');
  assert.equal(held.state, 'held');
  assert.equal(held.recovery.nextStep, 'stop');
  assert.equal(f.counts.writes, 0);
});

test('only an exact conflict immediately restores a hold, otherwise a new call must verify the unused approval', async t => {
  const f = await setup(t);
  f.control.conflict = conflict;
  await assert.rejects(f.tools.run('first', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal((await f.tools.status('first')).state, 'uncertain_request');
  f.control.decision = 'hold';
  for (const fields of [{ code: 'OTHER' }, { decision: undefined }, { decision: 'allow' },
    { action_id: 'act_other' }, { action_id: undefined }, { previous_action_id: undefined },
    { previous_action_id: 123 }, { previous_action_id: '../bad' }, { padding: 'x'.repeat(4096) }, 'self']) {
    f.control.conflict = null;
    const id = 'payment-' + f.counts.actionPosts;
    const run = () => f.tools.run(id, params(), f.write);
    await assert.rejects(run(), { code: 'AWAITING_APPROVAL' });
    f.approve();
    f.control.conflict = { ...conflict, ...(fields === 'self' ? { previous_action_id: (await f.tools.status(id)).actionId } : fields) };
    await assert.rejects(run(), { code: 'OUTCOME_UNKNOWN' });
    assert.equal((await f.tools.status(id)).state, 'uncertain_redemption');
    f.control.conflict = null;
    const writes = f.counts.writes;
    await run();
    await assert.rejects(run(), { code: 'ALREADY_COMPLETED' });
    assert.equal(f.counts.writes, writes + 1);
  }
});

test('an unconfirmed action registration keeps the resource callback blocked', async t => {
  const f = await setup(t);
  f.control.sendReceipt = res => res.writeHead(201).end('{}');
  await assert.rejects(f.tools.run('job-1', params(), f.write, { requireActionReadback: true }), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN');
    assert.equal(error.details.phase, 'action_registration');
    assert.match(error.message, /registration or approval redemption.*callback was blocked/);
    return true;
  });
  assert.equal(f.counts.reads, 0);
  assert.equal(f.counts.writes, 0);
});

for (const [label, stored] of [
  ['unavailable', null],
  ['missing ID', body => { delete body.action.action_id; }],
  ['different ID', body => { body.action.action_id = 'act_other'; }],
  ['different fingerprint', body => { body.action.action_envelope.cava.fingerprint = 'other'; }],
  ['ended', body => { body.action.status = 'cancelled'; }],
]) {
  test(`read-back ${label} blocks dispatch and keeps the original operation fenced`, async t => {
    const f = await setup(t);
    f.control.sendActionRead = (res, body) => {
      if (!stored) return res.writeHead(404).end('{}');
      stored(body);
      return res.writeHead(200).end(JSON.stringify(body));
    };
    const options = { requireActionReadback: true };
    await assert.rejects(f.tools.run('job-1', params(), f.write, options), error => {
      assert.equal(error.code, 'OUTCOME_UNKNOWN');
      assert.equal(error.details.phase, 'action_readback');
      assert.equal(error.status.state, 'uncertain_request');
      assert.equal(error.retryAutomatically, false);
      assert.match(error.message, /matching active action record.*callback was blocked/);
      assert.match(error.recovery.message, /tools\.status\(operationId\).*Never resend/);
      return true;
    });
    assert.equal(f.counts.reads, 1);
    f.control.sendActionRead = null;
    assert.equal((await f.tools.status('job-1')).remote.available, true);
    await assert.rejects(f.tools.run('job-1', params(), f.write, options), { code: 'OUTCOME_UNKNOWN' });
    assert.equal(f.counts.actionPosts, 1);
    assert.equal(f.counts.writes, 0);
    assert.equal(f.counts.reports, 0);
  });
}

test('an invalid read-back option fails before Studio is contacted', async t => {
  const f = await setup(t);
  await assert.rejects(f.tools.run('job-1', params(), f.write, { requireActionReadback: 'true' }), { code: 'INVALID_OPTIONS' });
  assert.equal(f.counts.guard, 0);
  assert.equal(f.counts.actionPosts, 0);
});

test('a completed operation never executes twice and never fabricates a cached native result', async t => {
  const f = await setup(t);
  await f.tools.run('append-1', params(), f.write);
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'ALREADY_COMPLETED' });
  assert.equal(f.counts.writes, 1); assert.equal(f.counts.actionPosts, 1);
});

test('reports an unknown currency and never runs the call', async t => {
  const name = params().name;
  const f = await setup(t, { bindings: { [name]: { ...bindings[name], amount: { currency: 'XXX', unit: 'minor', path: ['amount'] } } } });
  await assert.rejects(f.tools.run('unsupported', params(), f.write), error => {
    assert.equal(error.code, 'NATIVE_AMOUNT_UNSUPPORTED');
    assert.match(error.details.configurationHint, /USD.*minor.*path/);
    return true;
  });
  assert.equal(f.counts.guard, 1);
  assert.equal(f.counts.actionPosts, 0);
  assert.equal(f.counts.writes, 0);
});

test('a delegated tool requires Studio to confirm the chain before registration', async t => {
  const fixture = principalFixture();
  const chain = fixture.makeChain();
  const name = params().name;
  const f = await setup(t, { bindings: { [name]: { ...bindings[name], principalDelegation: {
    resourceId: 'ledger', objectPath: ['target'], authorize: () => chain,
  } } } });
  await assert.rejects(f.tools.run('requires-delegation-aware-studio', params(), f.write), { code: 'PRINCIPAL_DELEGATION_MISSING' });
  assert.equal(f.counts.guard, 1);
  assert.equal(f.counts.actionPosts, 0);
  assert.equal(f.counts.writes, 0);
});

test('propagates a signed-amount refusal from Studio using a safe local configuration hint', async t => {
  const f = await setup(t);
  f.control.guardError = { code: 'NATIVE_AMOUNT_UNSIGNED', configuration_hint: 'arbitrary response text' };
  await assert.rejects(f.tools.run('unsigned-amount', params(), f.write), error => {
    assert.equal(error.code, 'NATIVE_AMOUNT_UNSIGNED');
    assert.match(error.details.configurationHint, /signatureMode/);
    assert.doesNotMatch(error.message, /arbitrary response text/);
    return true;
  });
  assert.equal(f.counts.actionPosts, 0);
  assert.equal(f.counts.writes, 0);
});

test('same arguments with different operation IDs are separate intended work', async t => {
  const f = await setup(t);
  await f.tools.run('append-1', params(), f.write);
  await f.tools.run('append-2', params(), f.write);
  assert.equal(f.counts.writes, 2); assert.equal(f.counts.creates, 2);
  assert.equal(new Set([...f.actions.values()].map(a => a.action_envelope.runtime_session_id)).size, 2);
});

test('transient configuration-cache contention rereads authority without repeating any action or native call', async t => {
  const f = await setup(t);
  const store = createStateStore({ ...f.config, stateDir: path.join(f.root, 'posture') });
  const lock = `${store.path('posture')}.lock`;
  fs.mkdirSync(lock, { mode: 0o700 });
  f.control.beforePosture = () => { if (f.control.postureRequests === 2) fs.rmdirSync(lock); };
  assert.equal((await f.tools.run('append-1', params(), f.write)).write, 1);
  assert.equal(f.control.postureRequests, 2);
  assert.equal(f.counts.guard, 1); assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 1);
});

test('a stuck configuration-cache lock fails within a bounded read budget and is never cleared automatically', async t => {
  const f = await setup(t);
  const store = createStateStore({ ...f.config, stateDir: path.join(f.root, 'posture') });
  const lock = `${store.path('posture')}.lock`;
  fs.mkdirSync(lock, { mode: 0o700 });
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'CURRENT_AUTHORITY_UNAVAILABLE' });
  assert.ok(f.control.postureRequests >= 1 && f.control.postureRequests <= 6);
  assert.equal(fs.existsSync(lock), true);
  assert.equal(f.counts.guard, 0); assert.equal(f.counts.actionPosts, 0); assert.equal(f.counts.writes, 0);
});

test('a busy journal before admission reports storage contention without sending or inventing an unknown effect', async t => {
  const f = await setup(t, { journalOptions: { busyTimeoutMs: 20 } });
  const claim = OperationJournal.prototype.claim;
  const mock = t.mock.method(OperationJournal.prototype, 'claim', function (...args) {
    const competing = new DatabaseSync(f.journalPath);
    competing.exec('BEGIN IMMEDIATE');
    try { return Reflect.apply(claim, this, args); }
    finally { competing.exec('ROLLBACK'); competing.close(); }
  });
  await assert.rejects(f.tools.run('append-1', params(), f.write), error => {
    assert.equal(error.code, 'JOURNAL_BUSY');
    assert.equal(error.status.state, 'prepared');
    assert.equal(error.retryAutomatically, false);
    assert.equal(error.recovery.nextStep, 'repair_journal');
    return true;
  });
  assert.equal(f.counts.guard, 1); assert.equal(f.counts.actionPosts, 0); assert.equal(f.counts.writes, 0);
  mock.mock.restore();
  assert.equal((await f.tools.run('append-1', params(), f.write)).write, 1);
  assert.equal(f.counts.guard, 2); assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 1);
});

for (const busyCleanup of [false, true]) test(`admission that ages during the durable dispatch fence never reaches the native callback (busy cleanup: ${busyCleanup})`, async t => {
  const f = await setup(t, { journalOptions: { busyTimeoutMs: 20 } });
  const settle = OperationJournal.prototype.settle, now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => now() + elapsed);
  t.mock.method(OperationJournal.prototype, 'settle', function (...args) {
    if (busyCleanup && args[3] === 'dispatching' && args[4] === 'uncertain') {
      const competing = new DatabaseSync(f.journalPath);
      competing.exec('BEGIN IMMEDIATE');
      try { return Reflect.apply(settle, this, args); }
      finally { competing.exec('ROLLBACK'); competing.close(); }
    }
    const result = Reflect.apply(settle, this, args);
    if (args[4] === 'dispatching' && result === true) elapsed += 6000;
    return result;
  });
  await assert.rejects(f.tools.run('append-1', params(), f.write), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN');
    assert.equal(error.status.state, busyCleanup ? 'dispatching' : 'uncertain');
    assert.equal(error.retryAutomatically, false);
    assert.equal(error.recovery.nextStep, 'reconcile_without_resend');
    return true;
  });
  assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 0); assert.equal(f.counts.reports, 0);
  assert.equal((await f.tools.status('append-1')).state, busyCleanup ? 'dispatching' : 'uncertain');
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 0);
});

test('changed arguments under one operation ID conflict before another request or effect', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  const changed = params(); changed.arguments.amount = 9;
  await assert.rejects(f.tools.run('append-1', changed, f.write), /conflict/i);
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.actionPosts, 1);
});

test('pending review survives timeout and journal reopen without duplicate action or review', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  const start = performance.now();
  await assert.rejects(f.tools.run('append-1', params(), f.write, { waitMs: 75 }), error => {
    assert.equal(error.code, 'AWAITING_APPROVAL'); assert.ok(error.status.elapsedMs >= 70); return true;
  });
  assert.ok(performance.now() - start >= 70);
  f.tools.close(); const resumed = f.open();
  await assert.rejects(resumed.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  assert.equal(f.counts.creates, 1); assert.equal(f.counts.reviews, 1); assert.equal(f.counts.actionPosts, 1);
  f.approve();
  assert.equal((await resumed.run('append-1', params(), f.write)).write, 1);
  assert.equal(f.counts.actionPosts, 2); assert.equal(f.counts.creates, 1); assert.equal(f.counts.writes, 1);
});

test('bounded full Studio evidence responses above 256 KiB preserve held recovery without Hook capability', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  f.control.mutate = response => { response.evidence = 'x'.repeat(320 * 1024); };
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.tools.close(); const resumed = f.open();
  await assert.rejects(resumed.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  assert.equal((await resumed.run('append-1', params(), f.write)).write, 1);
  assert.equal(f.counts.actionPosts, 2); assert.equal(f.counts.creates, 1); assert.equal(f.counts.reviews, 1);
  assert.equal(f.config.ruleRolloutCapability, undefined);
});

test('Studio responses exceeding the explicit 1 MiB bound never authorize or cause an automatic resend', async t => {
  const f = await setup(t);
  f.control.mutate = response => { response.evidence = 'x'.repeat(1024 * 1024); };
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.actionPosts, 1);
});

test('GET observes approval but never executes or consumes the grant', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve(); await f.tools.status('append-1');
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.actionPosts, 1);
  assert.equal([...f.actions.values()][0].approval_redeemed_at, null);
});

test('current policy blocking an earlier human approval prevents dispatch', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve(); f.control.decision = 'block';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'POLICY_DENIED' });
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.creates, 1);
});

for (const [field, value] of [['org_id', 'other-org'], ['agent_id', 'other-agent'], ['verified', false], ['action_id', 'act-other']]) {
  test(`mismatched ${field} in admission cannot authorize the native call`, async t => {
    const f = await setup(t); f.control.mutate = response => { response.action[field] = value; };
    await assert.rejects(f.tools.run('append-1', params(), f.write));
    assert.equal(f.counts.writes, 0);
    await assert.rejects(f.tools.run('append-1', params(), f.write));
    assert.equal(f.counts.actionPosts, 1);
  });
}

for (const corrupt of ['session', 'digest', 'redemption']) {
  test(`held resume rejects corrupted ${corrupt} evidence`, async t => {
    const f = await setup(t); f.control.decision = 'hold';
    await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
    f.approve();
    f.control.mutate = response => {
      if (corrupt === 'session') response.action.action_envelope.runtime_session_id = 'wrong-session';
      if (corrupt === 'digest') response.action.input_summary = '{}';
      if (corrupt === 'redemption') delete response.action.approval_redeemed_at;
    };
    await assert.rejects(f.tools.run('append-1', params(), f.write)); assert.equal(f.counts.writes, 0);
  });
}

test('hard denial has no resource write or unnecessary review', async t => {
  const f = await setup(t); f.control.decision = 'block';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'POLICY_DENIED' });
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'POLICY_DENIED' });
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.reviews, 0); assert.equal(f.counts.creates, 0);
});

test('local enforcement holds approval-required calls even with a remote observe setting', async t => {
  const f = await setup(t);
  f.control.postureMode = 'observe';
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  assert.equal(f.counts.writes, 0);
});

for (const setting of ['missing-server-signature', 'revoked', 'unavailable']) {
  test(`current posture ${setting} is not execution authority`, async t => {
    const f = await setup(t);
    if (setting === 'missing-server-signature') f.control.signatureRequired = false;
    if (setting === 'revoked') f.control.revoked = true;
    if (setting === 'unavailable') f.control.postureUnavailable = true;
    await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'CURRENT_AUTHORITY_UNAVAILABLE' });
    assert.equal(f.counts.writes, 0); assert.equal(f.counts.creates, 0);
  });
}

test('lost creation reply is not resent; only a proven pending record can recover', async t => {
  const f = await setup(t); f.control.decision = 'hold'; f.control.drop = 'create';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  f.control.drop = null; f.tools.close(); const resumed = f.open();
  await assert.rejects(resumed.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  assert.equal(f.counts.actionPosts, 1); f.approve();
  await resumed.run('append-1', params(), f.write);
  assert.equal(f.counts.creates, 1); assert.equal(f.counts.writes, 1);
});

test('lost direct allow reply remains uncertain and is not replayed after restart', async t => {
  const f = await setup(t); f.control.drop = 'create';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  f.control.drop = null; f.tools.close();
  await assert.rejects(f.open().run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 0);
});

test('lost redemption reply remains fenced even when the server has consumed approval', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve(); f.control.drop = 'redemption';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  f.tools.close();
  await assert.rejects(f.open().run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.counts.actionPosts, 2); assert.equal(f.counts.writes, 0);
});

test('lost completion acknowledgement does not hide the native result or repeat its effect', async t => {
  const f = await setup(t); f.control.drop = 'report';
  assert.equal((await f.tools.run('append-1', params(), f.write)).write, 1);
  const status = await f.tools.status('append-1');
  assert.equal(status.state, 'completed'); assert.equal(status.reportState, 'uncertain');
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'ALREADY_COMPLETED' });
  assert.equal(f.counts.writes, 1); assert.equal(f.counts.reports, 1);
});

test('exception after a real side effect is uncertain rather than safe to repeat', async t => {
  const f = await setup(t);
  const execute = async p => { await f.write(p); throw new Error('PRIVATE-NATIVE-ERROR'); };
  await assert.rejects(f.tools.run('append-1', params(), execute), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN'); assert.equal(error.message.includes('PRIVATE-NATIVE-ERROR'), false); return true;
  });
  f.tools.close(); await assert.rejects(f.open().run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.counts.writes, 1);
});

test('MCP isError is preserved but does not assert that no side effect happened', async t => {
  const f = await setup(t), result = { isError: true, content: [{ type: 'text', text: 'native error' }] };
  assert.equal(await f.tools.run('append-1', params(), async () => result), result);
  assert.equal((await f.tools.status('append-1')).state, 'uncertain');
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
});

test('caller mutation during admission cannot change the dispatched arguments', async t => {
  const f = await setup(t), original = params();
  const running = f.tools.run('append-1', original, f.write);
  original.arguments.amount = 999;
  assert.equal((await running).received.arguments.amount, 3);
});

test('two journal owners race for one operation and at most one invokes the resource', async t => {
  const f = await setup(t), second = f.open();
  const outcomes = await Promise.allSettled([f.tools.run('append-1', params(), f.write), second.run('append-1', params(), f.write)]);
  assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal(f.counts.writes, 1); assert.equal(f.counts.creates, 1);
});

test('already aborted call never starts admission and does not cancel a held approval', async t => {
  const f = await setup(t); const controller = new AbortController(); controller.abort();
  await assert.rejects(f.tools.run('append-1', params(), f.write, { signal: controller.signal }), { code: 'ABORTED' });
  assert.equal(f.counts.guard, 0); assert.equal(f.counts.writes, 0);
});

test('local journal never stores complete native arguments or results', async t => {
  const f = await setup(t);
  const input = params(); input.arguments.privateValue = 'PRIVATE-ARGUMENT-123';
  await f.tools.run('append-1', input, async () => ({ secret: 'PRIVATE-RESULT-123' }));
  f.tools.close();
  for (const file of fs.readdirSync(f.root).filter(name => name.startsWith('operations.sqlite'))) {
    const bytes = fs.readFileSync(new URL(file, `file://${f.root}/`));
    assert.equal(bytes.includes('PRIVATE-ARGUMENT-123'), false); assert.equal(bytes.includes('PRIVATE-RESULT-123'), false);
  }
});

test('close during a native call lets its already-started outcome settle but rejects new work', async t => {
  const f = await setup(t);
  let announce, finish;
  const entered = new Promise(resolve => { announce = resolve; });
  const release = new Promise(resolve => { finish = resolve; });
  const running = f.tools.run('append-1', params(), async p => { announce(); await release; return f.write(p); });
  await entered; f.tools.close(); finish();
  assert.equal((await running).write, 1);
  await assert.rejects(f.tools.run('append-2', params(), f.write), { code: 'CLOSED' });
  assert.equal((await f.open().status('append-1')).state, 'completed');
});

test('journal conflicts retain structured no-retry errors through the public boundary', async t => {
  const f = await setup(t); f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  const changed = params(); changed.arguments.amount++;
  await assert.rejects(f.tools.run('append-1', changed, f.write), error => {
    assert.equal(error.name, 'GovernedToolError'); assert.equal(error.code, 'CONFLICT');
    assert.equal(error.retryAutomatically, false); return true;
  });
});

test('a lost create reply followed by missing server evidence remains unknown, not safe to recreate', async t => {
  const f = await setup(t); f.control.drop = 'create';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  f.actions.clear(); f.control.drop = null;
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 0);
});

test('null arguments cannot borrow an approved empty-object invocation', async t => {
  const f = await setup(t, { bindings: { 'ledger.append': { revision: 'constant-1', describe: () => ({
    action_type: 'api', declared_goal: 'Append configured record', input_summary: { target: 'ledger-A' },
  }) } } });
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('append-1', { name: 'ledger.append', arguments: null }, f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  await assert.rejects(f.tools.run('append-1', { name: 'ledger.append', arguments: {} }, f.write), { code: 'CONFLICT' });
  assert.equal(f.counts.writes, 0);
});

test('lost-create pending recovery durably binds the observed approval fingerprint', async t => {
  const f = await setup(t); f.control.decision = 'hold'; f.control.drop = 'create';
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'OUTCOME_UNKNOWN' });
  f.control.drop = null;
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve(); f.control.mutate = response => { response.action.action_envelope.cava.fingerprint = 'b'.repeat(64); };
  await assert.rejects(f.tools.run('append-1', params(), f.write));
  assert.equal(f.counts.writes, 0);
});

test('a cold client cannot discard its explicitly configured scoped-rule floor', async t => {
  const f = await setup(t); f.tools.close();
  f.options.config = { ...f.config, ruleRollout: { enabled: true, version: 2, credential_id: 'key-native',
    connection_generation: 1, scope: { org_id: f.config.orgId, agent_id: f.config.agentId,
      runtime_id: f.config.runtimeId, provider: 'sdk', connection_id: 'dc-test' } } };
  await assert.rejects(f.open().run('append-1', params(), f.write), { code: 'CURRENT_AUTHORITY_UNAVAILABLE' });
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.actionPosts, 0);
});

test('ordinary reopen refuses a missing journal instead of reconstructing uncertain work', async t => {
  const f = await setup(t);
  await assert.rejects(f.tools.run('append-1', params(), async p => { await f.write(p); throw new Error(); }), { code: 'OUTCOME_UNKNOWN' });
  f.tools.close(); fs.unlinkSync(f.journalPath);
  assert.throws(() => f.open(), { code: 'JOURNAL_MISSING' });
  assert.equal(f.counts.actionPosts, 1); assert.equal(f.counts.writes, 1); assert.equal(fs.existsSync(f.journalPath), false);
});

test('large MCP error results remain uncertain even when the result digest is unavailable', async t => {
  const f = await setup(t), result = { isError: true, content: [{ type: 'text', text: 'x'.repeat(70000) }] };
  assert.equal(await f.tools.run('append-1', params(), async () => result), result);
  assert.equal((await f.tools.status('append-1')).state, 'uncertain');
  assert.equal([...f.actions.values()][0].status, 'failed');
});

test('report bookkeeping contention cannot hide a durably observed successful native result', async t => {
  const f = await setup(t), writer = new DatabaseSync(f.journalPath);
  f.control.beforeReport = () => { writer.exec('BEGIN IMMEDIATE'); };
  f.control.drop = 'report';
  try {
    assert.equal((await f.tools.run('append-1', params(), f.write)).write, 1);
  } finally { writer.exec('ROLLBACK'); writer.close(); }
  const status = await f.tools.status('append-1');
  assert.equal(status.state, 'completed'); assert.equal(status.reportState, 'uncertain'); assert.equal(f.counts.writes, 1);
});

test('an unsupported mandatory assumption-capture posture is refused rather than ignored', async t => {
  const f = await setup(t); f.control.assumptionCaptureRequired = true;
  await assert.rejects(f.tools.run('append-1', params(), f.write), { code: 'CURRENT_AUTHORITY_UNAVAILABLE' });
  assert.equal(f.counts.writes, 0); assert.equal(f.counts.actionPosts, 0);
});

test('explicit review requires a matching Studio refusal and never consumes the held operation on changed input', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('review', params(), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  const [id] = f.actions.keys();
  const changed = params();
  changed.arguments.amount++;
  const options = { reviewActionId: id };
  const wrong = { reviewActionId: 'act_' + '0'.repeat(64) };
  await assert.rejects(f.tools.run('review', changed, f.write, wrong), { code: 'CONFLICT' });
  await assert.rejects(f.tools.run('review', changed, f.write, options), { code: 'CONFLICT' });
  f.control.sendGuard = (res, body) => {
    assert.equal(body.review_action_id, id);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ decision: 'block', code: 'BINDING_MISMATCH', review_action_id: id }));
  };
  await assert.rejects(f.tools.run('review', changed, f.write, options), { code: 'BINDING_MISMATCH' });
  assert.equal(f.counts.actionPosts, 1);
  assert.equal(f.counts.writes, 0);
  f.control.sendGuard = null;
  await f.tools.run('review', params(), f.write, options);
  assert.equal(f.counts.writes, 1);
});

for (const [state, code] of [['cancelled', 'CANCELLED'], ['blocked', 'POLICY_DENIED'], ['expired', 'APPROVAL_EXPIRED']]) {
  test(`an unused approval closed as ${state} during redemption stops immediately and on reopen`, async t => {
    const f = await setup(t);
    f.control.decision = 'hold';
    for (const id of ['closed', 'control']) {
      await assert.rejects(f.tools.run(id, params(), f.write), { code: 'AWAITING_APPROVAL' });
    }
    f.approve();
    const [action] = f.actions.values();
    f.control.beforePosture = () => { action.status = state; action.timestamp_end = new Date().toISOString(); };
    await assert.rejects(f.tools.run('closed', params(), f.write), { code });
    assert.equal(action.approval_redeemed_at, null);
    f.tools.close();
    f.control.beforePosture = null;
    const reopened = f.open();
    await assert.rejects(reopened.run('closed', params(), f.write), { code });
    assert.equal(f.counts.writes, 0);
    assert.equal((await reopened.run('control', params(), f.write)).write, 1);
  });
}

test('unconfirmed redemption needs a matching, explicitly unused and valid approval', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  const run = () => f.tools.run('resume', params(), f.write);
  await assert.rejects(run(), { code: 'AWAITING_APPROVAL' });
  f.approve();
  f.control.conflict = { code: 'UNKNOWN' };
  await assert.rejects(run(), { code: 'OUTCOME_UNKNOWN' });
  f.control.conflict = null;
  for (const change of [
    null,
    action => { action.action_id = 'other'; },
    action => { action.action_envelope.cava.fingerprint = 'other'; },
    action => { delete action.approval_redeemed_at; },
    action => { action.approval_redeemed_at = action.approved_at; action.status = 'cancelled'; },
    action => { action.approval_decision = null; },
    action => { action.approved_at = 'invalid'; },
    action => { action.approval_expires_at = null; },
    action => { action.timestamp_end = action.approved_at; },
  ]) {
    f.control.sendActionRead = (res, body) => {
      if (!change) return res.writeHead(503).end('{}');
      change(body.action);
      res.writeHead(200).end(JSON.stringify(body));
    };
    await assert.rejects(run(), { code: 'OUTCOME_UNKNOWN' });
    assert.equal(f.counts.actionPosts, 2);
  }
  f.control.sendActionRead = null;
  const [reviewActionId] = f.actions.keys();
  assert.equal((await f.tools.run('resume', params(), f.write, { reviewActionId })).write, 1);
});

test('the entire redemption window is reserved even when approval expires during the interruption', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  const { MAX_REDEMPTION_MS } = await import('../authority.mjs');
  const run = () => f.tools.run('interrupted', params(), f.write);
  await assert.rejects(run(), { code: 'AWAITING_APPROVAL' });
  f.approve();
  const [action] = f.actions.values();
  const db = new DatabaseSync(f.journalPath);
  const start = Date.now();
  try {
    db.prepare("UPDATE operations SET state='redeeming', owner='worker', updated_at=?").run(start);
  } finally { db.close(); }
  action.approval_expires_at = new Date(start + MAX_REDEMPTION_MS).toISOString();
  let now = start + MAX_REDEMPTION_MS;
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(run(), { code: 'OUTCOME_UNKNOWN' });
  now++;
  await assert.rejects(run(), { code: 'APPROVAL_EXPIRED' });
  assert.equal(f.counts.actionPosts, 1);
  assert.equal(f.counts.writes, 0);
});
