import { types } from 'node:util';
import { INPUT_SUMMARY_LIMIT, reservedSummaryField } from '../action-contract.cjs';
import { canonicalJson, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { NATIVE_AMOUNT_SCHEMA, agreesWithUsdAmount, nativeAmountIssue, usdMinorToMajor, validNativePath, validUsdMapping } from './amount.mjs';
import { isPrincipalDelegationCode } from './principal-delegation.mjs';

export const CALL_SCHEMA = 'osuite.native_tool_call.v1';
export const COVERAGE = 'wrapped-call-only';
export const ADMISSION_PATH = 'studio-current-action';
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const id = value => safeId(value) && value.length <= 128;

const recoveryMessages = Object.freeze({
  review_same_operation: 'Open the existing review URL. Resume with the same operation ID and unchanged arguments only after review; current authority is checked again. Status reads never execute the tool.',
  read_business_result: 'This operation already completed. Read the original result from your application store; OSuite retains its digest, not the full output. Do not send the tool call again.',
  reconcile_without_resend: 'Keep the operation ID and journal. Read the existing action and resource evidence with an authorized operator; an unknown or mismatched result is not proof that nothing executed. Do not resend.',
  restore_connection: 'Restore the correct connection and current credentials, then read status for the same operation ID. Do not replace its ID or clear its journal to work around rejection.',
  retry_same_operation: 'Wait for Studio to recover or until the retry delay elapses. Use the same operation ID and unchanged input.',
  repair_journal: 'Preserve the journal and stop new sends. Ask an operator to inspect storage permissions, capacity and verified backups; never reinitialize a missing journal on the restart path.',
  check_current_authority: 'Keep the same operation ID and arguments. A call must pass fresh authority checks before execution; this local status is not permission to execute.',
  stop: 'This operation is denied, expired or cancelled. Stop and consult the policy owner. Changing its ID is not a way to bypass that decision.',
  inspect_configuration: 'Check the supported runtime, input, mapping and connection configuration. Keep any existing operation ID and journal; do not automatically repeat a possibly sent call.',
});

function unknownOutcomeMessage(phase) {
  let whatHappened = 'OSuite could not confirm Studio admission or the resource outcome. The write may have reached the resource.';
  if (phase === 'action_registration') {
    whatHappened = 'OSuite could not confirm Studio action registration or approval redemption. The resource callback was blocked.';
  } else if (phase === 'action_readback') {
    whatHappened = 'Studio did not return a matching active action record. The resource callback was blocked.';
  }
  return `${whatHappened} Keep the original operation ID and journal. Retry status reads only with tools.status(operationId). Compare the Studio action with the resource's own record or receipt. Keep missing evidence unresolved. Never resend the write under the same or a new ID.`;
}

function recoveryGuidance(code, state, details) {
  const amountIssue = nativeAmountIssue(code);
  if (amountIssue) {
    return Object.freeze({ nextStep: code === 'NATIVE_AMOUNT_LEDGER_UNAVAILABLE' ? 'retry_same_operation' : 'inspect_configuration',
      preserveOperationId: true, message: `${amountIssue.reason} ${amountIssue.configuration_hint}` });
  }
  if (code === 'OUTCOME_UNKNOWN') return Object.freeze({ nextStep: 'reconcile_without_resend',
    preserveOperationId: true, message: unknownOutcomeMessage(details?.phase) });
  let nextStep;
  if (code === 'ALREADY_COMPLETED' || (state === 'completed' && code !== 'BINDING_MISMATCH')) nextStep = 'read_business_result';
  else if (['UNCERTAIN', 'BINDING_MISMATCH', 'CONFLICT'].includes(code)) nextStep = 'reconcile_without_resend';
  else if (code?.startsWith('JOURNAL_')) nextStep = 'repair_journal';
  else if (code === 'CURRENT_AUTHORITY_UNAVAILABLE') nextStep = details?.retrySameOperation ? 'retry_same_operation' : 'restore_connection';
  else if (['POLICY_DENIED', 'APPROVAL_EXPIRED', 'CANCELLED'].includes(code) || isPrincipalDelegationCode(code)
    || ['denied', 'expired', 'cancelled'].includes(state)) nextStep = 'stop';
  else if (code === 'AWAITING_APPROVAL' || (!code && state === 'held')) nextStep = 'review_same_operation';
  else if (['requesting', 'redeeming', 'dispatching', 'uncertain', 'uncertain_request', 'uncertain_redemption'].includes(state)) nextStep = 'reconcile_without_resend';
  else if (!code && state === 'prepared') nextStep = 'check_current_authority';
  else nextStep = 'inspect_configuration';
  const message = code === 'RECOVERY_UNSUPPORTED' && state === 'uncertain'
    ? 'No resource recovery contract was installed for this call. Keep the same operation ID and reconcile against the original receipt. An empty lookup is not permission to resend.'
    : recoveryMessages[nextStep];
  return Object.freeze({ nextStep, preserveOperationId: true, message });
}

export class GovernedToolError extends Error {
  constructor(code, status = null, details = null) {
    const recovery = recoveryGuidance(code, status?.state, details);
    const reason = code === 'POLICY_DENIED' && typeof details?.reason === 'string'
      ? details.reason.trim().replace(/\s+/g, ' ').slice(0, 1000) : '';
    super(`OSuite ${code}: ${reason ? `${reason} ` : ''}${recovery.message}`);
    this.name = 'GovernedToolError';
    this.code = code;
    this.status = status === null ? null : Object.freeze({ ...status, recovery });
    this.retryAutomatically = false;
    this.recovery = recovery;
    const hint = nativeAmountIssue(code)?.configuration_hint;
    if (details || hint) this.details = Object.freeze({ ...details, ...(hint ? { configurationHint: hint } : {}) });
  }
}
export function reject(code, status, details) { throw new GovernedToolError(code, status, details); }

// Validate descriptors before reading values: JSON.stringify alone can invoke
// accessors/toJSON or quietly change undefined, non-finite numbers and arrays.
export function jsonSnapshot(input, maxBytes = 65536) {
  const ancestors = new Set();
  let nodes = 0;
  function copy(value, depth) {
    if (++nodes > 8192 || depth > 16) reject('INVALID_INPUT');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (value.length > maxBytes || !value.isWellFormed()) reject('INVALID_INPUT');
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Object.is(value, -0)) reject('INVALID_INPUT');
      return value;
    }
    if (typeof value !== 'object' || types.isProxy(value) || ancestors.has(value)) reject('INVALID_INPUT');
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) reject('INVALID_INPUT');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some(key => typeof key !== 'string' || unsafeKeys.has(key)
      || !Object.hasOwn(descriptors[key], 'value') || (!descriptors[key].enumerable && !(array && key === 'length')))) reject('INVALID_INPUT');
    if (array && (value.length > 8192 || keys.length !== value.length + 1
      || keys.some(key => key !== 'length' && !/^(0|[1-9][0-9]*)$/.test(key)))) reject('INVALID_INPUT');
    ancestors.add(value);
    const result = array ? [] : {};
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (!key.isWellFormed()) reject('INVALID_INPUT');
      result[key] = copy(descriptors[key].value, depth + 1);
    }
    ancestors.delete(value);
    return Object.freeze(result);
  }
  const snapshot = copy(input, 0);
  if (Buffer.byteLength(canonicalJson(snapshot)) > maxBytes) reject('INVALID_INPUT');
  return snapshot;
}

