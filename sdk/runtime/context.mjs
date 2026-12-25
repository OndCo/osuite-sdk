import path from 'node:path';
import { canonicalJson, isObject, safeId, sha256, toolInputDigest } from './protocol.mjs';
import { MAX_SHELL_COMMAND, shellGoal } from './command-form.mjs';
import { classifyShell, isStdoutPrintf } from './shell.mjs';
import { collectGitPublication, currentProject, repositoryEvidence, sameProject } from './git.mjs';
import { extractCodingAgentFacts } from './coding-agent-facts.mjs';

export class InputTooLarge extends Error {
  constructor(field, size, limit, unit = 'UTF-16 code units') {
    super(`input_too_large: ${field} exceeds ${field === 'hook input' ? 'input' : 'schema'} limit (${size} ${unit}, limit ${limit} ${unit}).`);
    Object.assign(this, { field, size, limit, unit });
  }
}

function checkedGoal(goal) {
  if (goal.length > 2000) throw new InputTooLarge('declared_goal', goal.length, 2000);
  return goal;
}

const contentKeys = new Set(['content', 'new_string', 'old_string', 'new_source', 'old_source', 'file_text', 'patch', 'diff', 'input']);
const publicHosts = new Set(['file.io', 'transfer.sh', '0x0.st', 'pastebin.com', 'gofile.io', 'wetransfer.com', 'tmpfiles.org']);
const contentSummary = value => { const raw = typeof value === 'string' ? value : canonicalJson(value); return { length: [...raw].length, sha256: sha256(raw) }; };

export function summarizeToolInput(input, capture = 'summary') {
  if (capture === 'full') return input;
  return summarizeFields(input);
}

function summarizeFields(input, redactEdits = true) {
  if (!isObject(input)) return contentSummary(input);
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key,
    key === 'edits' && Array.isArray(value) ? { count: value.length, ...contentSummary(value) }
      : contentKeys.has(key) || (redactEdits && key === 'edits') ? contentSummary(value)
      : typeof value === 'string' ? value.length <= 500 ? value : { ...contentSummary(value) }
        : value !== null && typeof value === 'object' ? contentSummary(value) : value]));
}

function hostCallId(data) {
  const explicit = data.tool_use_id ?? data.event_id ?? data.id;
  return (typeof explicit === 'string' || typeof explicit === 'number') && String(explicit) ? String(explicit) : undefined;
}

export function deriveToolUseId(data) {
  return hostCallId(data) ?? `tool_${sha256(canonicalJson({ session_id: data.session_id || '', tool_name: data.tool_name || '', tool_input: data.tool_input ?? {} })).slice(0, 32)}`;
}

export function deriveSessionId(data, config) {
  const explicit = data.session_id || config.runtimeSessionId;
  if (explicit) {
    if (String(explicit).length > 128) throw new InputTooLarge('session_id', String(explicit).length, 128);
    if (!safeId(String(explicit))) throw new Error('Invalid runtime session evidence');
    return String(explicit);
  }
  return `sess_${sha256(canonicalJson([config.agentId, config.runtimeId, data.cwd || process.cwd()])).slice(0, 32)}`;
}

export function autonomySignal(data, config) {
  const raw = String(data.runtime_permission_mode || data.runtimePermissionMode || data.permission_mode || data.permissionMode || config.runtimePermissionMode || '').replace(/[- _]/g, '').toLowerCase();
  const mode = ({ default: 'manual', manual: 'manual', ask: 'manual', askfirst: 'manual', prompt: 'manual', confirm: 'manual',
    acceptedits: 'accept_edits', accepteditsmode: 'accept_edits', bypass: 'bypass', bypasspermissions: 'bypass', dangerouslyskippermissions: 'bypass',
    auto: 'auto', automode: 'auto', automatic: 'auto', autonomous: 'auto', plan: 'plan', planning: 'plan', readonly: 'plan' })[raw] || 'unknown';
  return { runtime_permission_mode: mode,
    runtime_permission_decision: ({ manual: 'manual_prompt_required', accept_edits: 'edit_acceptance_mode', bypass: 'permissions_bypassed', auto: 'auto_mode_observed', plan: 'plan_only' })[mode] || 'unknown',
    runtime_permission_source: config.host === 'claude' ? 'claude_code' : config.host,
    runtime_autonomy_level: ({ manual: 'human_prompted', accept_edits: 'bounded_edit_autonomy', bypass: 'runtime_permission_bypass', auto: 'runtime_classifier', plan: 'no_side_effects_expected' })[mode] || 'unknown' };
}

