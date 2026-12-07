import { createPrivateKey, verify } from 'node:crypto';
import { canonicalJson, isObject, safeId, sha256 } from './runtime/protocol.mjs';
import { exactFields, keyPin, openDsse, publicKeyPin, signDsse } from './governed-tools/dsse.mjs';
import { nativeRuntimeKeyPin, verifyNativeRuntimeCall } from './governed-tools/native-evidence.mjs';
import { isPrincipalLinkDigest, verifyPrincipalDelegation } from './governed-tools/principal-delegation.mjs';
import { ownerClosureObservation, ownerReceiptKey, verifyOwnerClosure, verifyOwnerReceipt,
  OWNER_CLOSURE_RECEIPT_SCHEMA } from './governed-tools/owner-receipt.mjs';
import { proofManifestPayload } from './governed-tools/proof-digest.mjs';
import { openHybridEvidence } from './receipt-crypto.mjs';

export { OWNER_CLOSURE_RECEIPT_SCHEMA, ownerReceiptPayload } from './governed-tools/owner-receipt.mjs';
export { verifyPrincipalDelegation } from './governed-tools/principal-delegation.mjs';

export const NATIVE_PROOF_TYPE = 'application/vnd.in-toto+json';
export const NATIVE_CHECKPOINT_TYPE = 'application/vnd.osuite.native-checkpoint+json';
export const NATIVE_CHECKPOINT_SCOPE = 'registered_native_tools';
export const NATIVE_RANGE_CHECKPOINT_TYPE = 'application/vnd.osuite.native-checkpoint.v2+json';
export const NATIVE_WITNESS_TYPE = 'application/vnd.osuite.witnessed-native-checkpoint.v1+json';
export const NATIVE_PACKAGE_SCHEMA = 'osuite.native_proof_package.v2';
export const NATIVE_RANGE_RECORD_SCHEMA = 'osuite.native_proof.v2';
export const NATIVE_RANGE_CHECKPOINT_SCHEMA = 'osuite.native_checkpoint.v2';
export const NATIVE_RANGE_PREDICATE = 'https://osuite.ai/attestations/native-tool/v2';
export const NATIVE_HYBRID_PROOF_TYPE = 'application/vnd.osuite.native-proof.v3+json';
export const NATIVE_HYBRID_CHECKPOINT_TYPE = 'application/vnd.osuite.native-checkpoint.hybrid.v1+json';
export const NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE = 'application/vnd.osuite.native-checkpoint.v3+json';
export const NATIVE_HYBRID_RECORD_SCHEMA = 'osuite.native_proof.v3';
export const NATIVE_HYBRID_PACKAGE_SCHEMA = 'osuite.native_proof_package.v3';
export const NATIVE_HYBRID_CHECKPOINT_SCHEMA = 'osuite.native_checkpoint.hybrid.v1';
export const NATIVE_HYBRID_RANGE_CHECKPOINT_SCHEMA = 'osuite.native_checkpoint.v3';
export const NATIVE_RANGE_LIMIT = 1000;
const hex = /^[0-9a-f]{64}$/;
const actionId = /^act_[0-9a-f]{64}$/;
const fail = code => ({ verified: false, code });
const proofDigest = payload => `sha256:${sha256(canonicalJson(payload))}`;

