import { createPrivateKey, verify } from 'node:crypto';
import { canonicalJson, isObject, safeId, sha256, toolInputDigest } from './runtime/protocol.mjs';
import { exactFields, keyPin, openDsse, publicKeyPin, signDsse } from './governed-tools/dsse.mjs';
import { nativeRuntimeKeyPin, verifyNativeRuntimeCall } from './governed-tools/native-evidence.mjs';
import { isPrincipalLinkDigest, verifyPrincipalDelegation } from './governed-tools/principal-delegation.mjs';
import { ownerClosureObservation, ownerReceiptKey, verifyOwnerClosure, verifyOwnerReceipt,
  CUSTOM_RECEIPT_SCHEMA, buildOwnerClosure, ownerClosureContext, readerKeyValidAt, CUSTOM_UNSUPPORTED, customEvidence, evidenceClass, exportReceiptClass, receiptPin, isClosureSchema, KEYED_READBACK_SCHEMA } from './governed-tools/owner-receipt.mjs';
import { customMarker, targetAction, targetTiming, targetReceiptIssue } from './governed-tools/custom-target-receipt.mjs';
import { checkedPlan } from './governed-tools/custom-target-engine.mjs';
import { readbackScope } from './governed-tools/target-verification.mjs';
import { verifyApprovalReceipt } from './governed-tools/approval-input.mjs';
import { proofManifestPayload } from './governed-tools/proof-digest.mjs';
import { openHybridEvidence } from './receipt-crypto.mjs';

export { OWNER_CLOSURE_RECEIPT_SCHEMA, KEYED_READBACK_SCHEMA, ownerReceiptPayload } from './governed-tools/owner-receipt.mjs';
export { verifyPrincipalDelegation } from './governed-tools/principal-delegation.mjs';

export const CUSTOM_TARGET_PREDICATE = 'https://osuite.ai/attestations/custom-target/v1';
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

// Previous exports omit the class only for resource-signed evidence.
function matchesClass(declared, resource) {
  return (declared === undefined ? 'resource_signed' : declared) === evidenceClass(resource.receipt_schema);
}

function receiptScope(resource, org_id, action_id, summary) {
  const scope = { ...resource, org_id, action_id };
  if (resource?.receipt_schema !== KEYED_READBACK_SCHEMA) return scope;
  const binding = readbackScope(summary);
  return binding && { ...scope, ...binding };
}

// The private export and the offline closure verifier use the same outcome view.
function projectProofOutcome(outcome, includeClasses) {
  if (!outcome) return null;
  return {
    ...exportReceiptClass(outcome.native_owner_receipt, includeClasses),
    status: outcome.status || null,
    resource_confirmation: outcome.resource_confirmation || null,
    ...(outcome.native_owner_closure ? {
      native_owner_closure: outcome.native_owner_closure,
      native_owner_receipt: outcome.native_owner_receipt,
    } : {}),
  };
}

export function projectProofExecution(proof, includeClasses = false) {
  return {
    execution: proof.execution ? { status: proof.execution.status || null } : null,
    outcome: projectProofOutcome(proof.outcome, includeClasses),
  };
}

