const option = (name, type, description, value = null, short = null) =>
  ({ name, short, type, default: value, description });
const bool = (name, description, short) => option(name, 'boolean', description, false, short);
const value = (name, description, fallback, short) => option(name, 'string', description, fallback, short);
const number = (name, description, fallback) => option(name, 'integer', description, fallback);
export const globals = [
  bool('help', 'Show command help.', 'h'),
  option('json', 'fields', 'Print JSON, optionally selecting comma-separated fields.'),
  value('workspace', 'Use this personal workspace ID for one command.', null, 'w'),
  value('project', 'Run from this project directory.', '.', 'C'),
  value('base-url', 'Studio URL. For external configure this sets the provider URL.'),
  bool('no-input', 'Disable prompts, animation and color.'),
  bool('no-browser', 'Print the handoff link without opening it.'),
  bool('no-color', 'Disable ANSI colors. Also respects NO_COLOR.'),
  bool('quiet', 'Suppress progress messages.', 'q'),
  bool('debug', 'Show command and response diagnostics without credentials.'),
];
const checkGlobals = globals.filter(flag => !['workspace', 'base-url', 'no-browser'].includes(flag.name))
  .map(flag => flag.name === 'json' ? bool('json', 'Print one JSON report.') : flag);
const force = bool('force', 'Replace eligible project files, preserving explicit hook disablement.');
const dryRun = bool('dry-run', 'Preview changes without applying them.');
const timeout = number('poll-timeout-ms', 'Maximum handoff wait in milliseconds.');
const init = [value('from', 'Read a local bootstrap JSON file.'), force];
const files = names => names.split(' ').map(name => value(name, `Local ${name.replaceAll('-', ' ')} file.`));
const hybrid = bool('require-hybrid', 'Require a hybrid signature.');
const digest = value('digest', 'Expected sha256:HEX digest.');
const provider = value('provider', 'Verifier provider ID.', 'babyblue_invinoveritas');
const controlled = bool('controlled-transfers', 'Use only controlled transfers on Node 24.');
const page = [number('limit', 'Maximum results.', 20), number('offset', 'Skip results.', 0)];
const reason = [value('reason', 'Reason for the decision.'), value('reasoning', 'Alias for --reason.')];
const out = value('output', 'Write a new file instead of printing the payload.', null, 'o');
const since = value('since', 'ISO date or duration such as 1h, 24h or 7d.');
const agent = value('agent', 'Filter by agent ID.');
const evaluator = value('evaluator', 'Studio evaluator ID.');
const noWait = bool('no-wait', 'Return the Studio link and exit 5 without waiting for a person.');
const wait = number('wait', 'Wait at most this many seconds. Use 0 for one check.');
const resume = value('resume', 'Check the saved request with this code.');
const body = value('body', 'Supply the Studio request as a JSON object instead of individual fields.');
const policy = [body, value('name', 'Policy name (up to 256 characters).'),
  value('rules', 'Rules as a JSON object. The CLI sends JSON text to Studio.'),
  number('active', 'Use 1 to enable or 0 to disable.'),
  value('agent-ids', 'JSON array of agent IDs. Use [] for all agents.')];
const full = bool('full', 'Include every recorded field, evidence envelopes too.');
const exportFields = [
  value('destination', 'Explicit HTTPS destination URL including a path.'),
  value('tool-name', 'Exact tool_name.'), value('data-classification', 'Exact data_classification.'),
  value('agent-id', 'Exact agent_id.'), value('credential-id', 'Exact credential_id.'),
  value('key-fingerprint', '64 lowercase hex characters for key_fingerprint.'), value('destination-tenant-id', 'Optional destination_tenant_id.'),
  value('expires-at', 'Required future UTC expires_at, e.g. 2030-01-01T00:00:00Z.'),
];
export const confirmable = new Set(['policies create', 'policies edit', 'policies delete',
  'policies export-preapprovals add', 'keys create', 'runtimes posture set']);
