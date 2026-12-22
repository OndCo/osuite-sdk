import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, sha256 } from '../../runtime/protocol.mjs';
import { makeInvocation } from '../contract.mjs';
import { createGovernedTools } from '../executor.mjs';
import { OperationJournal } from '../journal.mjs';
import { studioFixture } from './studio.fixture.mjs';
import { setup as recoveryFixture, params as recoveryParams } from './native-recovery.fixture.mjs';

const operationId = 'append-1';
const args = { target: 'private-ledger', lines: [{ units: 45, code: 'private-item' }, { units: 2, code: 'B' }] };
const reordered = { lines: [{ code: 'private-item', units: 45 }, { code: 'B', units: 2 }], target: args.target };
const params = input => ({ name: 'ledger.append', arguments: input });
const describe = input => ({ action_type: 'api', declared_goal: 'Append ledger lines', input_summary: input });

test('journal binds identical inputs across object key order without CONFLICT', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'osuite-summary-'));
  const journal = new OperationJournal(join(root, 'operations.sqlite'));
  t.after(() => { journal.close(); rmSync(root, { recursive: true, force: true }); });
  const config = { baseUrl: 'https://studio.example', orgId: 'org', agentId: 'agent', runtimeId: 'sdk' };
  const invoke = input => makeInvocation({ config, namespace: 'billing', operationId, params: params(input),
    bindings: { 'ledger.append': { revision: 'v1', describe } } });
  const first = invoke(args), retry = invoke(reordered);
  const prior = journal.prepare(first.record);
  assert.equal(first.record.inputDigest, retry.record.inputDigest);
  assert.equal(first.record.bindingDigest, retry.record.bindingDigest);
  assert.deepEqual(journal.prepare(retry.record), prior);
  assert.equal(first.context.input_summary, retry.context.input_summary);
  assert.equal(first.context.input_summary, canonicalJson(JSON.parse(first.context.input_summary)));
  assert.throws(() => journal.getBound({ ...retry.record, bindingDigest: '0'.repeat(64), actionId: 'secret-other' }),
    { code: 'CONFLICT', field: 'bindingDigest', message: 'CONFLICT' });
});

async function setup(t, extra = {}) {
  const f = await studioFixture();
  f.control.decision = 'hold';
  const options = { config: f.config, namespace: 'billing', journalPath: f.journalPath,
    bindings: { 'ledger.append': { revision: 'v1', describe, ...extra } } };
  const instances = [];
  const open = (initializeJournal = false) => {
    const tools = createGovernedTools({ ...options, initializeJournal });
    instances.push(tools);
    return tools;
  };
  t.after(async () => { for (const tools of instances) tools.close(); await f.close(); });
  return { ...f, options, open };
}

test('top-level and nested key order resume the original approval once after restart', async t => {
  const f = await setup(t), first = f.open(true);
  await assert.rejects(first.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  first.close();
  const [action] = f.actions.values();
  const tools = f.open();
  await assert.rejects(tools.run(operationId, params({ lines: args.lines, target: args.target }), f.write),
    { code: 'AWAITING_APPROVAL' });
  await assert.rejects(tools.run(operationId, params({ ...args, lines: reordered.lines }), f.write),
    { code: 'AWAITING_APPROVAL' });
  f.approve();
  // Studio may return either a JSON string or a parsed object in a different order.
  action.action_envelope.input_summary = { ...JSON.parse(action.input_summary), ...args };
  assert.deepEqual(await tools.run(operationId, params(reordered), f.write), { received: params(reordered), write: 1 });
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'ALREADY_COMPLETED' });
  assert.equal((await tools.status(operationId)).actionId, action.action_id);
  assert.equal(f.counts.reviews, 1);
  assert.equal(f.counts.creates, 1);
  assert.equal(f.counts.writes, 1);
});

function conflict(field) {
  return error => {
    assert.equal(error.code, 'CONFLICT');
    assert.equal(error.retryAutomatically, false);
    assert.deepEqual(error.details, { field });
    assert.match(error.message, new RegExp(field));
    assert.doesNotMatch(error.message + JSON.stringify(error), /private-|secret-|\b45\b/);
    return true;
  };
}

test('changed values, types, missing or extra keys and reordered arrays stop before authority or dispatch', async t => {
  const f = await setup(t), tools = f.open(true);
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  const before = { ...f.counts };
  for (const changed of [
    { ...args, target: 'secret-other' },
    { ...args, lines: [{ ...args.lines[0], units: '45' }, args.lines[1]] },
    { lines: args.lines },
    { ...args, note: 'secret-note' },
    { ...args, lines: args.lines.toReversed() },
  ]) {
    await assert.rejects(tools.run(operationId, params(changed), f.write), conflict('inputDigest'));
  }
  assert.deepEqual(f.counts, before);
  assert.equal(f.counts.writes, 0);
});