export function verifyNativeOwnerClosure(bundle, ownerPublicKey) {
  const exported = bundle?.export_type === 'osuite.proof_export.v1';
  const proof = exported ? bundle.proof_bundle : bundle;
  const outcome = proof?.outcome;
  const { native_owner_closure: closure, native_owner_receipt: receipt, ...priorOutcome } = outcome || {};
  if (customEvidence(proof?.action_envelope?.native_resource, receipt)) {
    if (!exported) return fail(proof?.manifest ? 'TARGET_ARCHIVE_MISSING' : CUSTOM_UNSUPPORTED);
    const record = bundle.verifier_export?.custom_target;
    if (!record) return fail('TARGET_ARCHIVE_MISSING');
    const result = verifyNativeReceipt(record, ownerPublicKey);
    if (!result.verified) return result;
    const view = bundle.verifier_export.redacted_proof_bundle;
    if (!result.customTarget || result.actionId !== bundle.action_id || bundle.org_id !== proof.action_envelope?.org_id
        || result.manifest !== proofDigest(proofManifestPayload(proof)) || result.manifest !== proof.manifest?.digest
        || result.actionId !== bundle.action?.action_id || bundle.action.org_id !== bundle.org_id
        || result.customTarget.revoked_at !== bundle.action.custom_target_revoked_at
        || result.customTarget.approval_redeemed_at !== (bundle.action.approval_redeemed_at ?? null)
        || canonicalJson(ownerClosureObservation(bundle.action, proof.route_decision)) !== canonicalJson(closure?.original)
        || canonicalJson({ execution: view?.execution, outcome: view?.outcome }) !== canonicalJson(projectProofExecution(proof, true))) {
      return fail('OWNER_CLOSURE_PROOF_MISMATCH');
    }
    return result;
  }
  if (!closure) return fail('OWNER_CLOSURE_MISSING');
  const envelope = proof.action_envelope;
  const resource = envelope?.native_resource;
  let summary;
  try { summary = JSON.parse(envelope.input_summary); } catch { return fail('INVALID_OWNER_CLOSURE'); }
  const marker = summary?.osuite_native_call;
  const scope = receiptScope(resource, envelope.org_id, envelope.action_id, summary);
  const pin = typeof ownerPublicKey === 'string' ? { public_key: ownerPublicKey, resource_id: resource?.resource_id } : ownerPublicKey;
  if (proof.schema_version !== 'osuite.proof_bundle.v1' || proof.derived_from_legacy
      || envelope.schema_version !== 'osuite.action_envelope.v1' || envelope.runtime_family !== 'sdk_tool_runtime'
      || envelope.adapter_mode !== 'sdk_wrapper' || !actionId.test(envelope.action_id || '')
      || !isClosureSchema(resource?.receipt_schema) || !scope || !receiptPin([pin], resource)
      || marker?.schema_version !== 'osuite.native_tool_call.v1' || marker.input_digest !== resource.input_digest
      || !verifyOwnerClosure(closure, receipt, scope, pin.public_key)) return fail('INVALID_OWNER_CLOSURE');
  if (!readerKeyValidAt(pin, Date.parse(receipt.claims.observed_at))) return fail('READER_KEY_OUTSIDE_VALIDITY');
  const original = closure.original;
  const payload = proofManifestPayload(proof);
  if (original.route_decision !== payload.routeDecision || original.status !== outcome.status
      || original.status !== payload.execution?.status || original.timestamp_end !== (payload.execution.timestamp_end ?? null)
      || proof.manifest?.digest !== proofDigest(payload)) return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  if (exported) {
    const view = bundle.verifier_export?.redacted_proof_bundle;
    if (!isObject(view?.outcome) || !isObject(view.execution)) return fail('INVALID_OWNER_CLOSURE');
    const projected = projectProofExecution(proof, Object.hasOwn(view.outcome, 'evidence_class'));
    if (canonicalJson({ execution: view.execution, outcome: view.outcome }) !== canonicalJson(projected)) {
      return fail('INVALID_OWNER_CLOSURE');
    }
  }
  if (exported && (bundle.action_id !== scope.action_id || bundle.org_id !== scope.org_id
      || bundle.action?.action_id !== scope.action_id || bundle.action?.org_id !== scope.org_id
      || canonicalJson(ownerClosureObservation(bundle.action, payload.routeDecision)) !== canonicalJson(original))) {
    return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  }
  return closureResult(payload, priorOutcome, closure, receipt, scope);
}