const reconciliation = [
  bool('studio', 'Use workspace actions in place of the file. Set OSUITE_BASE_URL and OSUITE_API_KEY.'),
  bool('report', 'Send the comparison to Studio. Requires --studio and an Admin API key.'),
  option('action-type', 'repeat', 'Also look for completed actions of this type missing from the target. Repeat for more types.', []),
  value('source', 'Stable account label for Studio. Never use an account number or key.'),
];
const gate = [
  option('action-type', 'repeat', 'Accept this action type. Repeat for up to 20 types.', []),
  bool('allow-without-person', 'Also accept actions released without human review.'),
];
const flags = {
  'gate check': [...gate, value('action-id', 'Action ID. Defaults to OSUITE_ACTION_ID.'),
    value('target', 'Target as recorded in the request.'), option('value', 'repeat', 'Require this value in the request. Repeat up to 20 times.', []),
    value('operation', 'Operation being checked.')],
  'gate kubernetes': [...gate, value('listen', 'HTTPS address as host:port.'), ...files('cert key'),
    option('user', 'repeat', 'Check this username or prefix ending in *. Defaults to everyone.', [])],
  scan: [value('output', 'Save all findings in a new private JSON file.', null, 'o')],
  'policies create': [...policy, value('policy-type', 'Required policy type.')],
  'policies edit': [...policy, value('policy-type', 'Optional check against the existing type. The type cannot change.')],
  'policies export-preapprovals add': [body, ...exportFields],
  'keys create': [body, value('label', 'Key label.'), value('role', 'Key role. Required, member, readonly or admin.')],
  'policies export-preapprovals revoke': [number('version', 'Expected version. Omit to read the active version.')],
  'runtimes posture set': [value('on-guard-unavailable', 'Set block or allow. Strict requires block.'),
    value('agent-id', 'Target this agent.'), value('provider', 'Target this provider.'),
    bool('require-signature', 'Require signed requests. Use --no-require-signature to disable.'),
    bool('require-assumption-capture', 'Require assumption capture. Use --no-require-assumption-capture to disable.'),
    number('approval-timeout-seconds', 'Positive approval timeout in seconds.')],
  'ids build': [value('intent', 'Persistent business intent identifier.'), value('version', 'Intent version.'),
    number('sequence', 'Stable sequence number within this version.')],
  'policies preview-amount': [value('tool', 'Native tool name.'), number('amount', 'Amount in minor units.'),
    value('currency', 'Three-letter uppercase currency code.'), bool('signed', 'Model signed amount evidence.'),
    value('system', 'System touched by the tool.'), value('kind', 'Tool kind, effect or record.', 'effect'),
    value('local', 'Load trusted SDK bindings from a local ESM file without contacting Studio.')],
  'decisions list': [value('status', 'Filter by action status.'), agent, since, ...page, full],
  'decisions show': [full],
  'approvals watch': [wait, number('interval', 'Polling interval in seconds.', 5)],
  'approvals approve': [wait, noWait, ...reason.map(flag => ({ ...flag, description: 'Accepted for compatibility. Enter the reason in Studio.' }))],
  'approvals deny': [wait, noWait, ...reason],
  'confirmations wait': [wait, noWait],
  'auth login': [wait, noWait, resume, timeout],
  'approvals list': [...page, full], 'approvals show': [full],
  'records check': [
    value('calls', 'Read tool calls or MCP requests from a local JSONL file.'),
    value('effects', 'Read the target system export from a local CSV or JSONL file.'),
    option('key', 'repeat', 'Supply one to eight trusted Ed25519 public keys as 64 hex digits or a hex or PEM file.', []),
    value('tool', 'Compare only calls to this tool. All receipts are checked.'),
    value('match', 'Map arguments to columns, for example order.id=Order,amount=Total. The first pair identifies the action.'),
    value('time', 'Compare the ISO 8601 timestamps in this column. Each must include a time zone.'),
    number('limit', 'Show at most this many findings on screen. The default is 20.', 20),
    value('output', 'Save all findings in a new private JSON file.', null, 'o'),
  ],
  'inventory import': [
    value('file', 'CSV or JSON array of key metadata. Separate reaches with semicolons in CSV.'),
    value('source', 'Stable name for this key list.'),
    value('kind', 'List type (saas, ci, device or idp).', 'saas'),
    value('at', 'Export time with time zone. Defaults to now.'), dryRun,
  ],
  'changes check': [
    value('profile', 'Built-in name or local .json profile.'),
    option('file', 'repeat', 'JSON, JSON Lines or CSV file. Repeat for more files or use - for stdin.', []),
    value('from', 'First UTC date or timestamp with a time zone.'),
    value('to', 'Last UTC date or timestamp with a time zone.'),
    option('map', 'repeat', 'Add an operation=action_type mapping.', []),
    option('actor', 'repeat', 'Include this identity. Use a trailing * for a prefix.', []),
    bool('once', 'Match each approval at most once.'),
    bool('report', 'Send results to Studio. Requires --source and an Admin API key.'),
    ...reconciliation.slice(2),
    number('limit', 'Show at most this many findings on screen. The default is 20.', 20),
  ],
  'payments check': [
    ...reconciliation,
    option('statement', 'repeat', 'Read a local camt.053 XML file. Supply one to 31 statements.', []),
    value('columns', 'Map fields to file headers, for example payment_id=Reference,amount=Total.'),
    number('limit', 'Show at most this many findings on screen. The default is 20.', 20),
    value('output', 'Save all findings in a new private JSON file.', null, 'o'),
  ],
  'refunds check': [
    ...reconciliation,
    value('from', 'Choose the first UTC date or a timestamp with a time zone. This is required.'),
    value('to', 'Include this entire UTC date or stop at a timestamp with a time zone. The default is now.'),
    value('id-field', 'Read the customer refund ID from this Stripe metadata key. The default is refund_id.', 'refund_id'),
    value('columns', 'Map fields to file headers, for example refund_id=Reference,amount=Total.'),
    number('limit', 'Show at most this many findings on screen. The default is 20.', 20),
    value('output', 'Save all findings in a new private JSON file.', null, 'o'),
  ],
  'receipts get': [out],
  'logs tail': [wait, agent, value('type', 'Filter by SSE event type.')],
  'logs export': [since, value('until', 'ISO date or duration.'), value('format', 'csv or json.', 'csv'), out],
  'policies test': [evaluator],
  'policies prompt': [bool('no-names', 'Leave out the names of actions and tools used in this workspace.')],
  'policies propose': [bool('check', 'Check the file and send nothing.')],
  'policies simulate': [value('policy-type', 'Policy type.'), value('rules', 'Rules as a JSON object.'), number('days', 'History window.', 7), evaluator],
  api: [value('method', 'GET or HEAD.', 'GET', 'X'), option('query', 'repeat', 'Append a k=v query parameter.', [], 'f')],
  setup: [wait, noWait, resume, value('runtimes', 'Coding agents to connect, claude or codex or both.'), timeout, bool('no-test', 'Skip the test.')],
  uninstall: [bool('project-only', 'Remove the setup of this project and keep the one for the computer.'), bool('yes', 'Remove it without a question.')],
  login: [wait, noWait, resume, value('runtimes', 'Comma-separated project runtimes.'), bool('skip-config', 'Only save terminal credentials.'),
    bool('yes', 'Accept eligible local changes.'), timeout, bool('test', 'Record a test decision.'), bool('no-test', 'Skip the test.')],
  demo: [timeout, wait, noWait, resume],
  doctor: [value('runtime', 'Check sdk or mcp in isolation.'), controlled, bool('require-controlled-transfers', 'Alias for --controlled-transfers.'),
    bool('imports', 'Resolve all public SDK imports offline without credentials.'), value('from', 'Resolve imports from this directory.', '.')],
  mcp: [controlled],
  'mcp-proxy': [value('label', 'Identify the upstream in reviews.'),
    value('wait', 'Seconds to wait for approval (0–300, default 45).', '45'),
    value('timeout', 'Seconds to wait for a result (up to 3600, default 600). Progress restarts it.', '600'),
    value('listen', 'Listen on HOST:PORT or PORT (default host 127.0.0.1). Requires --url.'),
    bool('allow-http-upstream', 'With --listen, allow plain HTTP to a trusted internal upstream.'),
    value('url', 'Streamable HTTP endpoint. Set OSUITE_MCP_UPSTREAM_AUTHORIZATION for authentication.')],
  try: [wait, noWait, value('resume', 'Resume this walkthrough action ID.'), number('timeout-ms', 'Maximum approval wait in milliseconds.', 300000)],
  approvals: page,
  'adapter init': [value('name', 'Name of the adapter.', 'enterprise-runtime'), force],
  'receipts emit': [value('out', 'New directory.'), value('signature', 'hybrid, ed25519 or ml-dsa-65.', 'hybrid'),
    value('synthetic', 'Use the refund fixture.'), ...files('input signing-keys evidence-map')],
  'receipts sample': [value('out', 'New directory.')],
  'receipts verify': [value('format', 'ambit-receipt-v1, osuite, file-sha256 or cava.receipt.v1.'),
    ...files('file keys trust evidence-map'), digest, hybrid],
  'receipts verify-approval': [...files('file tool-input'), value('tool-name', 'Exact tool name to compare. Requires --tool-input.')],
  'checkpoint verify-workspace': files('expected keys heads index files'),
  'checkpoint verify': [...files('bundles checkpoint keys witness-key scope'), hybrid],
  'checkpoint verify-cohort': [...files('bundles checkpoint keys scope'), hybrid],
  'checkpoint witness': files('bundles candidate checkpoint-key scope witness-key out'),
  'external configure': [provider, value('mode', 'Provider mode.', 'shadow'), value('enabled', 'true or false.', 'true'),
    value('account-model', 'Provider account model.', 'customer_managed'), value('accountModel', 'Alias for --account-model.'),
    value('api-key', 'Provider credential.'), value('account-id', 'Provider account.'), value('expected-source-class', 'Expected verifier class.'), dryRun],
  'external disable': [provider],
  connect: [wait, noWait, resume, value('runtime', 'Select auto, codex, claude, cursor, sdk or mcp.'), ...init, timeout, number('poll-interval-ms', 'Time between polls in milliseconds.'),
    value('agent-id', 'Select the project agent.'), dryRun, value('code', 'Preview code for dry runs.'), bool('migrate-legacy', 'Move legacy MCP files locally.')],
  init,
  'codex exec': [bool('strict', 'Require trusted hooks (default).'), bool('osuite-observe', 'Allow observation only.'),
    bool('ephemeral', 'Use an ephemeral session.'), bool('skip-git-repo-check', 'Skip Git repository check.'),
    value('model', 'Codex model.'), value('sandbox', 'read-only or workspace-write.')],
};
const examples = {
  'auth login': 'auth login --no-browser', 'workspace use': 'workspace use org_123',
  'agents identities revoke': 'agents identities revoke agent_123',
  'policies create': `policies create --name Review --policy-type risk_threshold --rules '{"threshold":70}'`,
  'policies edit': `policies edit pol_123 --body '{"name":"Review"}'`, 'policies delete': 'policies delete pol_123',
  'keys create': 'keys create --label reporting --role member',
  'policies export-preapprovals add': 'policies export-preapprovals add --destination https://example.com/invoices --tool-name export --data-classification internal --agent-id agent_123 --credential-id key_123 --key-fingerprint "$FINGERPRINT" --expires-at 2030-01-01T00:00:00Z',
  'confirmations show': 'confirmations show "$ID"', 'confirmations wait': 'confirmations wait "$ID"',
  'confirmations cancel': 'confirmations cancel "$ID"',
  'policies export-preapprovals revoke': 'policies export-preapprovals revoke exp_123 --version 1',
  'keys revoke': 'keys revoke key_123', 'runtimes posture set': 'runtimes posture set codex strict',
  doctor: 'doctor --imports --from ./service',
  'ids build': 'ids build --intent invoice:42 --version v1 --sequence 1', 'ids check': 'ids check invoice_42',
  'decisions explain': 'decisions explain act_123 --json',
  'policies preview-amount': 'policies preview-amount --tool ledger.pay --amount 1250 --currency USD --signed',
  'decisions list': 'decisions list --since 1h --json id,verdict,agent,summary',
  'decisions show': 'decisions show act_123', 'decisions trace': 'decisions trace act_123',
  'approvals approve': 'approvals approve act_123 --no-wait --json', 'approvals deny': 'approvals deny act_123',
  'approvals show': 'approvals show act_123', 'receipts get': 'receipts get act_123 -o receipt.json',
  'policies prompt': 'policies prompt > prompt.md', 'policies propose': 'policies propose rules.yaml',
  'policies show': 'policies show pol_123', 'policies simulate': `policies simulate --policy-type risk_threshold --rules '{"threshold":70}'`,
  'agents show': 'agents show codex', 'runtimes show': 'runtimes show codex', 'runtimes posture get': 'runtimes posture get codex',
  'logs export': 'logs export --since 7d --format csv', 'logs tail': 'logs tail --json',
  api: 'api /api/actions --query limit=5',
  help: 'help doctor', explain: 'explain "git status"',
  'mcp-proxy': 'mcp-proxy -- npx -y some-mcp-server --flag',
  'codex exec': 'codex exec "Summarize this project"', mcp: 'mcp --controlled-transfers',
  'receipts verify': 'receipts verify receipt.json --trust trust.json', 'receipts emit': 'receipts emit --out samples --synthetic refund',
  'records check': 'records check records.json --calls calls.jsonl --effects ledger.csv --key issuer.pem --tool pay --match order.id=Order,amount=Total',
  'gate check': 'gate check --action-id act_1 --target shop/deployments/web --action-type deploy --value web:2',
  'gate kubernetes': 'gate kubernetes --listen 0.0.0.0:8443 --cert tls.crt --key tls.key --action-type deploy',
  'inventory import': 'inventory import --file keys.csv --source aws-prod --dry-run',
  'changes check': 'changes check --profile generic --file changes.csv --from 2026-01-01 --to 2026-01-31',
  'payments check': 'payments check payments.csv --statement statement.xml -o report.json --json',
  'refunds check': 'refunds check refunds.csv --from 2026-01-01 --to 2026-01-31 -o report.json --json',
  'receipts sample': 'receipts sample --out samples', 'external configure': 'external configure --dry-run',
};


