import { sign, verify } from 'node:crypto';
import { canonicalJson, isObject, sha256 } from './runtime/protocol.mjs';
import { ownerClosureObservation, ownerReceiptKey, verifyOwnerClosure, verifyOwnerReceipt,
  OWNER_CLOSURE_RECEIPT_SCHEMA } from './governed-tools/owner-receipt.mjs';
import { proofManifestPayload } from './governed-tools/proof-digest.mjs';

export { OWNER_CLOSURE_RECEIPT_SCHEMA, ownerReceiptPayload } from './governed-tools/owner-receipt.mjs';

export const NATIVE_PROOF_TYPE = 'application/vnd.in-toto+json';
export const NATIVE_CHECKPOINT_TYPE = 'application/vnd.osuite.native-checkpoint+json';
export const NATIVE_CHECKPOINT_SCOPE = 'registered_native_tools';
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

function pae(type, data) {
  return Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${data.length} `), data]);
}

export function signNativeEvidence(payloadType, value, signer) {
  const payload = Buffer.from(canonicalJson(value));
  return { payloadType, payload: payload.toString('base64'),
    signatures: [{ keyid: signer.id, sig: sign(null, pae(payloadType, payload), signer.key).toString('base64') }] };
}

function open(envelope, payloadType, pin) {
  if (envelope?.payloadType !== payloadType || typeof envelope.payload !== 'string' || envelope.payload.length > 1500000
      || !Array.isArray(envelope.signatures) || envelope.signatures.length !== 1) return null;
  if (!isObject(envelope.signatures[0])) return null;
  const { keyid, sig } = envelope.signatures[0];
  if (!pin || keyid !== pin.id || typeof sig !== 'string' || sig.length !== 88) return null;
  try {
    const data = Buffer.from(envelope.payload, 'base64'), signature = Buffer.from(sig, 'base64');
    if (data.toString('base64') !== envelope.payload || signature.length !== 64 || signature.toString('base64') !== sig
        || !verify(null, pae(payloadType, data), pin.key, signature)) return null;
    const value = JSON.parse(data);
    if (!isObject(value) || !Buffer.from(canonicalJson(value)).equals(data)) return null;
    return { value, digest: sha256(data) };
  } catch { return null; }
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
  const proofKey = ownerReceiptKey(roots?.proof), checkpointKey = ownerReceiptKey(roots?.checkpoint);
  if (!proofKey || !checkpointKey || proofKey.id === checkpointKey.id || !Array.isArray(roots.owners)) return fail('INVALID_TRUST_ROOTS');
  const opened = open(checkpoint, NATIVE_CHECKPOINT_TYPE, checkpointKey);
  const scope = opened?.value;
  const from = Date.parse(scope?.from), to = Date.parse(scope?.to);
  if (scope?.schema_version !== 'osuite.native_checkpoint.v1' || scope.scope !== NATIVE_CHECKPOINT_SCOPE
      || typeof scope.org_id !== 'string' || !scope.org_id || !(from < to) || !hex.test(scope.root || '')
      || !Number.isSafeInteger(scope.count) || scope.count < 0 || scope.count > 1000) return fail('INVALID_CHECKPOINT');
  if (!Array.isArray(records) || records.length !== scope.count) return fail('INCOMPLETE_COHORT');

  const seen = new Map();
  const outcomes = { committed: 0, absent: 0, unknown: 0 };
  for (const record of records) {
    const decoded = open(record?.dsse_envelope, NATIVE_PROOF_TYPE, proofKey);
    const statement = decoded?.value, p = statement?.predicate, subject = statement?.subject;
    const created = Date.parse(p?.created_at);
    if (!decoded || record.schema_version !== 'osuite.native_proof.v1' || decoded.digest !== record.payload_sha256
        || statement._type !== 'https://in-toto.io/Statement/v1' || statement.predicateType !== 'https://osuite.ai/attestations/native-tool/v1'
        || !Array.isArray(subject) || subject.length !== 1 || subject[0]?.name !== p?.action_id || !hex.test(subject[0]?.digest?.sha256 || '')
        || !actionId.test(p?.action_id || '') || p.org_id !== scope.org_id || !(created >= from && created < to)
        || !hex.test(p.input_digest || '') || !hex.test(p.binding_digest || '') || !['committed', 'absent', 'unknown'].includes(p.outcome)) return fail('INVALID_RECORD');
    if (seen.has(p.action_id)) return fail('DUPLICATE_RECORD');
    if (!validDelegation(p, roots.issuers)) return fail('INVALID_DELEGATION');
    if (p.outcome === 'unknown') {
      if (p.owner_receipt !== null || p.owner_closure != null) return fail('INVALID_OWNER_RECEIPT');
    } else {
      const resource = p.native_resource;
      const pins = roots.owners.filter(root => root && resource && root.resource_id === resource.resource_id
        && ownerReceiptKey(root.public_key)?.id === resource.key_id);
      if (!resource || resource.input_digest !== p.input_digest || pins.length !== 1 || [proofKey.id, checkpointKey.id].includes(resource.key_id)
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