function closureResult(payload, priorOutcome, closure, receipt, scope) {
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

const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const text = value => typeof value === 'string' && Boolean(value.trim());

function customProof(p) {
  return p?.custom_target !== undefined || customEvidence(p?.native_resource, p?.owner_receipt)
    || customEvidence(p?.proof_bundle?.action_envelope?.native_resource, p?.proof_bundle?.outcome?.native_owner_receipt);
}

// An archive is data authenticated by Studio. Only the caller can authorize
// a version or a reader. A shared declaration always resolves by exact digest.
function checkCustom(statement, roots, archives, authorityIds) {
  try { return verifyCustomStatement(statement, roots, archives, authorityIds); }
  catch { return fail('INVALID_TARGET_RECEIPT'); }
}

function checkCustomDeclaration(p, ref, roots, archives, authorityIds, observedMs) {
  const target = p.custom_target, resource = p.proof_bundle.action_envelope.native_resource;
  const archive = target.archive ?? archives.get(ref.digest);
  if (!archive) return fail('TARGET_ARCHIVE_MISSING');
  const { plan, approval, revocation } = archive;
  if (!plan?.spec || !plan.ref) return fail('INVALID_TARGET_DECLARATION');
  if (plan.ref.engine !== 'reader.v1' || ref.engine !== plan.ref.engine) return fail('UNSUPPORTED_TARGET_ENGINE');
  if (plan.ref.digest !== ref.digest) return fail('TARGET_DIGEST_MISMATCH');
  try { checkedPlan(plan); } catch { return fail('INVALID_TARGET_DECLARATION'); }
  if (archive.org_id !== p.org_id || !exactFields(approval, ['source', 'approved_by', 'approved_at', 'reason'])
      || approval.source !== 'studio_statement' || !text(approval.approved_by) || !text(approval.reason)
      || !instant(approval.approved_at) || Date.parse(approval.approved_at) > observedMs
      || sha256(canonicalJson(approval)) !== target.approval_digest) return fail('INVALID_TARGET_APPROVAL');
  if (sha256(canonicalJson(revocation)) !== target.revocation_digest || (revocation !== null
      && (!exactFields(revocation, ['revoked_by', 'revoked_at', 'revoke_reason']) || !text(revocation.revoked_by)
        || !text(revocation.revoke_reason) || !instant(revocation.revoked_at)
        || revocation.revoked_at < approval.approved_at))) return fail('INVALID_TARGET_REVOCATION');
  const pins = Array.isArray(roots?.customTargets) && roots.customTargets.filter(pin => pin?.org_id === p.org_id
    && pin.template_id === ref.templateId && pin.version === ref.version && pin.digest === ref.digest);
  if (pins?.length !== 1) return fail('INVALID_TARGET_PIN');
  const key = receiptPin(roots?.owners, resource);
  if (!key || authorityIds.includes(resource.key_id)) return fail('INVALID_READER_KEY');
  return { plan, revocation, pins, key };
}

function verifyCustomStatement(statement, roots, archives, authorityIds) {
  const p = statement.predicate;
  const proof = p?.proof_bundle, target = p?.custom_target;
  if (!target) return fail('TARGET_ARCHIVE_MISSING');
  if (target.verified === false) return fail(target.code || 'TARGET_ARCHIVE_MISSING');
  const envelope = proof?.action_envelope, resource = envelope?.native_resource;
  const { native_owner_closure: closure, native_owner_receipt: receipt, ...prior } = proof?.outcome || {};
  const claims = receipt?.claims, original = closure?.original;
  if (!claims || !original) return fail('OWNER_CLOSURE_MISSING');
  if (resource?.receipt_schema !== CUSTOM_RECEIPT_SCHEMA || claims.schema_version !== CUSTOM_RECEIPT_SCHEMA
      || p.evidence_class !== 'keyed_readback') return fail('INVALID_EVIDENCE_CLASS');
  let summary;
  try { summary = JSON.parse(envelope.input_summary); } catch { return fail('INVALID_TARGET_ACTION'); }
  const { osuite_native_call: marker, subject, amount, currency } = summary || {};
  const args = { subject, amount, currency };
  const ref = marker?.target?.ref;
  if (!ref || ref.digest !== target.digest || ref.digest !== claims.template_digest) return fail('TARGET_DIGEST_MISMATCH');
  const declaration = checkCustomDeclaration(p, ref, roots, archives, authorityIds, claims.observed_ms);
  if (declaration.code) return declaration;
  const { plan, revocation, pins, key } = declaration;
  if (proof.schema_version !== 'osuite.proof_bundle.v1' || proof.derived_from_legacy
      || envelope.schema_version !== 'osuite.action_envelope.v1' || envelope.runtime_family !== 'sdk_tool_runtime'
      || !['running', 'failed', 'completed'].includes(original.status) || !['allow', null].includes(original.approval_decision)
      || typeof original.route_decision !== 'string' || (original.error_message !== null && typeof original.error_message !== 'string')
      || envelope.adapter_mode !== 'sdk_wrapper' || p.action_id !== envelope.action_id || p.org_id !== envelope.org_id
      || p.agent_id !== envelope.agent_id || !safeId(p.agent_id) || !safeId(p.org_id)
      || marker.schema_version !== 'osuite.native_tool_call.v1' || marker.input_digest !== resource.input_digest
      || resource.resource_id !== plan.spec.resourceId || !same(marker.target, customMarker(plan, marker.target.scope))
      || typeof claims.operation_id !== 'string' || sha256(claims.operation_id) !== marker.operation_digest
      || !instant(original.timestamp_start) || (original.timestamp_end !== null && !instant(original.timestamp_end))
      || (target.approval_redeemed_at !== null && !instant(target.approval_redeemed_at))) return fail('INVALID_TARGET_ACTION');
  const action = targetAction(marker, resource, p.org_id, p.action_id, claims.operation_id, args, {
    ...ownerClosureContext(closure.previous_proof_digest, original),
    ...targetTiming({ ...original, approval_redeemed_at: target.approval_redeemed_at }, plan.spec.visibilityMs),
  });
  const issue = targetReceiptIssue({ plan, action, pins: pins[0], keys: [key], receipt });
  if (issue) return fail(issue);
  if (claims.observed_ms > Date.now()) return fail('TARGET_OBSERVATION_IN_FUTURE');
  if (revocation && claims.observed_ms > Date.parse(revocation.revoked_at)) return fail('TARGET_OBSERVED_AFTER_REVOCATION');
  if (claims.outcome !== p.outcome) return fail('TARGET_OUTCOME_MISMATCH');
  const payload = proofManifestPayload(proof);
  if (!same(closure, buildOwnerClosure(claims, original)) || !same(original, p.observation)
      || !same(original, ownerClosureObservation(original, payload.routeDecision))
      || original.status !== prior.status || original.status !== payload.execution?.status
      || original.timestamp_end !== (payload.execution?.timestamp_end ?? null)
      || proof.manifest?.digest !== proofDigest(payload)
      || !same(statement.subject, [{ name: p.action_id, digest: { sha256: proof.manifest.digest.slice(7) } }])) {
    return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  }
  const result = closureResult(payload, prior, closure, receipt, envelope);
  if (!result.verified) return result;
  if (!validDelegation({ ...p, input_digest: marker.input_digest, timestamp_start: original.timestamp_start,
    business_authority: envelope.business_authority, approval_receipts: proof.approval_receipts }, roots.issuers)) return fail('INVALID_DELEGATION');
  const principal = checkPrincipalEvidence(envelope, marker, roots);
  if (principal && !principal.verified) return principal;
  const effect = claims.outcome === 'committed' ? 'applied' : 'not_applied';
  const manual = prior.resource_confirmation;
  const conflict = manual?.receipt_id && manual.recorded_by && ['applied', 'not_applied'].includes(manual.effect) && manual.effect !== effect;
  return { ...result, orgId: p.org_id, agentId: p.agent_id, status: original.status, inputDigest: marker.input_digest,
    receiptId: claims.receipt_id, confirmation: conflict ? 'conflicting' : effect, manifest: proof.manifest.digest,
    customTarget: { ...ref, observed_ms: claims.observed_ms, approval_redeemed_at: target.approval_redeemed_at,
      revoked_at: revocation?.revoked_at ?? null } };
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
    // A refusal ends the action without exercising delegated authority.
    // Never accept it as authorization for a recorded resource effect.
    if (!review && receipt.decision === 'deny') {
      return predicate.execution?.status === 'failed' && predicate.outcome === 'unknown'
        && receipt.workflow_state === 'denied' && receipt.action_id === predicate.action_id;
    }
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

  const seen = new Map(), archives = new Map(), pending = [];
  const evidenceClasses = { resource_signed: 0, keyed_readback: 0 };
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
    const target = statement?.predicateType === CUSTOM_TARGET_PREDICATE;
    if (!target && customProof(p)) return fail(CUSTOM_UNSUPPORTED);
    const created = Date.parse(p?.created_at);
    if (!decoded || record.schema_version !== (hybrid ? NATIVE_HYBRID_RECORD_SCHEMA : 'osuite.native_proof.v1')
        || decoded.digest !== record.payload_sha256
        || statement._type !== 'https://in-toto.io/Statement/v1' || (!target && statement.predicateType !== 'https://osuite.ai/attestations/native-tool/v1')
        || !Array.isArray(subject) || subject.length !== 1 || subject[0]?.name !== p?.action_id || (!target && !hex.test(subject[0]?.digest?.sha256 || ''))
        || !actionId.test(p?.action_id || '') || p.org_id !== scope.org_id || !(created >= from && created < to)
        || (!target && (!hex.test(p.input_digest || '') || !hex.test(p.binding_digest || '') || !['committed', 'absent', 'unknown'].includes(p.outcome)))) return fail('INVALID_RECORD');
    if (seen.has(p.action_id)) return fail('DUPLICATE_RECORD');
    if (target) {
      if (p.custom_target?.archive) archives.set(p.custom_target.digest, p.custom_target.archive);
      pending.push({ statement, ids: [...proofIds, ...checkpointIds] });
      seen.set(p.action_id, decoded.digest);
      continue;
    }
    if (!validDelegation(p, roots.issuers)) return fail('INVALID_DELEGATION');
    const principal = checkPrincipalEvidence(p, p.input_summary?.osuite_native_call, roots);
    if (principal && !principal.verified) return principal;
    if (p.outcome === 'unknown') {
      if (p.owner_receipt !== null || p.owner_closure != null || p.evidence_class !== undefined) return fail('INVALID_OWNER_RECEIPT');
    } else {
      const resource = p.native_resource;
      const pin = receiptPin(roots.owners, resource);
      if (!pin || !matchesClass(p.evidence_class, resource) || resource.input_digest !== p.input_digest || [...proofIds, ...checkpointIds].includes(resource.key_id)
          || p.owner_receipt?.claims?.outcome !== p.outcome) return fail('INVALID_OWNER_RECEIPT');
      const scope = receiptScope(resource, p.org_id, p.action_id, p.input_summary);
      if (!scope) return fail('INVALID_OWNER_RECEIPT');
      const publicKey = pin.public_key;
      const valid = isClosureSchema(resource.receipt_schema)
        ? verifyOwnerClosure(p.owner_closure, p.owner_receipt, scope, publicKey)
          && canonicalJson(p.owner_closure.original) === canonicalJson(ownerClosureObservation({
            ...p.execution, timestamp_start: p.timestamp_start,
          }, p.route_decision))
        : !p.owner_closure && verifyOwnerReceipt(p.owner_receipt, scope, publicKey, { startedAt: p.timestamp_start });
      if (!valid) return fail('INVALID_OWNER_RECEIPT');
      if (!readerKeyValidAt(pin, Date.parse(p.owner_receipt.claims.observed_at))) return fail('READER_KEY_OUTSIDE_VALIDITY');
      evidenceClasses[evidenceClass(resource.receipt_schema)]++;
    }
    seen.set(p.action_id, decoded.digest);
    outcomes[p.outcome]++;
  }
  if (nativeProofRoot(seen) !== scope.root) return fail('CHECKPOINT_MISMATCH');
  // The cohort root is order-independent. Resolve declarations after
  // authenticating all records, so delivery order cannot change a verdict.
  const custom = pending.map(({ statement, ids }) => {
    const result = checkCustom(statement, roots, archives, ids);
    outcomes[result.outcome ?? 'unknown']++;
    if (result.verified) evidenceClasses.keyed_readback++;
    return { action_id: statement.predicate.action_id, ...result };
  });
  const failed = custom.find(record => !record.verified);
  return { verified: !failed, count: seen.size, outcomes,
    ...(failed ? { code: failed.code } : {}),
    ...(custom.length ? { records: custom, customTargets: customCounts(custom) } : {}),
    ...(custom.length || outcomes.committed || outcomes.absent ? { evidenceClasses } : {}) };
}

