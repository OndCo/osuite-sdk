import { createPublicKey, sign, verify } from 'node:crypto';
import { exactFields, isLowOrderKey, pae } from './governed-tools/dsse.mjs';
import { canonicalJson, isObject, sha256 } from './runtime/protocol.mjs';

export const HYBRID_PROFILE = 'hybrid-v1';
export const HYBRID_TRUST_SCHEMA = 'osuite.hybrid_trust.v1';

export const receiptAlgorithms = [
  {
    alg: 'Ed25519', type: 'ed25519', publicBytes: 44, signatureBytes: 64, invalid: 'INVALID_ED25519_SIGNATURE',
    spkiPrefix: Buffer.from('302a300506032b6570032100', 'hex'),
  },
  {
    alg: 'ML-DSA-65', type: 'ml-dsa-65', publicBytes: 1974, signatureBytes: 3309, invalid: 'INVALID_ML_DSA_65_SIGNATURE',
    spkiPrefix: Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex'),
  },
];
const roles = ['proof', 'checkpoint'];
const hex = /^[a-f0-9]{64}$/;
const failure = code => ({ verified: false, code });
const fields = ['alg', 'keyid'];
const maxPayload = 1_500_000;

export function supportsHybridReceipts() {
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  const [sslMajor, sslMinor] = (process.versions.openssl || '').split('.').map(Number);
  return (nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 6))
    && (sslMajor > 3 || (sslMajor === 3 && sslMinor >= 5));
}

export function decodeReceiptBase64(value, size) {
  if (typeof value !== 'string' || value.length === 0
      || (size !== undefined && value.length !== 4 * Math.ceil(size / 3))) return null;
  const bytes = Buffer.from(value, 'base64');
  return (size === undefined || bytes.length === size) && bytes.toString('base64') === value ? bytes : null;
}

export function describeReceiptKey(key, { alg, type }) {
  if (key?.type !== 'private' || key.asymmetricKeyType !== type) return null;
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
  return { alg, keyid: sha256(spki), spki: spki.toString('base64') };
}

export function pinnedReceiptSpki(value, keyid, { publicBytes }) {
  const der = decodeReceiptBase64(value, publicBytes);
  return der && sha256(der) === keyid ? der : null;
}

export function importReceiptPublicKey(der, { type }) {
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  return key.asymmetricKeyType === type && key.export({ format: 'der', type: 'spki' }).equals(der) && !isLowOrderKey(der) ? key : null;
}

export function signReceiptPayload(payloadType, data, keys) {
  const message = pae(payloadType, data);
  return keys.map(key => sign(null, message, key).toString('base64'));
}

export function verifyReceiptSignature(message, key, signature) {
  return verify(null, message, key, signature);
}

export function hybridSigner(role, ed25519, mlDsa65) {
  if (!roles.includes(role) || !supportsHybridReceipts()) throw new Error('HYBRID_SIGNING_UNAVAILABLE');
  const keys = [ed25519, mlDsa65];
  const descriptors = receiptAlgorithms.map((algorithm, index) => {
    const descriptor = describeReceiptKey(keys[index], algorithm);
    if (!descriptor) throw new Error('HYBRID_SIGNING_UNAVAILABLE');
    return descriptor;
  });
  return { keys, publicPair: { role, keys: descriptors } };
}

export function hybridPublicTrust(signers) {
  return { schema_version: HYBRID_TRUST_SCHEMA, pairs: signers.map(signer => signer.publicPair) };
}

export function signHybridEvidence(payloadType, body, signer) {
  const signers = signer.publicPair.keys.map(({ alg, keyid }) => ({ alg, keyid }));
  const data = Buffer.from(canonicalJson({ body, signers }));
  if (data.toString('base64').length > maxPayload) throw new Error('HYBRID_PAYLOAD_TOO_LARGE');
  const signed = signReceiptPayload(payloadType, data, signers.map((_, index) => signer.keys[index]));
  const signatures = signers.map((descriptor, index) => ({ ...descriptor, sig: signed[index] }));
  return { payloadType, payload: data.toString('base64'), signatures };
}

function trustedPair(trust, role, signers) {
  if (!exactFields(trust, ['schema_version', 'pairs']) || trust.schema_version !== HYBRID_TRUST_SCHEMA
      || !Array.isArray(trust.pairs) || trust.pairs.length > 64) return null;
  const matches = trust.pairs.filter(pair => exactFields(pair, ['role', 'keys']) && pair.role === role
    && Array.isArray(pair.keys) && pair.keys.length === receiptAlgorithms.length
    && signers.every(({ alg, keyid }, index) => pair.keys[index]?.alg === alg && pair.keys[index]?.keyid === keyid));
  if (matches.length !== 1) return null;
  const keys = matches[0].keys.map((descriptor, index) => {
    if (!exactFields(descriptor, [...fields, 'spki'])) return null;
    const algorithm = receiptAlgorithms[index];
    const der = pinnedReceiptSpki(descriptor.spki, descriptor.keyid, algorithm);
    return der ? importReceiptPublicKey(der, algorithm) : null;
  });
  return keys.every(Boolean) ? keys : null;
}

export function openHybridEvidence(envelope, payloadType, trust, role) {
  if (!supportsHybridReceipts()) return failure('ML_DSA_RUNTIME_UNAVAILABLE');
  if (!exactFields(envelope, ['payloadType', 'payload', 'signatures']) || envelope.payloadType !== payloadType
      || typeof envelope.payload !== 'string' || envelope.payload.length > maxPayload
      || !Array.isArray(envelope.signatures)) return failure('INVALID_HYBRID_ENVELOPE');
  if (envelope.signatures.length < receiptAlgorithms.length) return failure('HYBRID_SIGNATURE_MISSING');
  if (envelope.signatures.length !== receiptAlgorithms.length) return failure('INVALID_HYBRID_SIGNATURE_SET');

  try {
    const data = Buffer.from(envelope.payload, 'base64');
    if (data.toString('base64') !== envelope.payload) return failure('INVALID_HYBRID_PAYLOAD');
    const decoded = JSON.parse(data);
    if (!exactFields(decoded, ['body', 'signers']) || !isObject(decoded.body)
        || !Array.isArray(decoded.signers) || decoded.signers.length !== receiptAlgorithms.length
        || !Buffer.from(canonicalJson(decoded)).equals(data)) return failure('INVALID_HYBRID_PAYLOAD');
    const { body, signers } = decoded;
    const descriptorsMatch = receiptAlgorithms.every(({ alg }, index) => {
      const descriptor = signers[index], signature = envelope.signatures[index];
      return exactFields(descriptor, fields) && descriptor.alg === alg && typeof descriptor.keyid === 'string'
        && hex.test(descriptor.keyid) && exactFields(signature, [...fields, 'sig'])
        && signature.keyid === descriptor.keyid && signature.alg === alg;
    });
    if (!descriptorsMatch) return failure('INVALID_HYBRID_SIGNATURE_SET');
    const keys = trustedPair(trust, role, signers);
    if (!keys) return failure('UNTRUSTED_HYBRID_SIGNER');
    const message = pae(payloadType, data);
    for (const [index, descriptor] of receiptAlgorithms.entries()) {
      const signature = decodeReceiptBase64(envelope.signatures[index].sig, descriptor.signatureBytes);
      if (!signature || !verifyReceiptSignature(message, keys[index], signature)) return failure(descriptor.invalid);
    }
    return { verified: true, value: body, digest: sha256(canonicalJson(body)), keyids: signers.map(signer => signer.keyid) };
  } catch {
    return failure('INVALID_HYBRID_ENVELOPE');
  }
}