// Keep discovery independent of configuration, authentication and command imports.
export const sections = {
  'Get started': 'scan setup login connect status doctor test uninstall',
  Govern: 'approvals confirmations decisions policies agents runtimes keys logs ids refunds payments records changes gate inventory',
  Proofs: 'receipts checkpoint',
  Account: 'auth workspace',
  More: 'api adapters adapter external init codex mcp mcp-proxy try explain demo completion help version',
};
export const management = new Set([
  ...confirmable, 'approvals deny', 'agents identities revoke', 'keys revoke',
  'policies export-preapprovals list', 'policies export-preapprovals revoke',
]);

function identity(path, handler) {
  if (handler === 'gate' || path === 'adapters check' || path === 'changes check' || path === 'inventory import') return 'project credentials';
  if (path === 'approvals approve') return 'personal or project';
  if (['auth', 'workspace', 'confirmations'].includes(handler) || ['agents identities list', 'keys list', 'policies export-preapprovals'].includes(path)
      || management.has(path)) return 'personal';
  if (['status', 'doctor'].includes(handler)) return 'both';
  if (['decisions', 'approvals', 'logs', 'policies', 'agents', 'runtimes', 'keys', 'api'].includes(handler)
      || ['receipts get', 'external', 'external status', 'external providers'].includes(path)) return 'personal or project';
  if (['test', 'try', 'external', 'mcp', 'mcp-proxy', 'login', 'setup', 'connect', 'codex'].includes(handler)) return 'project credentials';
  return 'none';
}

