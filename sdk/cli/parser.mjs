import { globals, paths, children, closest, resolvePath } from './registry.mjs';
import { usage } from './errors.mjs';

export const topics = {
  identities: `OSuite identities
Use osuite auth login, then osuite workspace list and osuite workspace use ID.
-w ID selects a personal workspace for one invocation. Personal sessions are bound to the login origin.
Reads, including decisions explain and connected policies preview-amount, prefer personal sign-in.
Admin reads, denial, revocation, posture changes and confirmations require it.
Review each proposal in the same Studio account and workspace. Confirm with your passkey.
ids build, ids check, doctor --imports and policies preview-amount --local work offline without credentials.
approvals approve never votes. In a connected terminal it reads approval status. Use --no-wait for just the link.
Project login, connect, test, hooks, the SDK and MCP use only project credentials.
A failed request never switches identities. Inspect both with osuite status or osuite doctor.`,
  agents: `OSuite for agents
Use osuite status --json, then osuite decisions list --json.
Project credentials identify a runtime. Agents cannot approve their own actions.
Use --no-wait for proposals and approvals. Give the link to the person and stop at exit 5.
Never retry a revoked identity.
Data goes to stdout. Messages and errors go to stderr. Use --no-input for unattended work.
See osuite help json and osuite help exit-codes.`,
  'exit-codes': `OSuite exit codes
0  Success
1  Error, failed diagnosis, denied approval or unsuccessful confirmation
2  Usage error, invalid operation ID or invalid input to ids build
3  Not connected or credentials rejected
4  Forbidden or agent identity revoked
5  A human must review in Studio and the CLI is not waiting
6  Blocked by policy
130  Interrupted. Resume a proposal with osuite confirmations wait ID
Offline receipt verification retains its format-specific codes (0–7). Codex execution retains its host and trust codes.`,
  json: `OSuite JSON
--json writes one document to stdout. Streams use NDJSON, one document per line.
--json id,verdict selects top-level fields per item. Use --json=field to avoid positional ambiguity.
Errors on stderr have the shape {"error":{"code":"USAGE","message":"…","hint":"…","next":["osuite help"]}}.
ID validation errors can include error.path. Successful ID commands return {"ok":true,"operationId":"…"}.
doctor --imports reports ok and checks on stdout, with a diagnostic on stderr if a check fails.
decisions explain reports source, approval and execution separately. A fallback action read has source "local".
policies preview-amount returns the Studio preview or a local mapping report with --local.
Without a terminal or with --no-wait or --no-input, proposals exit 5 with
{"status":"needs_human","confirmation_id":"…","confirm_url":"…","expires_in":600,"summary":"…"}.
With confirmations disabled, the Studio handoff uses studio_url and exits 5.
When not waiting, approvals approve returns {"status":"needs_human","review_url":"…"} and exits 5.
osuite confirmations wait ID --json returns status, confirmation_id and the available resource_id on success.
Use osuite help --json to discover commands, aliases, options and examples.`,
  environment: `OSuite environment
OSUITE_BASE_URL        Project Studio origin only
OSUITE_API_KEY         Workspace API key
OSUITE_AGENT_ID        Project actor
OSUITE_NO_BROWSER      Set to 1 to print the verification link only
NO_COLOR               Disable color
DASHCLAW_* names remain supported. Project credentials and the terminal bundle are read from the selected project.
Native runtime checks and enrollment use separate, complete bundles.`,
};

