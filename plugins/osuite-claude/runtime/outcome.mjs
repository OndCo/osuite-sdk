import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { canonicalJson, exactNumbers, isObject, safeId, sha256, toolInputDigest } from './protocol.mjs';
import { deriveToolUseId } from './context.mjs';

const pending = reason => ({ recorded: false, reason });
const SESSION_TAIL_BYTES = 8 * 1024 * 1024;
const SESSION_SOURCE = 'codex_session_record';

export function resultFields(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 20
      || !paths.every(path => typeof path === 'string' && path.length <= 330
        && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,4}$/.test(path))) return;
  const fields = paths.filter(path => !path.split('.').some(key => ['__proto__', 'constructor', 'prototype'].includes(key)));
  return fields.length ? fields : undefined;
}

const scalar = value => value === null || typeof value === 'boolean' || (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)
  || (typeof value === 'string' && value.length <= 500);

function resultRow(response) {
  // A host can supply a row array directly instead of MCP content blocks.
  if (Array.isArray(response) && !response.some(block =>
    ['text', 'image', 'audio', 'resource', 'resource_link'].includes(block?.type))) return response;
  if (isObject(response)) {
    if (Object.hasOwn(response, 'structuredContent') && isObject(response.structuredContent)) return response.structuredContent;
    if (!Object.hasOwn(response, 'content')) return response;
    response = response.content;
    if (!Array.isArray(response)) return;
  }
  if (Array.isArray(response)) {
    const texts = response.filter(block => block?.type === 'text');
    if (texts.length !== 1) return;
    response = texts[0].text;
  }
  // Codex cuts a long output in the middle, which can join two fields.
  if (typeof response === 'string' && Buffer.byteLength(response) <= 256 * 1024 && !/…\d+ (?:tokens|chars) truncated…/.test(response)) {
    return JSON.parse(exactNumbers(response));
  }
}

export function resultValues(response, paths) {
  const fields = resultFields(paths);
  if (!fields) return;
  try {
    let row = resultRow(response);
    if (Array.isArray(row)) row = row.length === 1 ? row[0] : undefined;
    if (!isObject(row)) return;
    const values = {};
    for (const path of fields) {
      let value = row;
      for (const key of path.split('.')) value = isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
      if (scalar(value)) values[path] = value;
    }
    if (Object.keys(values).length) return values;
  } catch { /* Opaque or incomplete output contributes no fields. */ }
}

function sessionTail(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  try {
    if (!lstatSync(path).isFile()) return null;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const tail = Buffer.alloc(Math.min(stat.size, SESSION_TAIL_BYTES));
      const start = stat.size - tail.length;
      if (readSync(fd, tail, 0, tail.length, start) !== tail.length) return null;
      if (!start) return tail;
      // A suffix of a truncated first line must never count as a standalone event.
      const newline = tail.indexOf('\n');
      return newline < 0 ? null : tail.subarray(newline + 1);
    } finally { closeSync(fd); }
  } catch { return null; }
}

function sessionExitCode(path, toolId) {
  if (!safeId(toolId)) return null;
  const tail = sessionTail(path);
  if (!tail) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let code = null;
  for (let offset = 0; offset < tail.length;) {
    const newline = tail.indexOf('\n', offset);
    const line = tail.subarray(offset, newline < 0 ? tail.length : newline);
    offset += line.length + 1;
    if (!line.length) continue;
    let row;
    try { row = JSON.parse(decoder.decode(line)); } catch { continue; }
    const item = row?.payload?.item;
    if (row?.type !== 'event_msg' || row.payload?.type !== 'item_completed'
        || item?.type !== 'CommandExecution' || item.id !== toolId) continue;
    if (code !== null || !Number.isSafeInteger(item.exit_code)
        || item.status !== (item.exit_code === 0 ? 'completed' : 'failed')) return null;
    code = item.exit_code;
  }
  return code;
}