// The names worth knowing before the first call. A wrong name lists the rest.
const fields = {
  'approvals list': 'id agent summary action_type risk_score approval_expires_at review_url',
  'decisions list': 'id verdict agent summary status action_type risk_score timestamp_start',
  'decisions show': 'id verdict agent summary status rules error_message output_summary',
  'decisions explain': 'summary rules business approval execution',
  'policies list': 'id name policy_type rules active agent_ids',
  'keys list': 'id key_prefix label role last_used_at revoked_at',
};
export const registry = [];
function add(path, summary, usage = '', aliases = []) {
  const handler = path.split(' ')[0];
  const section = Object.keys(sections).find(key => sections[key].split(' ').includes(handler));
  const offlineFlag = { doctor: 'imports', 'inventory import': 'dry-run', 'policies preview-amount': 'local' }[path];
  const positional = {
    'workspace use': 'workspaceId', 'agents identities revoke': 'agentId', 'keys revoke': 'id',
    'confirmations show': 'id', 'confirmations wait': 'id', 'confirmations cancel': 'id',
    'policies export-preapprovals revoke': 'id', 'policies edit': 'id', 'policies delete': 'id',
    'runtimes posture set': 'runtime mode',
    'refunds check': 'file', 'payments check': 'file', 'records check': 'records', 'ids check': 'id', 'decisions explain': 'actionId',
    'decisions show': 'id', 'decisions trace': 'id', 'approvals show': 'actionId', 'approvals approve': 'actionId',
    'approvals deny': 'actionId', 'receipts get': 'actionId', 'policies show': 'id', 'policies propose': 'file', 'agents show': 'id',
    'runtimes show': 'runtime', 'runtimes posture get': 'runtime', api: 'path', 'codex exec': 'prompt', explain: 'command',
  }[path];
  const example = examples[path] || (path.startsWith('checkpoint ') ? `${path} ${usage}` : path);
  const person = confirmable.has(path) || ['login', 'setup', 'try', 'auth login', 'approvals approve', 'confirmations wait'].includes(path) || handler === 'connect';
  registry.push({ path, aliases, summary, ...(person && { person }), ...(fields[path] && { fields: fields[path].split(' ') }), ...(positional ? { positional } : {}), usage: `osuite ${path} ${usage}`.trim(),
    flags: [...(['refunds', 'payments', 'changes', 'records', 'scan', 'gate', 'inventory'].includes(handler) ? checkGlobals : globals), ...(confirmable.has(path) ? [noWait, wait] : []), ...(flags[path] || flags[handler] || [])], section, auth: identity(path, handler),
    ...(offlineFlag && { offlineFlag }),
    supportsJson: true, examples: [`osuite ${example}`], handler });
}

