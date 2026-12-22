import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AMBIT_FORMAT, AMBIT_JSON_LIMIT, AMBIT_TRUST_PROFILE, CAVA_FORMAT, AmbitReceiptError, checkAmbitEvidence,
  isReceiptDigest, parseReceiptJson, prepareAmbitClaims, signAmbitReceipt, signatureSuites,
  supportsReceiptSuite, verifyAmbitReceipt, verifyCavaDigest,
} from './ambit-receipt.mjs';
import { hybridPublicTrust, hybridSigner, supportsHybridReceipts } from './receipt-crypto.mjs';
import { exactFields } from './governed-tools/dsse.mjs';
import { signBasicReceipt, verifyReceipt, verifyApprovalReceipt, verifyApprovalProof } from './receipt.mjs';
import { canonicalJson, isObject, sha256 } from './runtime/protocol.mjs';
import vectors from './receipt-vectors.mjs';

const legacyHelp = `osuite receipt verify --file FILE [--keys FILE] [--digest sha256:HEX] [--require-hybrid]
osuite receipt verify-approval --file FILE [--tool-name NAME --tool-input JSON_FILE]
osuite receipt sample --out NEW_DIRECTORY`;
const ambitHelp = `osuite receipt emit --synthetic refund --out NEW_DIR [--signature SUITE]
osuite receipt emit --input CLAIMS_JSON --signing-keys KEYS_JSON --out NEW_DIR [--evidence-map FILE] [--signature SUITE]
osuite receipt verify FILE [--trust FILE] [--evidence-map FILE] [--require-hybrid]
osuite receipt verify FILE --format file-sha256 [--digest sha256:HEX] [--require-hybrid]
osuite receipt verify FILE --format cava.receipt.v1 [--require-hybrid]
osuite receipt verify FILE --format osuite [--keys FILE] [--digest sha256:HEX] [--require-hybrid]
SUITE is hybrid (default), ed25519 or ml-dsa-65.`;

const jsonFile = value => `${JSON.stringify(value, null, 2)}\n`;
const read = path => readFileSync(path, 'utf8');
const stringOption = { type: 'string', multiple: true };
const nativeVerifyOptions = {
  file: stringOption, keys: stringOption, digest: stringOption,
  'require-hybrid': { type: 'boolean', multiple: true },
};
const positionedVerifyOptions = {
  ...nativeVerifyOptions, format: stringOption, trust: stringOption, 'evidence-map': stringOption,
};
const formatOptions = new Map([
  [AMBIT_FORMAT, ['trust', 'evidence-map']],
  ['file-sha256', ['digest']],
  [CAVA_FORMAT, []],
  ['osuite', ['keys', 'digest']],
]);
const emitOptions = {
  synthetic: stringOption, input: stringOption, 'signing-keys': stringOption, out: stringOption,
  'evidence-map': stringOption, signature: stringOption,
};
const exitCodes = {
  ok: 0, invalid_signature: 1, invalid_receipt: 2, usage_error: 2, io_error: 2,
  digest_mismatch: 3, untrusted_issuer: 4, missing_evidence: 5, unknown_outcome: 6, unsupported_algorithm: 7,
};

function syntheticSigner() {
  return hybridSigner('proof', generateKeyPairSync('ed25519').privateKey, generateKeyPairSync('ml-dsa-65').privateKey);
}

function syntheticReceipt(vector, base, legacyReceipt) {
  const receipt = structuredClone(base);
  const envelope = receipt.dsse_envelope;
  switch (vector.mutation) {
    case 'none':
      return receipt;
    case 'flip-first-signature-byte': {
      const entry = envelope.signatures[vector.signature];
      const bytes = Buffer.from(entry.sig, 'base64');
      bytes[0] ^= 1;
      entry.sig = bytes.toString('base64');
      return receipt;
    }
    case 'replace-outcome-status': {
      const payload = JSON.parse(Buffer.from(envelope.payload, 'base64'));
      payload.body.outcome.status = vector.value;
      envelope.payload = Buffer.from(canonicalJson(payload)).toString('base64');
      return receipt;
    }
    case 'remove-ml-dsa-signature':
      envelope.signatures.pop();
      return receipt;
    case 'remove-envelope':
      delete receipt.dsse_envelope;
      return receipt;
    case 'sign-with-another-pair':
      return signBasicReceipt(legacyReceipt, syntheticSigner());
    case 'legacy-file-and-trusted-digest':
      return legacyReceipt;
    default:
      throw new Error('UNKNOWN_RECEIPT_VECTOR');
  }
}

