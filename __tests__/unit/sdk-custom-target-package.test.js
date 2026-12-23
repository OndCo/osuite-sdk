import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, expect, it } from 'vitest';

// osuite/governed-tools needs Node 24. sdk-governed-tools-package.test.js checks
// that older versions refuse to load it.
const supported = Number(process.versions.node.split('.')[0]) === 24;

let api;
beforeAll(async () => {
  if (!supported) return;
  // The standalone source tree already contains the exported SDK, without
  // the repository's export script. Exercise package self-resolution in both.
  const exporter = resolve('scripts/sdk-release/export-source.mjs');
  const destination = existsSync(exporter) ? mkdtempSync(join(tmpdir(), 'custom-target-')) : null;
  try {
    if (destination) {
      const { exportSource } = await import(pathToFileURL(exporter).href);
      exportSource({ destination });
    }
    api = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import * as sdk from 'osuite/governed-tools';
      import * as custom from './governed-tools/custom-target.mjs';
      import { readFileSync } from 'node:fs';
      const fixture = name => readFileSync('./governed-tools/test/fixtures/custom-target/example1.' + name + '.json', 'utf8');
      const plan = sdk.compileTarget(fixture('spec'));
      const previews = ['committed', 'absent'].map(name => sdk.previewTarget(plan, JSON.parse(fixture(name + '.sample'))));
      process.stdout.write(JSON.stringify({ previews, custom: Object.keys(custom), names: Object.keys(sdk),
        connectors: Object.keys(sdk.targetConnectors), executor: typeof sdk.createGovernedTools }));
    `], { cwd: join(destination ?? process.cwd(), 'sdk'), encoding: 'utf8' }));
  } finally {
    if (destination) rmSync(destination, { recursive: true, force: true });
  }
});

it.runIf(supported)('exports compileTarget and previewTarget from osuite/governed-tools', () => {
  expect(api.names).toEqual(expect.arrayContaining(['compileTarget', 'previewTarget']));
  expect(api.executor).toBe('function');
  expect(api.previews).toEqual(['committed', 'absent'].map(proposed => ({ kind: 'candidate', proposed, id: 'pay_17' })));
});

it.runIf(supported)('exposes the experimental reader and verifier without production registration or a signing helper', () => {
  expect(api.custom).toEqual(['compileTarget', 'previewTarget']);
  expect(api.names.filter(name => /target/i.test(name))).toEqual(['compileTarget', 'createTargetReader', 'previewTarget', 'targetConnectors', 'testTarget', 'verifyTargetReceipt']);
  expect(api.connectors).toEqual(['vendor_master', 'release', 'stripe_refund', 'modern_treasury_payment_order', 'dwolla_transfer', 'shopify_refund', 'paystack_transfer', 'mollie_refund']);
});