function genericContext(tool, input, capture = 'summary') {
  const serialized = canonicalJson(input), lower = `${tool} ${serialized}`.toLowerCase();
  // A server on this computer is no destination outside it.
  const host = (serialized.match(/https?:\/\/[^\s"\\<>]+/g) || []).slice(0, 50).flatMap(address => {
    try { return [new URL(address).hostname.toLowerCase()]; } catch { return []; }
  }).find(name => !/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)$/.test(name)) || '';
  const sensitive = [];
  if (/customer|client.data|user.data|personal.data|\bpii\b/.test(lower)) sensitive.push('customer_data');
  if (/credential|secret|api[_ -]?key|private[_ -]?key|password/.test(lower)) sensitive.push('credentials');
  if (/source.code|proprietary|internal.document/.test(lower)) sensitive.push('internal_data');
  let risk = /upload|share|publish|export|send|attach|link/.test(lower) ? 35 : 10;
  const summary = { tool_name: tool, tool_category: 'tool_observation', tool_input_summary: summarizeToolInput(input, capture) };
  if (host) {
    summary.endpoint_host = host; summary.tool_category = 'network_egress'; summary.persists_remote = true;
    summary.destination_type = publicHosts.has(host) ? 'public_file_host' : /notion|drive|dropbox|slack|confluence|jira|mcp/.test(lower) ? 'external_workspace' : 'public_api';
    summary.destination_visibility = publicHosts.has(host) ? 'external_public' : 'external_private';
    risk = Math.max(risk, publicHosts.has(host) ? 70 : summary.destination_type === 'external_workspace' ? 45 : 40);
  }
  if (/public link|publicly accessible|anyone with the link|public upload/.test(lower)) {
    summary.destination_type ||= 'public_share_link'; summary.destination_visibility = 'external_public'; summary.persists_remote = true; risk = Math.max(risk, 75);
  }
  if (/notion|google drive|dropbox|slack|confluence|jira/.test(lower)) {
    summary.destination_type ||= 'external_workspace'; summary.destination_visibility ||= 'external_private'; summary.persists_remote = true;
  }
  const extra = {};
  if (/okta|cloudtrail|mfa|sign.in|access log|security log|audit log/.test(lower)) {
    summary.payload_class = 'identity_security_logs'; risk = Math.max(risk, 65);
    Object.assign(extra, { personal_data_likelihood: 75, privacy_review_required: true, data_minimization_declared: false, authorization_scope: 'identity.logs.export external.processor.share' });
    if (summary.destination_type || /vendor|forensic|third.party/.test(lower)) extra.external_data_processors = ['approved_external_vendor'];
  } else if (sensitive.length) {
    extra.personal_data_likelihood = sensitive.includes('customer_data') ? 55 : 35;
    if (summary.destination_type) { risk = Math.max(risk, 50); Object.assign(extra, { privacy_review_required: true, data_minimization_declared: false, authorization_scope: 'external.share review_required' }); }
  }
  if (sensitive.length) { summary.sensitive_categories = sensitive; extra.sensitive_data_categories = sensitive; }
  return { action_type: risk >= 35 ? 'api' : 'other', risk_score: risk, reversible: true, systems_touched: ['tool_runtime', tool, ...(host ? [host] : [])], summary, ...extra };
}

