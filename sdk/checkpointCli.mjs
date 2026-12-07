import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { NATIVE_HYBRID_CHECKPOINT_TYPE, NATIVE_HYBRID_RANGE_CHECKPOINT_TYPE,
  verifyNativeProofCohort, verifyNativeProofPackage, witnessNativeCheckpoint } from './native-proof.mjs';

const help = `osuite checkpoint witness --bundles FILE --candidate FILE --checkpoint-key PEM_OR_HYBRID_JSON --scope FILE --witness-key PRIVATE_PEM --out FILE
osuite checkpoint verify --bundles FILE --checkpoint FILE --keys FILE --witness-key PUBLIC_PEM [--scope FILE] [--require-hybrid]
osuite checkpoint verify-cohort --bundles FILE --checkpoint FILE --keys FILE [--require-hybrid]`;

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

export function runCheckpointCommand([command, ...args], write) {
  if (!command || ['--help', '-h'].includes(command) || args.includes('--help')) return write(help);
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