export function customCounts(records) {
  const verified = records.filter(row => row.verified).length;
  return { verified, unverified: records.length - verified };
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
      || (opened.value.predicateType !== CUSTOM_TARGET_PREDICATE && opened.value.predicateType !== (range ? NATIVE_RANGE_PREDICATE : 'https://osuite.ai/attestations/native-tool/v1'))
      || (hybrid && range && (record.proof_signing !== 'signed' || record.runtime_signing
        !== (opened.value.predicate?.proof_bundle?.action_envelope?.native_runtime_signing?.status ?? 'missing')))) return fail('INVALID_RECORD');
  const p = opened.value.predicate;
  if (customProof(p) && opened.value.predicateType !== CUSTOM_TARGET_PREDICATE) return fail(CUSTOM_UNSUPPORTED);
  return opened;
}

export function verifyNativeReceipt(record, roots, { requireHybrid = false } = {}) {
  return verifyArchivedReceipt(record, roots, new Map(), requireHybrid);
}

export function verifyArchivedReceipt(record, roots, archives, requireHybrid = false, { deferMissing = false } = {}) {
  const hybrid = record?.schema_version === NATIVE_HYBRID_RECORD_SCHEMA;
  if (requireHybrid && !hybrid) return fail('HYBRID_REQUIRED');
  const opened = openNativeReceipt(record, roots);
  if (!opened.value) return opened;
  const p = opened.value.predicate;
  if (opened.value.predicateType === CUSTOM_TARGET_PREDICATE) {
    // An open action can carry the shared declaration for a later closure.
    if (p?.custom_target?.archive) archives.set(p.custom_target.digest, p.custom_target.archive);
    const result = checkCustom(opened.value, roots, archives, opened.keyids || [record.dsse_envelope.signatures[0].keyid]);
    // Only a reference can be resolved later. A signed failure is final.
    if (deferMissing && result.code === 'TARGET_ARCHIVE_MISSING' && p?.custom_target
        && p.custom_target.verified !== false) return null;
    return result.verified ? { ...result, profile: hybrid ? 'hybrid-v1' : 'ed25519',
      kind: 'native-receipt', payload_sha256: opened.digest, evidence_class: 'keyed_readback' } : result;
  }
  const proof = p?.proof_bundle;
  const receipt = proof ? proof.outcome?.native_owner_receipt : p?.owner_receipt;
  const resource = proof ? proof.action_envelope?.native_resource : p?.native_resource;
  const pin = receiptPin(roots?.owners, resource);
  if (receipt && !readerKeyValidAt(pin, Date.parse(receipt.claims?.observed_at))) return fail('READER_KEY_OUTSIDE_VALIDITY');
  if (receipt && (!resource || !matchesClass(p.evidence_class, resource)
      || evidenceClass(receipt.claims?.schema_version) !== evidenceClass(resource.receipt_schema)
      || (roots?.owners && !pin))) return fail('INVALID_EVIDENCE_CLASS');
  return { verified: true, profile: hybrid ? 'hybrid-v1' : 'ed25519', kind: 'native-receipt', payload_sha256: opened.digest };
}