function writeSamples(directory, write) {
  if (!supportsHybridReceipts()) throw new Error('ML_DSA_RUNTIME_UNAVAILABLE: use a current Node 24 LTS release');
  const { receipt, cases } = vectors;
  const signer = syntheticSigner();
  const base = signBasicReceipt(receipt, signer);
  mkdirSync(directory, { mode: 0o700 });
  const save = (name, bytes) => writeFileSync(join(directory, name), bytes, { flag: 'wx', mode: 0o600 });
  save('trust.json', jsonFile(hybridPublicTrust([signer])));
  for (const vector of cases) save(`${vector.name}.json`, jsonFile(syntheticReceipt(vector, base, receipt)));
  save('legacy-digest.txt', `sha256:${sha256(jsonFile(receipt))}\n`);
  return write('Wrote synthetic receipt vectors, a test public-key manifest and a legacy file digest.');
}

function runApprovalVerify(args, write) {
  if (args.includes('--help')) return write(legacyHelp);
  const { values } = parseArgs({ args, options: { file: stringOption, 'tool-name': stringOption, 'tool-input': stringOption } });
  if (!values.file || (values['tool-name'] && !values['tool-input'])
      || Object.values(values).some(value => value.length !== 1 || !value[0])) throw new Error(legacyHelp);
  const packet = JSON.parse(read(values.file[0]));
  const verify = packet?.source === 'workspace' ? verifyApprovalReceipt : verifyApprovalProof;
  const result = verify(packet, {
    toolName: values['tool-name']?.[0],
    toolInput: values['tool-input'] ? JSON.parse(read(values['tool-input'][0])) : undefined,
  });
  write(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 1;
}

function runLegacyReceipt(command, args, write) {
  if (args.includes('--help')) return write(legacyHelp);
  const options = command === 'sample' ? { out: stringOption } : nativeVerifyOptions;
  const { values } = parseArgs({ args, options });
  const required = command === 'sample' ? values.out : values.file;
  if (!required || Object.values(values).some(value => value.length !== 1 || !value[0])) throw new Error(legacyHelp);
  if (command === 'sample') return writeSamples(values.out[0], write);
  return verifyOsuiteFile(values.file[0], values, write);
}

function verifyOsuiteFile(file, values, write) {
  let keys;
  try {
    if (values.keys) keys = JSON.parse(read(values.keys[0]));
  } catch {
    throw new Error('INVALID_TRUST_FILE');
  }
  const result = verifyReceipt(readFileSync(file), {
    keys,
    expectedDigest: values.digest?.[0],
    requireHybrid: values['require-hybrid']?.[0],
  });
  write(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 1;
}

function usesLegacyVerify(args, optionArgs) {
  if (!optionArgs.some(arg => /^--file(?:=|$)/.test(arg))
      || optionArgs.some(arg => /^--(?:format|trust|evidence-map)(?:=|$)/.test(arg))) return false;
  try {
    return parseArgs({ args, options: nativeVerifyOptions, allowPositionals: true }).positionals.length === 0;
  } catch {
    // Report malformed legacy options through the original parser.
    return true;
  }
}

function writeResult(write, format, code, synthetic) {
  write(JSON.stringify({ format, code, ...(synthetic === undefined ? {} : { synthetic }) }));
  process.exitCode = exitCodes[code];
}

function resultCode(error) {
  return error instanceof AmbitReceiptError ? error.code : 'invalid_receipt';
}

function readLocalFile(file) {
  try { return readFileSync(file); } catch { throw new AmbitReceiptError('io_error'); }
}

function readJsonInput(file, options) {
  const bytes = readLocalFile(file);
  try { return parseReceiptJson(bytes, options); } catch { throw new AmbitReceiptError('invalid_receipt'); }
}

function loadAmbitTrust(file) {
  const bytes = readLocalFile(file);
  try { return parseReceiptJson(bytes); } catch { return undefined; }
}

const isRelativeFile = path => typeof path === 'string' && path.length > 0 && !path.includes('\0') && !isAbsolute(path);

function readEvidenceMap(file) {
  if (!file) return undefined;
  const paths = readJsonInput(file);
  if (!isObject(paths) || !Object.entries(paths).every(([ref, path]) => ref && isRelativeFile(path))) {
    throw new AmbitReceiptError('invalid_receipt');
  }
  return ref => Object.hasOwn(paths, ref) ? readLocalFile(join(dirname(file), paths[ref])) : undefined;
}

function runPositionedVerify(args, write) {
  let format = AMBIT_FORMAT, parsed;
  try { parsed = parseArgs({ args, options: positionedVerifyOptions, allowPositionals: true }); }
  catch { return writeResult(write, format, 'usage_error'); }
  const { values, positionals } = parsed;
  const requested = values.format?.[0] ?? format;
  if (formatOptions.has(requested)) format = requested;
  const allowed = formatOptions.get(format);
  if (requested !== format || positionals.length !== 1 || !positionals[0]
      || Object.entries(values).some(([name, value]) => value.length !== 1 || (!value[0] && name !== 'digest')
        || (!['format', 'require-hybrid'].includes(name) && !allowed.includes(name)))) {
    return writeResult(write, format, 'usage_error');
  }

  const [file] = positionals;
  if (format === 'osuite') return verifyOsuiteFile(file, values, write);
  const requireHybrid = values['require-hybrid']?.[0];
  if (requireHybrid && format !== AMBIT_FORMAT) return writeResult(write, format, 'invalid_signature');
  let code;
  try {
    const bytes = readLocalFile(file);
    if (format === AMBIT_FORMAT) {
      const trust = values.trust?.[0], evidenceMap = values['evidence-map']?.[0];
      code = verifyAmbitReceipt(bytes, {
        requireHybrid,
        loadTrust: trust && (() => loadAmbitTrust(trust)),
        loadEvidence: evidenceMap && (ref => readEvidenceMap(evidenceMap)(ref)),
      });
    } else if (format === CAVA_FORMAT) {
      code = verifyCavaDigest(bytes);
    } else {
      const digest = values.digest?.[0];
      if (digest === undefined) code = 'missing_evidence';
      else if (!digest.startsWith('sha256:') || !isReceiptDigest(digest.slice(7))) code = 'invalid_receipt';
      else code = digest.slice(7) === sha256(bytes) ? 'ok' : 'digest_mismatch';
    }
  } catch (error) {
    code = resultCode(error);
  }
  return writeResult(write, format, code);
}

function syntheticRefund() {
  const readback = `{
  "synthetic": true,
  "execution_ref": "execution:synthetic-refund-001",
  "target": "refund-case-001",
  "amount": { "value": "7300", "unit": "USD", "scale": "2" },
  "status": "refunded"
}
`;
  const { target, amount, execution_ref: executionRef } = JSON.parse(readback);
  const ref = 'evidence:synthetic-refund-readback';
  return {
    claims: {
      issuer: 'synthetic-refund-issuer',
      synthetic: true,
      action: {
        id: 'act_refund_001', tool_path: 'payments.refund',
        semantics: {
          operation: 'refund', target, amount,
          test_labels: { '2': 'second', '10': 'tenth', '🧾': 'reçu', '\ue000': 'private use' },
        },
      },
      authority: { delegation_ref: 'delegation:synthetic-payments', approver_ref: 'approval:synthetic-refund-001' },
      decision: 'allow',
      execution_ref: executionRef,
      outcome: { status: 'observed', evidence: { ref, sha256: sha256(readback) } },
    },
    files: [['refund-readback.json', readback], ['evidence-map.json', jsonFile({ [ref]: 'refund-readback.json' })]],
  };
}

function loadSigningKeys(algorithms, manifest, paths) {
  return algorithms.map(({ alg, type }) => {
    if (!manifest) return generateKeyPairSync(type).privateKey;
    const der = readLocalFile(join(dirname(manifest), paths[alg]));
    try {
      return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    } catch {
      throw new AmbitReceiptError('invalid_signature');
    } finally {
      der.fill(0);
    }
  });
}

function writeAmbitFiles(directory, files) {
  try { mkdirSync(directory, { mode: 0o700 }); } catch { throw new AmbitReceiptError('io_error'); }
  const created = [];
  try {
    for (const [name, bytes] of files) {
      const file = join(directory, name);
      const fd = openSync(file, 'wx', 0o600);
      created.push(file);
      try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
    }
  } catch {
    for (const file of created.reverse()) {
      try { unlinkSync(file); } catch {}
    }
    try { rmdirSync(directory); } catch {}
    throw new AmbitReceiptError('io_error');
  }
}

function runEmit(args, write) {
  const respond = (code, synthetic) => writeResult(write, AMBIT_FORMAT, code, synthetic);
  let values;
  try { ({ values } = parseArgs({ args, options: emitOptions })); }
  catch { return respond('usage_error'); }
  const algorithms = signatureSuites.get(values.signature?.[0] ?? 'hybrid');
  const synthetic = values.synthetic !== undefined;
  if (!values.out || !algorithms || Object.values(values).some(value => value.length !== 1 || !value[0])
      || (synthetic ? values.synthetic[0] !== 'refund' || values.input || values['signing-keys'] || values['evidence-map']
        : !values.input || !values['signing-keys'])) return respond('usage_error');

  try {
    const input = synthetic ? syntheticRefund() : {
      claims: readJsonInput(values.input[0], { profileLimits: true, integerOnly: true }), files: [],
    };
    if (input.claims?.synthetic !== synthetic) return respond('invalid_receipt');
    const claims = prepareAmbitClaims(input.claims);
    const manifest = values['signing-keys']?.[0];
    let paths;
    if (!synthetic) {
      paths = readJsonInput(manifest);
      if (!exactFields(paths, algorithms.map(({ alg }) => alg))) return respond('invalid_signature');
      if (!Object.values(paths).every(isRelativeFile)) return respond('invalid_receipt');
      const readback = readEvidenceMap(values['evidence-map']?.[0]);
      if (claims.outcome.status === 'observed') {
        const code = checkAmbitEvidence(claims.outcome.evidence, readback);
        if (code !== 'ok') return respond(code);
      }
    }

    if (!supportsReceiptSuite(algorithms)) return respond('unsupported_algorithm');
    let issued;
    try {
      issued = signAmbitReceipt(claims, algorithms, loadSigningKeys(algorithms, manifest, paths));
    } catch (error) {
      if (error instanceof AmbitReceiptError) return respond(error.code);
      return respond(error.code === 'ERR_OSSL_EVP_UNSUPPORTED' ? 'unsupported_algorithm' : 'invalid_signature');
    }
    const { receipt, keys } = issued;
    const receiptFile = jsonFile(receipt);
    if (Buffer.byteLength(receiptFile) > AMBIT_JSON_LIMIT) return respond('invalid_receipt');
    if (synthetic) {
      input.files.push(['trust.json', jsonFile({
        profile: AMBIT_TRUST_PROFILE,
        bindings: [{ issuer: claims.issuer, synthetic: true, tool_paths: [claims.action.tool_path], keys }],
      })]);
    }
    input.files.push(['receipt.json', receiptFile]);
    writeAmbitFiles(values.out[0], input.files);
  } catch (error) {
    return respond(resultCode(error));
  }
  return respond('ok', synthetic);
}

export function runReceiptCommand([command, ...args], write) {
  if (!command || ['--help', '-h'].includes(command)) return write(`${ambitHelp}\n${legacyHelp}`);
  const separator = args.indexOf('--');
  const optionArgs = separator < 0 ? args : args.slice(0, separator);
  if (command === 'sample' || (command === 'verify' && usesLegacyVerify(args, optionArgs))) {
    return runLegacyReceipt(command, args, write);
  }
  if (command === 'verify-approval') return runApprovalVerify(args, write);
  if (command === 'verify' || command === 'emit') {
    if (optionArgs.includes('--help')) return write(ambitHelp);
    return command === 'verify' ? runPositionedVerify(args, write) : runEmit(args, write);
  }
  if (args.includes('--help')) return write(legacyHelp);
  throw new Error(legacyHelp);
}
