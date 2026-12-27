import { readPackageRoot, readPackageScripts } from './common.mjs';
import { isObject, sha256 } from './protocol.mjs';

export const MAX_SHELL_COMMAND = 64000;

function splitsPair(text, at) {
  return /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]);
}

// Both endpoints recompute this representation from the fixed command field.
export function shellGoal(tool, command) {
  const prefix = tool + ': ';
  if (prefix.length + command.length <= 2000) return { declared_goal: prefix + command };
  const head = splitsPair(command, 1200) ? 1199 : 1200;
  const tail = command.length - (splitsPair(command, command.length - 500) ? 499 : 500);
  const digest = sha256(command);
  return {
    declared_goal: prefix + command.slice(0, head) + ' … [' + (tail - head) + ' characters omitted; sha256 ' + digest + '] … ' + command.slice(tail),
    command_form: { kind: 'shell_long_v1', command_length: command.length, command_sha256: digest },
  };
}

// Return only recomputed metadata. Never copy extra wire properties into evidence.
export function readCommandForm(body) {
  if (!body || !Object.hasOwn(body, 'command_form')) return null;
  const invalid = detail => ({ error: 'Validation failed', code: 'COMMAND_FORM_INVALID', details: [detail] });
  const { command_form: form, tool_name: tool } = body;
  if (form?.kind !== 'shell_long_v1') return invalid('command_form.kind must be shell_long_v1');
  if (tool !== 'Bash' && tool !== 'Shell') return invalid('tool_name must be Bash or Shell');
  const command = body.tool_input?.command;
  if (typeof command !== 'string') return invalid('tool_input.command must be a string');
  if (form.command_length !== command.length) return invalid('command_form.command_length must match tool_input.command length');
  if (command.length > MAX_SHELL_COMMAND) return invalid('command_form.command_length exceeds 64000');
  const expected = shellGoal(tool, command);
  if (!expected.command_form) return invalid('command_form requires a goal longer than 2000');
  if (expected.command_form.command_sha256 !== form.command_sha256) return invalid('command_form.command_sha256 mismatch');
  if (expected.declared_goal !== body.declared_goal) return invalid('declared_goal does not match command_form display');
  return { goal: tool + ': ' + command, form: expected.command_form };
}

// A client summary is a source of additional restrictions, never a second
// command, a rollback guarantee or evidence authorizing a Git exception.
export function shellJudgmentSummary(input) {
  if (!input) return null;
  let summary;
  try { summary = JSON.parse(input); } catch { return null; }
  if (!isObject(summary)) return null;
  const result = {};
  for (const field of ['tool_name', 'tool_category', 'runtime_family', 'adapter_mode', 'runtime_adapter_id',
    'runtime_permission_mode', 'runtime_permission_decision', 'runtime_permission_source', 'runtime_autonomy_level',
    'classification_source', 'classification_status', 'action_fingerprint', 'compound_command_commitment',
    'canonical_actions_total', 'canonical_actions_truncated', 'canonical_actions_sha256',
    'destination_type', 'destination_visibility', 'persists_remote', 'payload_class']) {
    const value = summary[field];
    if (typeof value === 'boolean' || Number.isSafeInteger(value)
        || (typeof value === 'string' && /^[a-z0-9_.-]{1,200}$/i.test(value))) result[field] = value;
  }
  if (typeof summary.endpoint_host === 'string' && /^[a-z0-9_.:[\]-]{1,253}$/i.test(summary.endpoint_host)) {
    result.endpoint_host = summary.endpoint_host;
  }
  // Which branch a push updates, and the state of the repository it was asked for.
  if (typeof summary.git_push_branch === 'string' && /^\S{1,200}$/.test(summary.git_push_branch)) result.git_push_branch = summary.git_push_branch;
  if (typeof summary.git_state === 'string' && /^(?:[a-f0-9]{64}|unknown:\S{1,200})$/.test(summary.git_state)) result.git_state = summary.git_state;
  if (summary.git_push_renames === true) result.git_push_renames = true;
  const scripts = readPackageScripts(summary.package_scripts);
  if (scripts) result.package_scripts = scripts;
  if (Array.isArray(scripts)) result.package_root = readPackageRoot(summary.package_root);
  const reported = summary.coding_agent_facts;
  if (isObject(reported)) {
    const facts = { schema_version: 'osuite.coding_agent_facts.v1' };
    for (const flag of ['credential_read', 'managed_write', 'destructive', 'public_relay', 'opaque_dispatch', 'unresolved_egress']) {
      if (typeof reported[flag] === 'boolean') facts[flag] = reported[flag];
    }
    for (const [key, limit, flag] of [['egress_domains', 253, 'unresolved_egress'], ['write_paths', 200, 'opaque_dispatch']]) {
      const list = reported[key];
      facts[key] = Array.isArray(list) ? list.slice(0, 32).filter(value =>
        typeof value === 'string' && value.length <= limit && !/[\r\n]/.test(value)) : [];
      if (!Array.isArray(list) || facts[key].length !== list.length) facts[flag] = true;
      const total = reported[key + '_total'], digest = reported[key + '_sha256'];
      if (Number.isSafeInteger(total) && total >= facts[key].length && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) {
        facts[key + '_total'] = total;
        facts[key + '_sha256'] = digest;
        if (total > facts[key].length) facts[flag] = true;
      }
    }
    result.coding_agent_facts = facts;
  }
  return JSON.stringify(result);
}