function checkOwner(proof, predicate, roots, authorityIds) {
  if (customEvidence(proof.action_envelope?.native_resource, proof.outcome?.native_owner_receipt)) return fail(CUSTOM_UNSUPPORTED);
  if (!proof.outcome?.native_owner_receipt || !proof.outcome?.native_owner_closure) return fail('OWNER_CLOSURE_MISSING');
  const { native_resource: resource, business_authority: businessAuthority } = proof.action_envelope;
  const pin = receiptPin(roots?.owners, resource);
  if (!pin || authorityIds.includes(resource.key_id)) return fail('INVALID_OWNER_KEY');
  if (!matchesClass(predicate.evidence_class, resource)) return fail('INVALID_EVIDENCE_CLASS');
  const observation = proof.outcome.native_owner_closure.original;
  const outcome = verifyNativeOwnerClosure(proof, pin);
  if (!outcome.verified) return outcome;
  if (canonicalJson(observation) !== canonicalJson(predicate.observation)) return fail('OWNER_CLOSURE_PROOF_MISMATCH');
  if (!validDelegation({ ...predicate, timestamp_start: observation.timestamp_start, business_authority: businessAuthority,
    approval_receipts: proof.approval_receipts }, roots.issuers)) return fail('INVALID_DELEGATION');
  return outcome;
}