export function verifyNativeOwnerClosure(bundle, ownerPublicKey) {
  const exported = bundle?.export_type === 'osuite.proof_export.v1';
  const proof = exported ? bundle.proof_bundle : bundle;
  const outcome = proof?.outcome;
  const { native_owner_closure: closure, native_owner_receipt: receipt, ...priorOutcome } = outcome || {};
  if (!closure) return fail('OWNER_CLOSURE_MISSING');
  const envelope = proof.action_envelope;
  const resource = envelope?.native_resource;
  let marker;
  try { marker = JSON.parse(envelope.input_summary)?.osuite_native_call; } catch { return fail('INVALID_OWNER_CLOSURE'); }
  const scope = { ...resource, org_id: envelope.org_id, action_id: envelope.action_id };
  if (proof.schema_version !== 'osuite.proof_bundle.v1' || proof.derived_from_legacy
      || envelope.schema_version !== 'osuite.action_envelope.v1' || envelope.runtime_family !== 'sdk_tool_runtime'
      || envelope.adapter_mode !== 'sdk_wrapper' || !actionId.test(envelope.action_id || '')
      || resource?.receipt_schema !== OWNER_CLOSURE_RECEIPT_SCHEMA
      || marker?.schema_version !== 'osuite.native_tool_call.v1' || marker.input_digest !== resource.input_digest
      || !verifyOwnerClosure(closure, receipt, scope, ownerPublicKey)) return fail('INVALID_OWNER_CLOSURE');
  const original = closure.original;
  const payload = proofManifestPayload(proof);
  if (original.route_decision !== payload.routeDecision || original.status !== outcome.status
      || original.status !== payload.execution?.status || original.timestamp_end !== (payload.execution.timestamp_end ?? null)
      || proof.manifest?.digest !== proofDigest(payload)) return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  if (exported && (bundle.action_id !== scope.action_id || bundle.org_id !== scope.org_id
      || bundle.action?.action_id !== scope.action_id || bundle.action?.org_id !== scope.org_id
      || canonicalJson(ownerClosureObservation(bundle.action, payload.routeDecision)) !== canonicalJson(original))) {
    return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  }
  const prior = { ...payload, outcome: priorOutcome };
  if (proofDigest(prior) !== closure.previous_proof_digest) {
    // A later reviewer can append a separate confirmation.
    const { resource_confirmation: confirmation, ...beforeReview } = priorOutcome;
    if (confirmation?.source !== 'workspace_reviewer'
        || proofDigest({ ...prior, outcome: beforeReview }) !== closure.previous_proof_digest) return fail('OWNER_CLOSURE_CHAIN_MISMATCH');
  }
  return { verified: true, actionId: scope.action_id, inputDigest: scope.input_digest, outcome: receipt.claims.outcome,
    resourceReference: receipt.claims.resource_reference };
}

export { signDsse as signNativeEvidence };

function openLegacy(envelope, payloadType, pin) {
  if (!pin) return null;
  const { payload, signatures, payloadType: type } = envelope || {};
  if (!Array.isArray(signatures) || signatures.length !== 1) return null;
  const { keyid, sig } = signatures[0] || {};
  return openDsse({ payloadType: type, payload, signatures: [{ keyid, sig }] }, payloadType, pin);
}

