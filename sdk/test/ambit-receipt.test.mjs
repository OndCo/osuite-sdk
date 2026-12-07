import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { supportsHybridReceipts } from '../receipt-crypto.mjs';
import nativeVectors from '../receipt-vectors.mjs';
import { canonicalJson, sha256 } from '../runtime/protocol.mjs';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const profile = 'ambit-receipt-v1';
const hasMlDsa = supportsHybridReceipts();
const putJson = (path, data) => writeFileSync(path, JSON.stringify(data));
const getJson = path => JSON.parse(readFileSync(path));

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'osuite-ambit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(directory, args, execArgs = []) {
  const result = spawnSync(process.execPath, [...execArgs, cli, 'receipt', ...args], {
    cwd: directory, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function expectResult(result, status, code, { format = profile, synthetic } = {}) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  const expected = { format, code };
  if (synthetic !== undefined) expected.synthetic = synthetic;
  assert.equal(result.stdout, JSON.stringify(expected) + '\n');
  assert.equal(result.stderr, '');
}

for (const [suite, algorithms] of [
  ['ed25519', ['Ed25519']],
  ['ml-dsa-65', ['ML-DSA-65']],
  ['hybrid', ['Ed25519', 'ML-DSA-65']],
]) {
  test(`synthetic refund emits and reloads with ${suite}`, { skip: suite !== 'ed25519' && !hasMlDsa }, t => {
    const directory = temporaryDirectory(t);
    const out = join(directory, 'refund');
    const selection = suite === 'hybrid' ? [] : ['--signature', suite];
    expectResult(run(directory, ['emit', '--synthetic', 'refund', ...selection, '--out', out]), 0, 'ok', { synthetic: true });
    assert.deepEqual(readdirSync(out).sort(), ['evidence-map.json', 'receipt.json', 'refund-readback.json', 'trust.json']);

    const file = join(out, 'receipt.json');
    const trust = join(out, 'trust.json');
    const evidence = join(out, 'evidence-map.json');
    const receipt = getJson(file);
    const body = JSON.parse(Buffer.from(receipt.payload, 'base64'));
    assert.deepEqual(body.signers.map(signer => signer.algorithm), algorithms);
    assert.equal(body.action.semantics.target, 'refund-case-001');
    assert.deepEqual(body.action.semantics.amount, { value: '7300', unit: 'USD', scale: '2' });
    assert.equal(getJson(trust).profile, 'ambit-receipt-trust-v1');
    const [binding] = getJson(trust).bindings;
    assert.equal(binding.synthetic, true);
    assert.deepEqual(binding.tool_paths, ['payments.refund']);
    assert.deepEqual(binding.keys.map(key => key.keyid), body.signers.map(signer => signer.keyid));
    assert.equal(body.outcome.evidence.sha256, sha256(readFileSync(join(out, 'refund-readback.json'))));
    const verify = ['verify', file, '--trust', trust, '--evidence-map', evidence];
    expectResult(run(directory, verify), 0, 'ok');
    expectResult(run(directory, [...verify, '--require-hybrid']),
      suite === 'hybrid' ? 0 : 1, suite === 'hybrid' ? 'ok' : 'invalid_signature');
    expectResult(run(directory, ['verify', file, '--trust', trust]), 5, 'missing_evidence');
    expectResult(run(directory, ['verify', file, '--evidence-map', evidence]), 4, 'untrusted_issuer');
  });
}

test('older runtimes report unsupported ML-DSA-65 for both suites', { skip: hasMlDsa }, t => {
  const directory = temporaryDirectory(t);
  for (const suite of ['hybrid', 'ml-dsa-65']) {
    const out = join(directory, suite);
    expectResult(run(directory, ['emit', '--synthetic', 'refund', '--signature', suite, '--out', out]),
      7, 'unsupported_algorithm');
    assert.equal(existsSync(out), false);
  }
});

function realInput(directory) {
  const input = join(directory, 'inputs');
  mkdirSync(input);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  try { writeFileSync(join(input, 'ed.der'), der, { mode: 0o600 }); } finally { der.fill(0); }
  const readback = Buffer.from([0x00, 0xff, 0x0a]);
  writeFileSync(join(directory, 'readback.bin'), readback);
  const claims = {
    issuer: 'test-issuer', synthetic: false,
    action: { id: 'test-action', tool_path: 'payments.refund', semantics: { operation: 'refund', cents: 7300 } },
    authority: { delegation_ref: 'test-delegation', approver_ref: 'test-approver' },
    decision: 'allow', execution_ref: 'test-execution',
    outcome: { status: 'observed', evidence: { ref: '__proto__', sha256: sha256(readback) } },
  };
  const trust = {
    profile: 'ambit-receipt-trust-v1',
    bindings: [{
      issuer: claims.issuer, synthetic: false, tool_paths: [claims.action.tool_path],
      keys: [{ algorithm: 'Ed25519', keyid: sha256(spki), public_key: spki.toString('base64') }],
    }],
  };
  const claimsFile = join(input, 'claims.json');
  const keysFile = join(input, 'keys.json');
  const trustFile = join(input, 'trust.json');
  const evidenceFile = join(input, 'evidence.json');
  putJson(claimsFile, claims);
  putJson(keysFile, { Ed25519: 'ed.der' });
  putJson(trustFile, trust);
  putJson(evidenceFile, { [claims.outcome.evidence.ref]: '../readback.bin' });
  return { claims, trust, claimsFile, keysFile, trustFile, evidenceFile };
}

test('real input preserves claim references and checks exact evidence bytes through a relative map', t => {
  const directory = temporaryDirectory(t);
  const { claims, claimsFile, keysFile, trustFile, evidenceFile } = realInput(directory);
  const out = join(directory, 'issued');
  const emit = ['emit', '--input', claimsFile, '--signing-keys', keysFile, '--signature', 'ed25519', '--out', out];
  expectResult(run(directory, emit), 5, 'missing_evidence');
  putJson(evidenceFile, {});
  writeFileSync(join(directory, claims.outcome.evidence.ref), 'A receipt reference is not a filename.');
  expectResult(run(directory, [...emit, '--evidence-map', evidenceFile]), 5, 'missing_evidence');
  putJson(evidenceFile, { [claims.outcome.evidence.ref]: '../readback.bin' });
  putJson(claimsFile, { ...claims, outcome: { status: 'observed', evidence: { ...claims.outcome.evidence, sha256: '0'.repeat(64) } } });
  expectResult(run(directory, [...emit, '--evidence-map', evidenceFile]), 3, 'digest_mismatch');
  assert.equal(existsSync(out), false);

  putJson(claimsFile, claims);
  expectResult(run(directory, [...emit, '--evidence-map', evidenceFile]), 0, 'ok', { synthetic: false });
  assert.deepEqual(readdirSync(out), ['receipt.json']);
  const file = join(out, 'receipt.json');
  const { profile: payloadProfile, signers, action, ...protectedClaims } =
    JSON.parse(Buffer.from(getJson(file).payload, 'base64'));
  const { semantic_fingerprint, ...actionClaims } = action;
  assert.deepEqual({ ...protectedClaims, action: actionClaims }, claims);
  assert.deepEqual(signers.map(signer => signer.algorithm), ['Ed25519']);
  assert.equal(payloadProfile, profile);
  assert.equal(semantic_fingerprint, sha256(canonicalJson({ semantics: action.semantics, tool_path: action.tool_path })));
  const verify = ['verify', file, '--trust', trustFile, '--evidence-map', evidenceFile];
  expectResult(run(directory, verify), 0, 'ok');
  writeFileSync(join(directory, 'readback.bin'), Buffer.from([0x00, 0xff]));
  expectResult(run(directory, verify), 3, 'digest_mismatch');
  rmSync(join(directory, 'readback.bin'));
  expectResult(run(directory, verify), 2, 'io_error');
});

test('real input requires an unknown reason and the exact suite key set', t => {
  const directory = temporaryDirectory(t);
  const { claims, claimsFile, keysFile, trustFile } = realInput(directory);
  const out = join(directory, 'issued');
  const emit = ['emit', '--input', claimsFile, '--signing-keys', keysFile, '--out', out];
  const ed = [...emit, '--signature', 'ed25519'];
  claims.execution_ref = null;
  claims.outcome = { status: 'unknown' };
  putJson(claimsFile, claims);
  expectResult(run(directory, ed), 2, 'invalid_receipt');
  claims.outcome.reason = 'Test readback was unavailable.';
  putJson(claimsFile, claims);
  expectResult(run(directory, emit), 1, 'invalid_signature');
  putJson(keysFile, { Ed25519: 'ed.der', 'ML-DSA-65': 'extra.der' });
  expectResult(run(directory, ed), 1, 'invalid_signature');
  const { privateKey } = generateKeyPairSync('x25519');
  const wrongKey = privateKey.export({ type: 'pkcs8', format: 'der' });
  try { writeFileSync(join(directory, 'inputs', 'x.der'), wrongKey, { mode: 0o600 }); } finally { wrongKey.fill(0); }
  putJson(keysFile, { Ed25519: 'x.der' });
  expectResult(run(directory, ed), 1, 'invalid_signature');
  assert.equal(existsSync(out), false);
  putJson(keysFile, { Ed25519: 'ed.der' });
  expectResult(run(directory, ed), 0, 'ok', { synthetic: false });
  const file = join(out, 'receipt.json');
  expectResult(run(directory, ['verify', file, '--trust', trustFile]), 6, 'unknown_outcome');
});

test('real input rejects claims outside the strict JSON and numeric domain', t => {
  const directory = temporaryDirectory(t);
  const { claims, claimsFile, keysFile } = realInput(directory);
  const out = join(directory, 'issued');
  const emit = ['emit', '--input', claimsFile, '--signing-keys', keysFile, '--out', out, '--signature', 'ed25519'];
  const raw = JSON.stringify(claims);
  const cases = [
    raw.replace('7300', '9007199254740992'),
    raw.replace('7300', '1.0000000000000001'),
    raw.replace('7300', '1e2'),
    raw.replace('7300', '-0'),
    raw.replace('"cents":7300', '"cents":0,"c\\u0065nts":7300'),
    raw.replace('test-action', '\\ud800'),
    '\ufeff' + raw,
    raw.replace('7300', '['.repeat(62) + '0' + ']'.repeat(62)),
    JSON.stringify({ ...claims, profile }),
    JSON.stringify({ ...claims, synthetic: true }),
  ];
  for (const invalid of cases) {
    writeFileSync(claimsFile, invalid);
    expectResult(run(directory, emit), 2, 'invalid_receipt');
    assert.equal(existsSync(out), false);
  }
});

test('verification checks claims and signature structure before trust and checks trust before evidence', t => {
  const directory = temporaryDirectory(t);
  const out = join(directory, 'refund');
  const emit = ['emit', '--synthetic', 'refund', '--signature', 'ed25519', '--out', out];
  expectResult(run(directory, emit), 0, 'ok', { synthetic: true });
  const file = join(out, 'receipt.json');
  const trustFile = join(out, 'trust.json');
  const missing = join(out, 'unreadable.json');
  const receipt = getJson(file);
  const verify = ['verify', file];
  const trust = getJson(trustFile);

  writeFileSync(file, Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), Buffer.from(JSON.stringify(receipt))]));
  expectResult(run(directory, [...verify, '--trust', missing]), 2, 'invalid_receipt');
  putJson(file, { ...receipt, signatures: [] });
  expectResult(run(directory, [...verify, '--trust', missing]), 1, 'invalid_signature');
  const wrongSpki = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' });
  const keyid = sha256(wrongSpki);
  const body = JSON.parse(Buffer.from(receipt.payload, 'base64'));
  body.signers[0].keyid = keyid;
  putJson(file, {
    ...receipt, payload: Buffer.from(canonicalJson(body)).toString('base64'),
    signatures: [{ ...receipt.signatures[0], keyid }],
  });
  putJson(trustFile, { ...trust, bindings: [{
    ...trust.bindings[0], keys: [{ algorithm: 'Ed25519', keyid, public_key: wrongSpki.toString('base64') }],
  }] });
  expectResult(run(directory, [...verify, '--trust', trustFile]), 4, 'untrusted_issuer');
  putJson(file, { signatures: receipt.signatures, payload: receipt.payload, payloadType: receipt.payloadType });
  putJson(trustFile, { ...trust, bindings: [...trust.bindings, ...trust.bindings] });
  expectResult(run(directory, [...verify, '--trust', trustFile, '--evidence-map', missing]), 4, 'untrusted_issuer');
  writeFileSync(trustFile, '{');
  expectResult(run(directory, [...verify, '--trust', trustFile]), 4, 'untrusted_issuer');
  expectResult(run(directory, [...verify, '--trust', missing]), 2, 'io_error');
  putJson(trustFile, trust);
  expectResult(run(directory, [...verify, '--trust', trustFile, '--evidence-map', missing]), 2, 'io_error');
  expectResult(run(directory, [...verify, '--trust', trustFile, '--evidence-map', join(out, 'evidence-map.json')]), 0, 'ok');
});

