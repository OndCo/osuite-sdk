import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createGovernedTools } from '../executor.mjs';
import { buildOwnerClosure, ownerClosureContext, OWNER_CLOSURE_RECEIPT_SCHEMA, OWNER_RECEIPT_SCHEMA,
  ownerReceiptPayload, verifyOwnerReceipt } from '../owner-receipt.mjs';
import { canonicalJson, sha256 } from '../../runtime/protocol.mjs';
import { verifyNativeOwnerClosure } from '../../native-proof.mjs';
import { proofManifestPayload } from '../proof-digest.mjs';
import { killAtOwnerWrite, ownerFixture } from './owner-closure.fixture.mjs';
import { studioFixture, bindings, params } from './studio.fixture.mjs';

const namespace = 'owner-closure', resourceId = 'ledger-A';
const binding = bindings['ledger.append'];
const noResend = () => assert.fail('A fenced operation invoked the native callback');

async function fixture(t) {
  const owner = await ownerFixture('org-native', resourceId);
  t.after(() => owner.close());
  const studio = await studioFixture({ ownerPublicKey: owner.publicKey });
  const { config, journalPath } = studio;
  const instances = [];
  t.after(async () => {
    for (const tools of instances) tools.close();
    await studio.close();
  });
  function open(initializeJournal = false, query = owner.query) {
    const tools = createGovernedTools({ config, journalPath, namespace, initializeJournal, bindings: {
      'ledger.append': { ...binding, ownerReceipt: { resourceId, publicKey: owner.publicKey, query,
        schemaVersion: OWNER_CLOSURE_RECEIPT_SCHEMA } },
    } });
    instances.push(tools);
    return tools;
  }
  open(true).close();
  return { owner, studio, open,
    cut: (operationId, cut) => killAtOwnerWrite({ config, journalPath, namespace, operationId, cut, owner,
      resourceId, params: params(), description: binding.describe(params().arguments), revision: binding.revision }) };
}

for (const [cut, outcome, writes] of [['before', 'absent', 0], ['after', 'committed', 1]]) {
  test(`a killed process ${cut} the write closes as ${outcome} after reopening`, { timeout: 20000 }, async t => {
    const f = await fixture(t);
    const operationId = `cut-${cut}`;
    const { scope, termination } = await f.cut(operationId, cut);
    assert.deepEqual(termination, [null, 'SIGKILL']);
    assert.equal(f.owner.submissions.length, writes);
    const tools = f.open();
    f.owner.control.reply = 'partial';
    assert.equal((await tools.reconcile(operationId, params())).outcome, 'unknown');
    assert.equal(f.studio.confirmations.size, 0);
    await assert.rejects(tools.run(operationId, params(), noResend), { code: 'OUTCOME_UNKNOWN' });
    f.owner.control.reply = 'complete';
    const closed = await tools.reconcile(operationId, params());
    assert.equal(closed.outcome, outcome);
    assert.equal(closed.state, 'dispatching');
    assert.equal(closed.ownerReceipt.claims.action_id, scope.action_id);
    assert.equal(closed.ownerReceipt.claims.input_digest, scope.input_digest);
    assert.equal(closed.ownerReceipt.claims.resource_reference, writes ? 'ledger:1' : null);
    assert.deepEqual(closed.ownerClosure.authentication, { method: 'ed25519', key_id: f.owner.keyId });
    tools.close();
    const reopened = f.open(false, () => assert.fail('Recorded closure did not survive reopen'));
    assert.equal((await reopened.reconcile(operationId, params())).outcome, outcome);
    await assert.rejects(reopened.run(operationId, params(), noResend), { code: 'OUTCOME_UNKNOWN' });
    assert.equal(f.owner.submissions.length, writes);
    assert.equal(f.owner.effects.size, writes);
    assert.equal(f.owner.lookups.length, 2);
    assert.equal(f.studio.counts.actionPosts, 1);
  });
}

test('unsettled, mismatched, untrusted and timed-out lookups keep a single write unknown', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const operationId = 'lost-return';
  const tools = f.open();
  await assert.rejects(tools.run(operationId, params(), async (native, scope) => {
    assert.ok(Object.isFrozen(scope));
    await f.owner.write(native, scope);
    throw new Error('Lost response after the write');
  }), { code: 'OUTCOME_UNKNOWN' });
  tools.close();
  const reopened = f.open(false, async ({ signal, ...request }) => {
    if (f.owner.control.reply === 'timeout') return new Promise(() => {});
    return f.owner.query({ ...request, signal });
  });
  for (const reply of ['partial', 'unsettled', 'digest', 'key', 'scope', 'no-reference', 'timeout']) {
    f.owner.control.reply = reply;
    assert.equal((await reopened.reconcile(operationId, params())).outcome, 'unknown', reply);
    assert.equal(f.studio.confirmations.size, 0, reply);
    await assert.rejects(reopened.run(operationId, params(), noResend), { code: 'OUTCOME_UNKNOWN' });
  }
  f.owner.control.reply = 'complete';
  assert.equal((await reopened.reconcile(operationId, params())).outcome, 'committed');
  assert.equal(f.owner.submissions.length, 1);
  assert.equal(f.owner.effects.size, 1);
  assert.equal(f.studio.counts.actionPosts, 1);
});