export function nativeProofRoot(entries) {
  const ordered = [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return sha256(canonicalJson([NATIVE_CHECKPOINT_SCOPE, ordered]));
}

function validDelegation(predicate, issuers) {
  const authority = predicate.business_authority;
  if (authority?.schema_version !== 'osuite.business_authority.v2') return true;
  const assertion = authority.delegation_assertion;
  const claims = assertion?.claims;
  if (claims?.schema_version !== authority.schema_version || claims.kind !== 'delegated'
      || claims.org_id !== predicate.org_id || claims.principal_org_id !== predicate.org_id
      || claims.agent_id !== predicate.agent_id || claims.action_id !== predicate.action_id || claims.input_digest !== predicate.input_digest
      || !Array.isArray(claims.reviewer_roles) || !Array.isArray(predicate.approval_receipts)
      || !(Date.parse(claims.not_before) <= Date.parse(predicate.timestamp_start) && Date.parse(predicate.timestamp_start) < Date.parse(claims.expires_at))) return false;
  const pin = Array.isArray(issuers) && issuers.filter(root => root?.id === claims.issuer_id && root?.org_id === claims.org_id);
  const issuer = pin?.length === 1 ? ownerReceiptKey(pin[0].public_key) : null;
  if (!issuer || issuer.id !== authority.issuer_key_fingerprint || sha256(canonicalJson(claims)) !== authority.assertion_digest
      || typeof assertion.signature !== 'string' || assertion.signature.length !== 88) return false;
  const signature = Buffer.from(assertion.signature, 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== assertion.signature
      || !verify(null, Buffer.from(`${claims.schema_version}\n${canonicalJson(claims)}`), issuer.key, signature)) return false;
  const { credential_id, ...projected } = claims;
  if (Object.entries(projected).some(([name, value]) => canonicalJson(authority[name]) !== canonicalJson(value))) return false;
  return predicate.approval_receipts.filter(receipt => receipt?.source === 'workspace').every(receipt => {
    const review = receipt.reviewer_authority;
    return review?.org_id === predicate.org_id && review.grant_id === claims.grant_id && review.input_digest === predicate.input_digest
      && review.executor_agent_id === predicate.agent_id && review.assertion_digest === authority.assertion_digest
      && claims.reviewer_roles.includes(review.role) && receipt.action_id === predicate.action_id;
  });
}

export function verifyNativeProofCohort(records, roots, checkpoint) {
  const hybrid = checkpoint?.payloadType === NATIVE_HYBRID_CHECKPOINT_TYPE;
  const proofKey = hybrid ? null : ownerReceiptKey(roots?.proof);
  const checkpointKey = hybrid ? null : ownerReceiptKey(roots?.checkpoint);
  if (!Array.isArray(roots?.owners) || (!hybrid && (!proofKey || !checkpointKey || proofKey.id === checkpointKey.id))) {
    return fail('INVALID_TRUST_ROOTS');
  }
  const opened = hybrid ? openHybridEvidence(checkpoint, NATIVE_HYBRID_CHECKPOINT_TYPE, roots.hybrid, 'checkpoint')
    : openLegacy(checkpoint, NATIVE_CHECKPOINT_TYPE, checkpointKey);
  if (hybrid && !opened.verified) return opened;
  const scope = opened?.value;
  const from = Date.parse(scope?.from), to = Date.parse(scope?.to);
  if (scope?.schema_version !== (hybrid ? NATIVE_HYBRID_CHECKPOINT_SCHEMA : 'osuite.native_checkpoint.v1')
      || scope.scope !== NATIVE_CHECKPOINT_SCOPE
      || typeof scope.org_id !== 'string' || !scope.org_id || !(from < to) || !hex.test(scope.root || '')
      || !Number.isSafeInteger(scope.count) || scope.count < 0 || scope.count > 1000) return fail('INVALID_CHECKPOINT');
  if (!Array.isArray(records) || records.length !== scope.count) return fail('INCOMPLETE_COHORT');

  const seen = new Map();
  const outcomes = { committed: 0, absent: 0, unknown: 0 };
  for (const record of records) {
    if (hybrid && record?.schema_version !== NATIVE_HYBRID_RECORD_SCHEMA) return fail('HYBRID_REQUIRED');
    const decoded = hybrid ? openNativeReceipt(record, roots)
      : openLegacy(record?.dsse_envelope, NATIVE_PROOF_TYPE, proofKey);
    if (hybrid && !decoded.value) return decoded;
    const proofIds = hybrid ? decoded.keyids : [proofKey.id];
    const checkpointIds = hybrid ? opened.keyids : [checkpointKey.id];
    if (hybrid && proofIds.some(id => checkpointIds.includes(id))) return fail('INVALID_TRUST_ROOTS');
    const statement = decoded?.value, p = statement?.predicate, subject = statement?.subject;
    const created = Date.parse(p?.created_at);
    if (!decoded || record.schema_version !== (hybrid ? NATIVE_HYBRID_RECORD_SCHEMA : 'osuite.native_proof.v1')
        || decoded.digest !== record.payload_sha256
        || statement._type !== 'https://in-toto.io/Statement/v1' || statement.predicateType !== 'https://osuite.ai/attestations/native-tool/v1'
        || !Array.isArray(subject) || subject.length !== 1 || subject[0]?.name !== p?.action_id || !hex.test(subject[0]?.digest?.sha256 || '')
        || !actionId.test(p?.action_id || '') || p.org_id !== scope.org_id || !(created >= from && created < to)
        || !hex.test(p.input_digest || '') || !hex.test(p.binding_digest || '') || !['committed', 'absent', 'unknown'].includes(p.outcome)) return fail('INVALID_RECORD');
    if (seen.has(p.action_id)) return fail('DUPLICATE_RECORD');
    if (!validDelegation(p, roots.issuers)) return fail('INVALID_DELEGATION');
    const principal = checkPrincipalEvidence(p, p.input_summary?.osuite_native_call, roots);
    if (principal && !principal.verified) return principal;
    if (p.outcome === 'unknown') {
      if (p.owner_receipt !== null || p.owner_closure != null) return fail('INVALID_OWNER_RECEIPT');
    } else {
      const resource = p.native_resource;
      const pins = roots.owners.filter(root => root && resource && root.resource_id === resource.resource_id
        && ownerReceiptKey(root.public_key)?.id === resource.key_id);
      if (!resource || resource.input_digest !== p.input_digest || pins.length !== 1 || [...proofIds, ...checkpointIds].includes(resource.key_id)
          || p.owner_receipt?.claims?.outcome !== p.outcome) return fail('INVALID_OWNER_RECEIPT');
      const scope = { ...resource, org_id: p.org_id, action_id: p.action_id };
      const publicKey = pins[0].public_key;
      const valid = resource.receipt_schema === OWNER_CLOSURE_RECEIPT_SCHEMA
        ? verifyOwnerClosure(p.owner_closure, p.owner_receipt, scope, publicKey)
          && canonicalJson(p.owner_closure.original) === canonicalJson(ownerClosureObservation({
            ...p.execution, timestamp_start: p.timestamp_start,
          }, p.route_decision))
        : !p.owner_closure && verifyOwnerReceipt(p.owner_receipt, scope, publicKey, { startedAt: p.timestamp_start });
      if (!valid) return fail('INVALID_OWNER_RECEIPT');
    }
    seen.set(p.action_id, decoded.digest);
    outcomes[p.outcome]++;
  }
  if (nativeProofRoot(seen) !== scope.root) return fail('CHECKPOINT_MISMATCH');
  return { verified: true, count: seen.size, outcomes };
}

export function validNativeRange(first, last) {
  return Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first && last - first < NATIVE_RANGE_LIMIT;
}

function validRangeScope(scope) {
  return exactFields(scope, ['org_id', 'log_id', 'first_position', 'last_position']) && safeId(scope.org_id)
    && typeof scope.log_id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scope.log_id)
    && validNativeRange(scope.first_position, scope.last_position);
}

