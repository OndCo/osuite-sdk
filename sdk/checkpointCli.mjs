import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { verifyNativeProofPackage, witnessNativeCheckpoint } from './native-proof.mjs';

const help = `osuite checkpoint witness --bundles FILE --candidate FILE --checkpoint-key FILE --scope FILE --witness-key PRIVATE_PEM --out FILE
osuite checkpoint verify --bundles FILE --checkpoint FILE --keys FILE --witness-key PUBLIC_PEM [--scope FILE]`;

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

export function runCheckpointCommand([command, ...args], write) {
  if (!command || ['--help', '-h'].includes(command) || args.includes('--help')) return write(help);
  const shared = ['bundles', 'witness-key'];
  const required = command === 'witness' ? [...shared, 'candidate', 'checkpoint-key', 'scope', 'out']
    : [...shared, 'checkpoint', 'keys'];
  if (!['verify', 'witness'].includes(command)) throw new Error(help);
  const options = Object.fromEntries([...new Set([...required, 'scope'])].map(name => [name, { type: 'string', multiple: true }]));
  const { values } = parseArgs({ args, options });
  if (required.some(name => values[name]?.length !== 1) || Object.values(values).some(value => value.length !== 1 || !value[0])) {
    throw new Error(help);
  }
  const bundles = json(values.bundles[0]);
  const scope = values.scope && json(values.scope[0]);
  const witnessKey = read(values['witness-key'][0]);
  if (command === 'witness') {
    const checkpoint = witnessNativeCheckpoint(json(values.candidate[0]), {
      bundles, scope, checkpointPublicKey: read(values['checkpoint-key'][0]), witnessPrivateKey: witnessKey,
    });
    writeFileSync(values.out[0], `${JSON.stringify(checkpoint, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return write(`Witnessed checkpoint saved to ${values.out[0]}`);
  }
  const result = verifyNativeProofPackage({ bundles, scope, checkpoint: json(values.checkpoint[0]),
    roots: json(values.keys[0]), witnessPublicKey: witnessKey });
  write(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 1;
}