export function scopeFor(config, namespace) {
  const base = validatedBaseUrl(config?.baseUrl);
  if (!base || !id(config.orgId) || !id(config.agentId) || !id(config.runtimeId) || !id(namespace)
      || (config.provider != null && !id(config.provider))) reject('INVALID_CONFIGURATION');
  return sha256(canonicalJson({ origin: base, org: config.orgId, agent: config.agentId,
    runtime: config.runtimeId, provider: config.provider || null, namespace }));
}

const strings = { action_type: 128, declared_goal: 2000, authorization_scope: 1000,
  data_classification: 64, data_residency_region: 128 };
const booleans = new Set(['reversible', 'privacy_review_required', 'data_minimization_declared', 'cross_border_transfer']);
const numbers = new Set(['risk_score', 'personal_data_likelihood']);
const arrays = new Set(['systems_touched', 'sensitive_data_categories', 'external_data_processors']);
const allowed = new Set([...Object.keys(strings), ...booleans, ...numbers, ...arrays, 'input_summary']);

function describe(binding, args) {
  let value;
  try { value = jsonSnapshot(binding.describe(args), 6000); } catch { reject('INVALID_MAPPING'); }
  if (!value || Array.isArray(value) || typeof value !== 'object'
      || Object.keys(value).some(key => !allowed.has(key)) || !value.action_type || !value.declared_goal) reject('INVALID_MAPPING');
  for (const [key, item] of Object.entries(value)) {
    if (strings[key] && (typeof item !== 'string' || !item.trim() || item.length > strings[key])) reject('INVALID_MAPPING');
    if (booleans.has(key) && typeof item !== 'boolean') reject('INVALID_MAPPING');
    if (numbers.has(key) && (!Number.isSafeInteger(item) || item < 0 || item > 100)) reject('INVALID_MAPPING');
    if (arrays.has(key) && (!Array.isArray(item) || item.length > 20
      || item.some(entry => typeof entry !== 'string' || entry.length > 500))) reject('INVALID_MAPPING');
  }
  if (value.input_summary !== undefined && (!value.input_summary || Array.isArray(value.input_summary)
    || typeof value.input_summary !== 'object' || reservedSummaryField(value.input_summary))) reject('INVALID_MAPPING');
  return value;
}

