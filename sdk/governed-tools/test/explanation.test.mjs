import assert from 'node:assert/strict';
import test from 'node:test';
import { explainOperation, createGovernedTools, buildOperationId } from '../../governed-tools.mjs';
import { OSuite, ApprovalDeniedError } from '../../osuite.js';
import { sha256 } from '../../runtime/protocol.mjs';
import { studioFixture, bindings, params } from './studio.fixture.mjs';

const actionId = 'act_original', operationId = 'payment_1';
const action = { action_id: actionId, operation_id: operationId, status: 'failed', verified: true, approval_redeemed_at: null };
const approval = { state: 'denied', id: 'ticket_1' };
const server = {
  action_id: actionId, operation_id: operationId,
  execution: { state: 'failed', released: false, outcome_known: true },
  approval: { ...approval, required: 2, received: 1, programmatic_votes: 0, missing: { count: 1, reason: 'QUORUM_NOT_MET' } },
  business: { decision: 'deny', reason_code: 'REVIEW_DENIED' }, uncertainty: [],
  basis: [{ kind: 'approval', ref: 'ticket_1' }], summary: 'Denied by a reviewer.',
};

test('failed plus a matching terminal denial, an execution error and an uncertain dispatch stay distinct', async () => {
  const local = await explainOperation({ operationId, action, approval });
  assert.equal(local.source, 'local');
  assert.equal(local.business.decision, 'deny');
  assert.deepEqual(local.execution, server.execution);
  assert.deepEqual(local.basis, server.basis);
  const failed = await explainOperation({ operationId, action });
  assert.equal(failed.business.decision, null);
  assert.match(failed.summary, /Execution failed/);
  const unknown = await explainOperation({ operationId, action: { ...action, output_summary: JSON.stringify({
    observation: 'outcome_unknown', private: 'internal detail',
  }) }, approval });
  assert.deepEqual(unknown.uncertainty, ['OUTCOME_UNKNOWN']);
  assert.equal(unknown.execution.outcome_known, false);
  assert.equal(unknown.business.decision, null);
  assert.doesNotMatch(JSON.stringify(unknown), /internal detail/);
});

for (const [fields, message] of [
  [{ approval_decision: null, approval_votes: [] }, 'The request expired before anyone decided.'],
  [{ approval_decision: 'allow' }, 'The approval expired before the call ran.'],
  [{}, 'The review expired.'],
  [{ approval_decision: null, approval_votes: 'unreadable' }, 'The review expired.'],
  [{ approval_decision: null, approval_votes: [{ decision: 'allow' }] }, 'The review expired.'],
  [{ approval_decision: 'allow', approval_redeemed_at: 'used' }, 'The review expired.'],
]) {
  test(`expired review with ${JSON.stringify(fields)}`, async () => {
    const expired = { ...action, status: 'expired', ...fields };
    const result = await explainOperation({ action: expired, approval: { state: 'expired' } });
    assert.equal(result.summary, message);
  });
}

test('expiry of an allowed action takes precedence over its old decision, but never over uncertainty', async () => {
  const expired = { ...action, status: 'expired', approval_decision: 'allow' };
  const result = await explainOperation({ action: expired });
  assert.equal(result.summary, 'The approval expired before the call ran.');
  assert.equal(result.approval.state, 'expired');
  assert.equal(result.business.decision, null);
  const unknown = await explainOperation({ action: { ...expired, outcome_unknown: true } });
  assert.match(unknown.summary, /outcome is unknown/);
});

test('a call that runs past the end of its approval is not reported as expired', async () => {
  // waitForApproval() returns without redeeming, and the caller goes on.
  const running = { ...action, status: 'running', approval_decision: 'allow', approval_redeemed_at: null,
    approval_expires_at: '2020-01-01T00:00:00Z' };
  for (const approval of [undefined, { state: 'approved' }]) {
    const result = await explainOperation({ action: running, approval });
    assert.equal(result.approval.state, 'approved');
    assert.doesNotMatch(result.summary, /expired/);
  }
});

test('a server expiry with no vote history stays neutral', async () => {
  const client = { getApprovalStatus: async () => ({ action_id: actionId, execution: { state: 'not_started' },
    approval: { state: 'expired' }, summary: 'The approval request expired.' }) };
  assert.equal((await explainOperation({ client, actionId })).summary, 'The review expired.');
});

