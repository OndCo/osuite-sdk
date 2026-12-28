import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exactFields, keyPin, openDsse, pae, publicKeyPin, signDsse } from '../governed-tools/dsse.mjs';
import { ownerReceiptKey } from '../governed-tools/owner-receipt.mjs';
import { NATIVE_PROOF_TYPE } from '../native-proof.mjs';
import { hybridPublicTrust, hybridSigner, importReceiptPublicKey, receiptAlgorithms, supportsHybridReceipts } from '../receipt-crypto.mjs';
import { BASIC_RECEIPT_SCHEMA, signBasicReceipt, verifyReceipt } from '../receipt.mjs';
import { canonicalJson, sha256 } from '../runtime/protocol.mjs';

import vectors from '../receipt-vectors.mjs';
import kat from './ml-dsa-65-kat.mjs';
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const hybridAvailable = supportsHybridReceipts();
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const makeSigner = role => hybridSigner(role, generateKeyPairSync('ed25519').privateKey, generateKeyPairSync('ml-dsa-65').privateKey);

test('legacy receipt accepts only its independently supplied exact file digest', () => {
  const file = Buffer.from(json(vectors.receipt));
  const expectedDigest = `sha256:${sha256(file)}`;
  assert.deepEqual(verifyReceipt(file, { expectedDigest }), {
    verified: true, profile: 'sha256-file', kind: 'basic-receipt', digest: expectedDigest,
  });
  assert.equal(verifyReceipt(file).code, 'TRUSTED_DIGEST_REQUIRED');
  assert.equal(verifyReceipt(Buffer.from(json({ ...vectors.receipt, action_id: 'changed' })), { expectedDigest }).code,
    'RECEIPT_DIGEST_MISMATCH');
  assert.equal(verifyReceipt(file, { expectedDigest, requireHybrid: true }).code, 'HYBRID_REQUIRED');
});

test('legacy native receipt authenticates the original DSSE statement with a pinned Ed25519 key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const body = {
    _type: 'https://in-toto.io/Statement/v1', predicateType: 'https://osuite.ai/attestations/native-tool/v1',
    predicate: { action_id: 'act_synthetic' },
  };
  const record = { schema_version: 'osuite.native_proof.v1', payload_sha256: sha256(canonicalJson(body)),
    dsse_envelope: signDsse(NATIVE_PROOF_TYPE, body, keyPin(privateKey)) };
  const keys = { proof: publicKey.export({ type: 'spki', format: 'pem' }) };
  assert.equal(verifyReceipt(json(record), { keys }).profile, 'ed25519');
  assert.equal(verifyReceipt(json(record), { keys, requireHybrid: true }).code, 'HYBRID_REQUIRED');
  record.dsse_envelope.signatures.push(record.dsse_envelope.signatures[0]);
  assert.equal(verifyReceipt(json(record), { keys }).verified, false);
});

