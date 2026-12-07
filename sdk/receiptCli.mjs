import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { hybridPublicTrust, hybridSigner, supportsHybridReceipts } from './receipt-crypto.mjs';
import { signBasicReceipt, verifyReceipt } from './receipt.mjs';
import { canonicalJson, sha256 } from './runtime/protocol.mjs';

const help = `osuite receipt verify --file FILE [--keys FILE] [--digest sha256:HEX] [--require-hybrid]
osuite receipt sample --out NEW_DIRECTORY`;

const jsonFile = value => `${JSON.stringify(value, null, 2)}\n`;
const read = path => readFileSync(path, 'utf8');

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
  const { receipt, cases } = JSON.parse(read(new URL('./receipt-vectors.json', import.meta.url)));
  const signer = syntheticSigner();
  const base = signBasicReceipt(receipt, signer);
  mkdirSync(directory, { mode: 0o700 });
  const save = (name, bytes) => writeFileSync(join(directory, name), bytes, { flag: 'wx', mode: 0o600 });
  save('trust.json', jsonFile(hybridPublicTrust([signer])));
  for (const vector of cases) save(`${vector.name}.json`, jsonFile(syntheticReceipt(vector, base, receipt)));
  save('legacy-digest.txt', `sha256:${sha256(jsonFile(receipt))}\n`);
  return write('Wrote synthetic receipt vectors, a test public-key manifest and a legacy file digest.');
}

export function runReceiptCommand([command, ...args], write) {
  if (!command || ['--help', '-h'].includes(command) || args.includes('--help')) return write(help);
  if (!['verify', 'sample'].includes(command)) throw new Error(help);
  const options = command === 'sample' ? { out: { type: 'string', multiple: true } } : {
    file: { type: 'string', multiple: true }, keys: { type: 'string', multiple: true },
    digest: { type: 'string', multiple: true }, 'require-hybrid': { type: 'boolean', multiple: true },
  };
  const { values } = parseArgs({ args, options });
  const required = command === 'sample' ? values.out : values.file;
  if (!required || Object.values(values).some(value => value.length !== 1 || !value[0])) throw new Error(help);
  if (command === 'sample') return writeSamples(values.out[0], write);
  let keys;
  try {
    if (values.keys) keys = JSON.parse(read(values.keys[0]));
  } catch {
    throw new Error('INVALID_TRUST_FILE');
  }
  const result = verifyReceipt(readFileSync(values.file[0]), {
    keys,
    expectedDigest: values.digest?.[0],
    requireHybrid: values['require-hybrid']?.[0],
  });
  write(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 1;
}