test('changed delegation alone reports contextDigest without exposing claims or signatures', async t => {
  const claims = { schema_version: 'osuite.business_authority.v2', subject: 'private-delegate' };
  const f = await setup(t, { delegation: () => ({ claims, signature: 'secret-signature' }) });
  const tools = f.open(true);
  f.control.mutate = ({ action }) => {
    action.action_envelope.business_authority = { assertion_digest: sha256(canonicalJson(claims)) };
  };
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  const before = { ...f.counts };
  claims.subject = 'secret-replacement';
  await assert.rejects(tools.run(operationId, params(args), f.write), conflict('contextDigest'));
  assert.deepEqual(f.counts, before);
  assert.equal(f.counts.writes, 0);
});

// Studio adds provenance after checking the signed request. The action and
// envelope both carry the enriched summary, including on later GETs.
function addStudioProvenance({ action }) {
  for (const stored of [action, action.action_envelope]) {
    stored.input_summary = JSON.stringify({ ...JSON.parse(stored.input_summary),
      agent_key_id: 'key-native', runtime_family: 'sdk_tool_runtime',
      adapter_mode: 'sdk_wrapper', signature_mode: 'required' });
  }
}

test('Studio provenance permits registration, approval lookup and exactly one redemption', async t => {
  const f = await setup(t), tools = f.open(true);
  f.control.mutate = addStudioProvenance;
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  assert.equal((await tools.run(operationId, params(reordered), f.write)).write, 1);
  assert.equal(f.counts.reviews, 1);
  assert.equal(f.counts.actionPosts, 2);
  assert.equal(f.counts.writes, 1);
});

test('an enriched registration denial after Guard allows remains a policy denial', async t => {
  const f = await setup(t), tools = f.open(true);
  f.control.decision = 'allow';
  f.control.mutate = addStudioProvenance;
  f.control.sendReceipt = (res, _status, receipt) => {
    receipt.action.status = 'blocked';
    receipt.decision = { decision: 'block', reason: 'Request closed' };
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify(receipt));
  };
  await assert.rejects(tools.run(operationId, params(args), f.write), error => {
    assert.equal(error.code, 'POLICY_DENIED');
    assert.equal(error.status.state, 'denied');
    return true;
  });
  assert.equal(f.counts.writes, 0);
});

test('a lost create reply can recover an enriched pending action without reposting', async t => {
  const f = await setup(t), tools = f.open(true);
  f.control.drop = 'create';
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'OUTCOME_UNKNOWN' });
  f.control.drop = null;
  f.control.mutate = addStudioProvenance;
  await assert.rejects(tools.run(operationId, params(reordered), f.write), { code: 'AWAITING_APPROVAL' });
  assert.equal(f.counts.actionPosts, 1);
  assert.equal(f.counts.writes, 0);
});

test('a changed local summary with identical arguments cannot borrow a held approval', async t => {
  let target = args.target;
  const f = await setup(t, { describe: input => describe({ ...input, target }) });
  const tools = f.open(true);
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  target = 'secret-replacement';
  const before = { ...f.counts };
  await assert.rejects(tools.run(operationId, params(args), f.write), conflict('contextDigest'));
  assert.deepEqual(f.counts, before);
});

test('Studio provenance cannot mask a changed binding commitment in either stored summary', async t => {
  const f = await setup(t), tools = f.open(true);
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  f.approve();
  for (const location of ['action', 'envelope']) {
    f.control.mutate = response => {
      addStudioProvenance(response);
      const stored = location === 'action' ? response.action : response.action.action_envelope;
      const summary = JSON.parse(stored.input_summary);
      summary.osuite_native_call.binding_digest = '0'.repeat(64);
      stored.input_summary = JSON.stringify(summary);
    };
    await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'BINDING_MISMATCH' });
  }
  assert.equal(f.counts.actionPosts, 1);
  assert.equal(f.counts.writes, 0);
});

test('recovery verifies the parent delegation even when Studio adds provenance', async t => {
  const f = await recoveryFixture(t);
  const original = recoveryParams();
  const claims = { schema_version: 'osuite.business_authority.v2', expires_at: new Date(Date.now() + 60000).toISOString() };
  f.bindings[original.name].delegation = () => ({ claims, signature: 'private-signature' });
  const tools = f.open();
  f.control.mutate = response => {
    addStudioProvenance(response);
    response.action.action_envelope.business_authority = { assertion_digest: sha256(canonicalJson(claims)) };
  };
  await assert.rejects(tools.run(operationId, original, f.original), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.resource.calls, 1);
  f.control.mutate = addStudioProvenance;
  await assert.rejects(tools.recover(operationId, original), { code: 'BINDING_MISMATCH' });
  assert.equal(f.resource.observations, 0);
  assert.equal(f.counts.actionPosts, 1);
});

