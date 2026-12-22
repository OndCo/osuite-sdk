import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { NATIVE_HYBRID_CHECKPOINT_TYPE, NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE,
  verifyNativeProofCohort, verifyNativeProofPackage, witnessNativeCheckpoint } from './native-proof.mjs';
import { supportsHybridReceipts } from './receipt-crypto.mjs';

const workspaceHelp = 'osuite checkpoint verify-workspace --expected FILE --keys FILE --heads JSONL --index JSONL --files JSONL [--json]';
const help = `osuite checkpoint witness --bundles FILE --candidate FILE --checkpoint-key PEM_OR_HYBRID_JSON --scope FILE --witness-key PRIVATE_PEM --out FILE
osuite checkpoint verify --bundles FILE --checkpoint FILE --keys FILE --witness-key PUBLIC_PEM [--scope FILE] [--require-hybrid]
osuite checkpoint verify-cohort --bundles FILE --checkpoint FILE --keys FILE [--require-hybrid]`;

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

export function runCheckpointCommand([command, ...args], write) {
  if (command === 'verify-workspace') {
    if (args.includes('--help') || args.includes('-h')) return write(workspaceHelp);
    return runWorkspaceCommand(args, write);
  }
  if (!command || ['--help', '-h'].includes(command)) return write(help + '\n' + workspaceHelp);
  if (args.includes('--help')) return write(help);
  const required = command === 'witness' ? ['bundles', 'witness-key', 'candidate', 'checkpoint-key', 'scope', 'out']
    : ['bundles', 'checkpoint', 'keys', ...(command === 'verify' ? ['witness-key'] : [])];
  if (!['verify', 'verify-cohort', 'witness'].includes(command)) throw new Error(help);
  const options = Object.fromEntries([...new Set([...required, 'scope'])].map(name => [name, { type: 'string', multiple: true }]));
  if (command !== 'witness') options['require-hybrid'] = { type: 'boolean', multiple: true };
  const { values } = parseArgs({ args, options });
  if (required.some(name => values[name]?.length !== 1) || Object.values(values).some(value => value.length !== 1 || !value[0])) {
    throw new Error(help);
  }
  const bundles = json(values.bundles[0]);
  const scope = values.scope && json(values.scope[0]);
  const witnessKey = values['witness-key'] && read(values['witness-key'][0]);
  if (command === 'witness') {
    const candidate = json(values.candidate[0]);
    const checkpointKey = read(values['checkpoint-key'][0]);
    const keys = candidate?.payloadType === NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE
      ? { hybridTrust: JSON.parse(checkpointKey) } : { checkpointPublicKey: checkpointKey };
    const checkpoint = witnessNativeCheckpoint(candidate, {
      bundles, scope, ...keys, witnessPrivateKey: witnessKey,
    });
    writeFileSync(values.out[0], `${JSON.stringify(checkpoint, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return write(`Witnessed checkpoint saved to ${values.out[0]}`);
  }
  const checkpoint = json(values.checkpoint[0]);
  const roots = json(values.keys[0]);
  const requireHybrid = values['require-hybrid']?.[0];
  const result = command === 'verify-cohort'
    ? requireHybrid && checkpoint?.payloadType !== NATIVE_HYBRID_CHECKPOINT_TYPE
      ? { verified: false, code: 'HYBRID_REQUIRED' }
      : verifyNativeProofCohort(bundles, roots, checkpoint)
    : verifyNativeProofPackage({ bundles, scope, checkpoint, roots, witnessPublicKey: witnessKey, requireHybrid });
  write(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 1;
}

const exits = { clean: 0, input: 2, invalid: 3, difference: 4, missing_window: 5, unverifiable: 6, runtime: 7 };

// Keep a bounded partial line across reads, including split UTF-8 characters.
function* lines(path, sizeLimit, lineLimit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > sizeLimit) throw Object.assign(new Error(), { code: 'INVALID_FILE_OR_SIZE' });
    const chunk = Buffer.alloc(65536), line = Buffer.alloc(lineLimit);
    let total = 0, used = 0, length;
    while ((length = readSync(fd, chunk, 0, chunk.length, null))) {
      total += length;
      if (total > sizeLimit) throw Object.assign(new Error(), { code: 'TOO_LARGE' });
      let start = 0;
      while (start < length) {
        const lf = chunk.subarray(start, length).indexOf(10);
        const end = lf < 0 ? length : start + lf;
        if (used + end - start > lineLimit) throw Object.assign(new Error(), { code: 'LINE_TOO_LONG' });
        used += chunk.copy(line, used, start, end);
        if (lf >= 0) {
          yield Buffer.from(line.subarray(0, used));
          used = 0;
        }
        start = end + 1;
      }
    }
    if (total !== stat.size) throw Object.assign(new Error(), { code: 'FILE_SIZE_CHANGED' });
    if (used) yield line.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

function single(path, limit) {
  let data;
  for (const line of lines(path, limit + 1, limit)) {
    if (data) throw new Error('Expected one canonical JSON line');
    data = line;
  }
  if (!data) throw new Error('Empty JSON file');
  return data;
}

function describe(result) {
  const lines = [`Workspace verification: ${result.class}`];
  if (result.code) lines.push(result.code);
  if (result.message) lines.push(result.message);
  if ('declared_count' in result) {
    lines.push(`Declared: ${result.declared_count ?? 'unknown'}  Missing: ${result.missing_count ?? 'unknown'}`);
    for (const [name, value] of Object.entries(result)) {
      if ((Array.isArray(value) && value.length) || (name === 'out_of_order' && value)) {
        lines.push(`${name}: ${JSON.stringify(value)}`);
      }
    }
    if (result.unverified_receipts.length) lines.push('Receipt verification failed despite matching the signed index.');
    if (result.verified) lines.push(`Last window digest: ${result.last_window_digest}`);
  }
  return lines.join('\n');
}

async function runWorkspaceCommand(args, write) {
  let result;
  if (!supportsHybridReceipts()) {
    result = { verified: false, class: 'runtime', code: 'ML_DSA_RUNTIME_UNAVAILABLE',
      message: 'Hybrid verification requires Node.js 24.6+ with OpenSSL 3.5+ and ML-DSA-65.' };
  } else {
    const { verifyWorkspaceWindows } = await import('./workspace-window.mjs');
    try {
      const required = ['expected', 'keys', 'heads', 'index', 'files'];
      const options = Object.fromEntries(required.map(name => [name, { type: 'string', multiple: true }]));
      options.json = { type: 'boolean', multiple: true };
      const { values } = parseArgs({ args, options });
      if (required.some(name => !values[name]?.[0]) || Object.values(values).some(value => value.length !== 1)) {
        throw new Error(workspaceHelp);
      }
      result = verifyWorkspaceWindows({
        expected: single(values.expected[0], 4096), trust: single(values.keys[0], 256 << 10),
        heads: lines(values.heads[0], 32 << 20, 65536), index: lines(values.index[0], 64 << 20, 16384),
        files: lines(values.files[0], 256 << 20, 1 << 20),
      });
    } catch (error) {
      result = { verified: false, class: 'input', code: error.code || 'INVALID_INPUT', message: workspaceHelp };
    }
  }
  write(args.includes('--json') ? JSON.stringify(result) : describe(result));
  process.exitCode = exits[result.class];
}