export function nativeRangeHead(records, scope, schema = NATIVE_RANGE_CHECKPOINT_SCHEMA) {
  let head = sha256(canonicalJson([schema, scope]));
  for (const record of records) {
    // v3 commits to the protected payload and metadata across independent randomized exports.
    let commitment = record;
    if (schema === NATIVE_HYBRID_RANGE_CHECKPOINT_SCHEMA) {
      const { dsse_envelope: { payloadType, payload }, ...metadata } = record;
      commitment = { ...metadata, dsse_envelope: { payloadType, payload } };
    }
    head = sha256(canonicalJson([head, sha256(canonicalJson(commitment))]));
  }
  return head;
}

function openRangeCheckpoint(candidate, pin, trust) {
  const hybrid = candidate?.payloadType === NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE;
  const opened = hybrid ? openHybridEvidence(candidate, NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE, trust, 'checkpoint')
    : pin && openDsse(candidate, NATIVE_RANGE_CHECKPOINT_TYPE, pin);
  const value = opened?.value;
  if (!exactFields(value, ['schema_version', 'scope', 'count', 'head'])
      || value.schema_version !== (hybrid ? NATIVE_HYBRID_RANGE_CHECKPOINT_SCHEMA : NATIVE_RANGE_CHECKPOINT_SCHEMA)
      || !validRangeScope(value.scope) || typeof value.head !== 'string' || !hex.test(value.head)
      || value.count !== value.scope.last_position - value.scope.first_position + 1) {
    return fail(opened?.code || 'INVALID_STUDIO_CHECKPOINT');
  }
  return { value, keyids: hybrid ? opened.keyids : [pin.id] };
}

function packageRecords(bundles, hybrid) {
  if (Array.isArray(bundles)) return bundles;
  return exactFields(bundles, ['schema_version', 'records'])
    && bundles.schema_version === (hybrid ? NATIVE_HYBRID_PACKAGE_SCHEMA : NATIVE_PACKAGE_SCHEMA)
    && Array.isArray(bundles.records) ? bundles.records : null;
}

