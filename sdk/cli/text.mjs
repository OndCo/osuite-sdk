import path from 'node:path';
import { OBSERVE_WARNING } from '../runtime/posture.mjs';

const labels = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor (now Grok Build)', sdk: 'SDK', mcp: 'MCP' };
const clean = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
export const next = 'Next  osuite status · osuite decisions list · osuite help agents';

// npx runs OSuite without putting `osuite` on the PATH, so name a command that works.
export const self = process.env.npm_command === 'exec' ? 'npx osuite@latest' : 'osuite';

export function setupText(print, computer = false) {
  return {
    start(runtimes, approved) {
      if (computer) {
        print('OSuite · every project on this computer');
        for (const runtime of runtimes) print(`✓ Found ${labels[runtime]}`);
        if (!approved) print('\n1/3  Approve this computer in Studio');
        return;
      }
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
    install() { print(computer ? '\n3/3  Turn on' : '\n2/3  Install hooks'); },
    saved(file) {
      print('\n2/3  Save credentials');
      print(`✓ Saved credentials to ${clean(file)}`);
    },
    added(runtime, file, movedBy) {
      if (computer) {
        print(`✓ ${labels[runtime]} · ${clean(file)}`);
        if (movedBy) print(`  ${movedBy} sets this folder. OSuite does not hold changes to its settings file, only to one in your home folder.`);
        if (runtime === 'codex') print('  One step is yours. Open Codex, type /hooks and trust the OSuite entries. Until then Codex skips them.');
        return;
      }
      const cursor = runtime === 'cursor';
      print(`✓ Added OSuite hooks to .${runtime}/ (${cursor ? 'observe by default — actions are not blocked' : 'enforce by default'})`);
      if (cursor) print(OBSERVE_WARNING);
    },
    test() { print(computer ? '\n2/3  Test' : '\n3/3  Test'); },
    checked(runtime, check) {
      if (check.skipped) return;
      print(check.ok ? `✓ ${labels[runtime]} check works` : `× ${labels[runtime]} check failed, so nothing was turned on. ${clean(check.reason)}`);
    },
    decision(baseUrl, decision, id) {
      print(`✓ First decision recorded · ${clean(decision)} · ${clean(id)}`);
      print(`  View   ${baseUrl}/decisions/${encodeURIComponent(id)}`);
    },
    next() { print('\n' + next); },
    nextComputer(runtimes, complete) {
      if (runtimes.length) print(`\nNew ${runtimes.map(runtime => labels[runtime]).join(' and ')} sessions now ask OSuite before they act.`);
      print(`${runtimes.length ? '' : '\n'}Next  ${complete ? `${self} status · ${self} uninstall` : `${self} doctor · ${self} setup`}`);
    },
  };
}