add('completion', 'Generate shell completion scripts.', '<shell>');
for (const shell of ['bash', 'zsh', 'fish', 'powershell']) add(`completion ${shell}`, `Generate completion for ${shell}.`);
add('help', 'Show help for a command.', '[command]');
add('version', 'Print the installed CLI version.', '', ['--version', '-v']);
add('scan', 'Show what coding agents can do without asking.', '[DIR] [-o FILE] [--json]');
add('setup', 'Connect Claude Code and Codex for every project on this computer.', '[--runtimes LIST] [--no-browser] [--no-test]');
add('uninstall', 'Remove the setup of this computer or this project.', '[--project-only] [--yes]');
add('login', 'Approve this terminal in Studio and set up only this project.', '[--runtimes LIST] [--no-browser] [--yes] [--test|--no-test]');
add('test', 'Record one test decision. It needs no review.');
add('demo', 'Record a labeled sample in a loopback Demo Studio.', '[--base-url URL]');
add('doctor', 'Check credentials, Studio and project hooks, or diagnose imports offline.', '[--runtime sdk|mcp] [--controlled-transfers] | --imports [--from DIR]');
add('ids', 'Build or check governed operation IDs offline.', '<command>');
add('ids build', 'Derive a stable operation ID from a business intent.', '--intent TEXT --version V --sequence N');
add('ids check', 'Validate a governed operation ID.', '<id>');
add('mcp-proxy', 'Review MCP tool calls over stdio or serve HTTP with --listen HOST:PORT --url URL.',
  '[--label NAME] [--wait SECONDS] [--timeout SECONDS] (-- COMMAND [ARGS...] | --url URL [--listen HOST:PORT [--allow-http-upstream]])');