test('recovery reuses its held child when the parent and child summaries change key order', async t => {
  const f = await recoveryFixture(t);
  const original = recoveryParams(), nested = original.arguments.arguments;
  const changed = { name: original.name, arguments: {
    arguments: { amount: nested.amount, proposalId: nested.proposalId, requestId: nested.requestId }, tool_name: 'commit',
  } };
  f.bindings[original.name].describe = describe;
  const tools = f.open();
  f.control.mutate = addStudioProvenance;
  await assert.rejects(tools.run(operationId, original, f.original), { code: 'OUTCOME_UNKNOWN' });
  f.control.decision = 'hold';
  await assert.rejects(tools.recover(operationId, original), { code: 'AWAITING_APPROVAL' });
  f.approve();
  assert.deepEqual((await tools.recover(operationId, changed)).received, changed);
  assert.equal(f.counts.reviews, 1);
  assert.equal(f.counts.creates, 2);
  assert.equal(f.resource.effects.length, 1);
  const child = [...f.actions.values()].find(action => JSON.parse(action.input_summary).osuite_native_recovery);
  assert.equal(child.input_summary, canonicalJson(JSON.parse(child.input_summary)));
});

// Reproduce the pre-upgrade byte order independently of the current serializer.
function seedLegacy(f, state, additions = {}) {
  const { record, context } = makeInvocation({ ...f.options, operationId, params: params(args) });
  const marker = { schema_version: 'osuite.native_tool_call.v1', operation_digest: sha256(operationId),
    input_digest: record.inputDigest, binding_digest: record.bindingDigest };
  const input_summary = JSON.stringify({ ...args, osuite_native_call: marker });
  const contextDigest = sha256(canonicalJson({ ...context, ...additions, input_summary }));
  const journal = new OperationJournal(f.journalPath, { create: true });
  try {
    journal.prepare({ ...record, contextDigest });
    if (state === 'held') {
      const fingerprint = sha256(record.inputDigest);
      assert.ok(journal.claim(record.scope, operationId, ['prepared'], 'requesting', 'owner'));
      assert.ok(journal.settle(record.scope, operationId, 'owner', 'requesting', 'held', { fingerprint }));
      const identity = { action_id: record.actionId, agent_id: f.config.agentId, org_id: f.config.orgId, input_summary };
      f.actions.set(record.actionId, { ...identity, verified: true, status: 'pending_approval', timestamp_end: null,
        approval_redeemed_at: null, action_envelope: { ...identity, schema_version: 'osuite.action_envelope.v1',
          runtime_session_id: record.sessionId, tool_use_id: record.toolUseId, cava: { fingerprint } } });
    }
  } finally { journal.close(); }
  return { record, input_summary, contextDigest };
}

test('legacy fallback includes the current delegation in the digest before contacting Studio', async t => {
  const assertion = { claims: { schema_version: 'osuite.business_authority.v2', subject: 'private-owner' },
    signature: 'secret-original' };
  const f = await setup(t, { delegation: () => assertion });
  seedLegacy(f, 'prepared', { business_authority_assertion: assertion });
  const tools = f.open();
  assertion.signature = 'secret-replacement';
  await assert.rejects(tools.run(operationId, params(args), f.write), conflict('contextDigest'));
  assert.equal(f.counts.guard + f.counts.actionPosts + f.counts.writes, 0);
  assertion.signature = 'secret-original';
  f.control.mutate = ({ action }) => {
    action.action_envelope.business_authority = { assertion_digest: sha256(canonicalJson(assertion.claims)) };
  };
  await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
  assert.equal(f.counts.reviews, 1);
  assert.equal(f.counts.writes, 0);
});

for (const state of ['prepared', 'held']) test(`legacy ${state} reuses the original context only on an exact digest match`, async t => {
  const f = await setup(t);
  const legacy = seedLegacy(f, state);
  const tools = f.open();
  await assert.rejects(tools.run(operationId, params(reordered), f.write), error => {
    conflict('contextDigest')(error);
    assert.match(error.recovery.message, /re-?approv|fresh approval/i);
    return true;
  });
  assert.equal(f.counts.reads + f.counts.guard + f.counts.actionPosts + f.counts.writes, 0);
  if (state === 'prepared') {
    await assert.rejects(tools.run(operationId, params(args), f.write), { code: 'AWAITING_APPROVAL' });
    assert.equal(f.actions.get(legacy.record.actionId).input_summary, legacy.input_summary);
    tools.close();
  }
  f.approve();
  const resumed = state === 'held' ? tools : f.open();
  assert.equal((await resumed.run(operationId, params(args), f.write)).write, 1);
  assert.equal(f.counts.creates, state === 'held' ? 0 : 1);
  assert.equal(f.counts.writes, 1);
  const journal = new OperationJournal(f.journalPath);
  try { assert.equal(journal.get(legacy.record.scope, operationId).contextDigest, legacy.contextDigest); }
  finally { journal.close(); }
});