export function parse(argv) {
  const end = argv.indexOf('--');
  const tokens = end < 0 ? argv : argv.slice(0, end);
  const tail = end < 0 ? [] : argv.slice(end + 1);
  const opts = Object.create(null);
  const args = { _: [] };
  const words = [], raw = [];
  let entry, help = tokens.includes('--help') || tokens.includes('-h'), topic;
  let helpPrefix = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === 'help' && !words.length && !helpPrefix) {
      helpPrefix = help = true;
      continue;
    }
    if (helpPrefix && !words.length && Object.hasOwn(topics, token)
        && (!paths.has(token) || tokens.slice(i + 1).every(t => t.startsWith('-')))) {
      topic = token;
      continue;
    }
    if (!token.startsWith('-') || token === '-' || (!entry && ['--version', '-v'].includes(token))) {
      if (!entry || children(words.join(' ')).length) {
        words.push(token);
        entry = resolvePath(words);
      } else {
        args._.push(token);
        raw.push(token);
      }
      continue;
    }
    const at = token.indexOf('=');
    const key = at < 0 ? token : token.slice(0, at);
    const flags = entry?.flags || globals;
    let spec = flags.find(f => key === '--' + f.name || (f.short && key === '-' + f.short));
    const negated = !spec && key.startsWith('--no-');
    if (negated) spec = flags.find(f => f.name === key.slice(5) && f.type === 'boolean');
    if (!spec) {
      const suggestion = closest(key, flags.map(f => '--' + f.name));
      throw usage(`Unknown flag "${key}". Did you mean "${suggestion}"?\nRun "osuite help" for all commands.`);
    }
    const { name, type } = spec;
    const next = tokens[i + 1];
    let value = at < 0 ? undefined : token.slice(at + 1);
    const forwarded = !globals.includes(spec)
      || (name === 'json' && ['codex exec', 'checkpoint verify-workspace'].includes(entry?.path));
    if (type === 'fields') {
      if (value === undefined && next && /^[\w.,-]+$/.test(next) && !next.startsWith('-')
          && !paths.has([...words, next].join(' ')) && !(helpPrefix && Object.hasOwn(topics, next))
          && (entry || helpPrefix || next.includes(',') || paths.has(tokens[i + 2]))) {
        const required = entry?.positional?.split(' ').length || Number(entry?.path === 'receipts verify');
        const needsArgument = args._.length < required;
        if (!needsArgument || next.includes(',') || tokens[i + 1 + required - args._.length] && !tokens[i + 1 + required - args._.length].startsWith('-')) value = tokens[++i];
      }
      if (value !== undefined && !/^[\w.-]+(,[\w.-]+)*$/.test(value)) throw usage('Use --json or --json field,field.');
      value ??= true;
    } else if (type === 'boolean') {
      if (value !== undefined && !['true', 'false'].includes(value)) throw usage(`Invalid boolean for ${key}.`);
      value = negated ? false : value !== 'false';
    } else {
      if (value === undefined && next && !next.startsWith('-')) value = tokens[++i];
      // Offline verification owns the format-specific validation and exit codes.
      if (!value && !help && (globals.includes(spec) || entry?.path === 'receipts get' || !['receipts', 'checkpoint'].includes(entry?.handler))) throw usage(`Expected a value for ${key}.`);
      if (type === 'integer' && !help && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
        throw usage(`Expected a non-negative integer for ${key}.`);
      }
    }
    if (forwarded) {
      if (type === 'fields') raw.push('--json');
      else if (type === 'boolean') raw.push(token);
      else if (value === undefined) raw.push(key);
      else raw.push('--' + name, value);
    }
    const dest = globals.includes(spec) ? opts : args;
    if (name === 'workspace' && Object.hasOwn(opts, name)) throw usage('Specify only one workspace.');
    if (type === 'repeat') (dest[name] ??= []).push(value);
    else dest[name] = value;
  }
  if (end >= 0) raw.push('--', ...tail);
  args._.push(...tail);
  if (opts.help) help = true;
  const [command, ...sub] = entry?.path.split(' ') || [];
  if (entry?.handler === 'codex' && opts.json && !raw.includes('--json')) {
    raw.splice(Number(['--strict', '--osuite-observe'].includes(raw[0])), 0, '--json');
  }
  return { command, entry, opts, args, sub, raw, help, topic };
}