add('mcp', 'Serve controlled transfer tools over stdio on Node 24.', '--controlled-transfers');
add('try', 'Walk through one harmless test action, including a review in Studio.', '[--timeout-ms N]');
add('status', 'Show project and personal identities separately.');
add('auth', 'Manage your personal Studio session.', '<command>');
add('auth login', 'Sign in personally with a Studio device code.', '[--no-browser] [--base-url ORIGIN]');
add('auth logout', 'Revoke and remove your personal session.');
add('auth status', 'Check personal sign-in and membership.', '[--json]');
add('workspace', 'Select your personal workspace.', '<command>');
add('workspace list', 'List current memberships and roles.');
add('workspace use', 'Save the default for this account and Studio.', '<workspaceId>');
add('workspace show', 'Show the selected workspace and role.');
add('explain', 'Preview how CAVA interprets a command.', '"git push origin main"');
add('decisions', 'Browse recorded decisions.', '<command>');
add('decisions list', 'List recent decisions.', '[--status STATUS] [--agent ID] [--since TIME] [--limit N] [--offset N]');
add('decisions show', 'Inspect a decision.', '<id>');
add('decisions explain', 'Name the rules that applied, the approval and the execution state.', '<actionId>');
add('decisions trace', 'Read the action trace.', '<id>');
add('approvals', 'List pending approvals or select a review operation.', '[command]');
add('approvals list', 'List pending approvals.', '[--limit N] [--offset N]');
add('approvals show', 'Render a decision review card.', '<actionId>', ['review']);
add('approvals watch', 'Poll pending approvals and print changes.', '[--interval SECONDS]');
add('approvals approve', 'Print the review link and wait for the decision. It decides only under a permission that a person gave this agent.', '<actionId> [--base-url ORIGIN] [--no-wait]', ['approve']);
add('approvals deny', 'Deny with your personal login, or under a permission that a person gave this agent. Otherwise return the review link.', '<actionId> [--reason TEXT]', ['deny']);
add('confirmations', 'Manage your Studio proposals.', '<command>');
add('confirmations list', 'List your pending and recent proposals.');
add('confirmations show', 'Read a proposal and its safe result.', '<id>');
add('confirmations wait', 'Wait for a decision or expiry, including in scripts. Ctrl-C leaves the proposal in Studio.', '<id>');
add('confirmations cancel', 'Cancel one pending proposal.', '<id>');
add('logs', 'Read workspace activity.', '<command>');
add('logs tail', 'Stream Studio events and resume after disconnects.', '[--agent ID] [--type EVENT]');
add('logs export', 'Export recent activity within the Studio export window.', '[--since TIME] [--until TIME] [--format csv|json] [-o FILE]');
add('policies', 'Read, test, simulate and propose changes to policies.', '<command>');
add('policies list', 'List the policies of this workspace. Built-in controls are not listed.');
add('policies show', 'Inspect one policy.', '<id>');
add('policies test', 'Run Studio tests against active policies. Studio records the test run.', '[--evaluator ID]');
add('policies preview-amount', 'Preview amount rules in Studio or inspect local SDK bindings.',
  '--tool NAME --amount MINOR --currency ISO [--signed] [--system S] [--kind effect|record] [--local FILE]');
add('policies simulate', 'Evaluate a policy against past actions without changing policy.', '--policy-type TYPE --rules JSON [--days N]');
add('policies prompt', 'Print the prompt that lets an AI turn a company policy into a rules file.', '[--no-names]');
add('policies propose', 'Check a rules file and leave it in Studio until a person adds its rules.', '<file|-> [--check]');
add('policies create', 'Propose a new policy for confirmation in Studio.',
  '(--name NAME --policy-type TYPE --rules JSON [--active 0|1] [--agent-ids JSON] | --body JSON) [--no-wait]');
add('policies edit', 'Change at least one of name, rules, active or agent IDs in Studio.',
  '<id> ([--name NAME] [--rules JSON] [--active 0|1] [--agent-ids JSON] [--policy-type TYPE] | --body JSON) [--no-wait]');
add('policies delete', 'Propose deleting a policy in Studio.', '<id> [--no-wait]');
add('policies export-preapprovals', 'Manage exact export scopes.', '<command>');
add('policies export-preapprovals list', 'List export scopes and versions as owner or admin.');
add('policies export-preapprovals revoke', 'Revoke one active export scope.', '<id> [--version N]');
add('policies export-preapprovals add', 'Propose one exact export scope in Studio. No wildcards.',
  '(--destination URL --tool-name NAME --data-classification CLASS --agent-id ID --credential-id ID --key-fingerprint HEX --expires-at UTC [--destination-tenant-id ID] | --body JSON) [--no-wait]');