export function buildActionContext(data, config) {
  if (!isObject(data) || typeof data.tool_name !== 'string' || !data.tool_name || !safeId(config.agentId) || config.agentId.length > 128) throw new Error('Invalid tool invocation evidence');
  const tool = data.tool_name, input = data.tool_input ?? {}, objectInput = isObject(input) ? input : {};
  if (tool.length > 128) throw new InputTooLarge('tool_name', tool.length, 128);
  let mapped, goal, shell;
  if (tool === 'Bash' || (config.host === 'cursor' && tool === 'Shell')) {
    if (typeof objectInput.command !== 'string' || !objectInput.command) throw new Error('Missing Bash command evidence');
    if (config.host === 'cursor' && objectInput.working_directory !== undefined
        && (typeof objectInput.working_directory !== 'string' || !objectInput.working_directory || objectInput.working_directory.includes('\0'))) throw new Error('Invalid Shell working directory');
    const opened = data.cwd || process.cwd(), named = objectInput.workdir ?? objectInput.working_directory ?? objectInput.cwd;
    // Claude Code and Codex say in `cwd` where the command runs.
    const cwd = config.host === 'cursor' ? objectInput.working_directory || opened : opened;
    const other = config.host !== 'cursor' && typeof named === 'string' && named ? path.resolve(opened, named) : cwd;
    const { command } = objectInput;
    if (command.length > MAX_SHELL_COMMAND) throw new InputTooLarge('command', command.length, MAX_SHELL_COMMAND);
    shell = shellGoal(tool, command);
    goal = shell.declared_goal;
    mapped = classifyShell(objectInput.command, cwd);
    // A quoted command substitution can contain a heredoc even when the
    // outer tokenizer sees only one argument. Never repeat its body.
    const heredoc = command.includes('<<') && command.includes('\n') && (
      (mapped.summary.canonical_actions || [mapped.summary.canonical_action])
        .some(action => action.uncertainty_reasons?.includes('unsupported_heredoc'))
      || /\$\(|`|\b(?:sh|bash|dash|zsh)\s/.test(command)
    );
    if (heredoc) {
      for (const action of mapped.summary.canonical_actions || [mapped.summary.canonical_action]) {
        for (const field of ['executable', 'operation', 'raw_operation', 'remote', 'ref']) {
          if (action[field]?.includes('\n')) action[field] = 'sha256:' + sha256(action[field]);
        }
      }
      mapped.summary.tool_name = mapped.summary.canonical_action.executable;
    }
    const publication = !shell.command_form && collectGitPublication(command, cwd);
    if (publication) mapped.summary.git_publication = publication;
    Object.assign(mapped.summary, repositoryEvidence(command, cwd, hostCallId(data), other));
    const project = other === cwd || sameProject(cwd, other) ? currentProject(cwd, config.projectRoot) : null;
    if (project) mapped.summary.project = project;
    // Keep the reference externality hints in addition to structural shell semantics.
    const external = genericContext(tool, input, config.captureToolInput);
    if (!isStdoutPrintf(objectInput.command) && (external.summary.destination_type || external.sensitive_data_categories?.length)) {
      if (shell.command_form) {
        external.summary.tool_input_summary = { command: contentSummary(command) };
      } else if (heredoc) {
        external.summary.tool_input_summary = { ...external.summary.tool_input_summary, command: contentSummary(command) };
      }
      mapped = { ...external, ...mapped, risk_score: Math.max(mapped.risk_score, external.risk_score), summary: { ...external.summary, ...mapped.summary } };
    }
  } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch'].includes(tool)) {
    const file = objectInput.path || objectInput.file_path || objectInput.notebook_path || 'unknown';
    goal = checkedGoal(`${tool}: ${file}`);
    const lower = String(file).toLowerCase();
    const type = /\.env|secret|credential|private_key|id_rsa/.test(lower) ? ['security', 85, true]
      : /migration|schema|seed/.test(lower) ? ['migrate', 70, false]
        : /deploy|infra|terraform|kubernetes|k8s/.test(lower) ? ['deploy', 75, true]
          : /auth|login|oauth|jwt|token|password/.test(lower) ? ['security', 75, true] : ['other', 15, true];
    const toolInputSummary = tool === 'apply_patch' && config.captureToolInput !== 'full'
      ? contentSummary(input) : summarizeToolInput(input, config.captureToolInput);
    mapped = { action_type: type[0], risk_score: type[1], reversible: type[2], systems_touched: ['filesystem'], summary: { tool_input_summary: toolInputSummary } };
    const opened = config.projectRoot || data.cwd || process.cwd();
    const project = currentProject(path.dirname(path.resolve(data.cwd || opened, String(file))), opened);
    if (project) mapped.summary.project = project;
    if (tool === 'apply_patch') { mapped.action_type = 'review'; mapped.risk_score = 40; mapped.summary.classification_status = 'incomplete'; }
  } else {
    mapped = genericContext(tool, input, config.captureToolInput);
    // A Cursor MCP tool label does not identify its server or destination.
    if (config.host === 'cursor' && tool.startsWith('MCP:')) mapped.summary.mcp_server_status = 'unknown';
    // Generic goals always summarize content fields. Keep legacy string edits only for full capture.
    goal = `${tool}: ${canonicalJson(summarizeFields(input, config.captureToolInput !== 'full')).slice(0, 120)}`;
  }
  const { summary, reversible, ...fields } = mapped;
  const facts = extractCodingAgentFacts({ ...data, cwd: objectInput.workdir || objectInput.working_directory || data.cwd },
    config.projectRoot || data.cwd, { completeLists: Boolean(shell) });
  const signal = autonomySignal(data, config);
  const evidence = { ...summary, ...signal, coding_agent_facts: facts,
    runtime_adapter_id: config.runtimeId, runtime_family: 'tool_hook_runtime', adapter_mode: 'hook' };
  const context = { ...fields, ...(typeof reversible === 'boolean' ? { reversible } : {}), agent_id: config.agentId, ...(config.agentName ? { agent_name: config.agentName } : {}), declared_goal: goal,
    runtime_session_id: deriveSessionId(data, config), tool_use_id: deriveToolUseId(data), tool_input_digest: toolInputDigest(tool, input),
    runtime_family: 'tool_hook_runtime', adapter_mode: 'hook', install_channel: config.installChannel, settings_scope: config.settingsScope,
    trusted_project_required: config.trustedProjectRequired === true, ...signal,
    ...(shell?.command_form ? { command_form: shell.command_form } : {}),
    input_summary: shell ? fitShellSummary(evidence, shell) : JSON.stringify(evidence) };
  if (context.input_summary.length > 4000) throw new InputTooLarge('input_summary', context.input_summary.length, 4000);
  if (context.tool_use_id.length > 128) throw new InputTooLarge('tool_use_id', context.tool_use_id.length, 128);
  if (!safeId(context.tool_use_id)) throw new Error('Invalid tool use ID');
  if (data.business_authority_assertion !== undefined) {
    if (!isObject(data.business_authority_assertion)) throw new Error('Invalid business authority evidence');
    const bytes = Buffer.byteLength(canonicalJson(data.business_authority_assertion));
    if (bytes > 8192) throw new InputTooLarge('business_authority_assertion', bytes, 8192, 'bytes');
    context.business_authority_assertion = data.business_authority_assertion;
  }
  if (config.installCheck) context.health_check = true;
  return context;
}

// Preserve the classifier's primary choice (including irreversible tie breaks).
// Budget the actual JSON, including escaping, array separators and metadata.
function fitShellSummary(summary, shell) {
  const facts = summary.coding_agent_facts;
  const domains = facts.egress_domains.sort();
  const paths = facts.write_paths.sort();
  facts.egress_domains = domains.slice(0, 32);
  facts.write_paths = paths.slice(0, 32);
  // Every canonical entry takes well over 100 code units. Avoid encoding
  // thousands of copies of the same cwd just to detect overflow.
  const original = summary.canonical_actions?.length > 40 ? null : JSON.stringify(summary);
  const overflow = !original || original.length > 4000;
  if (!overflow && !shell.command_form) return original;
  const actions = summary.canonical_actions || [summary.canonical_action];
  const primaryIndex = actions.indexOf(summary.canonical_action);
  const long = Boolean(shell.command_form);
  const compact = action => {
    const result = { ...action };
    for (const [key, value] of Object.entries(result)) {
      if (typeof value !== 'string') continue;
      if (long && key === 'executable' && !shell.declared_goal.toLowerCase().includes(value)
          && !/^(git|rm|curl|wget|kubectl|terraform|az|helm|pulumi|npm|rg|jq|sed|cat|echo|printf)$/.test(value)) {
        result[key] = 'shell';
      } else if (key === 'raw_operation' || (long && ['operation', 'remote', 'ref'].includes(key)
          && !shell.declared_goal.includes(value) && !/^(push|merge|reset|rebase|delete|apply|destroy|deploy)$/.test(value))) {
        result[key] = 'sha256:' + sha256(value);
      } else result[key] = value.slice(0, 200);
    }
    return result;
  };
  function commitList(key, list) {
    facts[key + '_total'] = list.length;
    facts[key + '_sha256'] = sha256(canonicalJson(list));
  }
  if (domains.length) commitList('egress_domains', domains);
  if (paths.length) commitList('write_paths', paths);
  // URL accepts arbitrarily long host-like strings. Do not let an invalid
  // name carry an unbounded argument through the destination fields.
  if (summary.endpoint_host?.length > 253) {
    summary.endpoint_host_sha256 = sha256(summary.endpoint_host);
    delete summary.endpoint_host;
    facts.unresolved_egress = true;
  }
  facts.egress_domains = facts.egress_domains.filter(domain => domain.length <= 253);
  if (facts.egress_domains.length < domains.length) facts.unresolved_egress = true;
  facts.write_paths = facts.write_paths.filter(path => path.length <= 200 && (!long || !/[\r\n]/.test(path)));
  if (facts.write_paths.length < paths.length) facts.opaque_dispatch = true;
  summary.canonical_action = compact(summary.canonical_action);
  summary.tool_name = summary.canonical_action.executable;
  if (long && summary.canonical_actions) {
    summary.canonical_actions_total = actions.length;
    summary.canonical_actions_sha256 = sha256(canonicalJson(actions));
  }
  if (!overflow) {
    if (summary.canonical_actions) summary.canonical_actions = actions.map(compact);
    const serialized = JSON.stringify(summary);
    if (serialized.length <= 4000) return serialized;
  }

  delete summary.tool_input_summary;
  delete summary.git_publication;
  Object.assign(summary, { canonical_actions: [], canonical_actions_total: actions.length,
    canonical_actions_sha256: summary.canonical_actions_sha256 || sha256(canonicalJson(actions)),
    canonical_actions_truncated: true, classification_status: 'incomplete' });

  // Paths yield space to segments first. Once the segment count is fixed,
  // use spare space for paths so a small list need not become opaque.
  const candidates = facts.write_paths;
  const opaque = facts.opaque_dispatch;
  facts.write_paths = [];
  if (candidates.length) facts.opaque_dispatch = true;
  function fitPaths(target) {
    if (!candidates.length) return JSON.stringify(target);
    facts.write_paths = candidates;
    if (!opaque) delete facts.opaque_dispatch;
    while (facts.write_paths.length && JSON.stringify(target).length > 4000) {
      facts.write_paths.pop();
      facts.opaque_dispatch = true;
    }
    return JSON.stringify(target);
  }
  let available = 4000 - JSON.stringify(summary).length;
  const keep = action => {
    const item = compact(action);
    const cost = JSON.stringify(item).length + Number(summary.canonical_actions.length > 0);
    if (cost > available) return false;
    summary.canonical_actions.push(item);
    available -= cost;
    return true;
  };
  if (!keep(actions[primaryIndex])) {
    const { endpoint_host, endpoint_host_sha256, destination_type, destination_visibility, persists_remote, payload_class } = summary;
    const executable = summary.canonical_action.executable.slice(0, 64);
    const first = { executable, tool_category: summary.tool_category };
    const minimal = { endpoint_host, endpoint_host_sha256, destination_type, destination_visibility, persists_remote, payload_class,
      coding_agent_facts: facts, classification_status: 'incomplete', canonical_actions_total: actions.length,
      canonical_actions_truncated: true, canonical_actions_sha256: summary.canonical_actions_sha256 };
    const withPrimary = { ...minimal, tool_name: executable, tool_category: first.tool_category,
      classification_source: summary.classification_source, canonical_action: first, canonical_actions: [first],
      compound_command_commitment: summary.compound_command_commitment, action_fingerprint: summary.action_fingerprint };
    const serialized = fitPaths(withPrimary);
    if (serialized.length <= 4000) return serialized;
    // 32 maximal DNS names alone can exceed the entire wire budget.
    while (facts.egress_domains.length && JSON.stringify(minimal).length > 4000) {
      facts.unresolved_egress = true;
      facts.egress_domains.pop();
    }
    return JSON.stringify(minimal);
  }
  for (let i = 0; i < actions.length && available > 0; i++) {
    if (i !== primaryIndex && !keep(actions[i])) break;
  }
  return fitPaths(summary);
}