export function terminalOutcome(config, data, now = Date.now()) {
  const response = data.tool_response;
  const claudePost = config.host === 'claude' && data.hook_event_name === 'PostToolUse';
  let status;
  let summary;
  if (config.host === 'claude' && data.hook_event_name === 'PostToolUseFailure' && typeof data.error === 'string') {
    status = 'failed';
    summary = 'Runtime emitted PostToolUseFailure; details omitted.';
  } else if (isObject(response)) {
    const structured = isObject(response.structuredContent) ? response.structuredContent : response;
    const error = [response, structured].some(value => value.error || value.isError === true || value.is_error === true || value.interrupted === true);
    const exitCode = Object.hasOwn(response, 'exit_code') ? response.exit_code : structured.exit_code;
    if (response.interrupted === true || structured.interrupted === true) {
      status = 'cancelled';
      summary = 'Runtime reported that the tool was interrupted.';
    } else if (config.host === 'codex' && structured.error_kind === 'sandbox_launch_failed') {
      status = 'failed';
      summary = 'Codex reported a sandbox launch failure.';
    } else if (error) {
      status = 'failed';
      summary = 'Runtime reported a tool error; details omitted.';
    } else if (Number.isSafeInteger(exitCode)) {
      status = exitCode === 0 ? 'completed' : 'failed';
      summary = `Runtime reported exit_code=${exitCode}; output omitted.`;
    }
  } else if (claudePost && Array.isArray(response)
      && response.some(block => block?.isError === true || block?.is_error === true)) {
    status = 'failed';
    summary = 'Runtime reported a tool error; details omitted.';
  }
  // Claude separates failure events. Content blocks and strings are opaque output.
  if (!status && claudePost && data.tool_input?.run_in_background !== true
      && (Array.isArray(response) || typeof response === 'string'
        || (isObject(response) && !response.backgroundTaskId && !response.background_task_id && !response.session_id))) {
    status = 'completed';
    summary = 'Claude Code emitted a successful PostToolUse event; output omitted.';
  }
  // Codex runs this hook only after a call that worked, and wraps what an MCP tool
  // answers in an object of its own. Nothing in it says more than that.
  if (!status && config.host === 'codex' && data.hook_event_name === 'PostToolUse'
      && /^mcp__/.test(data.tool_name) && isObject(response) && Array.isArray(response.content)) {
    status = 'completed';
    summary = 'Codex reported the result of an MCP tool; output omitted.';
  }
  // Codex may return stdout verbatim. Even JSON-looking strings are not metadata.
  return status ? { status, output_summary: summary, timestamp_end: new Date(now).toISOString() } : null;
}

function validReport(report, provenance) {
  const outcome = report?.outcome;
  return isObject(outcome) && (provenance.schema === 'osuite.diagnostic_terminal_report.v1' ? outcome.status === 'cancelled' : ['completed', 'failed', 'cancelled'].includes(outcome.status))
    && Object.keys(outcome).every(key => ['status', 'timestamp_end', 'output_summary'].includes(key))
    && typeof outcome.output_summary === 'string' && Number.isFinite(Date.parse(outcome.timestamp_end))
    && typeof report.action_reported === 'boolean'
    && canonicalJson(report.provenance) === canonicalJson(provenance);
}