add('agents', 'Inspect workspace agents.', '<command>');
add('agents list', 'List workspace agents.');
add('agents show', 'Inspect an agent.', '<id>');
add('agents identities', 'Manage registered agent identities.', '<command>');
add('agents identities list', 'List identities as a personal workspace admin.');
add('agents identities revoke', 'Revoke one agent identity.', '<agentId>');
add('runtimes', 'Read runtime and posture information.', '<command>');
add('runtimes list', 'List runtime adapters.');
add('runtimes show', 'Inspect a runtime.', '<runtime>');
add('runtimes posture', 'Inspect or change Studio governance posture.', '<command>');
add('runtimes posture get', 'Read workspace or project agent posture.', '<runtime>');
add('runtimes posture set', 'Merge with the current posture. Studio can tighten directly and requires confirmation for other changes.', '<runtime> <observe|enforce|strict> [--on-guard-unavailable block|allow] [--no-wait]');
add('keys', 'Manage workspace API keys.', '<command>');
add('keys revoke', 'Revoke one API key.', '<id>');
add('keys create', 'Propose an API key. The secret is shown once in the confirming browser only.', '--role ROLE [--label TEXT] | --body JSON');
add('keys list', 'List key metadata without secrets.');
add('api', 'Read a Studio API path. Only GET and HEAD are available.', '<path> [--method GET|HEAD] [--query k=v]');
add('adapters', 'Inspect runtime coverage. Use osuite coverage check for live revocation coverage.', '[status|coverage|check]', ['coverage']);
add('adapters check', 'Check live revocation coverage in Studio and print JSON. Gaps return exit code 1.', '', ['coverage check']);
add('adapters status', 'List runtime coverage tiers.', '', ['coverage status']);
add('adapters coverage', 'Show workspace coverage links.', '', ['coverage coverage']);
add('adapter', 'Work with enterprise adapter mappings.', '<command>');
add('adapter init', 'Create an enterprise adapter mapping.', '[name] [--force]');
add('adapter test', 'Validate an adapter mapping.', '[file]');
add('adapter deploy', 'Validate a mapping and show registration instructions.', '[file]');
add('gate', 'Check an approval before making a change. Set OSUITE_BASE_URL and OSUITE_API_KEY.', '<command>');
add('gate check', 'Proceed only on exit 0. Exit 1 means denied and 2 means the check could not be completed.',
  '[--action-id ID] --target TARGET --action-type TYPE [--value VALUE] [--operation OP] [--allow-without-person] [--json]');
add('gate kubernetes', 'Serve Kubernetes admission checks over HTTPS.',
  '--listen HOST:PORT --cert FILE --key FILE --action-type TYPE [--user NAME] [--allow-without-person]');
add('inventory', 'List the systems that keys can reach.', '<command>');
add('inventory import', 'Upload key metadata with an Admin API key. Set OSUITE_BASE_URL and OSUITE_API_KEY.',
  '--file FILE --source NAME [--kind saas|idp|ci|device] [--at TIME] [--dry-run] [--json]');
add('changes', 'Compare exported changes with workspace approvals.', '<command>');
add('changes profiles', 'List built-in profiles or print one as JSON.', '[NAME]');
add('changes check', 'Compare local records with Studio approvals. Set OSUITE_BASE_URL and OSUITE_API_KEY.',
  '--profile PROFILE --file FILE --from DATE --to DATE [--report --source LABEL] [--json]');
add('refunds', 'Compare local refund records with Stripe.', '<command>');
add('refunds check', 'Compare a local CSV or JSONL file with Stripe without signing in to OSuite.',
  '(FILE | --studio) --from DATE [--to DATE] [--id-field NAME] [--columns MAP] [--limit N] [-o FILE] [--json]');
add('payments', 'Compare recorded payments with local bank statements.', '<command>');
add('payments check', 'Compare a local CSV or JSONL file with camt.053 statements offline.',
  '(FILE | --studio) --statement STATEMENT [--columns MAP] [--limit N] [-o FILE] [--json]');
add('records', 'Compare signed tool decisions with a target system export offline.', '<command>');
add('records check', 'Check Agent Governance Toolkit receipts against tool calls and a target system export offline.',
  'RECORDS --calls CALLS --effects EFFECTS --key KEY --tool NAME --match MAP [--time COLUMN] [--limit N] [-o FILE] [--json]');
