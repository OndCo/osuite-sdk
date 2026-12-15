import { spawnSync } from 'node:child_process';
import { usage } from './errors.mjs';

// ESM resolution is relative to the evaluating module. Run an inline module in
// the caller's directory, without evaluating the project's package code.
// import.meta.resolve can return a file URL even when its target is absent.
const probe = `
  import { statSync } from 'node:fs';
  const checks = process.argv.slice(1).map(specifier => {
    try {
      const target = new URL(import.meta.resolve(specifier));
      if (target.protocol !== 'file:' || !statSync(target, { throwIfNoEntry: false })?.isFile()) {
        return { specifier, code: 'ERR_MODULE_NOT_FOUND' };
      }
      return { specifier };
    } catch (error) {
      return { specifier, code: error.code || 'ERR_MODULE_NOT_FOUND' };
    }
  });
  process.stdout.write(JSON.stringify(checks));
`;

export function checkImports(pkg, args, io, json) {
  if (!args.imports || args._.length || Object.keys(args).some(key => !['_', 'imports', 'from'].includes(key))) {
    throw usage('Use osuite doctor --imports [--from DIR] separately from other doctor modes.');
  }
  const entries = Object.entries(pkg.exports).filter(([, target]) => typeof target === 'string' || target.import)
    .map(([key]) => pkg.name + key.slice(1));
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', probe, ...entries], {
    cwd: args.from ?? process.cwd(), env: {}, encoding: 'utf8', timeout: 10000,
  });
  const results = child.status === 0 ? JSON.parse(child.stdout)
    : entries.map(specifier => ({ specifier, code: child.error?.code ?? 'IMPORT_PROBE_FAILED' }));
  const checks = results.map(({ specifier, code }) => ({
    specifier, status: code ? 'fail' : 'ok', ...(code && { code }),
  }));
  const failure = checks.find(check => check.code);
  io.data({ ok: !failure, checks }, checks.map(({ status, specifier, code }) =>
    [status.toUpperCase(), specifier, code].filter(Boolean).join('  ')).join('\n'));
  if (!failure) return;
  process.exitCode = 1;
  if (json) {
    const message = failure.code === 'ENOENT' ? 'Cannot open the import check directory.' : `${failure.code}  ${failure.specifier}`;
    throw Object.assign(new Error(message), { code: 'DIAGNOSIS_FAILED',
      hint: 'Check the SDK installation and the directory used for ESM resolution.', next: ['osuite help doctor'] });
  }
}
