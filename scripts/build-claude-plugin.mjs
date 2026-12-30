import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildNodeRuntimeBootstrap } from '../sdk/projectHooks.js';

const sdk = new URL('../sdk/', import.meta.url);
const plugin = new URL('../plugins/osuite-claude/', import.meta.url);
export const sources = new Set();
function include(name) {
  if (sources.has(name)) return;
  sources.add(name);
  const source = readFileSync(new URL(name, sdk), 'utf8');
  for (const [, relative] of source.matchAll(/\bfrom ['"](\.[^'"]+)['"]/g)) {
    include(posix.join(posix.dirname(name), relative));
  }
}
include('runtime/project/pretool.mjs');
include('cli/deviceConnect.mjs');

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const name of [...sources, 'LICENSE']) {
    const target = new URL(name, plugin);
    mkdirSync(dirname(fileURLToPath(target)), { recursive: true });
    copyFileSync(new URL(name, sdk), target);
  }
  const { registration } = buildNodeRuntimeBootstrap('claude', {}, { machine: {} });
  for (const [event, groups] of Object.entries(registration.hooks)) {
    const entry = event === 'PostToolUseFailure' ? 'PostToolUse' : event;
    const { command: _, ...options } = groups[0].hooks[0];
    groups[0].hooks[0] = { type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/' + entry + '.mjs'], ...options };
    writeFileSync(new URL(entry + '.mjs', plugin), `import { handle } from './handle.mjs';\nawait handle('${entry}');\n`);
  }
  writeFileSync(new URL('hooks/hooks.json', plugin), JSON.stringify(registration, null, 2) + '\n');
}
