import path from 'node:path';
import { OBSERVE_WARNING } from '../runtime/posture.mjs';

const labels = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor (now Grok Build)', sdk: 'SDK', mcp: 'MCP' };
const clean = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
export const next = 'Next  osuite status · osuite decisions list · osuite help agents';

export function setupText(print) {
  return {
    start(runtimes) {
      print(`OSuite · project ${clean(path.basename(process.cwd()))}`);
      for (const runtime of runtimes) print(`✓ Found ${labels[runtime]} in this project`);
      print('\n1/3  Approve this terminal in Studio');
    },
    wait(code, link, expires) {
      const seconds = Number(expires) || 600;
      const duration = seconds % 60 ? `${seconds} sec` : `${seconds / 60} min`;
      print(`  Code   ${clean(code)}`);
      print(`  Open   ${clean(link)}`);
      const pause = process.stdin.isTTY && process.stdout.isTTY ? ' · Ctrl+C to pause' : '';
      print(`⧗ Waiting for approval… (expires in ${duration}${pause})`);
      if (!pause) print('  With --no-wait this command prints the link and a resume command, then stops.');
    },
    approved(workspace) {
      print('✓ Approved in Studio' + (workspace ? ` · ${clean(workspace)}` : ''));
    },
    install() { print('\n2/3  Install hooks'); },
    saved(file) {
      print('\n2/3  Save credentials');
      print(`✓ Saved credentials to ${clean(file)}`);
    },
    added(runtime) {
      const cursor = runtime === 'cursor';
      print(`✓ Added OSuite hooks to .${runtime}/ (${cursor ? 'observe by default — actions are not blocked' : 'enforce by default'})`);
      if (cursor) print(OBSERVE_WARNING);
    },
    test() { print('\n3/3  Test'); },
    decision(baseUrl, decision, id) {
      print(`✓ First decision recorded · ${clean(decision)} · ${clean(id)}`);
      print(`  View   ${baseUrl}/decisions/${encodeURIComponent(id)}`);
    },
    next() { print('\n' + next); },
  };
}
