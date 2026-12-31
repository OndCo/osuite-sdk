import { targetLookupKey } from './target-verification.mjs';
import { exactFields } from './dsse.mjs';
import { types } from 'node:util';
import { INPUT_SUMMARY_LIMIT, reservedSummaryField } from '../action-contract.cjs';
import { canonicalJson, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { NATIVE_AMOUNT_SCHEMA, agreesWithAmount, displaysAmount, minorToMajor, nativeAmountIssue, previewArguments, validAmountMapping, validNativePath } from './amount.mjs';
import { isPrincipalDelegationCode } from './principal-delegation.mjs';
import { validDocument } from './document-claim.mjs';

export const CALL_SCHEMA = 'osuite.native_tool_call.v1';
export const COVERAGE = 'wrapped-call-only';
export const ADMISSION_PATH = 'studio-current-action';
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const id = value => safeId(value) && value.length <= 128;

const recoveryMessages = Object.freeze({
  lookup_document: 'Read the shared document claim and its resource reference before requesting authorization. An unresolved claim must be reconciled without resending.',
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

const resumeMessage = 'Keep the original operation ID and journal. You can make the same call again with unchanged input: the SDK continues only if Studio confirms that the approval was never used. Otherwise compare the Studio action with the resource\'s own record or receipt. Keep missing evidence unresolved. Never send the write under a new ID.';

function unknownOutcomeMessage(phase) {
  let whatHappened = 'OSuite could not confirm Studio admission or the resource outcome. The write may have reached the resource.';
  if (phase === 'action_registration') {
    return `OSuite could not confirm Studio action registration or approval redemption. The resource callback was blocked. ${resumeMessage}`;
  } else if (phase === 'action_readback') {
    whatHappened = 'Studio did not return a matching active action record. The resource callback was blocked.';
  }
  return `${whatHappened} Keep the original operation ID and journal. Retry status reads only with tools.status(operationId). Compare the Studio action with the resource's own record or receipt. Keep missing evidence unresolved. Never resend the write under the same or a new ID.`;
}

function recoveryGuidance(code, state, details) {
  if (code === 'EFFECT_UNRESOLVED' || code === 'ALREADY_COMMITTED') {
    const committed = code === 'ALREADY_COMMITTED';
    return Object.freeze({ nextStep: committed ? 'stop' : 'review_same_operation', preserveOperationId: true,
      message: committed ? 'An earlier payment already took effect. Do not send it again.'
        : 'Check the earlier payment. Only if it did not take effect, retry with the same operation ID and unchanged input while the approval is valid.' });
  }
  if (code === 'ORDER_DIFFERENT' || code === 'ORDER_UNCONFIRMED' || (code === 'CONFLICT' && details?.field === 'order')) {
    const sent = details?.phase === 'result', named = details?.fields?.length ? ` (${details.fields.join(', ')})` : '';
    if (sent) return Object.freeze({ nextStep: 'reconcile_without_resend', preserveOperationId: true,
      message: code === 'ORDER_DIFFERENT'
        ? `The call was sent, and the recorded order differs from what was asked for${named}. Do not send it again. Correct the order with the merchant.`
        : `The call was sent, and nothing shows what was ordered${named}. Do not treat it as done and do not send it again. Ask the merchant for the order.` });
    return Object.freeze({ nextStep: 'stop', preserveOperationId: code !== 'CONFLICT',
      message: code === 'CONFLICT' ? 'What was asked for has changed since this call was reviewed. Nothing was sent. Start a new operation for the new order.'
        : code === 'ORDER_DIFFERENT' ? `This call would not place the order that was asked for${named}. Nothing was sent.`
          : `The call cannot be compared with the order that was asked for${named}. Nothing was sent.` });
  }
  if (code === 'CONFLICT' && details?.field === 'recordedRequest') {
    return Object.freeze({ nextStep: 'review_same_operation', preserveOperationId: true,
      message: 'Nothing was sent. Studio already has a different request for this operation ID. Retry with the original input and the same ID. Your business system should assign a new ID only for a genuinely new operation. A denied request must keep its ID.' });
  }
  if (code === 'CONFLICT' && details?.field === 'contextDigest') {
    return Object.freeze({ nextStep: 'reconcile_without_resend', preserveOperationId: true,
      message: 'Keep the operation ID and journal. Reconcile the original action without resending. If the original context cannot be verified, obtain fresh approval before any new execution.' });
  }
  const amountIssue = nativeAmountIssue(code);
  if (amountIssue) {
    return Object.freeze({ nextStep: code === 'NATIVE_AMOUNT_LEDGER_UNAVAILABLE' ? 'retry_same_operation' : 'inspect_configuration',
      preserveOperationId: true, message: `${amountIssue.reason} ${amountIssue.configuration_hint}` });
  }
  if (code === 'DOCUMENT_CLAIMED' || (code === 'OUTCOME_UNKNOWN' && details && Object.hasOwn(details, 'document'))) {
    return Object.freeze({ nextStep: 'lookup_document', preserveOperationId: true, message: recoveryMessages.lookup_document });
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
    : !code && ['redeeming', 'uncertain_redemption'].includes(state) ? resumeMessage : recoveryMessages[nextStep];
  return Object.freeze({ nextStep, preserveOperationId: true, message });
}

export class GovernedToolError extends Error {
  constructor(code, status = null, details = null) {
    const recovery = recoveryGuidance(code, status?.state, details);
    const reason = code === 'POLICY_DENIED' && typeof details?.reason === 'string'
      ? details.reason.trim().replace(/\s+/g, ' ').slice(0, 1000) : '';
    const field = code === 'CONFLICT' && details?.field ? ` (${details.field})` : '';
    super(details?.validationMessage ?? `OSuite ${code}${field}: ${reason ? `${reason} ` : ''}${recovery.message}`);
    if (details?.path) this.path = details.path;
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

function invalid(path, validationMessage = 'Expected a lossless JSON value.', code = 'INVALID_INPUT') {
  reject(code, null, { path, validationMessage });
}

function field(path, key) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

// Also works on CLI runtimes predating String.prototype.isWellFormed.
const wellFormed = value => !/[\uD800-\uDFFF]/u.test(value);

// Validate descriptors before reading values: JSON.stringify alone can invoke
// accessors/toJSON or quietly change undefined, non-finite numbers and arrays.
export function jsonSnapshot(input, maxBytes = 65536, maxNodes = 8192, root = '$') {
  const ancestors = new Set();
  let nodes = 0, stringUnits = 0;
  // Count repeated strings and object keys before allocating the canonical JSON.
  // Well-formed UTF-16 length is a lower bound on the serialized UTF-8 bytes.
  function countString(text, path) {
    stringUnits += text.length;
    if (stringUnits > maxBytes || !wellFormed(text)) invalid(path, 'Expected a well-formed string within the size limit.');
  }
  function copy(value, depth, path) {
    if (++nodes > maxNodes || depth > 16) invalid(path, 'JSON exceeds the depth or node limit.');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      countString(value, path);
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Object.is(value, -0)) invalid(path, 'Expected a finite number other than negative zero.');
      return value;
    }
    if (value === undefined) invalid(path, 'Omit undefined fields or supply an explicit JSON value.');
    if (typeof value !== 'object' || types.isProxy(value) || ancestors.has(value)) invalid(path);
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) invalid(path);
    if (array && (value.length > 8192 || value.length > maxNodes - nodes)) invalid(path, 'JSON exceeds the depth or node limit.');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (array && (keys.length !== value.length + 1
      || keys.some(key => typeof key !== 'string' || (key !== 'length' && !/^(0|[1-9][0-9]*)$/.test(key))))) invalid(path);
    ancestors.add(value);
    const result = array ? [] : {};
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string') invalid(path);
      if (!array) countString(key, path);
      const child = array ? `${path}[${key}]` : field(path, key);
      if (unsafeKeys.has(key) || !Object.hasOwn(descriptors[key], 'value') || !descriptors[key].enumerable) invalid(child);
      result[key] = copy(descriptors[key].value, depth + 1, child);
    }
    ancestors.delete(value);
    return Object.freeze(result);
  }
  const snapshot = copy(input, 0, root);
  if (Buffer.byteLength(canonicalJson(snapshot)) > maxBytes) invalid(root, `JSON exceeds ${maxBytes} bytes.`);
  return snapshot;
}

export function buildOperationId(input) {
  const { intent, version, sequence } = jsonSnapshot(input) ?? {};
  if (typeof intent !== 'string' || !intent.trim()) invalid('intent', 'Supply a persistent business intent identifier.');
  if (!(typeof version === 'string' && version.trim()) && !(Number.isSafeInteger(version) && version >= 0)) {
    invalid('version', 'Supply a nonempty version string or a non-negative integer.');
  }
  if (!Number.isSafeInteger(sequence) || sequence < 0) invalid('sequence', 'Supply a non-negative integer sequence.');
  return 'op_' + sha256(canonicalJson(['osuite.operation.v1', intent, String(version), sequence]));
}

function checkedOperationId(operationId) {
  if (!id(operationId)) invalid('operationId',
    'Use 1–128 ASCII letters, digits, underscores, dots or hyphens. Start with a letter, digit or underscore and avoid consecutive dots.',
    'INVALID_OPERATION_ID');
}

function checkedParams(params) {
  const native = jsonSnapshot(params, 32768, 8192, 'params');
  if (!native || Array.isArray(native) || !Object.hasOwn(native, 'name') || !id(native.name)) invalid('params.name', 'Expected a valid tool name.');
  if (!Object.hasOwn(native, 'arguments')) invalid('params.arguments', 'Supply the native arguments.');
  for (const key of Object.keys(native)) {
    if (key !== 'name' && key !== 'arguments') invalid(field('params', key), 'Unexpected tool parameter.');
  }
  return native;
}

function validation(check) {
  try {
    check();
    return { ok: true };
  } catch (error) {
    if (!(error instanceof GovernedToolError) || !error.path) throw error;
    return { ok: false, code: error.code, path: error.path, message: error.message };
  }
}

export function validateOperationId(operationId) {
  return validation(() => checkedOperationId(operationId));
}

export function validateInvocation(input) {
  return validation(() => {
    if (!input || typeof input !== 'object' || types.isProxy(input)) invalid('params');
    if (!Object.hasOwn(input, 'operationId') && !Object.hasOwn(input, 'params')) return checkedParams(input);
    const fields = Object.getOwnPropertyDescriptors(input);
    checkedOperationId(fields.operationId?.value);
    checkedParams(fields.params?.value);
  });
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
const allowed = new Set([...Object.keys(strings), ...booleans, ...numbers, ...arrays, 'input_summary', 'requested_by']);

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
  if (value.requested_by === undefined) return value;
  const { requested_by, ...description } = value;
  if (typeof requested_by !== 'string' || !id(requested_by.trim())) reject('INVALID_MAPPING');
  return { ...description, accountability_context: { requested_by: requested_by.trim() } };
}

function readOwnPath(input, path) {
  return path.reduce((object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined, input);
}

// An order as the customer placed it, as a call would place it, or as the
// merchant recorded it. Missing parts stay missing, so they can never agree.
export function orderSnapshot(value) {
  if (!value || typeof value !== 'object') return {};
  const text = field => typeof field === 'string' && field.trim() && field.length <= 200 && wellFormed(field) ? field : undefined;
  const { payee, currency, total_minor: total, lines } = value;
  const items = new Map();
  let whole = Array.isArray(lines) && lines.length > 0 && lines.length <= 200;
  for (const line of whole ? lines : []) {
    const item = text(line?.item), quantity = line?.quantity;
    const sum = Number.isSafeInteger(quantity) && quantity > 0 ? (items.get(item) ?? 0) + quantity : NaN;
    if (!item || !Number.isSafeInteger(sum)) { whole = false; break; }
    items.set(item, sum);
  }
  return {
    ...(text(payee) ? { payee } : {}),
    ...(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
    ...(Number.isSafeInteger(total) && total >= 0 ? { total_minor: total } : {}),
    ...(whole ? { lines: [...items].map(([item, quantity]) => ({ item, quantity })).sort((a, b) => (a.item < b.item ? -1 : 1)) } : {}),
  };
}

export const orderFields = Object.freeze(['payee', 'currency', 'total_minor', 'lines']);

/** A single difference decides. Without one, every part has to be there. */
export function compareOrders(expected, actual) {
  const has = (order, field) => Object.hasOwn(order, field);
  const different = orderFields.filter(field => has(expected, field) && has(actual, field)
    && canonicalJson(expected[field]) !== canonicalJson(actual[field]));
  if (different.length) return Object.freeze({ state: 'different', fields: Object.freeze(different) });
  const missing = orderFields.filter(field => !has(expected, field) || !has(actual, field));
  return Object.freeze({ state: missing.length ? 'unknown' : 'match', fields: Object.freeze(missing) });
}

// The journal keeps the answer in one short identifier.
export const orderCode = ({ state, fields }) => ['order', state, ...fields].join('.');
export function orderCheck(code) {
  const [kind, state, ...fields] = typeof code === 'string' ? code.split('.') : [];
  return kind === 'order' ? Object.freeze({ state, fields: Object.freeze(fields) }) : null;
}

export function amountBinding(fields) {
  let amount;
  if (fields.amount) {
    if (!Object.hasOwn(fields.amount, 'value')) reject('NATIVE_AMOUNT_UNSUPPORTED');
    try { amount = jsonSnapshot(fields.amount.value, 1024); } catch { reject('NATIVE_AMOUNT_UNSUPPORTED'); }
  }
  let businessKey;
  if (fields.businessKey) {
    if (!Object.hasOwn(fields.businessKey, 'value')) reject('NATIVE_AMOUNT_KEY_INVALID');
    try { businessKey = jsonSnapshot(fields.businessKey.value, 1024); } catch { reject('NATIVE_AMOUNT_KEY_INVALID'); }
  }
  return { amount, businessKey };
}

function nativeAmount(binding, native, description, inputDigest) {
  if (binding.amount === undefined) return {};
  if (!validAmountMapping(binding.amount)) return { issue: 'NATIVE_AMOUNT_UNSUPPORTED' };
  const { path, currency } = binding.amount;
  const owner = readOwnPath(native.arguments, path.slice(0, -1));
  const value = readOwnPath(owner, path.slice(-1));
  // A binding may also describe non-financial variants. A monetary policy
  // independently requires evidence before any of those variants can execute.
  if (value == null) return {};
  if (value !== 0 && minorToMajor(value, currency) === null) return { issue: 'NATIVE_AMOUNT_INVALID' };
  if ([owner, native.arguments, description.input_summary].some(source => !agreesWithAmount(source, value, currency))) return { issue: 'NATIVE_AMOUNT_CONFLICT' };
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

function mappedAmount(binding, native, description) {
  const inputDigest = sha256(canonicalJson({ tool_name: native.name, tool_input: native.arguments }));
  return { inputDigest, ...nativeAmount(binding, native, description, inputDigest) };
}

// Accept the same name-keyed bindings as createGovernedTools. A native call
// supplies real arguments. The CLI supplies a hypothetical policy request.
export function previewAmountMapping(registry, input) {
  const sample = jsonSnapshot(input, 65536, 8192, 'request');
  const name = sample?.tool?.name ?? sample?.name;
  if (!id(name)) invalid('tool.name', 'Expected a valid tool name.');
  if (!registry || typeof registry !== 'object' || types.isProxy(registry)) reject('INVALID_MAPPING');
  if (!Object.hasOwn(registry, name)) reject('UNSUPPORTED_TOOL');
  const request = sample.request ?? {};
  const notes = [];
  const tools = Object.entries(Object.getOwnPropertyDescriptors(registry)).map(([key, { value }]) => {
    if (!id(key) || !value || typeof value !== 'object' || types.isProxy(value)) reject('INVALID_MAPPING');
    const fields = Object.getOwnPropertyDescriptors(value);
    const binding = { ...amountBinding(fields), revision: fields.revision?.value, describe: fields.describe?.value };
    const mapped = validAmountMapping(binding.amount);
    const args = Object.hasOwn(sample, 'arguments') ? sample.arguments : previewArguments(binding.amount, request);
    const native = checkedParams({ name: key, arguments: args });
    let description = {};
    let issue = null;
    if (typeof binding.describe !== 'function' || types.isProxy(binding.describe) || !id(binding.revision)) {
      issue = 'INVALID_MAPPING';
    } else {
      try { description = describe(binding, native.arguments); }
      catch { issue = 'INVALID_MAPPING'; }
    }
    const systems = description.systems_touched ?? (fields.system?.value ? [fields.system.value] : []);
    const result = mappedAmount(binding, native, description);
    issue ??= result.issue ?? null;
    const available = !!result.amount && !issue;
    const display = displaysAmount(description.input_summary) || (key === name && request.amount_minor != null);
    const source = available && request.signed_amount !== false ? 'signed' : (display || available ? 'display' : 'missing');
    if (issue) notes.push(`${key}  ${issue}`);
    if (source === 'display') notes.push(`${key} has a display-only amount.`);
    return { name: key, systems, amount_path: mapped ? binding.amount.path : null,
      signed_evidence_available: available, amount_source: source, issue };
  });
  const selected = tools.find(tool => tool.name === name);
  const scope = sample.tool?.system ? [sample.tool.system] : selected.systems;
  const unmapped_tools = tools.filter(tool => !tool.amount_path && (tool === selected
    || tool.systems.some(system => scope.includes(system)))).map(tool => tool.name);
  if (unmapped_tools.length) notes.push('Check the scope of amount rules for tools without a valid amount mapping.');
  return { source: 'local', tool: name, amount_source: selected.amount_source, tools, unmapped_tools, notes };
}

// Canonicalize before embedding JSON as a string in the signed context. Both
// native markers sort with the other keys, including their nested objects.
export function canonicalInputSummary(summary) {
  const text = canonicalJson(summary);
  if (text.length > INPUT_SUMMARY_LIMIT) reject('INVALID_MAPPING');
  return text;
}

export function validCustomArgs(args) {
  return exactFields(args, ['subject', 'amount', 'currency']) && typeof args.subject === 'string'
    && args.subject.isWellFormed() && args.subject.trim().length > 0 && Number.isSafeInteger(args.amount) && args.amount > 0
    && typeof args.currency === 'string' && /^[A-Z]{3}$/.test(args.currency);
}

export function dispatchableCustomArgs(args) {
  return validCustomArgs(args) && !/[^\s@]+@[^\s@]+\.[^\s@]+|(?:\d[ -]?){13,19}/.test(args.subject);
}

export function makeInvocation({ config, namespace, bindings, operationId, params }) {
  const scope = scopeFor(config, namespace);
  checkedOperationId(operationId);
  const native = checkedParams(params);
  if (!bindings || !Object.hasOwn(bindings, native.name)) reject('UNSUPPORTED_TOOL');
  const binding = bindings[native.name];
  if (!binding || !id(binding.revision) || typeof binding.describe !== 'function') reject('INVALID_MAPPING');
  const description = describe(binding, native.arguments);
  const target = binding.ownerReceipt?.target;
  if (binding.ownerReceipt?.customTarget) {
    if (!dispatchableCustomArgs(native.arguments)) reject('INVALID_INPUT');
    if (canonicalJson(description.input_summary) !== canonicalJson(native.arguments)) reject('INVALID_MAPPING');
  } else if (target && !targetLookupKey(target.connector, native.arguments)) reject('INVALID_INPUT');
  // The historical Hook helper normalizes null to {}. Native calls must retain
  // every JSON value exactly, including that distinction.
  const { inputDigest, amount, issue } = mappedAmount(binding, native, description);
  const mapping = binding.documentClaim;
  const document = mapping && { number: readOwnPath(native.arguments, mapping.numberPath),
    revision: readOwnPath(native.arguments, mapping.revisionPath) };
  if (mapping && !validDocument(document)) reject('DOCUMENT_INVALID');
  // A connector upgrade must still find the original approval. The stable entry
  // and source belong to its binding, the live version travels on signed POSTs.
  const entry = binding.coverage && { entryId: binding.coverage.entryId,
    approvalSource: binding.coverage.approvalSource, tool: native.name };
  const bindingDigest = sha256(canonicalJson({ name: native.name, revision: binding.revision, description,
    ...(entry ? { entry } : {}),
    ...(mapping ? { documentClaim: mapping, document } : {}),
    ...(binding.amount === undefined ? {} : { amountMapping: binding.amount }),
    ...(binding.businessKey === undefined ? {} : { businessKey: binding.businessKey }),
    ...(binding.ownerReceipt ? { nativeResource: binding.ownerReceipt.resource } : {}),
    ...(target ? { target } : {}),
    ...(binding.delegation ? { delegationRequired: true } : {}),
    ...(binding.principalDelegation ? { principalDelegation: { resourceId: binding.principalDelegation.resourceId,
      objectPath: binding.principalDelegation.objectPath } } : {}),
    ...(binding.recovery ? { recovery: { revision: binding.recovery.revision,
      resourceId: binding.recovery.resourceId, contract: binding.recovery.contract } } : {}) }));
  const identity = sha256(canonicalJson([scope, operationId]));
  const actionId = `act_${identity}`, sessionId = `sess_${identity}`, toolUseId = `tool_${identity}`;
  const marker = { schema_version: CALL_SCHEMA, operation_digest: sha256(operationId), input_digest: inputDigest, binding_digest: bindingDigest,
    ...(entry ? { revocation_entry: entry } : {}),
    ...(target ? { target } : {}),
    ...(document ? { document } : {}) };
  // Retain insertion order in memory only to reproduce pre-upgrade contexts.
  const summary = { ...description.input_summary, osuite_native_call: marker };
  const context = jsonSnapshot({ ...description, input_summary: canonicalInputSummary(summary), action_id: actionId,
    agent_id: config.agentId, runtime_session_id: sessionId, tool_use_id: toolUseId,
    ...(amount ? { native_amount: { ...amount, binding_digest: bindingDigest } } : {}),
    ...(issue ? { native_amount_issue: issue } : {}),
    ...(binding.ownerReceipt ? { native_resource: { ...binding.ownerReceipt.resource, input_digest: inputDigest } } : {}),
    tool_input_digest: inputDigest, runtime_family: 'sdk_tool_runtime', adapter_mode: 'sdk_wrapper' });
  return Object.freeze({ params: native, context, marker, summary, record: Object.freeze({ scope, operationId,
    inputDigest, bindingDigest, contextDigest: sha256(canonicalJson(context)), actionId, sessionId, toolUseId }),
    ...(binding.principalDelegation ? { principalObjectId: readOwnPath(native.arguments, binding.principalDelegation.objectPath) } : {}) });
}

function matchesStoredSummary(value, record) {
  // Studio redacts and enriches the stored summary after signature verification.
  // The journal binds the complete local description and context. Verify their
  // persisted commitments independently in the action and envelope.
  const summary = jsonSnapshot(typeof value === 'string' ? JSON.parse(value) : value);
  const marker = summary?.osuite_native_call;
  return marker?.schema_version === CALL_SCHEMA && marker.operation_digest === sha256(record.operationId)
    && marker.input_digest === record.inputDigest && marker.binding_digest === record.bindingDigest
    && (!record.target || canonicalJson(marker.target) === canonicalJson(record.target))
    && (!record.orderDigest || marker.order_digest === record.orderDigest)
    && (!record.document || canonicalJson(marker.document) === canonicalJson(record.document))
    && (!record.revocationEntry || canonicalJson(marker.revocation_entry) === canonicalJson(record.revocationEntry))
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
  const order = orderCheck(record.errorCode);
  const conflict = record.state === 'held' && !failureCode ? record.errorCode : null;
  return Object.freeze({ operationId: record.operationId, actionId: record.actionId, state: record.state,
    ...(conflict ? { errorCode: conflict } : {}),
    resultDigest: record.resultDigest || null, reportState: record.reportState, ...(order ? { order } : {}),
    reviewUrl: `${baseUrl}/approvals?action=${encodeURIComponent(record.actionId)}`,
    replayUrl: `${baseUrl}/replay/${encodeURIComponent(record.actionId)}`,
    admissionPath: ADMISSION_PATH, coverage: COVERAGE, retryAutomatically: false,
    resultRetained: false, recovery: recoveryGuidance(failureCode || conflict, record.state) });
}
