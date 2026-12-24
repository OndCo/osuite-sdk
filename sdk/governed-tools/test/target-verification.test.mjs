import test from 'node:test';
import assert from 'node:assert/strict';
import { targetConnectors } from '../../governed-tools.mjs';
import { targetFixture } from './target-verification.fixture.mjs';

async function prepare(t, connector, scenario, options) {
  const f = await targetFixture(connector, options);
  t.after(() => f.studio.close());
  const id = 'revision-1';
  const change = f.change(id, scenario);
  const run = tools => tools.run(id, change.params, change.dispatch);
  const tools = f.open(true);
  await assert.rejects(run(tools), { code: 'OUTCOME_UNKNOWN' });
  tools.close();
  const reopened = f.open();
  t.after(() => reopened.close());
  return { ...f, id, change, run, tools: reopened, read: () => reopened.reconcile(id, change.params) };
}

for (const connector of Object.keys(targetConnectors)) {
  test(connector + ' preserves the dispatch fence and queue across reopening and delayed visibility', async t => {
    const { tools, run, read, change, open, studio, id } = await prepare(t, connector, 'delayed_visibility');
    const [item] = await tools.listUnresolved();
    assert.equal(item.operationId, id);
    assert.equal(item.state, 'pending');
    assert.equal((await read()).verification.state, 'waiting_visibility');
    assert.deepEqual(change.lookupKey, change.key);
    assert.equal((await tools.listUnresolved())[0].since, item.since);
    await assert.rejects(run(tools), { code: 'OUTCOME_UNKNOWN' });
    assert.equal((await read()).outcome, 'committed');
    assert.equal(studio.confirmations.size, 1);
    const again = open();
    try {
      assert.deepEqual(await again.listUnresolved(), []);
      assert.equal((await again.reconcile(id, change.params)).outcome, 'committed');
      await assert.rejects(run(again), { code: 'OUTCOME_UNKNOWN' });
    } finally { again.close(); }
    assert.equal(change.sends, 1);
    assert.equal(change.reads, targetConnectors[connector].recheckStored ? 3 : 2);
  });

  test(connector + ' keeps conflicts assigned until review and a matching single signed result', async t => {
    const { read, studio, change, tools, open, id } = await prepare(t, connector, 'multi_record_conflict');
    const { verification } = await read();
    assert.equal(verification.state, 'conflict');
    assert.equal(verification.mustAct, connector === 'release' ? 'release-manager' : 'finance');
    const action = studio.actions.get(verification.actionId);
    assert.equal(action.target_verification.state, 'conflict');
    const other = open();
    try { assert.equal((await other.reconcile(id, change.params)).outcome, 'unknown'); }
    finally { other.close(); }
    assert.equal(change.reads, 1);
    action.target_verification.review = { reviewerId: verification.mustAct, outcome: 'committed', reference: change.rows[1].reference };
    assert.equal((await read()).outcome, 'unknown');
    const otherRow = change.rows.pop();
    assert.equal((await read()).outcome, 'unknown');
    assert.equal(studio.confirmations.size, 0);
    change.rows = [otherRow];
    assert.equal((await read()).outcome, 'committed');
    assert.deepEqual(await tools.listUnresolved(), []);
  });
}

test('an empty page or premature absence is never final, even with a signature', async t => {
  // The clock moves only when the test says so, however slow the machine is.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { read, change, tools, run } = await prepare(t, 'vendor_master', 'not_written', { visibilityMs: 250 });
  assert.equal((await read()).verification.state, 'waiting_visibility');
  t.mock.timers.tick(255);
  change.adjust = result => { delete result.receipt; };
  assert.equal((await read()).outcome, 'unknown');
  assert.equal((await tools.listUnresolved())[0].manual, true);
  change.adjust = undefined;
  assert.equal((await read()).outcome, 'absent');
  await assert.rejects(run(tools), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(change.sends, 1);
});

test('deadline, incomplete reads, stale rows and invalid confirmations stay in the queue', async t => {
  const { tools, read, change, studio, id, open } = await prepare(t, 'release', 'verify_timeout', { timeoutMs: 20 });
  assert.equal((await read()).verification.state, 'verify_timeout');
  change.scenario = 'written_lost_reply';
  for (const adjust of [
    r => { r.complete = false; }, r => { r.records[0].version = 'earlier'; },
    r => { r.records[0].input_digest = 'different'; }, r => { r.records[0].state = 'deploying'; },
    r => { r.records[0].reference = 'different'; }, r => { r.receipt.claims.final = false; },
    r => { r.receipt.claims.receipt_id = 'different'; },
  ]) {
    change.adjust = adjust;
    assert.equal((await read()).outcome, 'unknown');
  }
  const changed = open(false, { reviewerId: 'different' });
  try { await assert.rejects(changed.reconcile(id, change.params), { code: 'CONFLICT' }); }
  finally { changed.close(); }
  assert.equal(studio.confirmations.size, 0);
  assert.equal((await tools.listUnresolved()).length, 1);
  assert.throws(() => open(false, { visibilityMs: 0 }), { code: 'INVALID_MAPPING' });
  await assert.rejects(tools.run('other', { name: 'release', arguments: {} }, change.dispatch), { code: 'INVALID_INPUT' });
});

test('queue worker isolates missing input and never calls the write path', async t => {
  const { tools, change, id, studio } = await prepare(t, 'release');
  const pending = { ...change.params, arguments: { ...change.params.arguments, version: 'revision-2' } };
  await assert.rejects(tools.run('revision-2', pending, async () => { throw new Error('Unknown'); }), { code: 'OUTCOME_UNKNOWN' });
  const results = await tools.verifyUnresolved(item => {
    if (item.operationId === id) return change.params;
    throw new Error('Unavailable');
  });
  assert.deepEqual(results.map(r => r.outcome), ['committed', 'unknown']);
  assert.equal(results[1].code, 'INPUT_UNAVAILABLE');
  assert.deepEqual((await tools.listUnresolved()).map(r => r.operationId), ['revision-2']);
  assert.equal(change.sends, 1);
  assert.equal(studio.counts.actionPosts, 2);
});
