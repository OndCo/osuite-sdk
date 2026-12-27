import { afterAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_CHECKPOINT_SCOPE, NATIVE_CHECKPOINT_TYPE, NATIVE_PROOF_TYPE, NATIVE_PACKAGE_SCHEMA, NATIVE_RANGE_RECORD_SCHEMA,
  NATIVE_RANGE_PREDICATE, NATIVE_RANGE_CHECKPOINT_TYPE, NATIVE_RANGE_CHECKPOINT_SCHEMA,
  NATIVE_HYBRID_PROOF_TYPE, NATIVE_HYBRID_RECORD_SCHEMA, NATIVE_HYBRID_PACKAGE_SCHEMA,
  NATIVE_HYBRID_RANGE_CHECKPOINT_SCHEMA, NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE,
  nativeProofRoot, nativeRangeHead, signNativeEvidence, verifyNativeProofCohort, verifyNativeProofPackage, witnessNativeCheckpoint,
} from '../../sdk/native-proof.mjs';
import { hybridPublicTrust, hybridSigner, signHybridEvidence, supportsHybridReceipts } from '../../sdk/receipt-crypto.mjs';
import { signNativeRuntimeCall } from '../../sdk/governed-tools/native-evidence.mjs';
import { canonicalJson, sha256 } from '../../sdk/runtime/protocol.mjs';
import { keyPin } from '../../sdk/governed-tools/dsse.mjs';
import { buildOwnerClosure, OWNER_CLOSURE_RECEIPT_SCHEMA, ownerClosureContext, ownerReceiptPayload } from '../../sdk/governed-tools/owner-receipt.mjs';
import { proofManifestPayload } from '../../sdk/governed-tools/proof-digest.mjs';

const keys = Object.fromEntries(['proof', 'checkpoint', 'witness', 'owner', 'replacement'].map(name => [name, generateKeyPairSync('ed25519')]));
keys.runtime = generateKeyPairSync('rsa', { modulusLength: 2048 });
const spki = name => keys[name].publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const pin = name => keyPin(keys[name].privateKey);
const scope = { org_id: 'fixture-org', log_id: '9e72eff9-cf74-4d80-8880-e622931a20d9', first_position: 1, last_position: 3 };
const agentId = 'runtime-agent';
const resourceId = 'ledger';
const roots = { proof: spki('proof'), checkpoint: spki('checkpoint'),
  owners: [{ resource_id: resourceId, public_key: spki('owner') }],
  runtimes: [{ agent_id: agentId, public_key: spki('runtime') }] };
const timestamp = '2026-01-01T00:00:00.000Z';
const statementType = 'https://in-toto.io/Statement/v1';
const decode = envelope => JSON.parse(Buffer.from(envelope.payload, 'base64').toString());
const seal = (statement, signer = pin('proof')) => ({ schema_version: NATIVE_RANGE_RECORD_SCHEMA,
  proof_signing: signer ? 'signed' : 'not_configured', runtime_signing: statement.predicate.proof_bundle.action_envelope.native_runtime_signing?.status ?? 'missing',
  payload_sha256: sha256(canonicalJson(statement)), dsse_envelope: signNativeEvidence(NATIVE_PROOF_TYPE, statement, signer) });

function setManifest(proof) {
  proof.manifest = { digest: `sha256:${sha256(canonicalJson(proofManifestPayload(proof)))}` };
}

