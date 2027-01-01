import { sourceKinds } from '../inventoryFields.mjs';
import { globals, paths, children, closest, resolvePath } from './registry.mjs';
import { usage } from './errors.mjs';

export const agentGuide = {
  identity: [
    'Run osuite status --json and check project.agent_id, project.identity, workspace and personal.',
    'Use osuite setup --json to connect Claude Code and Codex on this computer, osuite login --json for this project or osuite connect sdk --json for a signed SDK connection.',
    'For project reads, set OSUITE_BASE_URL, OSUITE_API_KEY and OSUITE_AGENT_ID in the environment.',
    'For personal work, run osuite auth login --json, then osuite workspace list --json.',
    'Select a membership with osuite workspace use ID or pass -w ID to one command.',
    'Reads prefer the signed-in person. Project login, hooks and SDK calls use project credentials.',
  ],
  read_only: [
    'Run osuite approvals list --json id,agent,summary,review_url and tell the owner what needs review.',
    'Use osuite decisions list --status blocked --json id,agent,summary to find a blocked action.',
    'Run osuite decisions explain ID --json to learn the reason. Its rules name what stopped the action or asked for a review.',
    'Run osuite decisions list --agent ID --since 1d --json id,verdict,summary to inspect recent activity.',
    'Run osuite runtimes list --json id,health_status and osuite coverage check --json to find gaps.',
    'Use osuite agents list --json and osuite policies list --json to inspect the workspace.',
  ],
  receipts: [
    'A download with osuite receipts get ID -o receipt.json counts against quota.',
    'Verify a basic receipt offline with osuite receipts verify --file receipt.json --digest TRUSTED_DIGEST --json.',
    'Obtain the digest independently. For an offline example on Node 24, run osuite receipts sample --out samples.',
    'Then run osuite receipts verify --file samples/valid.json --keys samples/trust.json --json.',
  ],
  human_review: [
    'Use osuite approvals approve ID --json to check an action and get a link for the reviewer.',
    'Policy changes, new keys and weaker runtime settings need personal access and confirmation in Studio.',
    `Propose a rule with osuite policies create --name Review --policy-type risk_threshold --rules '{"threshold":70}' --json.`,
    'To turn a company policy into rules, follow the text of osuite policies prompt, then run osuite policies propose rules.yaml --json.',
    'Request a key with osuite keys create --label reporting --role member --json.',
    'Denial, revocation and tighter runtime settings take effect at once when a person is signed in.',
    'On needs_human, privately send action, url, code if present and expires_at to the authorized reviewer.',
    'Stop and save resume. Run it unchanged in the same home and project after review.',
    'A resume checks once. Append --wait 20 to wait up to 20 seconds. Use --no-wait to get JSON immediately.',
    'If a code expires, follow the error next command. Keep recovery files private and intact.',
  ],
  output: [
    'Read one JSON document on stdout and error details on stderr. Streams emit one JSON object per line.',
    'Select fields with --json id,verdict. Lists return items, has_more and next.',
    'Run next unchanged while has_more is true. Use --limit 20 --offset 20 on decisions and approvals.',
    'For long values, run the full command in each truncated entry. Its index starts at zero.',
    'Decisions and approvals print the main fields. omitted names the others and the command that prints them.',
  ],
  exit_codes: {
    0: 'Use the result. Check the outcome before acting.',
    1: 'Inspect the error. Retry a read only if retryable is true and wait retry_after_seconds first.',
    2: 'Correct the input using the suggestion or osuite help COMMAND.',
    3: 'Check the connection or personal login. Stop if credentials were revoked.',
    4: 'Stop and ask the administrator about access or revocation.',
    5: 'Send the private handoff to a person and wait for review before resuming.',
    6: 'Stop. Inspect the blocking policy and propose a permitted change.',
    130: 'Waiting stopped. Use the saved resume command to check the original request.',
  },
  receipt_verification_exit_codes: {
    0: 'Verification passed. Check the outcome separately.',
    1: 'Reject the invalid signature.',
    2: 'Check the receipt, file path and command arguments.',
    3: 'Stop. The digest does not match.',
    4: 'Obtain a trusted issuer key independently.',
    5: 'Request the missing evidence from its issuer.',
    6: 'The outcome is unknown. Check it before taking further action.',
    7: 'Use a verifier that supports the signing algorithm.',
  },
  safety: [
    'Codex preserves host exit codes.',
    'Never approve for a human, switch identities after revocation, bypass a block or share secrets.',
    'Never repeat a write with an unknown outcome. Check the original action and the resource first.',
  ],
};
const guide = Object.entries(agentGuide).flatMap(([section, lines]) => [
  section.replaceAll('_', ' ').toUpperCase(),
  ...(Array.isArray(lines) ? lines : Object.entries(lines).map(([code, text]) => code + '  ' + text)),
]);