test('a public key anyone can sign for is refused as a trusted key', () => {
  const spki = point => Buffer.concat([receiptAlgorithms[0].spkiPrefix, point]);
  const accepted = der => [publicKeyPin(der.toString('base64'), 'ed25519'), importReceiptPublicKey(der, receiptAlgorithms[0]),
    ownerReceiptKey(der.toString('base64'))].filter(Boolean).length;
  for (const y of ['00'.repeat(32), `01${'00'.repeat(31)}`, `ec${'ff'.repeat(30)}7f`, `ed${'ff'.repeat(30)}7f`, `ee${'ff'.repeat(30)}7f`,
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a']) {
    const point = Buffer.from(y, 'hex');
    assert.equal(accepted(spki(point)), 0, y);
    point[31] |= 0x80;
    assert.equal(accepted(spki(point)), 0, `${y} with the sign bit set`);
  }
  for (let i = 0; i < 20; i++) {
    assert.equal(accepted(generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' })), 3);
  }
});

test('older runtimes report hybrid verification as unavailable', { skip: hybridAvailable }, () => {
  const file = json({ receipt_type: BASIC_RECEIPT_SCHEMA, dsse_envelope: {} });
  assert.equal(verifyReceipt(file).code, 'ML_DSA_RUNTIME_UNAVAILABLE');
});

test('ML-DSA-65 key derivation and known signature match an independently computed FIPS 204 answer', {
  skip: !hybridAvailable,
}, () => {
  const seed = Buffer.from(sha256(kat.seed_label), 'hex');
  // RFC 9881 PKCS#8 seed encoding. The public test seed is derived only in memory.
  const der = Buffer.concat([Buffer.from('3034020100300b060960864801650304031204228020', 'hex'), seed]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  seed.fill(0);
  der.fill(0);
  const publicKey = createPublicKey(key);
  assert.equal(sha256(publicKey.export({ format: 'der', type: 'spki' })), kat.public_spki_sha256);
  const message = Buffer.from(kat.message);
  assert(verify(null, message, publicKey, Buffer.from(kat.signature_base64, 'base64')));
  assert(!verify(null, Buffer.concat([message, Buffer.of(0)]), publicKey, Buffer.from(kat.signature_base64, 'base64')));
  assert(verify(null, message, publicKey, sign(null, message, key)));
});

test('hybrid envelopes require an exact pair, both signatures and their original media type', { skip: !hybridAvailable }, () => {
  const proof = makeSigner('proof'), rotation = makeSigner('proof'), checkpoint = makeSigner('checkpoint');
  const trust = hybridPublicTrust([proof, rotation, checkpoint]);
  const signed = signBasicReceipt(vectors.receipt, proof);
  const check = value => verifyReceipt(json(value), { keys: trust, requireHybrid: true });
  assert(check(signed).verified);
  const duplicate = JSON.stringify(signed).replace('"dsse_envelope":', '"dsse_envelope":{},"dsse_envelope":');
  assert.equal(verifyReceipt(duplicate, { keys: trust }).code, 'INVALID_RECEIPT');
  assert(check(signBasicReceipt(vectors.receipt, rotation)).verified);
  assert.equal(check(signBasicReceipt(vectors.receipt, checkpoint)).code, 'UNTRUSTED_HYBRID_SIGNER');

  const { dsse_envelope: envelope } = signed;
  const message = pae(envelope.payloadType, Buffer.from(envelope.payload, 'base64'));
  assert(exactFields(signed, ['receipt_type', 'dsse_envelope']));
  for (const [index, signature] of envelope.signatures.entries()) {
    assert(verify(null, message, createPublicKey(proof.keys[index]), Buffer.from(signature.sig, 'base64')));
  }
  const legacyPin = keyPin(proof.keys[0]);
  const [ed, ml] = envelope.signatures;
  assert.equal(openDsse(envelope, envelope.payloadType, legacyPin), null);
  assert.equal(openDsse({
    ...envelope, payloadType: NATIVE_PROOF_TYPE, signatures: [{ keyid: ed.keyid, sig: ed.sig }],
  }, NATIVE_PROOF_TYPE, legacyPin), null);
  for (const signatures of [[ed, ed], [ed, ml, ml], [ml, ed], [ed, { ...ml, alg: 'unknown' }]]) {
    assert.equal(check({ ...signed, dsse_envelope: { ...envelope, signatures } }).code, 'INVALID_HYBRID_SIGNATURE_SET');
  }
  const rolled = signBasicReceipt(vectors.receipt, rotation);
  const mixed = [ed, rolled.dsse_envelope.signatures[1]];
  assert.equal(check({ ...signed, dsse_envelope: { ...envelope, signatures: mixed } }).code, 'INVALID_HYBRID_SIGNATURE_SET');
});

test('offline CLI generates and verifies every published vector with the expected exit code', { skip: !hybridAvailable }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'osuite-receipt-'));
  try {
    const out = join(directory, 'samples');
    const run = args => spawnSync(process.execPath, [cli, 'receipt', ...args], {
      cwd: directory, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(run(['sample', '--out', out]).status, 0);
    assert.notEqual(run(['sample', '--out', out]).status, 0, 'sample cannot overwrite an existing directory');
    for (const { name, verified, code } of vectors.cases) {
      const flags = name === 'legacy' ? ['--digest', readFileSync(join(out, 'legacy-digest.txt'), 'utf8').trim()]
        : ['--keys', join(out, 'trust.json'), '--require-hybrid'];
      const result = run(['verify', '--file', join(out, `${name}.json`), ...flags]);
      assert.equal(result.status, verified ? 0 : 1, name);
      assert.equal(JSON.parse(result.stdout).verified, verified, name);
      assert.equal(JSON.parse(result.stdout).code, code, name);
      const positioned = run(['verify', join(out, `${name}.json`), '--format', 'osuite', ...flags]);
      assert.deepEqual([positioned.status, positioned.stdout, positioned.stderr],
        [result.status, result.stdout, result.stderr], name);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
