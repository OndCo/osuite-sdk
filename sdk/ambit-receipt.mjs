import { toUSVString } from 'node:util';
import { exactFields, pae } from './governed-tools/dsse.mjs';
import {
  decodeReceiptBase64, describeReceiptKey, importReceiptPublicKey, pinnedReceiptSpki,
  receiptAlgorithms, signReceiptPayload, supportsHybridReceipts, verifyReceiptSignature,
} from './receipt-crypto.mjs';
import { canonicalJson, isObject, sha256 } from './runtime/protocol.mjs';

export const AMBIT_FORMAT = 'ambit-receipt-v1';
export const AMBIT_PAYLOAD_TYPE = 'application/vnd.ambit.receipt.v1+json';
export const AMBIT_TRUST_PROFILE = 'ambit-receipt-trust-v1';
export const AMBIT_JSON_LIMIT = 1024 * 1024;
export const CAVA_FORMAT = 'cava.receipt.v1';

const byAlgorithm = new Map(receiptAlgorithms.map(algorithm => [algorithm.alg, algorithm]));
export const signatureSuites = new Map([
  ['hybrid', receiptAlgorithms],
  ...receiptAlgorithms.map(algorithm => [algorithm.type, [algorithm]]),
]);
const claimFields = ['issuer', 'synthetic', 'action', 'authority', 'decision', 'execution_ref', 'outcome'];
const actionFields = ['id', 'tool_path', 'semantics'];
const isReference = value => typeof value === 'string' && value.length > 0;
const isOptionalReference = value => value === null || isReference(value);
export const isReceiptDigest = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);

export class AmbitReceiptError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function parseReceiptJson(bytes, { profileLimits = false, integerOnly = false } = {}) {
  if (profileLimits && bytes.length > AMBIT_JSON_LIMIT) throw new SyntaxError('Ambit JSON exceeds 1 MiB');
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(source);

  // Check the original tokens for names and number spellings that JSON.parse discards.
  const tokens = /["{}[\]]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  const stringMarks = /["\\]/g;
  const colon = /[ \t\r\n]*:/y;
  const stack = [];
  let token;
  while ((token = tokens.exec(source))) {
    const [text] = token;
    if (text === '"') {
      stringMarks.lastIndex = tokens.lastIndex;
      while (stringMarks.exec(source)[0] === '\\') stringMarks.lastIndex++;
      tokens.lastIndex = stringMarks.lastIndex;
      const string = JSON.parse(source.slice(token.index, tokens.lastIndex));
      if (toUSVString(string) !== string) throw new SyntaxError('Invalid JSON Unicode scalar');
      colon.lastIndex = tokens.lastIndex;
      if (colon.test(source)) {
        const names = stack.at(-1);
        if (names.has(string)) throw new SyntaxError('Duplicate JSON member');
        names.add(string);
      }
    } else if (text === '{' || text === '[') {
      stack.push(text === '{' ? new Set() : null);
      if (profileLimits && stack.length > 64) throw new SyntaxError('Ambit JSON exceeds 64 levels');
    } else if (text === '}' || text === ']') {
      stack.pop();
    } else if (integerOnly && (/[.eE]/.test(text) || text === '-0' || !Number.isSafeInteger(Number(text)))) {
      throw new SyntaxError('Expected a safe integer in minimal decimal form');
    }
  }
  return value;
}

function validClaims({ issuer, synthetic, action, authority, decision, execution_ref: executionRef, outcome }) {
  if (!isReference(issuer) || typeof synthetic !== 'boolean'
      || !isReference(action.id) || !isReference(action.tool_path)
      || !isObject(action.semantics) || Object.keys(action.semantics).length === 0
      || !exactFields(authority, ['delegation_ref', 'approver_ref'])
      || !isOptionalReference(authority.delegation_ref) || !isOptionalReference(authority.approver_ref)
      || !['allow', 'deny', 'require_approval'].includes(decision) || !isOptionalReference(executionRef)) return false;
  if (outcome?.status === 'unknown') {
    return exactFields(outcome, ['status', 'reason']) && isReference(outcome.reason);
  }
  return outcome?.status === 'observed' && isReference(executionRef)
    && exactFields(outcome, ['status', 'evidence']) && exactFields(outcome.evidence, ['ref', 'sha256'])
    && isReference(outcome.evidence.ref) && isReceiptDigest(outcome.evidence.sha256);
}

