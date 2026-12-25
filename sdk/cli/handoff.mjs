import { usage } from './errors.mjs';
import { setupText } from './text.mjs';

// Only reconstruct known flags. Never replay raw argv, request bodies or credentials.
export function shell(...words) {
  return words.map(String).map(word => /^[\w./:@=,+-]+$/.test(word) ? word
    : "'" + word.replaceAll("'", "'\\''") + "'").join(' ');
}

export function scoped(opts, ...words) {
  return shell('osuite', ...words, ...(opts.project ? ['-C', process.cwd()] : []),
    ...(opts.workspace ? ['-w', opts.workspace] : []),
    ...(opts['base-url'] ? ['--base-url', opts['base-url']] : []), '--json');
}

export function waitMs(args, fallback) {
  if (args['no-wait']) return 0;
  const ms = args.wait !== undefined ? Number(args.wait) * 1000
    : Number(args['poll-timeout-ms'] ?? args['timeout-ms'] ?? fallback);
  if (ms !== Infinity && (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647)) {
    throw usage('Use a wait of at most 2147483 seconds.');
  }
  return ms;
}

export function handoff(action, url, resume, expires, extra = {}) {
  // Some older review pages have no expiry. Limit the lifetime of our
  // directions and require a fresh status read after that window.
  const end = expires ?? Date.now() + 600000;
  if (!Number.isFinite(new Date(end).getTime())) throw new Error('Studio sent an invalid review expiry.');
  return { status: 'needs_human', action, url, expires_at: new Date(end).toISOString(), resume,
    ...(expires == null && { expiry_source: 'local_review_window' }), ...extra };
}

export function deviceStep(args, command, origin, code, url, expires) {
  const flags = ['yes', 'no-test', 'test', 'skip-config', 'force', 'runtimes', 'from', 'agent-id']
    .flatMap(key => args[key] === true ? ['--' + key] : args[key] ? ['--' + key, args[key]] : []);
  const opts = { project: args.project, 'base-url': origin };
  const restart = scoped(opts, ...command, ...flags);
  const resume = scoped(opts, ...command, ...flags, '--resume', code);
  const info = handoff('Review the code and authorize this device in Studio.', url, resume, expires, { code });
  return { info, restart, immediate: !args.resume && (args.json || args['no-wait']),
    timeout: waitMs(args, args.resume ? 0 : 600000) };
}

export function missingSession(restart) {
  return Object.assign(new Error('No matching sign-in is saved here. Start again in the original project and home directory.'),
    { code: 'SESSION_NOT_FOUND', next: [restart], publicOnboardingError: true });
}

export function displayStep(ui, info) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    ui = setupText(line => process.stderr.write(line + '\n'));
  }
  ui.wait(info.code, info.url, Math.max(1, Math.ceil((Date.parse(info.expires_at) - Date.now()) / 1000)));
  // Someone at the terminal is already waiting here. Ctrl+C prints this line too.
  if (!process.stdin.isTTY || !process.stdout.isTTY) process.stderr.write('Resume with ' + info.resume + '\n');
}