test('a v1 receipt still verifies and cannot satisfy a v2 binding', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const scope = { org_id: 'legacy-org', action_id: 'legacy-action', resource_id: resourceId, input_digest: 'a'.repeat(64), key_id: sha256(spki) };
  const claims = { ...scope, schema_version: OWNER_RECEIPT_SCHEMA, receipt_id: 'legacy-receipt',
    observed_at: new Date().toISOString(), complete: true, final: true, outcome: 'committed' };
  const receipt = { claims, signature: sign(null, ownerReceiptPayload(claims), privateKey).toString('base64') };
  assert.equal(verifyOwnerReceipt(receipt, scope, spki.toString('base64')), true);
  assert.equal(verifyOwnerReceipt(receipt, { ...scope, schema_version: OWNER_CLOSURE_RECEIPT_SCHEMA }, spki.toString('base64')), false);
});

test('offline verification rejects changes to the owner closure even after rehashing the bundle', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const pin = spki.toString('base64');
  const actionId = `act_${'a'.repeat(64)}`;
  const resource = { resource_id: resourceId, input_digest: 'b'.repeat(64), key_id: sha256(spki) };
  const observedAt = new Date().toISOString();
  const original = { status: 'failed', timestamp_start: observedAt, timestamp_end: observedAt,
    error_message: 'Lost reply', route_decision: 'allow', approval_decision: null };
  const proof = { schema_version: 'osuite.proof_bundle.v1', route_decision: original.route_decision,
    action_envelope: { schema_version: 'osuite.action_envelope.v1', action_id: actionId, org_id: 'org-native',
      runtime_family: 'sdk_tool_runtime', adapter_mode: 'sdk_wrapper',
      native_resource: { ...resource, receipt_schema: OWNER_CLOSURE_RECEIPT_SCHEMA },
      input_summary: JSON.stringify({ osuite_native_call: { schema_version: 'osuite.native_tool_call.v1', input_digest: resource.input_digest } }) },
    execution: { status: original.status, timestamp_end: observedAt }, outcome: { status: original.status, timestamp_end: observedAt } };
  const rehash = proof => { proof.manifest = { digest: `sha256:${sha256(canonicalJson(proofManifestPayload(proof)))}` }; };
  rehash(proof);
  const claims = { ...resource, ...ownerClosureContext(proof.manifest.digest, original),
    schema_version: OWNER_CLOSURE_RECEIPT_SCHEMA, org_id: 'org-native', action_id: actionId, receipt_id: 'owner-1',
    complete: true, final: true, observed_at: observedAt, outcome: 'committed', resource_reference: 'ledger:21' };
  proof.outcome.native_owner_receipt = { claims, signature: sign(null, ownerReceiptPayload(claims), privateKey).toString('base64') };
  proof.outcome.native_owner_closure = buildOwnerClosure(claims, original);
  rehash(proof);
  assert.deepEqual(verifyNativeOwnerClosure(proof, pin), { verified: true, actionId, inputDigest: resource.input_digest,
    outcome: 'committed', resourceReference: 'ledger:21' });
  assert.equal(verifyNativeOwnerClosure(proof, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')).verified, false);
  for (const tamper of [
    outcome => { outcome.native_owner_receipt.claims.resource_reference = 'ledger:22'; },
    outcome => { outcome.native_owner_receipt.claims.observed_at = '2000-01-01T00:00:00.000Z'; },
    outcome => { outcome.native_owner_closure.original.error_message = 'Different error'; },
    outcome => { outcome.native_owner_closure.authentication.method = 'workspace'; },
    outcome => { outcome.native_owner_closure.previous_proof_digest = `sha256:${'1'.repeat(64)}`; },
    outcome => { outcome.native_owner_closure.closed_by.resource_id = 'another-ledger'; },
    (_outcome, bundle) => { bundle.risk_result = { risk_score: 12 }; },
    (_outcome, bundle) => { bundle.action_envelope.action_id = `act_${'c'.repeat(64)}`; },
  ]) {
    const changed = structuredClone(proof);
    tamper(changed.outcome, changed);
    rehash(changed);
    assert.equal(verifyNativeOwnerClosure(changed, pin).verified, false);
  }
});
