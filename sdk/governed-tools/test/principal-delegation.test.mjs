import { generateKeyPairSync } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { NATIVE_PROOF_TYPE, signNativeEvidence, verifyNativePrincipalRecord, verifyPrincipalDelegation } from '../../native-proof.mjs';
import { canonicalJson, sha256 } from '../../runtime/protocol.mjs';
import { keyPin } from '../dsse.mjs';
import { signNativeRuntimeCall } from '../native-evidence.mjs';
import { principalDelegationDigest } from '../principal-delegation.mjs';
import { principalFixture } from './principal-delegation.fixture.mjs';

const f = principalFixture();
const chain = f.makeChain();
const target = f.targetFor(chain);
const verify = (chain = f.makeChain(), overrides = {}) => verifyPrincipalDelegation({
  ...f, chain, target: f.targetFor(chain), checkedAt: f.time(0), ...overrides,
});
const reason = code => ({ verified: false, code: `PRINCIPAL_DELEGATION_${code}` });

test('verifies a user grant through a planner and approver to the actual executor', () => {
  assert.deepEqual(verify(chain), { verified: true, origin: f.user, chain_digest: target.chain_digest, expires_at: f.last.expires_at });
});

test('verifies a service origin and supports an exact-object grant directly to the executor', () => {
  const service = principalFixture({ originType: 'service' });
  const chains = service.makeChain({ grantChanges: { subject: service.executor, scope: service.last.scope } });
  chains.hops = [];
  assert.equal(verifyPrincipalDelegation({ ...service, chain: chains, target: service.targetFor(chains), checkedAt: service.time(0) }).verified, true);
});

for (const [name, input, overrides, code] of [
  ['missing grant', { hops: [] }, {}, 'MISSING'],
  ['malformed envelope', { ...chain, hops: [null] }, {}, 'INVALID'],
  ['expired hop', chain, { checkedAt: f.last.expires_at }, 'EXPIRED'],
  ['grant not yet effective', chain, { checkedAt: f.time(-60001) }, 'NOT_YET_VALID'],
  ['foreign grant', f.makeChain({ grantChanges: { org_id: 'workspace-b' } }), {}, 'CROSS_WORKSPACE'],
  ['foreign middle hop', f.makeChain({ firstChanges: { org_id: 'workspace-b' } }), {}, 'CROSS_WORKSPACE'],
  ['different object', chain, { target: { ...target, object_id: 'invoice-999' } }, 'OBJECT_MISMATCH'],
  ['different resource', chain, { target: { ...target, resource_id: 'different-ledger' } }, 'OBJECT_MISMATCH'],
  ['missing operation permission', chain, { target: { ...target, action_type: 'delete' } }, 'PERMISSION_MISSING'],
  ['missing workspace root entitlement', chain, { origins: [] }, 'PERMISSION_MISSING'],
  ['grant exceeds workspace root entitlement', chain, { origins: [{ ...f.origins[0], scope: f.last.scope }] }, 'PERMISSION_MISSING'],
  ['revoked grant', chain, { revokedDigests: [principalDelegationDigest(chain.grant)] }, 'REVOKED'],
  ['revoked hop', chain, { revokedDigests: [principalDelegationDigest(chain.hops[0])] }, 'REVOKED'],
  ['wrong executor', chain, { agentId: 'planner' }, 'RUNTIME_MISMATCH'],
  ['reordered hops', { ...chain, hops: chain.hops.toReversed() }, {}, 'BROKEN_CHAIN'],
  ['spliced hop', { ...chain, hops: [chain.hops[0], f.makeChain().hops[1]] }, {}, 'BROKEN_CHAIN'],
  ['removed intermediate hop', { ...chain, hops: chain.hops.slice(1) }, {}, 'BROKEN_CHAIN'],
  ['widened object scope', f.makeChain({ lastChanges: { scope: f.claims.scope } }), {}, 'BROKEN_CHAIN'],
  ['widened action scope', f.makeChain({ lastChanges: { scope: { ...f.last.scope, actions: ['api', 'read'] } } }), {}, 'BROKEN_CHAIN'],
  ['widened expiry', f.makeChain({ lastChanges: { expires_at: f.time(100000) } }), {}, 'BROKEN_CHAIN'],
  ['cycle', f.makeChain({ lastChanges: { subject: f.user } }), {}, 'BROKEN_CHAIN'],
  ['wrong hop signer', f.makeChain({ firstSigner: f.keys[2].privateKey }), {}, 'INVALID_SIGNATURE'],
  ['substituted out-of-band origin key', chain, { principals: [{ ...f.principals[0], public_key: f.principals[1].public_key },
    ...f.principals.slice(1)] }, 'INVALID_SIGNATURE'],
]) test(`rejects ${name}`, () => assert.deepEqual(verify(input, overrides), reason(code)));

