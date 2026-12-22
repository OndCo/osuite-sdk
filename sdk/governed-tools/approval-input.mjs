import { canonicalJson, sha256, toolInputDigest } from '../runtime/protocol.mjs';
import { proofManifestPayload } from './proof-digest.mjs';

const invalid = code => ({ verified: false, input_binding: 'invalid', code });
const hash = value => sha256(canonicalJson(value));

// Verify integrity separately from whether an input comparison was requested.
// A hash by itself does not authenticate the origin of a receipt.
export function verifyApprovalReceipt(receipt, { toolName, toolInput, envelope } = {}) {
  if (receipt?.source !== 'workspace') return invalid('INVALID_APPROVAL_RECEIPT');
  const { receipt_hash, ...payload } = receipt;
  const scope = receipt.approval_scope;
  if (hash(payload) !== receipt_hash || !receipt.action_id || scope?.kind !== 'single_action'
      || scope.action_id !== receipt.action_id || scope.reusable !== false
      || scope.canonical_fingerprint !== receipt.canonical_fingerprint
      || receipt.workflow_id !== `wf_${receipt.action_id}`
      || (envelope && (receipt.action_id !== envelope.action_id
        || receipt.canonical_fingerprint !== (envelope.cava?.fingerprint ?? null)))) {
    return invalid('INVALID_APPROVAL_RECEIPT');
  }
  if (!Object.hasOwn(receipt, 'tool_input_digest') && !Object.hasOwn(receipt, 'approval_fingerprint')) {
    return { verified: toolInput === undefined, input_binding: 'unbound' };
  }
  const digest = receipt.tool_input_digest;
  const recorded = envelope?.hook_operation?.input_digest ?? envelope?.tool_input_digest;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
      || typeof receipt.approval_fingerprint !== 'string' || !/^apfp_[a-f0-9]{64}$/.test(receipt.approval_fingerprint)
      || (recorded != null && recorded !== digest)) return invalid('INVALID_INPUT_BINDING');
  if (toolInput === undefined) return { verified: true, input_binding: 'bound' };
  const name = toolName ?? receipt.tool_name ?? envelope?.tool_name;
  if (receipt.tool_name && receipt.tool_name !== name) return invalid('TOOL_NAME_MISMATCH');
  if (!name || typeof name !== 'string' || toolInput === null) return invalid('TOOL_AND_INPUT_REQUIRED');
  return toolInputDigest(name, toolInput) === digest
    ? { verified: true, input_binding: 'matched' }
    : { verified: false, input_binding: 'mismatch', code: 'INPUT_MISMATCH' };
}

export function checkApprovalInputs(proof, options = {}) {
  const receipts = Array.isArray(proof?.approval_receipts)
    ? proof.approval_receipts.filter(r => r?.source === 'workspace'
      && (r.approval_scope?.kind === 'single_action' || Object.hasOwn(r, 'tool_input_digest') || Object.hasOwn(r, 'approval_fingerprint'))) : [];
  if (!receipts.length) return { verified: options.toolInput === undefined, input_binding: 'absent' };
  const results = receipts.map(receipt => verifyApprovalReceipt(receipt, { ...options, envelope: proof.action_envelope }));
  const failed = results.find(result => !result.verified);
  if (failed) return failed;
  if (new Set(receipts.map(r => r.approval_fingerprint).filter(Boolean)).size > 1
      || new Set(receipts.map(r => r.tool_input_digest).filter(Boolean)).size > 1) return invalid('CONFLICTING_APPROVALS');
  return results.find(result => result.input_binding === 'unbound') || results[0];
}

export function verifyApprovalProof(packet, options = {}) {
  const proof = packet?.proof_bundle ?? packet?.stored_proof_bundle ?? packet;
  if (!proof?.action_envelope?.action_id || proof.manifest?.digest !== `sha256:${hash(proofManifestPayload(proof))}`) {
    return invalid('INVALID_PROOF_MANIFEST');
  }
  const result = checkApprovalInputs(proof, options);
  return result.input_binding === 'absent' ? invalid('MISSING_APPROVAL_RECEIPT') : result;
}