function fingerprint({ semantics, tool_path }) {
  return sha256(canonicalJson({ semantics, tool_path }));
}

export function prepareAmbitClaims(claims) {
  if (!exactFields(claims, claimFields) || !exactFields(claims.action, actionFields) || !validClaims(claims)) {
    throw new AmbitReceiptError('invalid_receipt');
  }
  return {
    ...claims,
    profile: AMBIT_FORMAT,
    action: { ...claims.action, semantic_fingerprint: fingerprint(claims.action) },
  };
}

export function supportsReceiptSuite(algorithms) {
  return algorithms.every(({ type }) => type === 'ed25519') || supportsHybridReceipts();
}

export function signAmbitReceipt(claims, algorithms, privateKeys) {
  const keys = algorithms.map((algorithm, index) => {
    const descriptor = describeReceiptKey(privateKeys[index], algorithm);
    if (!descriptor) throw new AmbitReceiptError('invalid_signature');
    const { alg, keyid, spki } = descriptor;
    return { algorithm: alg, keyid, public_key: spki };
  });
  const signers = keys.map(({ algorithm, keyid }) => ({ algorithm, keyid }));
  if (!validSignerOrder(signers)) throw new AmbitReceiptError('invalid_signature');
  const data = Buffer.from(canonicalJson({ ...claims, signers }));
  if (data.length > AMBIT_JSON_LIMIT) throw new AmbitReceiptError('invalid_receipt');
  const signatures = signReceiptPayload(AMBIT_PAYLOAD_TYPE, data, privateKeys);
  return {
    receipt: {
      payloadType: AMBIT_PAYLOAD_TYPE,
      payload: data.toString('base64'),
      signatures: signers.map(({ keyid }, index) => ({ keyid, sig: signatures[index] })),
    },
    keys,
  };
}

function validSignerOrder(signers) {
  return signers.length === 1 ? byAlgorithm.has(signers[0].algorithm)
    : signers.length === 2 && signers[0].algorithm === 'Ed25519'
      && signers[1].algorithm === 'ML-DSA-65' && signers[0].keyid !== signers[1].keyid;
}

function validTrustBinding(binding) {
  return exactFields(binding, ['issuer', 'synthetic', 'tool_paths', 'keys'])
    && isReference(binding.issuer) && typeof binding.synthetic === 'boolean'
    && Array.isArray(binding.tool_paths) && binding.tool_paths.length > 0
    && binding.tool_paths.every(isReference) && new Set(binding.tool_paths).size === binding.tool_paths.length
    && Array.isArray(binding.keys) && binding.keys.every(key => exactFields(key, ['algorithm', 'keyid', 'public_key'])
      && isReceiptDigest(key.keyid) && isReference(key.public_key)) && validSignerOrder(binding.keys);
}

function matchingKeys(trust, { issuer, synthetic, action, signers }) {
  if (!exactFields(trust, ['profile', 'bindings']) || trust.profile !== AMBIT_TRUST_PROFILE
      || !Array.isArray(trust.bindings) || !trust.bindings.every(validTrustBinding)) return null;
  const bindings = trust.bindings.filter(binding => binding.issuer === issuer && binding.synthetic === synthetic
    && binding.tool_paths.includes(action.tool_path) && binding.keys.length === signers.length
    && binding.keys.every(({ algorithm, keyid }, index) => (
      algorithm === signers[index].algorithm && keyid === signers[index].keyid
    )));
  return bindings.length === 1 ? bindings[0].keys : null;
}