export function witnessNativeCheckpoint(candidate, { bundles, checkpointPublicKey, hybridTrust, witnessPrivateKey, scope } = {}) {
  const authority = publicKeyPin(checkpointPublicKey, 'ed25519');
  const opened = openRangeCheckpoint(candidate, authority, hybridTrust);
  const checkpoint = opened.value;
  if (!checkpoint) throw new Error(opened.code);
  const hybrid = checkpoint.schema_version === NATIVE_HYBRID_RANGE_CHECKPOINT_SCHEMA;
  if (!validRangeScope(scope) || canonicalJson(scope) !== canonicalJson(checkpoint.scope)) throw new Error('CHECKPOINT_SCOPE_MISMATCH');
  const records = packageRecords(bundles, hybrid);
  if (records?.length !== checkpoint.count || nativeRangeHead(records, scope, checkpoint.schema_version) !== checkpoint.head) {
    throw new Error('CHECKPOINT_HEAD_MISMATCH');
  }
  const key = witnessPrivateKey?.type === 'private' ? witnessPrivateKey : createPrivateKey(witnessPrivateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('INVALID_WITNESS_KEY');
  const witness = keyPin(key);
  if (opened.keyids.includes(witness.id)) throw new Error('WITNESS_MUST_USE_OWN_KEY');
  if (hybrid) {
    for (const record of records) {
      const proof = openNativeReceipt(record, { hybrid: hybridTrust });
      if (!proof.value || record.schema_version !== NATIVE_HYBRID_RECORD_SCHEMA) throw new Error(proof.code || 'HYBRID_REQUIRED');
      if (proof.keyids.includes(witness.id)) throw new Error('WITNESS_MUST_USE_OWN_KEY');
      if (proof.keyids.some(id => opened.keyids.includes(id))) throw new Error('INVALID_TRUST_ROOTS');
    }
  }
  return signDsse(NATIVE_WITNESS_TYPE, candidate, witness);
}

function checkRuntime(record, envelope, marker, roots) {
  const signing = envelope.native_runtime_signing;
  const status = signing?.status ?? 'missing';
  if (record.runtime_signing !== status) return 'RUNTIME_SIGNING_STATUS_MISMATCH';
  if (status === 'not_configured' && !signing.dsse_envelope) return 'RUNTIME_SIGNING_NOT_CONFIGURED';
  const dsse = signing?.dsse_envelope;
  if (!dsse?.signatures?.length) return 'RUNTIME_SIGNATURE_MISSING';
  const pins = (Array.isArray(roots?.runtimes) ? roots.runtimes : []).filter(root => root?.agent_id === envelope.agent_id
    && (root.org_id === envelope.org_id || (!marker?.principal_delegation && root.org_id === undefined)))
    .map(root => nativeRuntimeKeyPin(root.public_key)).filter(pin => pin?.id === dsse.signatures[0]?.keyid);
  const scope = { orgId: envelope.org_id, agentId: envelope.agent_id, actionId: envelope.action_id, marker };
  if (status !== 'signed' || pins.length !== 1 || !verifyNativeRuntimeCall(dsse, pins[0], scope)) return 'INVALID_RUNTIME_SIGNATURE';
  return null;
}

function checkPrincipalEvidence(action, marker, roots, runtimeIssue = undefined) {
  if (!action || (!Object.hasOwn(marker || {}, 'principal_delegation') && !Object.hasOwn(action, 'principal_evidence'))) return null;
  const evidence = action.principal_evidence, target = marker?.principal_delegation;
  if (!evidence || !target) return fail('PRINCIPAL_DELEGATION_MISSING');
  if (!exactFields(evidence, ['checked_at', 'expires_at', 'chain_digest', 'chain']) || evidence.chain_digest !== target.chain_digest
      || target.action_type !== action.action_type || (action.native_resource && action.native_resource.resource_id !== target.resource_id)) {
    return fail('PRINCIPAL_DELEGATION_INVALID');
  }
  const runtime = runtimeIssue === undefined ? checkRuntime({ runtime_signing: 'signed' }, action, marker, roots) : runtimeIssue;
  if (runtime) return fail(runtime);
  const revocations = roots?.principalRevocations ?? [];
  if (!Array.isArray(revocations) || revocations.some(row => !safeId(row?.org_id)
      || !isPrincipalLinkDigest(row.link_digest) || typeof row.revoked_at !== 'string' || !Number.isFinite(Date.parse(row.revoked_at)))) {
    return fail('INVALID_TRUST_ROOTS');
  }
  const revokedDigests = revocations.filter(row => row.org_id === action.org_id
    && Date.parse(row.revoked_at) <= Date.parse(evidence.checked_at)).map(row => row.link_digest);
  const result = verifyPrincipalDelegation({ chain: evidence.chain, orgId: action.org_id, agentId: action.agent_id, target,
    principals: roots?.principals, origins: roots?.origins, checkedAt: evidence.checked_at, revokedDigests });
  if (!result.verified) return result;
  if (result.expires_at !== evidence.expires_at) return fail('PRINCIPAL_DELEGATION_INVALID');
  return { ...result, checked_at: evidence.checked_at, action_id: action.action_id, org_id: action.org_id,
    agent_id: action.agent_id, resource_id: target.resource_id, object_id: target.object_id, action_type: target.action_type };
}

// Check one signed native record's principal evidence, independently of owner
// closure and completeness. Use the package verifier for both of those claims.
export function verifyNativePrincipalRecord(record, roots) {
  const opened = openNativeReceipt(record, roots);
  if (!opened.value) return opened;
  const statement = opened?.value, predicate = statement?.predicate;
  const range = statement.predicateType === NATIVE_RANGE_PREDICATE;
  if (!opened || opened.digest !== record.payload_sha256 || statement._type !== 'https://in-toto.io/Statement/v1'
      || statement.predicateType !== (range ? NATIVE_RANGE_PREDICATE : 'https://osuite.ai/attestations/native-tool/v1')
      || !predicate || !actionId.test(predicate.action_id || '') || !safeId(predicate.agent_id) || !safeId(predicate.org_id)
      || !Array.isArray(statement.subject) || statement.subject.length !== 1 || statement.subject[0]?.name !== predicate.action_id
      || !isPrincipalLinkDigest(statement.subject[0]?.digest?.sha256)) return fail('INVALID_RECORD');
  const proof = predicate.proof_bundle, action = range ? proof?.action_envelope : predicate;
  if (!action || action.action_id !== predicate.action_id || action.agent_id !== predicate.agent_id || action.org_id !== predicate.org_id
      || (range && (proof.manifest?.digest !== proofDigest(proofManifestPayload(proof))
        || `sha256:${statement.subject?.[0]?.digest?.sha256}` !== proof.manifest.digest))) return fail('INVALID_RECORD_BINDING');
  let summary = action.input_summary;
  try { if (typeof summary === 'string') summary = JSON.parse(summary); } catch { return fail('INVALID_RECORD_BINDING'); }
  const marker = summary?.osuite_native_call;
  if (marker?.schema_version !== 'osuite.native_tool_call.v1' || ![marker.input_digest, marker.binding_digest, marker.operation_digest].every(isPrincipalLinkDigest)
      || (!range && marker.input_digest !== predicate.input_digest)) return fail('INVALID_RECORD_BINDING');
  return checkPrincipalEvidence(action, marker, roots) || fail('PRINCIPAL_DELEGATION_MISSING');
}

function openNativeReceipt(record, roots) {
  const hybrid = record?.schema_version === NATIVE_HYBRID_RECORD_SCHEMA;
  const range = record?.schema_version === NATIVE_RANGE_RECORD_SCHEMA || (hybrid && Object.hasOwn(record, 'runtime_signing'));
  if (!hybrid && !range && record?.schema_version !== 'osuite.native_proof.v1') return fail('INVALID_RECORD');
  if (hybrid && !exactFields(record, ['schema_version', 'payload_sha256', 'dsse_envelope',
    ...(range ? ['proof_signing', 'runtime_signing'] : [])])) return fail('INVALID_RECORD');
  if (!record.dsse_envelope?.signatures?.length) return fail('PROOF_SIGNATURE_MISSING');
  const proofPin = hybrid ? null : publicKeyPin(roots?.proof, 'ed25519');
  if (!hybrid && !proofPin) return fail('INVALID_TRUST_ROOTS');
  const opened = hybrid ? openHybridEvidence(record.dsse_envelope, NATIVE_HYBRID_PROOF_TYPE, roots?.hybrid, 'proof')
    : openDsse(record.dsse_envelope, NATIVE_PROOF_TYPE, proofPin);
  if (hybrid && !opened.verified) return opened;
  if (!opened || opened.digest !== record.payload_sha256 || opened.value._type !== 'https://in-toto.io/Statement/v1'
      || opened.value.predicateType !== (range ? NATIVE_RANGE_PREDICATE : 'https://osuite.ai/attestations/native-tool/v1')
      || (hybrid && range && (record.proof_signing !== 'signed' || record.runtime_signing
        !== (opened.value.predicate?.proof_bundle?.action_envelope?.native_runtime_signing?.status ?? 'missing')))) return fail('INVALID_RECORD');
  return opened;
}

export function verifyNativeReceipt(record, roots, { requireHybrid = false } = {}) {
  const hybrid = record?.schema_version === NATIVE_HYBRID_RECORD_SCHEMA;
  if (requireHybrid && !hybrid) return fail('HYBRID_REQUIRED');
  const opened = openNativeReceipt(record, roots);
  if (!opened.value) return opened;
  return { verified: true, profile: hybrid ? 'hybrid-v1' : 'ed25519', kind: 'native-receipt', payload_sha256: opened.digest };
}

function checkOwner(proof, predicate, roots, authorityIds) {
  if (!proof.outcome?.native_owner_receipt || !proof.outcome?.native_owner_closure) return fail('OWNER_CLOSURE_MISSING');
  const { native_resource: resource, business_authority: businessAuthority } = proof.action_envelope;
  const owners = (roots?.owners || []).filter(root => root?.resource_id === resource?.resource_id
    && ownerReceiptKey(root.public_key)?.id === resource?.key_id);
  if (!resource?.key_id || owners.length !== 1 || authorityIds.includes(resource.key_id)) return fail('INVALID_OWNER_KEY');
  const observation = proof.outcome.native_owner_closure.original;
  const outcome = verifyNativeOwnerClosure(proof, owners[0].public_key);
  if (!outcome.verified) return outcome;
  if (canonicalJson(observation) !== canonicalJson(predicate.observation)) return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  if (!validDelegation({ ...predicate, timestamp_start: observation.timestamp_start, business_authority: businessAuthority,
    approval_receipts: proof.approval_receipts }, roots.issuers)) return fail('INVALID_DELEGATION');
  return outcome;
}

function checkRecord(record, proofPin, roots, authorityIds, hybrid) {
  const reasons = [];
  const failRecord = code => ({ reasons: [...reasons, code], outcome: 'unknown' });
  if (!exactFields(record, ['schema_version', 'payload_sha256', 'proof_signing', 'runtime_signing', 'dsse_envelope'])
      || record.schema_version !== (hybrid ? NATIVE_HYBRID_RECORD_SCHEMA : NATIVE_RANGE_RECORD_SCHEMA)) return failRecord('INVALID_RECORD');
  const unsigned = record.proof_signing === 'not_configured';
  const envelope = record.dsse_envelope;
  let opened;
  if (hybrid) {
    opened = openHybridEvidence(envelope, NATIVE_HYBRID_PROOF_TYPE, roots?.hybrid, 'proof');
    if (!opened.verified) return failRecord(opened.code);
    if (opened.keyids.some(id => authorityIds.includes(id))) return failRecord('INVALID_TRUST_ROOTS');
  } else {
    if (unsigned) reasons.push('PROOF_SIGNING_NOT_CONFIGURED');
    else if (!envelope?.signatures?.length) reasons.push('PROOF_SIGNATURE_MISSING');
    opened = unsigned ? openDsse(envelope, NATIVE_PROOF_TYPE) : proofPin && openDsse(envelope, NATIVE_PROOF_TYPE, proofPin);
  }
  if (!opened || ((hybrid || !unsigned) && record.proof_signing !== 'signed')) {
    return reasons.length ? { reasons, outcome: 'unknown' } : failRecord('INVALID_PROOF_SIGNATURE');
  }
  const statement = opened.value;
  const p = statement.predicate;
  const proof = p?.proof_bundle;
  const action = proof?.action_envelope;
  let marker;
  try { marker = JSON.parse(action?.input_summary)?.osuite_native_call; } catch { return failRecord('INVALID_RECORD_BINDING'); }
  if (opened.digest !== record.payload_sha256 || statement._type !== 'https://in-toto.io/Statement/v1'
      || statement.predicateType !== NATIVE_RANGE_PREDICATE || proof.schema_version !== 'osuite.proof_bundle.v1'
      || proof.derived_from_legacy || action.runtime_family !== 'sdk_tool_runtime' || action.adapter_mode !== 'sdk_wrapper'
      || !actionId.test(p.action_id || '') || !safeId(p.agent_id) || !safeId(p.org_id)
      || action.action_id !== p.action_id || action.agent_id !== p.agent_id || action.org_id !== p.org_id
      || marker?.schema_version !== 'osuite.native_tool_call.v1'
      || ![marker.input_digest, marker.binding_digest, marker.operation_digest].every(value => typeof value === 'string' && hex.test(value))
      || !Array.isArray(statement.subject) || statement.subject.length !== 1 || statement.subject[0]?.name !== p.action_id
      || proof.manifest?.digest !== proofDigest(proofManifestPayload(proof))
      || `sha256:${statement.subject[0]?.digest?.sha256}` !== proof.manifest.digest) return failRecord('INVALID_RECORD_BINDING');
  const runtime = checkRuntime(record, action, marker, roots);
  const principal = checkPrincipalEvidence(action, marker, roots, runtime);
  if (runtime) reasons.push(runtime);
  if (principal && !principal.verified && principal.code !== runtime) reasons.push(principal.code);
  const owner = checkOwner(proof, { ...p, input_digest: marker.input_digest }, roots, [...authorityIds, ...(opened.keyids || [])]);
  if (!owner.verified) reasons.push(owner.code);
  return { action_id: p.action_id, org_id: p.org_id, log_id: p.log_id, position: p.position, reasons,
    outcome: owner.outcome ?? 'unknown', ...(principal?.verified ? { principal } : {}) };
}

export function verifyNativeProofPackage({ bundles, roots, checkpoint, witnessPublicKey, scope: expectedScope, requireHybrid = false } = {}) {
  const reasons = [];
  const witnessPin = publicKeyPin(witnessPublicKey, 'ed25519');
  const witnessed = witnessPin && openDsse(checkpoint, NATIVE_WITNESS_TYPE, witnessPin);
  const hybrid = witnessed?.value?.payloadType === NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE || bundles?.schema_version === NATIVE_HYBRID_PACKAGE_SCHEMA;
  if (requireHybrid && !hybrid) reasons.push('HYBRID_REQUIRED');
  const proofPin = hybrid ? null : publicKeyPin(roots?.proof, 'ed25519');
  const checkpointPin = hybrid ? null : publicKeyPin(roots?.checkpoint, 'ed25519');
  const opened = witnessed && openRangeCheckpoint(witnessed.value, checkpointPin, roots?.hybrid);
  const claim = opened?.value;
  const authorityIds = hybrid ? [witnessPin?.id, ...(opened?.keyids || [])] : [proofPin?.id, checkpointPin?.id, witnessPin?.id];
  const validRoots = new Set(authorityIds).size === 3 && authorityIds.every(Boolean)
    && Array.isArray(roots?.runtimes) && Array.isArray(roots?.owners);
  if (!validRoots) reasons.push('INVALID_TRUST_ROOTS');
  if (!witnessed) reasons.push('INVALID_WITNESS_SIGNATURE');
  if (witnessed && !claim) reasons.push(opened.code);
  const scope = claim?.scope ?? null;
  if (scope && expectedScope !== undefined && (!validRangeScope(expectedScope) || canonicalJson(scope) !== canonicalJson(expectedScope))) {
    reasons.push('CHECKPOINT_SCOPE_MISMATCH');
  }
  const records = packageRecords(bundles, hybrid);
  if (!records || records.length > NATIVE_RANGE_LIMIT) {
    return { verified: false, scope, reasons: [...reasons, 'INVALID_PACKAGE'], count: 0, records: [] };
  }
  if (claim) {
    if (records.length !== claim.count) reasons.push('INCOMPLETE_RANGE');
    try {
      if (nativeRangeHead(records, scope, claim.schema_version) !== claim.head) reasons.push('CHECKPOINT_HEAD_MISMATCH');
    } catch { reasons.push('INVALID_PACKAGE'); }
  }
  const seen = new Set();
  const outcomes = { committed: 0, absent: 0, unknown: 0 };
  const results = Array.from(records, (record, index) => {
    let result;
    try { result = checkRecord(record, proofPin, roots, authorityIds, hybrid); }
    catch { result = { reasons: ['INVALID_RECORD'], outcome: 'unknown' }; }
    const { action_id, org_id, log_id, position, outcome, principal, reasons: issues } = result;
    if (action_id) {
      if (seen.has(action_id)) issues.push('DUPLICATE_RECORD');
      seen.add(action_id);
      if (scope && (org_id !== scope.org_id || log_id !== scope.log_id || !Number.isSafeInteger(position)
          || position < scope.first_position || position > scope.last_position)) issues.push('RECORD_OUTSIDE_CHECKPOINT');
      else if (scope && position !== scope.first_position + index) issues.push('RECORD_OUT_OF_ORDER');
    }
    outcomes[outcome]++;
    return { index, position: position ?? null, action_id: action_id ?? null, outcome, verified: issues.length === 0, reasons: issues,
      ...(principal ? { principal } : {}) };
  });
  if (results.some(record => !record.verified)) reasons.push('RECORD_VERIFICATION_FAILED');
  return { verified: reasons.length === 0, scope, reasons, count: records.length, outcomes, records: results };
}