function readOwnPath(input, path) {
  return path.reduce((object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined, input);
}

function nativeAmount(binding, native, description, inputDigest) {
  if (binding.amount === undefined) return {};
  if (!validUsdMapping(binding.amount)) return { issue: 'NATIVE_AMOUNT_UNSUPPORTED' };
  const { path } = binding.amount;
  const owner = readOwnPath(native.arguments, path.slice(0, -1));
  const value = readOwnPath(owner, path.slice(-1));
  // A binding may also describe non-financial variants. A monetary policy
  // independently requires evidence before any of those variants can execute.
  if (value == null) return {};
  if (value !== 0 && usdMinorToMajor(value) === null) return { issue: 'NATIVE_AMOUNT_INVALID' };
  if (!agreesWithUsdAmount(owner, value) || !agreesWithUsdAmount(native.arguments, value)
      || !agreesWithUsdAmount(description.input_summary, value)) return { issue: 'NATIVE_AMOUNT_CONFLICT' };
  if (value === 0) return {};
  const amount = { schema_version: NATIVE_AMOUNT_SCHEMA, mapping: binding.amount, value,
    tool_name: native.name, binding_revision: binding.revision, input_digest: inputDigest };
  if (binding.businessKey === undefined) return { amount };
  const keyPath = binding.businessKey?.path;
  if (!validNativePath(keyPath) || Object.keys(binding.businessKey).length !== 1) return { issue: 'NATIVE_AMOUNT_KEY_INVALID' };
  const key = readOwnPath(native.arguments, keyPath);
  const name = keyPath.at(-1);
  if (!id(key) || [native.arguments, description.input_summary].some(source => source && Object.hasOwn(source, name) && source[name] !== key)) {
    return { issue: 'NATIVE_AMOUNT_KEY_INVALID' };
  }
  return { amount: { ...amount, business_key: { path: keyPath, value_digest: sha256(canonicalJson(key)) } } };
}

export function makeInvocation({ config, namespace, bindings, operationId, params }) {
  const scope = scopeFor(config, namespace);
  if (!id(operationId)) reject('INVALID_OPERATION_ID');
  const native = jsonSnapshot(params, 32768);
  if (!native || Array.isArray(native) || !id(native.name) || !Object.hasOwn(native, 'arguments')
      || Object.keys(native).some(key => !['name', 'arguments'].includes(key))) reject('INVALID_INPUT');
  if (!bindings || !Object.hasOwn(bindings, native.name)) reject('UNSUPPORTED_TOOL');
  const binding = bindings[native.name];
  if (!binding || !id(binding.revision) || typeof binding.describe !== 'function') reject('INVALID_MAPPING');
  const description = describe(binding, native.arguments);
  // The historical Hook helper normalizes null to {}. Native calls must retain
  // every JSON value exactly, including that distinction.
  const inputDigest = sha256(canonicalJson({ tool_name: native.name, tool_input: native.arguments }));
  const { amount, issue } = nativeAmount(binding, native, description, inputDigest);
  const bindingDigest = sha256(canonicalJson({ name: native.name, revision: binding.revision, description,
    ...(binding.amount === undefined ? {} : { amountMapping: binding.amount }),
    ...(binding.businessKey === undefined ? {} : { businessKey: binding.businessKey }),
    ...(binding.ownerReceipt ? { nativeResource: binding.ownerReceipt.resource } : {}),
    ...(binding.delegation ? { delegationRequired: true } : {}),
    ...(binding.principalDelegation ? { principalDelegation: { resourceId: binding.principalDelegation.resourceId,
      objectPath: binding.principalDelegation.objectPath } } : {}),
    ...(binding.recovery ? { recovery: { revision: binding.recovery.revision,
      resourceId: binding.recovery.resourceId, contract: binding.recovery.contract } } : {}) }));
  const identity = sha256(canonicalJson([scope, operationId]));
  const actionId = `act_${identity}`, sessionId = `sess_${identity}`, toolUseId = `tool_${identity}`;
  const marker = { schema_version: CALL_SCHEMA, operation_digest: sha256(operationId), input_digest: inputDigest, binding_digest: bindingDigest };
  const inputSummary = JSON.stringify({ ...description.input_summary, osuite_native_call: marker });
  if (inputSummary.length > INPUT_SUMMARY_LIMIT) reject('INVALID_MAPPING');
  const context = jsonSnapshot({ ...description, input_summary: inputSummary, action_id: actionId,
    agent_id: config.agentId, runtime_session_id: sessionId, tool_use_id: toolUseId,
    ...(amount ? { native_amount: { ...amount, binding_digest: bindingDigest } } : {}),
    ...(issue ? { native_amount_issue: issue } : {}),
    ...(binding.ownerReceipt ? { native_resource: { ...binding.ownerReceipt.resource, input_digest: inputDigest } } : {}),
    tool_input_digest: inputDigest, runtime_family: 'sdk_tool_runtime', adapter_mode: 'sdk_wrapper' });
  return Object.freeze({ params: native, context, marker, record: Object.freeze({ scope, operationId,
    inputDigest, bindingDigest, contextDigest: sha256(canonicalJson(context)), actionId, sessionId, toolUseId }),
    ...(binding.principalDelegation ? { principalObjectId: readOwnPath(native.arguments, binding.principalDelegation.objectPath) } : {}) });
}

function matchesStoredSummary(value, record) {
  const summary = typeof value === 'string' ? JSON.parse(value) : value;
  const marker = summary?.osuite_native_call;
  return marker?.schema_version === CALL_SCHEMA && marker.operation_digest === sha256(record.operationId)
    && marker.input_digest === record.inputDigest && marker.binding_digest === record.bindingDigest
    && (!record.principalTarget || canonicalJson(marker.principal_delegation) === canonicalJson(record.principalTarget))
    && (!record.recovery || canonicalJson(summary.osuite_native_recovery) === canonicalJson(record.recovery));
}

export function matchesStoredAction(payload, record, config) {
  try {
    const action = payload?.action || payload;
    const envelope = action?.action_envelope;
    // Studio persists the signed call marker in both summaries, not a direct
    // tool_input_digest column. An optional echo must agree; it cannot replace
    // either mandatory v1 marker or select a less strict contract profile.
    return action?.action_id === record.actionId && action.agent_id === config.agentId
      && action.org_id === config.orgId && action.verified === true
      && (!Object.hasOwn(action, 'tool_input_digest') || action.tool_input_digest === record.inputDigest)
      && (!payload.action_id || payload.action_id === record.actionId)
      && envelope?.schema_version === 'osuite.action_envelope.v1'
      && envelope.action_id === record.actionId && envelope.org_id === config.orgId && envelope.agent_id === config.agentId
      && envelope.runtime_session_id === record.sessionId && envelope.tool_use_id === record.toolUseId
      && (!Object.hasOwn(envelope, 'tool_input_digest') || envelope.tool_input_digest === record.inputDigest)
      && (!record.nativeAmount || canonicalJson(envelope.native_amount) === canonicalJson(record.nativeAmount))
      && (!record.nativeResource || canonicalJson(envelope.native_resource) === canonicalJson(record.nativeResource))
      && (!record.delegationDigest || envelope.business_authority?.assertion_digest === record.delegationDigest)
      && (!record.principalTarget || envelope.principal_evidence?.chain_digest === record.principalTarget.chain_digest)
      && matchesStoredSummary(action.input_summary, record) && matchesStoredSummary(envelope.input_summary, record);
  } catch { return false; }
}

export function publicStatus(record, baseUrl, failureCode = null) {
  if (!record) return null;
  return Object.freeze({ operationId: record.operationId, actionId: record.actionId, state: record.state,
    resultDigest: record.resultDigest || null, reportState: record.reportState,
    reviewUrl: `${baseUrl}/approvals?action=${encodeURIComponent(record.actionId)}`,
    replayUrl: `${baseUrl}/replay/${encodeURIComponent(record.actionId)}`,
    admissionPath: ADMISSION_PATH, coverage: COVERAGE, retryAutomatically: false,
    resultRetained: false, recovery: recoveryGuidance(failureCode, record.state) });
}
