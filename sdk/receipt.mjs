export { verifyApprovalReceipt, verifyApprovalProof } from './governed-tools/approval-input.mjs';
import { exactFields } from './governed-tools/dsse.mjs';
import { NATIVE_HYBRID_RECORD_SCHEMA, NATIVE_RANGE_RECORD_SCHEMA, verifyNativeReceipt } from './native-proof.mjs';
import { HYBRID_PROFILE, openHybridEvidence, signHybridEvidence } from './receipt-crypto.mjs';
import { sha256 } from './runtime/protocol.mjs';

export const BASIC_RECEIPT_SCHEMA = 'osuite.basic_receipt.v2';
export const BASIC_RECEIPT_TYPE = 'application/vnd.osuite.basic-receipt.v2+json';

const customBasic = 'osuite.basic_receipt.v3';
const customType = 'application/vnd.osuite.basic-receipt.v3+json';
const failure = code => ({ verified: false, code });

export function signBasicReceipt(receipt, signer) {
  if (receipt.receipt_type === customBasic) {
    return { receipt_type: customBasic, dsse_envelope: signHybridEvidence(customType, receipt, signer) };
  }
  const body = { ...receipt, receipt_type: BASIC_RECEIPT_SCHEMA };
  return { receipt_type: BASIC_RECEIPT_SCHEMA, dsse_envelope: signHybridEvidence(BASIC_RECEIPT_TYPE, body, signer) };
}

function verifyCustomBasic(receipt, keys, profile) {
  const result = verifyNativeReceipt(receipt.custom_target, keys);
  if (!result.verified) return result;
  const target = result.customTarget;
  const confirmation = receipt.outcome?.resource_confirmation;
  if (!target || result.actionId !== receipt.action_id || result.orgId !== receipt.workspace_id || result.status !== receipt.outcome?.status
      || confirmation?.source !== 'keyed_readback' || target.templateId !== confirmation.template_id
      || target.version !== confirmation.version || target.observed_ms !== confirmation.observed_ms
      || target.revoked_at !== confirmation.revoked_at
      || result.receiptId !== confirmation.receipt_id || result.confirmation !== confirmation.state) {
    return failure('INVALID_RECORD_BINDING');
  }
  return { ...result, profile, kind: 'basic-receipt' };
}

export function verifyReceipt(file, { keys, expectedDigest, requireHybrid = false } = {}) {
  if (typeof file !== 'string' && !Buffer.isBuffer(file)) return failure('INVALID_RECEIPT');
  if (Buffer.byteLength(file) > 2_000_000) return failure('RECEIPT_TOO_LARGE');
  let receipt;
  try { receipt = JSON.parse(file); } catch { return failure('INVALID_RECEIPT'); }

  const custom = receipt?.receipt_type === customBasic;
  if (custom || receipt?.receipt_type === BASIC_RECEIPT_SCHEMA || receipt?.schema_version === NATIVE_HYBRID_RECORD_SCHEMA) {
    // Duplicate JSON members can hide a signature set during parsing.
    const compact = file.toString().replace(/"[^"\\]*(?:\\.[^"\\]*)*"|[\t\n\r ]+/gs,
      token => token.startsWith('"') ? JSON.stringify(JSON.parse(token)) : '');
    if (compact !== JSON.stringify(receipt)) return failure('INVALID_RECEIPT');
  }
  if (receipt?.receipt_type === BASIC_RECEIPT_SCHEMA || (custom && receipt.dsse_envelope)) {
    if (!exactFields(receipt, ['receipt_type', 'dsse_envelope'])) return failure('INVALID_RECEIPT');
    const opened = openHybridEvidence(receipt.dsse_envelope, custom ? customType : BASIC_RECEIPT_TYPE, custom ? keys?.hybrid : keys, 'proof');
    if (!opened.verified) return opened;
    if (custom && opened.value.receipt_type === customBasic) return verifyCustomBasic(opened.value, keys, HYBRID_PROFILE);
    if (custom || opened.value.custom_target || opened.value.receipt_type !== BASIC_RECEIPT_SCHEMA || typeof opened.value.action_id !== 'string'
        || typeof opened.value.workspace_id !== 'string' || !opened.value.action_id || !opened.value.workspace_id) {
      return failure('INVALID_RECEIPT');
    }
    return { verified: true, profile: HYBRID_PROFILE, kind: 'basic-receipt', payload_sha256: opened.digest };
  }
  if (['osuite.native_proof.v1', NATIVE_RANGE_RECORD_SCHEMA, NATIVE_HYBRID_RECORD_SCHEMA].includes(receipt?.schema_version)) {
    const roots = receipt.schema_version === NATIVE_HYBRID_RECORD_SCHEMA && !keys?.hybrid ? { hybrid: keys } : keys;
    return verifyNativeReceipt(receipt, roots, { requireHybrid });
  }
  if (!custom && (receipt?.custom_target || receipt?.receipt_type !== 'osuite.basic_receipt.v1')) return failure('UNSUPPORTED_RECEIPT_VERSION');
  if (requireHybrid) return failure('HYBRID_REQUIRED');
  if (typeof expectedDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedDigest)) {
    return failure('TRUSTED_DIGEST_REQUIRED');
  }
  const digest = `sha256:${sha256(file)}`;
  if (custom && digest === expectedDigest) return verifyCustomBasic(receipt, keys, 'sha256-file');
  return digest === expectedDigest ? { verified: true, profile: 'sha256-file', kind: 'basic-receipt', digest }
    : failure('RECEIPT_DIGEST_MISMATCH');
}