export async function recordOutcome(config, data, { api, store, now = Date.now, nativeOutcome = null } = {}) {
  if (!isObject(data)) return pending('invalid_hook_input');
  const toolId = deriveToolUseId(data);
  if (!safeId(toolId)) return pending('invalid_tool_id');
  const key = `action:${toolId}`;
  let state;
  try { state = store.read(key); } catch { return pending('unreadable_action_state'); }
  if (state === null) return { recorded: false, reason: null };
  if (!isObject(state) || state.schema !== 'osuite.node_action.v1' || !safeId(state.action_id)
      || (state.runtime_session_id && !safeId(state.runtime_session_id))) return pending('invalid_action_state');
  if (state.tool_use_id !== toolId || (data.session_id && data.session_id !== state.runtime_session_id)
      || (data.tool_name && data.tool_name !== state.tool_name)
      || (data.tool_input !== undefined && toolInputDigest(data.tool_name || state.tool_name, data.tool_input) !== state.tool_input_digest)) {
    return pending('state_binding_mismatch');
  }
  if (config.host === 'cursor' && data.tool_output_redacted === true) {
    // Keep the bound receipt. Redaction cannot create or resend a terminal report.
    if (state.outcome_report === undefined) {
      try { store.write(key, { ...state, outcome_unavailable: 'host_result_redacted' }); }
      catch { return pending('state_persistence_failed'); }
    }
    return pending('host_result_redacted');
  }
  if (state.require_signature && !config.privateKeyBase64) return pending('signing_unavailable');
  const provenance = { schema: state.install_check ? 'osuite.diagnostic_terminal_report.v1' : 'osuite.structured_terminal_report.v1', action_id: state.action_id, tool_use_id: toolId };
  const codexShell = config.host === 'codex' && state.tool_name === 'Bash' && !state.install_check;
  let report = state.outcome_report;
  if (codexShell && report?.provenance?.source === SESSION_SOURCE) provenance.source = SESSION_SOURCE;
  if (report !== undefined && !validReport(report, provenance)) return pending('untrusted_outcome_state');
  if (report === undefined) {
    const endedAt = now();
    let outcome = state.install_check ? { status: 'cancelled', timestamp_end: new Date(endedAt).toISOString(),
      output_summary: 'Inert diagnostic hook probe; the tool was not executed.' } : nativeOutcome
      ? { status: nativeOutcome.status, output_summary: nativeOutcome.summary, timestamp_end: new Date(endedAt).toISOString() }
      : terminalOutcome(config, data, endedAt);
    if (!outcome && codexShell && data.hook_event_name === 'PostToolUse' && data.tool_name === 'Bash') {
      let code = sessionExitCode(data.transcript_path, data.tool_use_id);
      // Codex writes its record at about the time it calls this. The service is there sooner than a hook would be.
      for (let tries = 0; code === null && config.service && tries < 5; tries++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        code = sessionExitCode(data.transcript_path, data.tool_use_id);
      }
      if (code !== null) {
        provenance.source = SESSION_SOURCE;
        outcome = { status: code === 0 ? 'completed' : 'failed', timestamp_end: new Date(endedAt).toISOString(),
          output_summary: `Codex session record reported exit_code=${code}; output omitted.` };
      }
    }
    if (!outcome) return pending('terminal_evidence_missing');
    report = { outcome, action_reported: false, provenance };
    state.outcome_report = report;
    try { store.write(key, state); } catch { return pending('state_persistence_failed'); }
  }
  const outcome = report.outcome;
  if (!report.action_reported) {
    // The values stay out of the state files. An answer that cannot be read is
    // reported as empty, so that an older lookup doesn't count in its place.
    const values = outcome.status === 'completed' && resultFields(state.result_fields) && (nativeOutcome?.result_values
      ?? resultValues(nativeOutcome ? nativeOutcome.response : data.hook_event_name === 'PostToolUse' && data.tool_response, state.result_fields) ?? {});
    const response = await api.request('PATCH', `/api/actions/${encodeURIComponent(state.action_id)}`, {
      ...outcome,
      ...(values ? { action_id: state.action_id, result_values: values } : {}),
      ...(state.hook_dispatch ? { hook_action_id: state.action_id, tool_input_digest: state.tool_input_digest } : {}),
    }, { timeoutMs: 2000 });
    const action = response.body?.action;
    if (!response.ok || response.status !== 200 || !isObject(action)
        || action.action_id !== state.action_id || action.status !== outcome.status || action.timestamp_end !== outcome.timestamp_end) {
      return pending('outcome_acknowledgement_pending');
    }
    report.action_reported = true;
    try { store.write(key, state); } catch { return pending('state_persistence_failed'); }
  }
  if (state.runtime_session_id) {
    const event = {
      event_id: `evt_outcome_${sha256(`${state.runtime_session_id}|${state.action_id}|${toolId}|${outcome.timestamp_end}`).slice(0, 24)}`,
      runtime_session_id: state.runtime_session_id,
      event_type: outcome.status === 'cancelled' ? 'turn_stopped' : outcome.status === 'completed' ? 'tool_completed' : 'tool_failed',
      tool_name: state.tool_name, tool_use_id: toolId, action_id: state.action_id,
      timestamp: outcome.timestamp_end,
      payload: { status: outcome.status, output_summary: outcome.output_summary, ...(state.install_check ? { install_check: true } : {}),
        ...(provenance.source ? { provenance: { source: provenance.source } } : {}) },
    };
    const response = await api.request('POST', `/api/runtime-sessions/${encodeURIComponent(state.runtime_session_id)}/events`, event, { timeoutMs: 2000 });
    const acknowledged = response.body?.event;
    if (!response.ok || response.status !== 200 || response.body?.ok !== true || !isObject(acknowledged)
        || ['runtime_session_id', 'event_type', 'tool_use_id', 'action_id'].some(field => acknowledged[field] !== event[field])
        || acknowledged.payload?.status !== outcome.status) return pending('event_acknowledgement_pending');
  }
  try { store.remove(key); } catch { return pending('state_cleanup_pending'); }
  return { recorded: true };
}
