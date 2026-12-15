// Keep discovery independent of configuration, authentication and command imports.
export const registry = [];
function add(path, summary, usage = '', aliases = []) {
  registry.push({ path, summary, usage: `osuite ${path} ${usage}`.trim(), aliases });
}

add('help', 'Show help for a command.', '[command]');
add('version', 'Print the installed CLI version.', '', ['--version', '-v']);
add('login', 'Approve this terminal in Studio and configure detected runtimes.', '[--runtimes LIST] [--no-browser] [--yes] [--test|--no-test]');
add('test', 'Record a test decision in the connected workspace.');
add('demo', 'Record a labeled sample in a loopback Demo Studio.', '[--base-url URL]');
add('doctor', 'Check credentials, Studio and project hooks. Native and controlled transfer modes run separately.', '[--runtime sdk|mcp] [--controlled-transfers]');
add('mcp', 'Serve controlled transfer tools over stdio on Node 24.', '--controlled-transfers');
add('try', 'Rehearse a fixed terminal acknowledgement.', '[--timeout-ms N]');
add('status', 'Inspect the project connection to Studio.');
add('explain', 'Preview how CAVA interprets a command.', '"git push origin main"');
add('approvals', 'List pending approvals.', '[--limit N] [--offset N]');
add('review', 'Render a decision review card.', '<actionId>');
add('approve', 'Request approval subject to Studio authorization.', '<actionId> [--reason TEXT]');
add('deny', 'Deny an action subject to Studio authorization.', '<actionId> [--reason TEXT]');
add('adapters', 'Inspect runtime coverage.', '[status|coverage]', ['coverage']);
add('adapters status', 'List runtime coverage tiers.', '', ['coverage status']);
add('adapters coverage', 'Show workspace coverage links.', '', ['coverage coverage']);
add('adapter', 'Work with enterprise adapter mappings.', '<command>');
add('adapter init', 'Create an enterprise adapter mapping.', '[name] [--force]');
add('adapter test', 'Validate an adapter mapping.', '[file]');
add('adapter deploy', 'Validate a mapping and show registration instructions.', '[file]');
add('receipt', 'Issue or verify receipts offline.', '<command>');
add('receipt emit', 'Issue a receipt from synthetic or signed claims.', '--out DIR (--synthetic refund | --input FILE --signing-keys FILE)');
add('receipt sample', 'Write sample receipts and public trust data.', '--out DIR');
add('receipt verify', 'Verify a receipt locally.', 'FILE [--format FORMAT] [--trust FILE] or --file FILE [--keys FILE]');
add('checkpoint', 'Witness or verify checkpoints offline.', '<command>');
add('checkpoint witness', 'Countersign a candidate checkpoint.', '--bundles FILE --candidate FILE --checkpoint-key FILE --scope FILE --witness-key FILE --out FILE');
add('checkpoint verify', 'Verify a checkpoint and witness.', '--bundles FILE --checkpoint FILE --keys FILE --witness-key FILE');
add('checkpoint verify-cohort', 'Verify a checkpoint cohort.', '--bundles FILE --checkpoint FILE --keys FILE');
add('external', 'Manage external verifiers.', '[command]');
add('external status', 'Show verifier configuration and usage.');
add('external providers', 'List verifier providers.');
add('external configure', 'Configure an external provider.', '[provider] [--mode MODE] [--dry-run]');
add('external disable', 'Disable an external provider.', '[provider]');
add('connect', 'Connect a project runtime with Studio approval.', '[auto|codex|claude|cursor|sdk|mcp] [--dry-run]');
add('init', 'Prepare runtime files or show configuration instructions.', '[generic|codex|claude|cursor|sdk|mcp]');
for (const runtime of ['codex', 'claude', 'cursor', 'sdk', 'mcp']) {
  const aliases = runtime === 'claude' ? ['claude-code', 'claudecode'] : [];
  add(`connect ${runtime}`, `Connect ${runtime} after Studio approval.`, '[--no-browser] [--dry-run]', aliases.map(a => `connect ${a}`));
  add(`init ${runtime}`, `Prepare ${runtime} configuration.`, '', aliases.map(a => `init ${a}`));
}
add('connect auto', 'Detect a runtime and request Studio approval.', '[--dry-run]', ['connect generic']);
add('init generic', 'Show environment configuration.');
add('codex', 'Run Codex with project hooks.', 'exec PROMPT');
add('codex exec', 'Verify hook trust before running Codex.', '[--strict|--osuite-observe] [--] PROMPT');

export const paths = new Map(registry.flatMap(entry => [entry.path, ...entry.aliases].map(p => [p, entry])));
export function closest(word, choices) {
  function distance(a, b) {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (const ch of a) {
      const next = [row[0] + 1];
      for (let i = 0; i < b.length; i++) {
        next.push(Math.min(next[i] + 1, row[i + 1] + 1, row[i] + Number(ch !== b[i])));
      }
      row = next;
    }
    return row[b.length];
  }
  return choices.sort((a, b) => distance(word, a) - distance(word, b))[0];
}

export function children(parent = '') {
  return [...paths.keys()].filter(p => !p.startsWith('-') && p.split(' ').slice(0, -1).join(' ') === parent);
}

export function resolvePath(words) {
  let path = '';
  for (const word of words) {
    const options = children(path);
    if (path && !options.length) break;
    const key = path ? `${path} ${word}` : word;
    if (!paths.has(key)) {
      const suggestion = closest(word, options.map(p => p.split(' ').at(-1)));
      throw Object.assign(new Error(`Unknown command "${word}". Did you mean "${suggestion}"?\nRun "osuite help" for all commands.`), { exit: 2 });
    }
    path = key;
  }
  return paths.get(path);
}

export function helpText(entry, version) {
  const lines = entry ? [entry.summary, '', `Usage  ${entry.usage}`] : [`OSuite CLI v${version}`, 'Connect this project with osuite login.'];
  const commands = children(entry?.path).filter(p => paths.get(p).path === p);
  if (commands.length) lines.push('', 'Commands', ...commands.map(p => `  osuite ${p.padEnd(20)} ${paths.get(p).summary}`));
  if (entry?.aliases.length) lines.push('', `Aliases  ${entry.aliases.join(', ')}`);
  if (!entry) lines.push('', 'Run "osuite help <command>" for usage.');
  return lines.join('\n');
}

