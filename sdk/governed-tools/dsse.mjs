import { createPublicKey, sign, verify } from 'node:crypto';
import { canonicalJson, isObject, sha256 } from '../runtime/protocol.mjs';

export function exactFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

// Anyone can sign for these Ed25519 keys without a private key, and some Node versions accept such signatures.
const lowOrder = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);

export function isLowOrderKey(key) {
  const point = Buffer.from((Buffer.isBuffer(key) ? key : key.export({ format: 'der', type: 'spki' })).subarray(-32));
  point[31] &= 0x7f; // The top bit is the sign of x.
  return lowOrder.has(point.toString('hex'));
}

export function keyPin(key) {
  const publicKey = key.type === 'public' ? key : createPublicKey(key);
  return { key, id: sha256(publicKey.export({ format: 'der', type: 'spki' })) };
}

export function publicKeyPin(value, algorithm) {
  if (typeof value !== 'string' || value.length > 2500) return null;
  try {
    const pem = value.trim();
    const der = Buffer.from(pem, 'base64');
    const key = pem.startsWith('-----BEGIN PUBLIC KEY-----')
      ? createPublicKey(pem)
      : der.toString('base64') === pem && createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key?.asymmetricKeyType === algorithm && !isLowOrderKey(key) ? keyPin(key) : null;
  } catch { return null; }
}

export function pae(type, data) {
  return Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${data.length} `), data]);
}

const algorithm = key => key.asymmetricKeyType === 'ed25519' ? null : 'sha256';

export function signDsse(payloadType, value, signer) {
  const data = Buffer.from(canonicalJson(value));
  const signatures = signer
    ? [{ keyid: signer.id, sig: sign(algorithm(signer.key), pae(payloadType, data), signer.key).toString('base64') }]
    : [];
  return { payloadType, payload: data.toString('base64'), signatures };
}

export function openDsse(envelope, payloadType, pin) {
  if (!exactFields(envelope, ['payloadType', 'payload', 'signatures']) || envelope.payloadType !== payloadType
      || typeof envelope.payload !== 'string' || envelope.payload.length > 1_500_000 || !Array.isArray(envelope.signatures)) return null;
  try {
    const data = Buffer.from(envelope.payload, 'base64');
    if (data.toString('base64') !== envelope.payload) return null;
    if (pin) {
      const [signature] = envelope.signatures;
      if (envelope.signatures.length !== 1 || !exactFields(signature, ['keyid', 'sig']) || signature.keyid !== pin.id
          || typeof signature.sig !== 'string' || signature.sig.length > 1500) return null;
      const bytes = Buffer.from(signature.sig, 'base64');
      if (bytes.toString('base64') !== signature.sig
          || !verify(algorithm(pin.key), pae(payloadType, data), pin.key, bytes)) return null;
    } else if (envelope.signatures.length !== 0) return null;
    const value = JSON.parse(data);
    if (!isObject(value) || !Buffer.from(canonicalJson(value)).equals(data)) return null;
    return { value, digest: sha256(data) };
  } catch { return null; }
}