add('receipts', 'Get receipts online or issue and verify offline.', '<command>', ['receipt']);
add('receipts get', 'Downloading counts against the workspace receipt quota. Verify basic receipts with --file and a trusted --digest.', '<actionId> [-o FILE]', ['receipt get']);
add('receipts emit', 'Issue a receipt from synthetic or signed claims.', '--out DIR (--synthetic refund | --input FILE --signing-keys FILE)', ['receipt emit']);
add('receipts sample', 'Write sample receipts and public trust data.', '--out DIR', ['receipt sample']);
add('receipts verify', 'Verify a receipt locally.', 'FILE [--format FORMAT] [--trust FILE] or --file FILE [--keys FILE]', ['receipt verify']);
add('receipts verify-approval', 'Verify an approval receipt offline, optionally against the exact tool input.', '--file FILE [--tool-name NAME --tool-input JSON_FILE]', ['receipt verify-approval']);
add('checkpoint', 'Witness or verify checkpoints offline.', '<command>');
add('checkpoint witness', 'Countersign a candidate checkpoint.', '--bundles FILE --candidate FILE --checkpoint-key FILE --scope FILE --witness-key FILE --out FILE');
add('checkpoint verify', 'Verify a checkpoint and witness.', '--bundles FILE --checkpoint FILE --keys FILE --witness-key FILE');
add('checkpoint verify-cohort', 'Verify a checkpoint cohort.', '--bundles FILE --checkpoint FILE --keys FILE');
add('checkpoint verify-workspace', 'Verify workspace window inventories offline.', '--expected FILE --keys FILE --heads JSONL --index JSONL --files JSONL');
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
  return choices.map(choice => [choice, distance(word.slice(0, 256), choice)]).sort((a, b) => a[1] - b[1])[0]?.[0];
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
  const lines = entry ? [entry.summary, '', `Usage  ${entry.usage}`] : [`OSuite CLI v${version}`, 'Run osuite in a terminal to connect Claude Code and Codex.'];
  const commands = children(entry?.path).filter(p => paths.get(p).path === p);
  const row = p => `  osuite ${p.padEnd(20)} ${paths.get(p).summary}`;
  if (!entry) {
    for (const [title, names] of Object.entries(sections)) lines.push('', title, ...names.split(' ').map(row));
  } else {
    if (commands.length) lines.push('', 'Commands', ...commands.map(row));
    if (entry.auth !== 'none') {
      lines.push('', 'Identity  ' + entry.auth + (entry.offlineFlag ? ' (none with --' + entry.offlineFlag + ')' : ''));
    }
    if (entry.handler === 'scan') lines.push('',
      'Read local settings for this computer and known projects. Supply DIR to check only that folder.',
      'Project rules count as if you already trust the folder. Choices made inside a session or on its command line are not in these files.',
      'Exit codes are 0 for no findings, 1 for findings or unread settings, and 2 for invalid arguments.');
    if (entry.handler === 'records') lines.push('',
      'Supply the JSON array from the Agent Governance Toolkit mcp-receipt-governed ReceiptStore.export() in issue order.',
      'Obtain issuer keys independently. No account or network connection is needed.',
      'The command exits with 0 for a match, 1 for differences and 2 for invalid input.');
    if (entry.handler === 'payments') lines.push('',
      'Include payment_id, amount, currency and account. You can also include reference and date (YYYY-MM-DD).',
      'Use --statement once per camt.053 XML file. Without --studio, no credentials or network connection are needed.',
      'The command exits with 0 for a match, 1 for differences and 2 for invalid input.');
    if (entry.handler === 'refunds') lines.push('',
      'In the Stripe Dashboard, create a restricted key with read access only to Charges (charge_read).',
      'Set STRIPE_REFUND_READ_KEY to that rk_test_ or rk_live_ key.',
      'Include refund_id, amount and currency. You can also include payment, limit and stripe_refund_id.',
      'The command exits with 0 for a match and 1 for differences.');
    if (entry.path === 'changes check') lines.push('',
      'Run osuite changes profiles to list the built-in profiles and the export each one reads.',
      'The command exits with 0 for a complete match, 1 for differences and 2 for unread records or an error.');
    if (entry.person) lines.push('', 'Needs a person  With --json or --no-wait it prints a Studio link for them and exits 5. Run the resume command afterwards.');
    if (entry.fields) lines.push('', 'JSON fields  ' + entry.fields.join(', '));
  }
  if (entry?.aliases.length) lines.push('', `Aliases  ${entry.aliases.join(', ')}`);
  lines.push('', 'Options', ...(entry?.flags || globals).map(flag => {
    const label = (flag.short ? `-${flag.short}, ` : '') + '--' + flag.name
      + (flag.type === 'fields' ? ' [fields]' : flag.type === 'boolean' ? '' : ' VALUE');
    return `  ${label.padEnd(32)} ${flag.description}`;
  }));
  if (entry) lines.push('', 'Examples', ...entry.examples.map(line => `  ${line}`));
  else lines.push('', 'A person in Studio must finish setup, login, connect, try, auth login, approvals approve and changes to policies, keys or runtimes.',
    'These commands print a link for them and exit 5 with --json.', '', 'Topics  osuite help identities | agents | exit-codes | json | environment');
  if (!entry) lines.push('', 'Run "osuite help <command>" for usage.');
  return lines.join('\n');
}
