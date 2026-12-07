import { exactFields } from './governed-tools/dsse.mjs';
import { NATIVE_HYBRID_RECORD_SCHEMA, NATIVE_RANGE_RECORD_SCHEMA, verifyNativeReceipt } from './native-proof.mjs';
import { HYBRID_PROFILE, openHybridEvidence, signHybridEvidence } from './receipt-crypto.mjs';
import { sha256 } from './runtime/protocol.mjs';

export const BASIC_RECEIPT_SCHEMA = 'osuite.basic_receipt.v2';
export const BASIC_RECEIPT_TYPE = 'application/vnd.osuite.basic-receipt.v2+json';

const failure = code => ({ verified: false, code });

export function signBasicReceipt(receipt, signer) {
  const body = { ...receipt, receipt_type: BASIC_RECEIPT_SCHEMA };
  return { receipt_type: BASIC_RECEIPT_SCHEMA, dsse_envelope: signHybridEvidence(BASIC_RECEIPT_TYPE, body, signer) };
}

export function verifyReceipt(file, { keys, expectedDigest, requireHybrid = false } = {}) {
  if (typeof file !== 'string' && !Buffer.isBuffer(file)) return failure('INVALID_RECEIPT');
  if (Buffer.byteLength(file) > 2_000_000) return failure('RECEIPT_TOO_LARGE');
  let receipt;
  try { receipt = JSON.parse(file); } catch { return failure('INVALID_RECEIPT'); }

  if (receipt?.receipt_type === BASIC_RECEIPT_SCHEMA || receipt?.schema_version === NATIVE_HYBRID_RECORD_SCHEMA) {
    // Duplicate JSON members can hide a signature set during parsing.
    const compact = file.toString().replace(/"[^"\\]*(?:\\.[^"\\]*)*"|[\t\n\r ]+/gs,
      token => token.startsWith('"') ? JSON.stringify(JSON.parse(token)) : '');
    if (compact !== JSON.stringify(receipt)) return failure('INVALID_RECEIPT');
  }
  if (receipt?.receipt_type === BASIC_RECEIPT_SCHEMA) {
    if (!exactFields(receipt, ['receipt_type', 'dsse_envelope'])) return failure('INVALID_RECEIPT');
    const opened = openHybridEvidence(receipt.dsse_envelope, BASIC_RECEIPT_TYPE, keys, 'proof');
    if (!opened.verified) return opened;
    if (opened.value.receipt_type !== BASIC_RECEIPT_SCHEMA || typeof opened.value.action_id !== 'string'
        || typeof opened.value.workspace_id !== 'string' || !opened.value.action_id || !opened.value.workspace_id) {
      return failure('INVALID_RECEIPT');
    }
    return { verified: true, profile: HYBRID_PROFILE, kind: 'basic-receipt', payload_sha256: opened.digest };
  }
  if (['osuite.native_proof.v1', NATIVE_RANGE_RECORD_SCHEMA, NATIVE_HYBRID_RECORD_SCHEMA].includes(receipt?.schema_version)) {
    const roots = receipt.schema_version === NATIVE_HYBRID_RECORD_SCHEMA ? { hybrid: keys } : keys;
    return verifyNativeReceipt(receipt, roots, { requireHybrid });
  }
  if (receipt?.receipt_type !== 'osuite.basic_receipt.v1') return failure('UNSUPPORTED_RECEIPT_VERSION');
  if (requireHybrid) return failure('HYBRID_REQUIRED');
  if (typeof expectedDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedDigest)) {
    return failure('TRUSTED_DIGEST_REQUIRED');
  }
  const digest = `sha256:${sha256(file)}`;
  return digest === expectedDigest ? { verified: true, profile: 'sha256-file', kind: 'basic-receipt', digest }
    : failure('RECEIPT_DIGEST_MISMATCH');
}