export const topics = {
  identities: `OSuite identities
Use osuite auth login, then osuite workspace list and osuite workspace use ID.
-w ID selects a personal workspace for one invocation. Personal sessions are bound to the login origin.
Reads, including decisions explain and connected policies preview-amount, prefer personal sign-in.
Admin reads, denial, revocation, posture changes and confirmations require it.
Review each proposal in the same Studio account and workspace. Confirm with your passkey.
ids build, ids check, doctor --imports and policies preview-amount --local work offline without credentials.
approvals approve sends you to Studio and reads the answer. It votes only under a permission a person gave the agent that runs it. Use --no-wait to check the action and return its link.
Setup, project login, connect, test, hooks, the SDK and MCP use only project credentials.
A failed request never switches identities. Inspect both with osuite status or osuite doctor.`,
  agents: ['OSuite for agents', ...guide].join('\n'),
  'exit-codes': `OSuite exit codes
0  Success
1  Error, failed diagnosis, denied approval or unsuccessful confirmation
2  Usage error, invalid operation ID or invalid input to ids build
3  Not connected or credentials rejected
4  Forbidden or agent identity revoked
5  A human must review in Studio and the CLI is not waiting
6  Blocked by policy
130  Interrupted. Resume a proposal with osuite confirmations wait ID
For gate check, proceed only on 0. Exit 1 means denied and 2 means the check could not be completed.
Offline receipt verification retains its format-specific codes (0–7). Codex execution retains its host and trust codes.`,
  json: `OSuite JSON
--json writes one document to stdout. Streams use NDJSON, one document per line.
--json id,verdict selects top-level fields per item. Use --json=field to avoid positional ambiguity.
Errors include retryable and may include retry_after_seconds. An example is {"error":{"code":"USAGE","message":"…","hint":"…","next":["osuite help"],"retryable":false}}.
ID validation errors can include error.path. Successful ID commands return {"ok":true,"operationId":"…"}.
doctor --imports reports ok and checks on stdout, with a diagnostic on stderr if a check fails.
decisions explain reports source, approval and execution separately. A fallback action read has source "local".
policies preview-amount returns the Studio preview or a local mapping report with --local.
Read items, has_more and next on list results. Truncated entries include a full command.
omitted names the fields left out of a decision or approval. Select one with --json name or add --full.
The needs_human result includes action, url, expires_at, resume and any public code.
Proposals exit 5 with --json or --no-wait and also include these compatibility fields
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
    const globalFlag = globals.some(flag => flag.name === name);
    const forwarded = !globalFlag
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
      if (value !== undefined && !['true', 'false'].includes(value)) choice(key, value, ['true', 'false']);
      value = negated ? false : value !== 'false';
    } else {
      if (value === undefined && next && (!next.startsWith('-') || (entry?.path === 'changes check' && name === 'file' && next === '-'))) value = tokens[++i];
      // Offline verification owns the format-specific validation and exit codes.
      if (!value && (!help || entry?.handler === 'gate') && (globalFlag || entry?.path === 'receipts get' || !['receipts', 'checkpoint'].includes(entry?.handler))) throw usage(`Expected a value for ${key}.`);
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
    const dest = globalFlag ? opts : args;
    if (entry?.handler === 'gate' && type !== 'repeat' && Object.hasOwn(dest, name)) throw usage('Specify only one ' + key + '.');
    if (entry?.path === 'records check' && name === 'tool' && Object.hasOwn(args, name)) throw usage('Specify only one tool.');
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
  if (!help && entry) validateChoices(entry, args);
  return { command, entry, opts, args, sub, raw, help, topic };
}

export const policyTypes = ['own_rules', 'risk_threshold', 'amount_threshold', 'allowed_values', 'business_hours', 'action_sequence', 'require_approval', 'block_action_type', 'rate_limit',
  'webhook_check', 'earlier_result', 'behavioral_anomaly', 'semantic_check', 'coding_agent_guardrails', 'deny_if_prior_denied'];

export function choice(label, input, values) {
  if (input === undefined || values.includes(input)) return;
  throw usage(`Invalid ${label}. Did you mean "${closest(String(input), values)}"? Choose from ${values.join(', ')}.`);
}

function validateChoices(entry, args) {
  const enums = {
    status: ['pending_approval', 'pending', 'running', 'completed', 'failed', 'blocked', 'denied', 'expired', 'cancelled', 'approved'],
    role: ['member', 'readonly', 'admin'], 'policy-type': policyTypes,
    enabled: ['true', 'false'], mode: ['off', 'shadow', 'advisory', 'enforced'],
    'account-model': ['customer_managed', 'osuite_managed', 'self_hosted'],
    kind: entry.handler === 'inventory' ? sourceKinds : ['effect', 'record'], sandbox: ['read-only', 'workspace-write'],
    'on-guard-unavailable': ['block', 'allow'],
    runtime: entry.handler === 'doctor' ? ['sdk', 'mcp'] : ['auto', 'codex', 'cursor', 'claude', 'sdk', 'mcp'],
    // Receipt commands check --format and --signature themselves: a mistake there is one fixed JSON result on stdout.
    ...(entry.handler === 'logs' && { format: ['csv', 'json'] }),
  };
  for (const [name, values] of Object.entries(enums)) choice('--' + name, args[name], values);
  choice('--accountModel', args.accountModel, enums['account-model']);
  if (args.runtimes) for (const name of args.runtimes.split(',')) choice('--runtimes', name, ['claude', 'codex', 'sdk']);
  if (args.method) choice('--method', args.method.toUpperCase(), ['GET', 'HEAD']);
  if (entry.path === 'runtimes posture set') choice('mode', args._[1], ['observe', 'enforce', 'strict']);
  if (entry.handler !== 'mcp-proxy' && Number(args.wait) > 2147483) throw usage('Use at most 2147483 seconds for --wait.');
}