function makeRecord(position, outcome, exportScope = scope) {
  const orgId = exportScope.org_id;
  const identity = sha256(`${orgId}/${position}`);
  const actionId = `act_${identity}`;
  const marker = { schema_version: 'osuite.native_tool_call.v1', input_digest: sha256(`${position}`),
    binding_digest: sha256('binding'), operation_digest: sha256(`op-${position}`) };
  const runtime = signNativeRuntimeCall({ orgId, agentId,
    privateKeyBase64: Buffer.from(keys.runtime.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64') },
  { actionId, inputDigest: marker.input_digest, bindingDigest: marker.binding_digest, operationDigest: marker.operation_digest });
  const resource = { resource_id: resourceId, input_digest: marker.input_digest, key_id: pin('owner').id };
  const observation = { status: 'completed', timestamp_start: timestamp, timestamp_end: timestamp,
    error_message: null, route_decision: 'allow', approval_decision: null };
  const proof = {
    schema_version: 'osuite.proof_bundle.v1', route_decision: 'allow',
    action_envelope: { schema_version: 'osuite.action_envelope.v1', action_id: actionId, org_id: orgId, agent_id: agentId,
      runtime_family: 'sdk_tool_runtime', adapter_mode: 'sdk_wrapper', native_resource: { ...resource, receipt_schema: OWNER_CLOSURE_RECEIPT_SCHEMA },
      input_summary: JSON.stringify({ osuite_native_call: marker }), native_runtime_signing: { status: 'signed', dsse_envelope: runtime } },
    execution: { status: observation.status, timestamp_end: timestamp }, outcome: { status: observation.status },
  };
  setManifest(proof);
  const claims = { ...resource, ...ownerClosureContext(proof.manifest.digest, observation),
    schema_version: OWNER_CLOSURE_RECEIPT_SCHEMA, org_id: orgId, action_id: actionId, receipt_id: `owner-${position}`,
    complete: true, final: true, observed_at: timestamp, outcome, resource_reference: outcome === 'committed' ? `ledger:${position}` : null };
  proof.outcome.native_owner_receipt = { claims, signature: sign(null, ownerReceiptPayload(claims), keys.owner.privateKey).toString('base64') };
  proof.outcome.native_owner_closure = buildOwnerClosure(claims, observation);
  setManifest(proof);
  return seal({ _type: statementType, predicateType: NATIVE_RANGE_PREDICATE,
    subject: [{ name: actionId, digest: { sha256: proof.manifest.digest.slice(7) } }],
    predicate: { org_id: orgId, action_id: actionId, agent_id: agentId, log_id: exportScope.log_id, position,
      observation, created_at: timestamp, proof_bundle: proof } });
}

const records = [makeRecord(1, 'committed'), makeRecord(2, 'absent'), makeRecord(3, 'committed')];
const pack = records => ({ schema_version: NATIVE_PACKAGE_SCHEMA, records });
const candidateFor = (records, range = scope) => signNativeEvidence(NATIVE_RANGE_CHECKPOINT_TYPE, {
  schema_version: NATIVE_RANGE_CHECKPOINT_SCHEMA, scope: range, count: records.length, head: nativeRangeHead(records, range),
}, pin('checkpoint'));
const candidate = candidateFor(records);
const witnessOptions = (bundles, range = scope) => ({ bundles, scope: range,
  checkpointPublicKey: spki('checkpoint'), witnessPrivateKey: keys.witness.privateKey });
const witnessed = witnessNativeCheckpoint(candidate, witnessOptions(pack(records)));
const verify = (altered = records, changes = {}) => verifyNativeProofPackage({
  bundles: pack(altered), roots, checkpoint: witnessed, witnessPublicKey: spki('witness'), ...changes,
});
function rewrite(change, signer, index = 0) {
  const statement = decode(records[index].dsse_envelope);
  change(statement.predicate, statement);
  return records.map((record, i) => i === index ? seal(statement, signer) : record);
}
const witnessRecords = altered => witnessNativeCheckpoint(candidateFor(altered), witnessOptions(altered));
function rehashStatement(p, statement) {
  setManifest(p.proof_bundle);
  statement.subject[0].digest.sha256 = p.proof_bundle.manifest.digest.slice(7);
}

describe('independently witnessed native proof', () => {
  it.skipIf(!supportsHybridReceipts())('checks a hybrid range across independent exports and rejects a corrupted record or checkpoint', () => {
    const proof = hybridSigner('proof', keys.proof.privateKey, generateKeyPairSync('ml-dsa-65').privateKey);
    const checkpoint = hybridSigner('checkpoint', keys.checkpoint.privateKey, generateKeyPairSync('ml-dsa-65').privateKey);
    const trust = hybridPublicTrust([proof, checkpoint]);
    const hybridRecords = () => records.map(record => ({ ...record, schema_version: NATIVE_HYBRID_RECORD_SCHEMA,
      dsse_envelope: signHybridEvidence(NATIVE_HYBRID_PROOF_TYPE, decode(record.dsse_envelope), proof) }));
    const original = hybridRecords();
    const exported = hybridRecords();
    expect(original[0].dsse_envelope.signatures[1].sig === exported[0].dsse_envelope.signatures[1].sig).toBe(false);
    const schema = NATIVE_HYBRID_RANGE_CHECKPOINT_SCHEMA;
    const head = nativeRangeHead(original, scope, schema);
    expect(nativeRangeHead(exported, scope, schema)).toBe(head);
    const candidate = signHybridEvidence(NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE, {
      schema_version: schema, scope, count: original.length, head,
    }, checkpoint);
    const bundles = { schema_version: NATIVE_HYBRID_PACKAGE_SCHEMA, records: exported };
    const witnessArgs = { bundles, scope, hybridTrust: trust, witnessPrivateKey: keys.witness.privateKey };
    const witnessed = witnessNativeCheckpoint(candidate, witnessArgs);
    const verifyOptions = { bundles, scope, checkpoint: witnessed, roots: { ...roots, hybrid: trust },
      witnessPublicKey: spki('witness'), requireHybrid: true };
    expect(verifyNativeProofPackage(verifyOptions)).toMatchObject({ verified: true, count: 3 });
    const changed = structuredClone(bundles);
    changed.records[0].dsse_envelope.signatures[1].sig = Buffer.alloc(3309).toString('base64');
    const rejected = verifyNativeProofPackage({ ...verifyOptions, bundles: changed });
    expect(rejected.verified).toBe(false);
    expect(rejected.records[0].reasons).toContain('INVALID_ML_DSA_65_SIGNATURE');
    expect(() => witnessNativeCheckpoint(candidate, { ...witnessArgs, bundles: changed })).toThrow('INVALID_ML_DSA_65_SIGNATURE');
    const incomplete = { ...candidate, signatures: candidate.signatures.slice(0, 1) };
    expect(() => witnessNativeCheckpoint(incomplete, witnessArgs)).toThrow('HYBRID_SIGNATURE_MISSING');
  });

  it('reports each owner finding and verifies the full range with pinned keys', () => {
    const result = verify();
    expect(JSON.stringify(result)).toBe(JSON.stringify({ verified: true, scope: decode(candidate).scope, reasons: [], count: 3,
      outcomes: { committed: 2, absent: 1, unknown: 0 }, evidenceClasses: { resource_signed: 3, keyed_readback: 0 },
      records: records.map((record, index) => ({ index, position: index + 1, action_id: decode(record.dsse_envelope).predicate.action_id,
        outcome: index === 1 ? 'absent' : 'committed', verified: true, reasons: [], evidence_class: 'resource_signed' })) }));
  });

  it('accepts a signed refusal without an owner finding and rejects one that contradicts its own record', () => {
    const decided_at = '2026-01-01T00:01:00.000Z';
    const refuse = change => {
      const altered = rewrite((p, statement) => {
        const { proof_bundle: proof, observation } = p;
        const { input_digest } = proof.action_envelope.native_resource;
        const state = { status: 'blocked', timestamp_end: decided_at };
        Object.assign(observation, state, { error_message: 'Above limit.', route_decision: 'block' });
        Object.assign(proof, { proof_kind: 'non_execution_proof', completeness_status: 'complete', route_decision: 'block',
          policy_snapshot: { effective_decision: 'deny', effective_rule_metadata: [{ rule_id: 'limit', rule_type: 'threshold', outcome_action: 'block' }] },
          approvals: [], approval_receipts: [], execution: state, outcome: { ...state, non_execution: { source: 'policy', decision: 'deny',
            action_id: p.action_id, input_digest, input_digest_kind: 'tool_input', actor_id: 'osuite_workspace_guard',
            decided_at, reason: 'Above limit.', guard_decision_id: 'guard-1', rule_ids: ['limit'], previous_proof_digest: null } } });
        change?.(proof.outcome.non_execution);
        rehashStatement(p, statement);
      });
      return verify(altered, { checkpoint: witnessRecords(altered) });
    };
    const result = refuse();
    expect(result).toMatchObject({ verified: true, outcomes: { committed: 1, absent: 1, unknown: 0, refused: 1 } });
    expect(result.records[0]).toMatchObject({ outcome: 'refused', refusal: { source: 'policy', actor_id: 'osuite_workspace_guard', decided_at } });
    expect(refuse(denial => { denial.input_digest = sha256('other'); }).records[0].reasons).toEqual(['INVALID_REFUSAL']);
  });

  it.each([
    ['removed record', [records[0], records[2]], 'INCOMPLETE_RANGE'],
    ['duplicated record', [records[0], records[0], records[2]], 'DUPLICATE_RECORD'],
    ['reordered records', [records[1], records[0], records[2]], 'RECORD_OUT_OF_ORDER'],
  ])('rejects %s', (_, altered, reason) => {
    const result = verify(altered);
    expect(result.verified).toBe(false);
    expect(result.reasons).toContain('CHECKPOINT_HEAD_MISMATCH');
    expect([...result.reasons, ...result.records.flatMap(record => record.reasons)]).toContain(reason);
  });

  it.each([
    ['payload', p => { p.proof_bundle.action_envelope.input_summary = '{}'; }],
    ['actor', p => { p.agent_id = 'substituted-actor'; }],
    ['owner receipt', p => { p.proof_bundle.outcome.native_owner_receipt.claims.receipt_id = 'changed'; }],
  ])('rejects changed %s', (_, change) => {
    const altered = structuredClone(records);
    const statement = decode(altered[0].dsse_envelope);
    change(statement.predicate);
    altered[0].dsse_envelope.payload = Buffer.from(canonicalJson(statement)).toString('base64');
    altered[0].payload_sha256 = sha256(canonicalJson(statement));
    const result = verify(altered);
    expect(result.verified).toBe(false);
    expect(result.records[0].reasons).toContain('INVALID_PROOF_SIGNATURE');
  });

  it('rejects a changed export rehashed and signed again by Studio', () => {
    const altered = rewrite(p => { p.created_at = '2026-01-02T00:00:00.000Z'; });
    const result = verify(altered);
    expect(result.records[0].verified).toBe(true);
    expect(result).toMatchObject({ verified: false, reasons: ['CHECKPOINT_HEAD_MISMATCH'] });
  });

  it('rejects a rehashed and witnessed record with a changed owner signature or scope', () => {
    const altered = rewrite((p, statement) => {
      p.proof_bundle.outcome.native_owner_receipt.claims.input_digest = sha256('foreign input');
      rehashStatement(p, statement);
    }, undefined, 1);
    const result = verify(altered, { checkpoint: witnessRecords(altered) });
    expect(result.records[1]).toMatchObject({ outcome: 'unknown', verified: false, reasons: ['INVALID_OWNER_CLOSURE'] });
    expect(result.verified).toBe(false);
  });

  it('reports absent and missing runtime DSSE signing', () => {
    const empty = rewrite((p, statement) => {
      p.proof_bundle.action_envelope.native_runtime_signing.dsse_envelope.signatures = [];
      rehashStatement(p, statement);
    });
    const unconfigured = rewrite((p, statement) => {
      p.proof_bundle.action_envelope.native_runtime_signing = { status: 'not_configured' };
      rehashStatement(p, statement);
    }, null);
    expect(verify(empty, { checkpoint: witnessRecords(empty) }).records[0].reasons).toContain('RUNTIME_SIGNATURE_MISSING');
    expect(verify(unconfigured, { checkpoint: witnessRecords(unconfigured) }).records[0].reasons).toEqual(expect.arrayContaining([
      'RUNTIME_SIGNING_NOT_CONFIGURED', 'PROOF_SIGNING_NOT_CONFIGURED',
    ]));
    const outer = structuredClone(records);
    outer[0].dsse_envelope.signatures = [];
    expect(verify(outer).records[0].reasons).toContain('PROOF_SIGNATURE_MISSING');
  });

  it('rejects a substituted proof, checkpoint, witness, owner or runtime key', () => {
    const wrong = spki('replacement');
    const wrongRuntime = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
    expect(verify(records, { roots: { ...roots, proof: wrong } }).records[0].reasons).toContain('INVALID_PROOF_SIGNATURE');
    expect(verify(records, { roots: { ...roots, checkpoint: wrong } }).reasons).toContain('INVALID_STUDIO_CHECKPOINT');
    expect(verify(records, { witnessPublicKey: wrong }).reasons).toContain('INVALID_WITNESS_SIGNATURE');
    expect(verify(records, { roots: { ...roots, owners: [{ resource_id: resourceId, public_key: wrong }] } }).records[0].reasons).toContain('INVALID_OWNER_KEY');
    expect(verify(records, { roots: { ...roots, runtimes: [{ agent_id: agentId, public_key: wrongRuntime }] } }).records[0].reasons).toContain('INVALID_RUNTIME_SIGNATURE');
    expect(verify(records, { checkpoint: candidate }).reasons).toContain('INVALID_WITNESS_SIGNATURE');
    expect(() => witnessNativeCheckpoint(candidate, { ...witnessOptions(records), witnessPrivateKey: keys.checkpoint.privateKey }))
      .toThrow('WITNESS_MUST_USE_OWN_KEY');
  });

  it.each([
    { ...scope, org_id: 'another-workspace' },
    { ...scope, first_position: 2, last_position: 4 },
    { ...scope, log_id: '2f88eff9-cf74-4d80-8880-e622931a20d9' },
  ])('binds the witnessed range to $org_id, $log_id and $first_position', other => {
    const otherRecords = Array.from({ length: 3 }, (_, i) => makeRecord(other.first_position + i, 'absent', other));
    const otherCandidate = candidateFor(otherRecords, other);
    const checkpoint = witnessNativeCheckpoint(otherCandidate, witnessOptions(otherRecords, other));
    expect(verify(records, { checkpoint }).verified).toBe(false);
    expect(verify(records, { checkpoint }).records.some(record => record.reasons.includes('RECORD_OUTSIDE_CHECKPOINT'))).toBe(true);
    expect(verify(otherRecords, { checkpoint, scope }).reasons).toContain('CHECKPOINT_SCOPE_MISMATCH');
    expect(() => witnessNativeCheckpoint(otherCandidate, witnessOptions(otherRecords))).toThrow('CHECKPOINT_SCOPE_MISMATCH');
  });

  it('verifies a legacy native cohort with the existing verifier', () => {
    const action = `act_${'a'.repeat(64)}`;
    const statement = { _type: statementType, predicateType: 'https://osuite.ai/attestations/native-tool/v1',
      subject: [{ name: action, digest: { sha256: sha256('proof') } }],
      predicate: { action_id: action, org_id: scope.org_id, created_at: timestamp, input_digest: sha256('input'),
        binding_digest: sha256('binding'), outcome: 'unknown', owner_receipt: null } };
    const payload = sha256(canonicalJson(statement));
    const legacy = signNativeEvidence(NATIVE_CHECKPOINT_TYPE, { schema_version: 'osuite.native_checkpoint.v1',
      scope: NATIVE_CHECKPOINT_SCOPE, org_id: scope.org_id, from: timestamp, to: '2026-01-02T00:00:00.000Z', count: 1,
      root: nativeProofRoot([[action, payload]]) }, pin('checkpoint'));
    expect(verifyNativeProofCohort([{ schema_version: 'osuite.native_proof.v1', payload_sha256: payload,
      dsse_envelope: signNativeEvidence(NATIVE_PROOF_TYPE, statement, pin('proof')) }], roots, legacy).verified).toBe(true);
  });
});

const directory = mkdtempSync(join(tmpdir(), 'osuite-checkpoint-cli-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it('stores a countersigned checkpoint and verifies it from separate files', () => {
  const file = (name, value) => {
    const location = join(directory, name);
    writeFileSync(location, typeof value === 'string' ? value : JSON.stringify(value));
    return location;
  };
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../../sdk/cli.js', import.meta.url)),
    'checkpoint', ...args], { cwd: directory, encoding: 'utf8' });
  const bundles = file('bundles.json', pack(records));
  const candidateFile = file('candidate.json', candidate);
  const checkpoint = join(directory, 'witnessed.json');
  const expected = file('scope.json', scope);
  const customerKey = file('witness.pem', keys.witness.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const checkpointKey = file('checkpoint.pub', spki('checkpoint'));
  const witnessArgs = ['witness', '--bundles', bundles, '--candidate', candidateFile, '--scope', expected,
    '--checkpoint-key', checkpointKey, '--witness-key', customerKey, '--out', checkpoint];
  expect(cli(...witnessArgs).status).toBe(0);
  expect(JSON.parse(readFileSync(checkpoint, 'utf8'))).toEqual(witnessed);
  expect(cli(...witnessArgs).status).toBe(1);
  const verifyArgs = ['verify', '--checkpoint', checkpoint, '--keys', file('roots.json', roots),
    '--witness-key', file('witness.pub', spki('witness'))];
  const verified = cli(...verifyArgs, '--bundles', bundles);
  expect(verified.status).toBe(0);
  expect(JSON.parse(verified.stdout)).toEqual(verify());
  const failed = cli(...verifyArgs, '--bundles', file('reduced.json', pack(records.slice(1))));
  expect(failed.status).toBe(1);
  expect(JSON.parse(failed.stdout).reasons).toContain('INCOMPLETE_RANGE');
});