test('failed output writes remove partial files and existing output directories are preserved', t => {
  const directory = temporaryDirectory(t);
  const out = join(directory, 'refund');
  const inject = join(directory, 'fail-write.mjs');
  writeFileSync(inject, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    let writes = 0;
    fs.writeFileSync = (file, data, ...options) => {
      if (typeof file === 'number' && ++writes === 4) {
        write(file, 'partial receipt');
        throw new Error('test write failure');
      }
      return write(file, data, ...options);
    };
    syncBuiltinESMExports();
  `);
  const emit = ['emit', '--synthetic', 'refund', '--signature', 'ed25519', '--out', out];
  expectResult(run(directory, emit, ['--import', pathToFileURL(inject).href]), 2, 'io_error');
  assert.equal(existsSync(out), false);
  expectResult(run(directory, emit), 0, 'ok', { synthetic: true });
  const saved = readFileSync(join(out, 'receipt.json'));
  expectResult(run(directory, emit), 2, 'io_error');
  assert.deepEqual(readFileSync(join(out, 'receipt.json')), saved);
});

test('new command options reject conflicts and duplicate arguments', t => {
  const directory = temporaryDirectory(t);
  for (const args of [
    ['verify', 'a', '--file', 'b'],
    ['verify', 'a', '--trust', 'b', '--trust', 'c'],
    ['verify', 'a', '--keys', 'b'],
    ['verify', 'a', '--require-hybrid', '--require-hybrid'],
    ['verify', 'a', 'b'],
    ['verify', 'a', '--format', 'unrecognized'],
    ['emit', '--synthetic', 'refund', '--input', 'b', '--out', 'c'],
    ['emit', '--synthetic', 'refund', '--out', 'a', '--out', 'b'],
    ['emit', '--synthetic', 'refund', '--out', 'a', '--signature', 'Ed25519'],
  ]) expectResult(run(directory, args), 2, 'usage_error');
  expectResult(run(directory, ['verify', 'a', '--format', 'file-sha256', '--trust', 'b']), 2, 'usage_error',
    { format: 'file-sha256' });
  expectResult(run(directory, ['verify', 'a', '--format', 'cava.receipt.v1', '--digest', 'b']), 2, 'usage_error',
    { format: 'cava.receipt.v1' });
  const malformedLegacy = run(directory, ['verify', '--file', '--keys', 'b']);
  assert.equal(malformedLegacy.status, 1);
  assert.equal(malformedLegacy.stdout, '');
  assert.deepEqual(readdirSync(directory), []);
});

test('historical modes reject malformed digests and enforce hybrid policy', t => {
  const directory = temporaryDirectory(t);
  const file = join(directory, 'historical.json');
  putJson(file, { schema_version: 'cava.receipt.v1', receipt_hash: 'bad' });
  expectResult(run(directory, ['verify', file, '--format', 'cava.receipt.v1']), 2, 'invalid_receipt',
    { format: 'cava.receipt.v1' });
  expectResult(run(directory, ['verify', file, '--format', 'cava.receipt.v1', '--require-hybrid']), 1, 'invalid_signature',
    { format: 'cava.receipt.v1' });
  expectResult(run(directory, ['verify', file, '--format', 'file-sha256', '--digest', 'bad']), 2, 'invalid_receipt',
    { format: 'file-sha256' });
});

test('explicit osuite format preserves the existing file verification output and status', t => {
  const directory = temporaryDirectory(t);
  const file = join(directory, 'native.json');
  putJson(file, nativeVectors.receipt);
  const digest = `sha256:${sha256(readFileSync(file))}`;
  const legacy = ['verify', '--file', file];
  const positioned = ['verify', file, '--format', 'osuite'];
  for (const [status, flags] of [[0, ['--digest', digest]], [1, ['--digest', `sha256:${'0'.repeat(64)}`]]]) {
    const oldResult = run(directory, [...legacy, ...flags]);
    const newResult = run(directory, [...positioned, ...flags]);
    assert.equal(oldResult.status, status);
    assert.deepEqual([newResult.status, newResult.stdout, newResult.stderr],
      [oldResult.status, oldResult.stdout, oldResult.stderr]);
  }
});