const proof = generateKeyPairSync('ed25519');
const executor = generateKeyPairSync('ed25519');
const publicKey = key => key.publicKey.export({ type: 'spki', format: 'pem' });
const roots = { proof: publicKey(proof), principals: f.principals, origins: f.origins,
  runtimes: [{ agent_id: f.agentId, org_id: f.orgId, public_key: publicKey(executor) }] };
const identity = sha256('native delegation offline test');
const actionId = `act_${identity}`;
const marker = { schema_version: 'osuite.native_tool_call.v1', operation_digest: identity, binding_digest: identity,
  input_digest: identity, principal_delegation: target };
const runtime = signNativeRuntimeCall({ ...f,
  privateKeyBase64: Buffer.from(executor.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64') },
{ actionId, inputDigest: identity, bindingDigest: identity, operationDigest: identity, principalTarget: target });
const predicate = { action_id: actionId, org_id: f.orgId, agent_id: f.agentId, action_type: target.action_type, input_digest: identity,
  input_summary: { osuite_native_call: marker }, native_runtime_signing: { status: 'signed', dsse_envelope: runtime },
  principal_evidence: { checked_at: f.time(0), expires_at: f.last.expires_at, chain_digest: target.chain_digest, chain } };

function record(change = () => {}) {
  const value = structuredClone(predicate);
  change(value);
  const statement = { _type: 'https://in-toto.io/Statement/v1', predicateType: 'https://osuite.ai/attestations/native-tool/v1',
    subject: [{ name: actionId, digest: { sha256: identity } }], predicate: value };
  return { schema_version: 'osuite.native_proof.v1', payload_sha256: sha256(canonicalJson(statement)),
    dsse_envelope: signNativeEvidence(NATIVE_PROOF_TYPE, statement, keyPin(proof.privateKey)) };
}

test('verifies a signed single-action export using only pinned keys and entitlements', () => {
  assert.deepEqual(verifyNativePrincipalRecord(record(), roots), { ...verify(chain), checked_at: f.time(0),
    action_id: actionId, org_id: f.orgId, agent_id: f.agentId, resource_id: target.resource_id,
    object_id: target.object_id, action_type: target.action_type });
});

test('checks independent revocations at the recorded time and preserves valid historical evidence', () => {
  const revoke = time => ({ ...roots, principalRevocations: [
    { org_id: 'workspace-b', revoked_at: f.time(-1), link_digest: principalDelegationDigest(chain.grant) },
    { org_id: f.orgId, revoked_at: time, link_digest: principalDelegationDigest(chain.hops[0]) },
  ] });
  assert.equal(verifyNativePrincipalRecord(record(), revoke(f.time(1))).verified, true);
  assert.deepEqual(verifyNativePrincipalRecord(record(), revoke(f.time(0))), reason('REVOKED'));
});

for (const [name, mutate, code] of [
  ['changed chain with original commitment', p => { p.principal_evidence.chain = f.makeChain(); }, 'PRINCIPAL_DELEGATION_INVALID'],
  ['stripped evidence', p => { delete p.principal_evidence; }, 'PRINCIPAL_DELEGATION_MISSING'],
  ['changed recipient', p => { p.agent_id = 'planner'; }, 'INVALID_RUNTIME_SIGNATURE'],
  ['changed object', p => { p.input_summary.osuite_native_call.principal_delegation.object_id = 'different'; }, 'INVALID_RUNTIME_SIGNATURE'],
  ['backdated decision', p => { p.principal_evidence.checked_at = f.time(-60001); }, 'PRINCIPAL_DELEGATION_NOT_YET_VALID'],
]) test(`native proof verifier rejects ${name} even with a fresh Studio signature`, () => {
  assert.deepEqual(verifyNativePrincipalRecord(record(mutate), roots), { verified: false, code });
});
