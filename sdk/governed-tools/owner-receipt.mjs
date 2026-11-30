import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson, isObject, safeId, sha256 } from '../runtime/protocol.mjs';

export const OWNER_RECEIPT_SCHEMA = 'osuite.native_owner_receipt.v1';
const digest = /^[a-f0-9]{64}$/;
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;

function bytes(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size / 3) * 4) return null;
  const buffer = Buffer.from(value, 'base64');
  return buffer.length === size && buffer.toString('base64') === value ? buffer : null;
}

export function ownerReceiptKey(value) {
  const spki = bytes(value, 44);
  if (!spki) return null;
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? { key, id: sha256(spki) } : null;
  } catch { return null; }
}

export function ownerReceiptPayload(claims) {
  return Buffer.from(`${OWNER_RECEIPT_SCHEMA}\n${canonicalJson(claims)}`);
}

export function verifyOwnerReceipt(receipt, expected, publicKey, { startedAt, now = Date.now() } = {}) {
  const { claims, signature } = receipt || {};
  if (!isObject(receipt) || Object.keys(receipt).length !== 2 || !isObject(claims) || Object.keys(claims).length !== 11
      || claims.schema_version !== OWNER_RECEIPT_SCHEMA || claims.complete !== true || claims.final !== true
      || !['committed', 'absent'].includes(claims.outcome) || !safeId(claims.receipt_id)
      || !['org_id', 'action_id', 'resource_id'].every(key => safeId(claims[key]) && claims[key] === expected[key])
      || !['input_digest', 'key_id'].every(key => digest.test(claims[key] || '') && claims[key] === expected[key])
      || !timestamp.test(claims.observed_at || '')) return false;
  const date = Date.parse(claims.observed_at);
  if (!Number.isFinite(date) || date > now + 30000 || (startedAt !== undefined && !(date >= Date.parse(startedAt)))) return false;
  const signer = ownerReceiptKey(publicKey);
  const sig = bytes(signature, 64);
  return Boolean(signer?.id === claims.key_id && sig && verify(null, ownerReceiptPayload(claims), signer.key, sig));
}