function customRefusalIssue(p, marker, roots, archives, authorities) {
  const { action_envelope: action, outcome } = p.proof_bundle;
  const ref = marker.target?.ref, target = p.custom_target;
  if (!ref || !target || ref.digest !== target.digest || !hex.test(marker.target.scope) || target.approval_redeemed_at !== null
      || p.outcome !== 'unknown' || action.native_resource?.receipt_schema !== CUSTOM_RECEIPT_SCHEMA
      || p.evidence_class !== 'keyed_readback') return 'INVALID_TARGET_ACTION';
  const { code, plan } = checkCustomDeclaration(p, ref, roots, archives, authorities, Date.parse(outcome.non_execution.decided_at));
  if (code) return code;
  const { subject, amount, currency } = JSON.parse(action.input_summary);
  if (action.native_resource.resource_id !== plan.spec.resourceId || !same(marker.target, customMarker(plan, marker.target.scope))
      || toolInputDigest(plan.spec.tool, { subject, amount, currency }) !== marker.input_digest) return 'INVALID_TARGET_ACTION';
  return null;
}

function confirmedRefusal(proof, marker, observation) {
  const { action_envelope: action, execution, outcome, route_decision: route, policy_snapshot: policy } = proof;
  const denial = outcome.non_execution;
  const { source, actor_id, decided_at, previous_proof_digest: previous } = denial;
  const reviewer = source === 'approver';
  const status = reviewer ? 'failed' : 'blocked';
  if (proof.proof_kind !== 'non_execution_proof' || proof.completeness_status !== 'complete'
      || denial.decision !== 'deny' || !text(actor_id) || !text(denial.reason) || denial.action_id !== action.action_id
      || denial.input_digest_kind !== 'tool_input' || denial.input_digest !== marker.input_digest
      || (action.native_resource && action.native_resource.input_digest !== marker.input_digest)
      || (action.tool_input_digest != null && action.tool_input_digest !== marker.input_digest)
      || !instant(decided_at) || decided_at !== execution?.timestamp_end || decided_at !== outcome.timestamp_end
      || decided_at !== observation?.timestamp_end || observation.timestamp_start > decided_at
      || execution.status !== status || outcome.status !== status || observation.status !== status
      || (execution.decision != null && execution.decision !== route) || outcome.resource_confirmation?.effect === 'applied'
      || !same(observation, ownerClosureObservation(observation, route))
      || (previous != null && (!text(previous) || !/^sha256:[0-9a-f]{64}$/.test(previous)))) return false;

  const receipts = proof.approval_receipts;
  if (!Array.isArray(receipts) || !Array.isArray(proof.approvals)) return false;
  const approvals = [...receipts, ...proof.approvals].filter(r => ['allow', 'approve', 'approved'].includes(r.decision));
  if (!approvals.every(r => Date.parse(r.decided_at) <= Date.parse(decided_at))) return false;
  // A revocation or a stricter rule can still stop an approved call before release.
  const approved = observation.approval_decision === 'allow' && Boolean(previous)
    && receipts.some(r => r.decision === 'allow' && verifyApprovalReceipt(r, { envelope: action }).verified);
  if (reviewer ? observation.approval_decision !== 'deny' : observation.approval_decision !== null && !approved) return false;

  if (source === 'policy' || source === 'callback') {
    const rules = (policy?.effective_rule_metadata ?? []).filter(rule => rule.outcome_action === 'block');
    return route === 'block' && policy?.effective_decision === 'deny' && text(denial.guard_decision_id)
      && actor_id === 'osuite_workspace_guard' && rules.some(rule => rule.rule_type === 'webhook_check') === (source === 'callback')
      && (!rules.length || same(denial.rule_ids, rules.map(rule => rule.rule_id)));
  }
  // Revocation closes an existing approval request and keeps its original route.
  if (!previous || denial.guard_decision_id != null || !['require_approval', 'require_dual_approval'].includes(route)
      || policy?.effective_decision !== route || proof.approval_summary?.approval_state !== 'denied') return false;
  if (source === 'revocation') return true;
  if (!reviewer) return false;
  const denied = receipts.filter(r => r.source === 'workspace' && r.decision === 'deny');
  const [receipt] = denied;
  return denied.length === 1 && receipt.actor_id === actor_id && receipt.decided_at === decided_at
    && receipt.workflow_state === 'denied' && receipt.tool_input_digest === marker.input_digest
    && verifyApprovalReceipt(receipt, { envelope: action }).verified
    && (!proof.approvals.length || proof.approvals.some(vote => vote.actor_id === actor_id
      && vote.decision === 'deny' && vote.decided_at === decided_at));
}

