import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const { AMBIT_RECEIPT_VECTORS, AMBIT_CAVA_MODULE } = process.env;
assert.ok(AMBIT_RECEIPT_VECTORS, 'Set AMBIT_RECEIPT_VECTORS to the generated pinned vector directory.');
assert.ok(AMBIT_CAVA_MODULE, 'Set AMBIT_CAVA_MODULE to the pinned CAVA ambit-receipt.js module.');
const vectors = resolve(AMBIT_RECEIPT_VECTORS);
const { buildAmbitReceipt, describeAmbitPublicKey, verifyAmbitReceipt } =
  await import(pathToFileURL(resolve(AMBIT_CAVA_MODULE)).href);
const manifest = JSON.parse(readFileSync(join(vectors, 'manifest.json')));
assert.equal(manifest.profile, 'ambit-receipt-v1');
assert.equal(manifest.cases.length, 36);
assert.equal(new Set(manifest.cases.map(vector => vector.id)).size, 36);

const statuses = {
  ok: 0, invalid_signature: 1, invalid_receipt: 2, digest_mismatch: 3,
  untrusted_issuer: 4, missing_evidence: 5, unknown_outcome: 6, unsupported_algorithm: 7,
};

const putJson = (path, data) => writeFileSync(path, JSON.stringify(data));

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'osuite-ambit-conformance-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function checkCli(cwd, args, format, code, synthetic) {
  const result = spawnSync(process.execPath, [cli, 'receipt', ...args], { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, statuses[code], result.stderr || result.stdout);
  const expected = { format, code };
  if (synthetic !== undefined) expected.synthetic = synthetic;
  assert.equal(result.stdout, JSON.stringify(expected) + '\n');
  assert.equal(result.stderr, '');
}

function writeVectorEvidenceMap(directory, evidence) {
  const evidenceFile = join(directory, 'evidence-map.json');
  putJson(evidenceFile, Object.fromEntries(Object.entries(evidence).map(([ref, file]) => (
    [ref, relative(directory, join(vectors, file))]
  ))));
  return evidenceFile;
}

for (const vector of manifest.cases) {
  test(`pinned vector: ${vector.id}`, t => {
    const directory = temporaryDirectory(t);
    const flags = ['--format', vector.format];
    if (vector.trust) flags.push('--trust', join(vectors, vector.trust));
    if (vector.evidence) flags.push('--evidence-map', writeVectorEvidenceMap(directory, vector.evidence));
    if (vector.reference_sha256) flags.push('--digest', `sha256:${vector.reference_sha256}`);
    if (vector.require_hybrid) flags.push('--require-hybrid');
    checkCli(directory, ['verify', join(vectors, vector.receipt), ...flags], vector.format, vector.expected);
  });
}

const vector = manifest.cases.find(({ id }) => id === 'valid-hybrid');
const original = JSON.parse(readFileSync(join(vectors, vector.receipt)));
const { issuer, action, authority, decision, execution_ref, outcome } = JSON.parse(Buffer.from(original.payload, 'base64'));
const { id, tool_path, semantics } = action;
const claims = { issuer, synthetic: false, action: { id, tool_path, semantics }, authority, decision, execution_ref, outcome };
const evidence = new Map(Object.entries(vector.evidence).map(([ref, file]) => [ref, readFileSync(join(vectors, file))]));

test('SDK synthetic refund matches the pinned claims and readback bytes', t => {
  const directory = temporaryDirectory(t);
  const out = join(directory, 'refund');
  checkCli(directory, ['emit', '--synthetic', 'refund', '--out', out], manifest.profile, 'ok', true);
  const bytes = readFileSync(join(out, 'receipt.json'));
  const payload = JSON.parse(Buffer.from(JSON.parse(bytes).payload, 'base64'));
  const referencePayload = JSON.parse(Buffer.from(original.payload, 'base64'));
  delete payload.signers;
  delete referencePayload.signers;
  assert.deepEqual(payload, referencePayload);
  assert.deepEqual(readFileSync(join(out, 'refund-readback.json')), evidence.get(outcome.evidence.ref));
  const trust = JSON.parse(readFileSync(join(out, 'trust.json')));
  assert.deepEqual(verifyAmbitReceipt(bytes, { trust, evidence, requireHybrid: true }),
    { format: manifest.profile, code: 'ok' });
});

for (const [suite, algorithms] of [
  ['ed25519', ['ed25519']],
  ['ml-dsa-65', ['ml-dsa-65']],
  ['hybrid', ['ed25519', 'ml-dsa-65']],
]) {
  test(`CAVA and SDK cross-verify ${suite} in both directions`, t => {
    const directory = temporaryDirectory(t);
    const pairs = algorithms.map(algorithm => generateKeyPairSync(algorithm));
    const keys = pairs.map(({ publicKey }) => describeAmbitPublicKey(publicKey));
    const trust = {
      profile: 'ambit-receipt-trust-v1',
      bindings: [{ issuer, synthetic: false, tool_paths: [tool_path], keys }],
    };
    const trustFile = join(directory, 'trust.json');
    putJson(trustFile, trust);
    const evidenceFile = writeVectorEvidenceMap(directory, vector.evidence);
    const requireHybrid = suite === 'hybrid';

    const cavaReceipt = buildAmbitReceipt(claims, { signingKeys: pairs.map(pair => pair.privateKey) });
    const cavaFile = join(directory, 'cava.json');
    putJson(cavaFile, cavaReceipt);
    const verifyFlags = ['--trust', trustFile, '--evidence-map', evidenceFile];
    if (requireHybrid) verifyFlags.push('--require-hybrid');
    checkCli(directory, ['verify', cavaFile, ...verifyFlags], manifest.profile, 'ok');

    const paths = {};
    for (const [index, { privateKey }] of pairs.entries()) {
      const path = `${algorithms[index]}.der`;
      const der = privateKey.export({ format: 'der', type: 'pkcs8' });
      try { writeFileSync(join(directory, path), der, { mode: 0o600 }); } finally { der.fill(0); }
      paths[keys[index].algorithm] = path;
    }
    const claimsFile = join(directory, 'claims.json');
    const keysFile = join(directory, 'keys.json');
    const out = join(directory, 'issued');
    putJson(claimsFile, claims);
    putJson(keysFile, paths);
    checkCli(directory, ['emit', '--input', claimsFile, '--signing-keys', keysFile, '--signature', suite,
      '--out', out, '--evidence-map', evidenceFile], manifest.profile, 'ok', false);
    const sdkReceipt = readFileSync(join(out, 'receipt.json'));
    assert.equal(JSON.parse(sdkReceipt).payload, cavaReceipt.payload);
    assert.deepEqual(verifyAmbitReceipt(sdkReceipt, { trust, evidence, requireHybrid }),
      { format: manifest.profile, code: 'ok' });
  });
}