function verifyAmbitSignatures(payload, data, signatures, requireHybrid, loadTrust) {
  const { signers } = payload;
  if (!Array.isArray(signers) || !signers.every(signer => exactFields(signer, ['algorithm', 'keyid'])
      && isReceiptDigest(signer.keyid)) || !validSignerOrder(signers) || (requireHybrid && signers.length !== 2)
      || !Array.isArray(signatures) || signatures.length !== signers.length) return 'invalid_signature';

  const algorithms = signers.map(({ algorithm }) => byAlgorithm.get(algorithm));
  const rawSignatures = signatures.map((signature, index) => (
    exactFields(signature, ['keyid', 'sig']) && signature.keyid === signers[index].keyid
      ? decodeReceiptBase64(signature.sig, algorithms[index].signatureBytes) : null
  ));
  if (!rawSignatures.every(Boolean)) return 'invalid_signature';

  const keys = matchingKeys(loadTrust?.(), payload);
  if (!keys) return 'untrusted_issuer';
  const spkis = keys.map(({ public_key, keyid }, index) => pinnedReceiptSpki(public_key, keyid, algorithms[index]));
  // Check the DER algorithm identifier even when the runtime cannot import the key.
  if (!spkis.every((spki, index) => {
    const { spkiPrefix } = algorithms[index];
    return spki?.subarray(0, spkiPrefix.length).equals(spkiPrefix);
  })) return 'untrusted_issuer';
  if (!supportsReceiptSuite(algorithms)) return 'unsupported_algorithm';
  let publicKeys;
  try {
    publicKeys = spkis.map((spki, index) => importReceiptPublicKey(spki, algorithms[index]));
  } catch (error) {
    return error.code === 'ERR_OSSL_EVP_UNSUPPORTED' ? 'unsupported_algorithm' : 'untrusted_issuer';
  }
  if (!publicKeys.every(Boolean)) return 'untrusted_issuer';
  const message = pae(AMBIT_PAYLOAD_TYPE, data);
  try {
    return publicKeys.every((key, index) => verifyReceiptSignature(message, key, rawSignatures[index]))
      ? 'ok' : 'invalid_signature';
  } catch (error) {
    return error.code === 'ERR_OSSL_EVP_UNSUPPORTED' ? 'unsupported_algorithm' : 'invalid_signature';
  }
}

export function verifyAmbitReceipt(bytes, { requireHybrid = false, loadTrust, loadEvidence } = {}) {
  let envelope, data, payload;
  try {
    envelope = parseReceiptJson(bytes, { profileLimits: true });
    if (!exactFields(envelope, ['payloadType', 'payload', 'signatures'])
        || envelope.payloadType !== AMBIT_PAYLOAD_TYPE) return 'invalid_receipt';
    data = decodeReceiptBase64(envelope.payload);
    if (!data) return 'invalid_receipt';
    payload = parseReceiptJson(data, { profileLimits: true, integerOnly: true });
    if (!exactFields(payload, [...claimFields, 'profile', 'signers']) || payload.profile !== AMBIT_FORMAT
        || !exactFields(payload.action, [...actionFields, 'semantic_fingerprint'])
        || !isReceiptDigest(payload.action.semantic_fingerprint) || !validClaims(payload)
        || !Buffer.from(canonicalJson(payload)).equals(data)) return 'invalid_receipt';
  } catch {
    return 'invalid_receipt';
  }

  const verified = verifyAmbitSignatures(payload, data, envelope.signatures, requireHybrid, loadTrust);
  if (verified !== 'ok') return verified;
  if (fingerprint(payload.action) !== payload.action.semantic_fingerprint) return 'digest_mismatch';
  if (payload.outcome.status === 'unknown') return 'unknown_outcome';
  return checkAmbitEvidence(payload.outcome.evidence, loadEvidence);
}

export function checkAmbitEvidence({ ref, sha256: expected }, loadEvidence) {
  const bytes = loadEvidence?.(ref);
  if (bytes === undefined) return 'missing_evidence';
  return sha256(bytes) === expected ? 'ok' : 'digest_mismatch';
}

export function verifyCavaDigest(bytes) {
  try {
    const receipt = parseReceiptJson(bytes);
    if (receipt?.schema_version !== CAVA_FORMAT) return 'invalid_receipt';
    const { receipt_hash: hash, ...body } = receipt;
    if (hash == null) return 'missing_evidence';
    if (!isReceiptDigest(hash)) return 'invalid_receipt';
    return sha256(canonicalJson(body)) === hash ? 'ok' : 'digest_mismatch';
  } catch {
    return 'invalid_receipt';
  }
}