function checkRecord(record, proofPin, roots, authorityIds, hybrid, archives) {
  const reasons = [];
  let identity;
  const failRecord = code => ({ ...identity, reasons: [...reasons, code], outcome: 'unknown' });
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
  const custom = statement.predicateType === CUSTOM_TARGET_PREDICATE;
  const outcome = proof?.outcome;
  const refusal = outcome?.non_execution && !Object.hasOwn(outcome, 'native_owner_receipt') && !Object.hasOwn(outcome, 'native_owner_closure');
  if (custom && p && opened.digest === record.payload_sha256 && statement._type === 'https://in-toto.io/Statement/v1') {
    identity = { custom, action_id: p.action_id, org_id: p.org_id, log_id: p.log_id, position: p.position };
    if (unsigned) return { ...identity, reasons, outcome: 'unknown' };
    if (p.custom_target?.archive) archives.set(p.custom_target.digest, p.custom_target.archive);
    // Studio marks every open custom target as missing a closure, including refusals.
    if (p.custom_target?.verified === false && !(refusal && p.custom_target.code === 'OWNER_CLOSURE_MISSING')) {
      return failRecord(p.custom_target.code || 'TARGET_ARCHIVE_MISSING');
    }
  }
  let marker;
  try { marker = JSON.parse(action?.input_summary)?.osuite_native_call; } catch { return failRecord('INVALID_RECORD_BINDING'); }
  if (opened.digest !== record.payload_sha256 || statement._type !== 'https://in-toto.io/Statement/v1'
      || (!custom && statement.predicateType !== NATIVE_RANGE_PREDICATE) || proof.schema_version !== 'osuite.proof_bundle.v1'
      || proof.derived_from_legacy || action.runtime_family !== 'sdk_tool_runtime' || action.adapter_mode !== 'sdk_wrapper'
      || !actionId.test(p.action_id || '') || !safeId(p.agent_id) || !safeId(p.org_id)
      || action.action_id !== p.action_id || action.agent_id !== p.agent_id || action.org_id !== p.org_id
      || marker?.schema_version !== 'osuite.native_tool_call.v1'
      || ![marker.input_digest, marker.binding_digest, marker.operation_digest].every(value => typeof value === 'string' && hex.test(value))
      || !Array.isArray(statement.subject) || statement.subject.length !== 1 || statement.subject[0]?.name !== p.action_id
      || ((!custom || refusal) && (proof.manifest?.digest !== proofDigest(proofManifestPayload(proof))
        || `sha256:${statement.subject[0]?.digest?.sha256}` !== proof.manifest.digest))) return failRecord('INVALID_RECORD_BINDING');
  const runtime = checkRuntime(record, action, marker, roots);
  const principal = checkPrincipalEvidence(action, marker, roots, runtime);
  if (runtime) reasons.push(runtime);
  if (principal && !principal.verified && principal.code !== runtime) reasons.push(principal.code);
  const authorities = [...authorityIds, ...(opened.keyids || [])];
  identity ??= { action_id: p.action_id, org_id: p.org_id, log_id: p.log_id, position: p.position };
  if (refusal && !reasons.length) {
    if (!confirmedRefusal(proof, marker, p.observation)) return failRecord('INVALID_REFUSAL');
    const { source, actor_id, decided_at } = outcome.non_execution;
    if (!validDelegation({ ...p, input_digest: marker.input_digest, timestamp_start: p.observation.timestamp_start,
      business_authority: action.business_authority, approval_receipts: proof.approval_receipts,
      execution: proof.execution, outcome: 'unknown' }, roots.issuers)) return failRecord('INVALID_DELEGATION');
    if (custom) {
      const issue = customRefusalIssue(p, marker, roots, archives, authorities);
      if (issue) return failRecord(issue);
    } else if (customProof(p)) return failRecord(CUSTOM_UNSUPPORTED);
    return { ...identity, reasons, outcome: 'refused', refusal: { source, actor_id, decided_at },
      ...(principal?.verified ? { principal } : {}) };
  }
  const owner = custom ? checkCustom(statement, roots, archives, authorities)
    : checkOwner(proof, { ...p, input_digest: marker.input_digest }, roots, authorities);
  if (!owner.verified) reasons.push(owner.code);
  if (owner.outcome === 'committed' && outcome.non_execution?.decision === 'deny') return failRecord('REFUSAL_OWNER_CONFLICT');
  return { ...identity, reasons,
    evidence_class: owner.verified ? evidenceClass(action.native_resource.receipt_schema) : undefined,
    ...(custom ? { customTarget: owner.customTarget } : {}),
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
  const evidenceClasses = { resource_signed: 0, keyed_readback: 0 };
  const archives = new Map(), custom = [];
  function inspect(record) {
    try { return checkRecord(record, proofPin, roots, authorityIds, hybrid, archives); }
    catch { return { reasons: ['INVALID_RECORD'], outcome: 'unknown' }; }
  }
  // Keep delivery order for the checkpoint. A shared archive can arrive later.
  const checked = Array.from(records, inspect);
  const results = checked.map((result, index) => {
    if (result.custom && result.reasons.includes('TARGET_ARCHIVE_MISSING')) result = inspect(records[index]);
    const { action_id, org_id, log_id, position, principal, reasons: issues } = result;
    if (action_id) {
      if (seen.has(action_id)) issues.push('DUPLICATE_RECORD');
      seen.add(action_id);
      if (scope && (org_id !== scope.org_id || log_id !== scope.log_id || !Number.isSafeInteger(position)
          || position < scope.first_position || position > scope.last_position)) issues.push('RECORD_OUTSIDE_CHECKPOINT');
      else if (scope && position !== scope.first_position + index) issues.push('RECORD_OUT_OF_ORDER');
    }
    if (result.custom) custom.push({ verified: !issues.length });
    const outcome = (result.custom || result.refusal) && issues.length ? 'unknown' : result.outcome;
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (result.evidence_class && !issues.length) evidenceClasses[result.evidence_class]++;
    return { index, position: position ?? null, action_id: action_id ?? null,
      ...(result.customTarget ? { customTarget: result.customTarget } : {}),
      outcome, ...(outcome === 'refused' ? { refusal: result.refusal } : {}), verified: issues.length === 0, reasons: issues,
      ...(result.evidence_class ? { evidence_class: result.evidence_class } : {}),
      ...(principal ? { principal } : {}) };
  });
  if (results.some(record => !record.verified)) reasons.push('RECORD_VERIFICATION_FAILED');
  return { verified: reasons.length === 0, scope, reasons, count: records.length, outcomes, evidenceClasses, records: results,
    ...(custom.length ? { customTargets: customCounts(custom) } : {}) };
}