test('server explanation preserves quorum, basis and release, and cannot override conflicting evidence', async () => {
  const client = { getApprovalStatus: async id => { assert.equal(id, actionId); return server; } };
  const online = await explainOperation({ client, actionId, operationId });
  assert.equal(online.source, 'server');
  assert.deepEqual(online.business, server.business);
  assert.deepEqual(online.approval.missing, server.approval.missing);
  assert.deepEqual(online.basis, server.basis);
  for (const [change, code] of [
    [{ action: { ...action, output_summary: { observation: 'outcome_unknown' } } }, 'OUTCOME_UNKNOWN'],
    [{ action: { ...action, approval_redeemed_at: 'already released' } }, 'OUTCOME_UNKNOWN'],
    [{ status: { state: 'uncertain' } }, 'OUTCOME_UNKNOWN'],
    [{ operationId: 'other' }, 'OPERATION_ID_MISMATCH'],
    [{ approval: { ...approval, operation_id: 'other' } }, 'OPERATION_ID_MISMATCH'],
    [{ action: { ...action, action_id: 'act_other' } }, 'OPERATION_ID_MISMATCH'],
    [{ approval: { state: 'pending' } }, 'APPROVAL_OPEN'],
    [{ action: { ...action, status: 'pending_approval' } }, 'APPROVAL_OPEN'],
    [{ client: { getApprovalStatus: async () => ({ ...server, uncertainty: ['OUTCOME_UNKNOWN'] }) } }, 'OUTCOME_UNKNOWN'],
    [{ client: { getApprovalStatus: async () => ({ ...server, approval: { state: 'pending' } }) } }, 'APPROVAL_OPEN'],
    [{ client: { getApprovalStatus: async () => ({ ...server, execution: { ...server.execution, outcome_known: false } }) } }, 'OUTCOME_UNKNOWN'],
  ]) {
    const result = await explainOperation({ client, operationId, actionId, ...change });
    assert.ok(result.uncertainty.includes(code));
    assert.notEqual(result.business.decision, 'deny');
    assert.equal(result.business.reason_code, null);
    assert.doesNotMatch(result.summary, /denied/i);
  }
});

test('only a route 404 with successful matching readback allows local fallback', async () => {
  const missing = Object.assign(new Error('missing'), { status: 404 });
  const digest = { osuite_native_call: { operation_digest: sha256(operationId) } };
  const stored = { ...action, operation_id: null, input_summary: JSON.stringify(digest) };
  const client = { getApprovalStatus: async () => { throw missing; }, getAction: async () => ({ action: stored, approval }) };
  const local = await explainOperation({ client, actionId, operationId });
  assert.equal(local.source, 'local');
  assert.equal(local.business.decision, 'deny');
  const mismatch = await explainOperation({ client, actionId, operationId: 'other' });
  assert.deepEqual(mismatch.uncertainty, ['OPERATION_ID_MISMATCH']);
  assert.equal(mismatch.business.decision, null);
  client.getAction = async () => { throw missing; };
  await assert.rejects(explainOperation({ client, actionId, action }), { status: 404 });
  client.getApprovalStatus = async () => { throw Object.assign(new Error(), { status: 403 }); };
  await assert.rejects(explainOperation({ client, actionId }), { status: 403 });
});

test('reading a held operation and its ticket never redeems it or runs its resource', async t => {
  const f = await studioFixture();
  const tools = createGovernedTools({ config: f.config, namespace: 'billing', bindings, journalPath: f.journalPath, initializeJournal: true });
  t.after(async () => { tools.close(); await f.close(); });
  const id = buildOperationId({ intent: 'invoice:01', version: 1, sequence: 0 });
  f.control.decision = 'hold';
  await assert.rejects(tools.run(id, params(), f.write), { code: 'AWAITING_APPROVAL' });
  const client = new OSuite(f.config);
  const status = await tools.status(id);
  const pending = await explainOperation({ status, action: await client.getAction(status.actionId) });
  assert.equal(pending.business.decision, 'require_approval');
  assert.deepEqual(pending.uncertainty, ['APPROVAL_OPEN']);
  f.approve();
  const approved = await explainOperation({ operationId: id, action: await client.getAction(status.actionId) });
  assert.equal(approved.approval.state, 'approved');
  assert.equal(approved.execution.released, false);
  assert.equal(f.counts.actionPosts, 1);
  assert.equal(f.counts.writes, 0);
  await tools.run(id, params(), f.write, { requireActionReadback: true });
  assert.equal(f.counts.writes, 1);
  assert.equal((await tools.status(id)).actionId, status.actionId);
});

test('polling never throws a reviewer denial for a bare failure, uncertain dispatch or open approval', async () => {
  const client = new OSuite({ baseUrl: 'https://studio.example', apiKey: 'test', agentId: 'actor' });
  const wait = () => client.waitForApproval(actionId, { print: false });
  client.getAction = async () => ({ action, approval });
  await assert.rejects(wait(), ApprovalDeniedError);
  for (const payload of [{ action }, { action: { ...action, observation: 'outcome_unknown' }, approval },
    { action: { ...action, approval_decision: 'deny' }, approval: { state: 'pending' } }]) {
    client.getAction = async () => payload;
    await assert.rejects(wait(), error => !(error instanceof ApprovalDeniedError) && !!error.code);
  }
});
