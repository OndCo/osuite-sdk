import { createPrivateKey, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { types } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { terminalReview } from '../approvalStatus.mjs';
import { cavaFingerprint } from '../runtime/admission.mjs';
import { OperationJournal } from './journal.mjs';
import { createStudioAuthority, MAX_REDEMPTION_MS } from './authority.mjs';
import { amountBinding, compareOrders, GovernedToolError, canonicalInputSummary, jsonSnapshot, makeInvocation, orderCode, orderSnapshot, publicStatus, reject, scopeFor } from './contract.mjs';
import { recoveryAdapter, recoveryScope, makeRecoveryInvocation, observeEvidence, validateEvidence, checkRecoveryAuthority } from './recovery.mjs';
import { approvedPlan, customMarker, targetAction, verifyTargetReceipt } from './custom-target-receipt.mjs';
import { buildOwnerClosure, CUSTOM_RECEIPT_SCHEMA, ownerReceiptKey, verifyOwnerClosure, verifyOwnerReceipt, KEYED_READBACK_SCHEMA, OWNER_CLOSURE_RECEIPT_SCHEMA, OWNER_RECEIPT_SCHEMA } from './owner-receipt.mjs';
import { pendingStates, inspectTarget, reviewMatches, targetCode, targetConnectors, targetItem, targetLookupKey, validWindow } from './target-verification.mjs';
import { documentRequest, documentOperation, validDocumentMapping, validRegistration } from './document-claim.mjs';
import { validNativePath } from './amount.mjs';
import { checkRevocationCoverage, validCoverageBinding } from './coverage.mjs';
import { principalDelegationDigest, validPrincipalTarget } from './principal-delegation.mjs';

const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
const terminalCodes = Object.freeze({ denied: 'POLICY_DENIED', expired: 'APPROVAL_EXPIRED', cancelled: 'CANCELLED' });

function runOptions(options, allowActionReadback = false) {
  if (!options || typeof options !== 'object' || types.isProxy(options)) reject('INVALID_OPTIONS');
  const descriptors = Object.getOwnPropertyDescriptors(options);
  const allowed = allowActionReadback ? ['waitMs', 'signal', 'requireActionReadback', 'reviewActionId'] : ['waitMs', 'signal'];
  if (Reflect.ownKeys(descriptors).some(key => !allowed.includes(key)
      || !Object.hasOwn(descriptors[key], 'value') || !descriptors[key].enumerable)) reject('INVALID_OPTIONS');
  const waitMs = descriptors.waitMs?.value ?? 0, signal = descriptors.signal?.value;
  const requireActionReadback = descriptors.requireActionReadback ? descriptors.requireActionReadback.value : false;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 600000 || typeof requireActionReadback !== 'boolean') reject('INVALID_OPTIONS');
  const aborted = () => {
    if (signal === undefined) return false;
    try { return Reflect.apply(signalAborted, signal, []); } catch { reject('INVALID_OPTIONS'); }
  };
  aborted();
  const reviewActionId = descriptors.reviewActionId?.value;
  if (descriptors.reviewActionId && (typeof reviewActionId !== 'string' || !/^act_[0-9a-f]{64}$/.test(reviewActionId))) reject('INVALID_OPTIONS');
  return { waitMs, signal, aborted, requireActionReadback, reviewActionId };
}

function checkedConfig(input) {
  let config;
  try { config = jsonSnapshot(input, 32768); } catch { reject('INVALID_CONFIGURATION'); }
  if (!['enforce', 'strict'].includes(config?.mode) || config.signatureMode !== 'required'
      || config.guardFailureMode !== 'block' || typeof config.apiKey !== 'string' || !config.apiKey
      || typeof config.privateKeyBase64 !== 'string' || !config.privateKeyBase64
      || config.allowInsecureHttp || !validatedBaseUrl(config.baseUrl)) reject('INVALID_CONFIGURATION');
  try {
    const key = createPrivateKey(Buffer.from(config.privateKeyBase64, 'base64'));
    if (!['rsa', 'ed25519'].includes(key.asymmetricKeyType)) throw new Error();
  }
  catch { reject('INVALID_CONFIGURATION'); }
  return Object.freeze({ ...config, baseUrl: validatedBaseUrl(config.baseUrl), approvalWaitMs: 0 });
}

function principalDelegationBinding(descriptor) {
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value') || !descriptor.value || typeof descriptor.value !== 'object'
      || types.isProxy(descriptor.value)) reject('INVALID_MAPPING');
  const fields = Object.getOwnPropertyDescriptors(descriptor.value);
  const keys = ['resourceId', 'objectPath', 'authorize'];
  if (Reflect.ownKeys(fields).length !== keys.length || keys.some(key => !Object.hasOwn(fields[key] || {}, 'value'))) reject('INVALID_MAPPING');
  const resourceId = fields.resourceId.value, authorize = fields.authorize.value;
  const objectPath = jsonSnapshot(fields.objectPath.value, 1024);
  if (!safeId(resourceId) || resourceId.length > 128 || !validNativePath(objectPath)
      || typeof authorize !== 'function' || types.isProxy(authorize)) reject('INVALID_MAPPING');
  return Object.freeze({ resourceId, objectPath, authorize });
}

// Three answers about one order. `expected` comes from the application's own
// record of what the customer asked for, never from the agent.
function orderBinding(descriptor, { ownerReceipt, recovery }) {
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value') || !descriptor.value || typeof descriptor.value !== 'object'
      || types.isProxy(descriptor.value) || recovery || ownerReceipt?.target) reject('INVALID_MAPPING');
  const fields = Object.getOwnPropertyDescriptors(descriptor.value), keys = ['expected', 'sent', 'confirmed'];
  if (Reflect.ownKeys(fields).length !== keys.length || keys.some(key => !Object.hasOwn(fields[key] || {}, 'value')
      || typeof fields[key].value !== 'function' || types.isProxy(fields[key].value))) reject('INVALID_MAPPING');
  return Object.freeze(Object.fromEntries(keys.map(key => [key, fields[key].value])));
}

// An answer that fails or comes late is no answer.
async function askOrder(ask, ...input) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, 10_000); });
  try { return orderSnapshot(await Promise.race([Promise.resolve().then(() => ask(...input)), late])); }
  catch { return {}; }
  finally { clearTimeout(timer); }
}

const orderDigest = order => sha256(canonicalJson(order));

function registrySnapshot(bindings, orgId, scope) {
  if (!bindings || types.isProxy(bindings) || typeof bindings !== 'object') reject('INVALID_MAPPING');
  const result = {};
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(bindings))) {
    if (!Object.hasOwn(descriptor, 'value') || !safeId(name) || name.length > 128) reject('INVALID_MAPPING');
    const binding = descriptor.value;
    if (!binding || types.isProxy(binding) || typeof binding !== 'object') reject('INVALID_MAPPING');
    const fields = Object.getOwnPropertyDescriptors(binding);
    if (!Object.hasOwn(fields.revision || {}, 'value') || !Object.hasOwn(fields.describe || {}, 'value')
        || !safeId(fields.revision.value) || fields.revision.value.length > 128
        || typeof fields.describe.value !== 'function' || types.isProxy(fields.describe.value)) reject('INVALID_MAPPING');
    const { amount, businessKey } = amountBinding(fields);
    const receipt = fields.ownerReceipt;
    const delegation = fields.delegation?.value;
    if (fields.delegation && (!Object.hasOwn(fields.delegation, 'value') || typeof delegation !== 'function' || types.isProxy(delegation))) reject('INVALID_MAPPING');
    let ownerReceipt;
    if (receipt) {
      if (!Object.hasOwn(receipt, 'value') || !receipt.value || types.isProxy(receipt.value)
          || ![Object.prototype, null].includes(Object.getPrototypeOf(receipt.value))) reject('INVALID_MAPPING');
      const properties = Object.getOwnPropertyDescriptors(receipt.value);
      const custom = Object.hasOwn(properties, 'customTarget');
      const required = [custom ? 'customTarget' : 'resourceId', 'publicKey', 'query'];
      const connected = Object.hasOwn(properties, 'connector');
      const optional = custom ? [] : connected ? ['schemaVersion', 'connector', 'visibilityMs', 'timeoutMs', 'reviewerId'] : ['schemaVersion'];
      if (required.some(key => !Object.hasOwn(properties, key))
          || Reflect.ownKeys(properties).some(key => ![...required, ...optional].includes(key)
            || !Object.hasOwn(properties[key], 'value'))) reject('INVALID_MAPPING');
      const { publicKey, query, connector, reviewerId } = receipt.value;
      let { resourceId, timeoutMs = 5000 } = receipt.value;
      if (connected && (typeof connector !== 'string' || !Object.hasOwn(targetConnectors, connector))) reject('INVALID_MAPPING');
      const profile = connected ? targetConnectors[connector] : null;
      const requiredSchema = profile?.evidenceClass === 'keyed_readback' ? KEYED_READBACK_SCHEMA : OWNER_CLOSURE_RECEIPT_SCHEMA;
      let { schemaVersion = connected ? requiredSchema : OWNER_RECEIPT_SCHEMA } = receipt.value;
      let target, customTarget;
      if (custom) {
        customTarget = jsonSnapshot(receipt.value.customTarget, 65536, 16384);
        if (!customTarget || Object.keys(customTarget).length !== 2 || fields.recovery) reject('INVALID_MAPPING');
        const plan = approvedPlan(customTarget.plan, customTarget.pins);
        target = customMarker(plan, scope);
        if (plan.orgId !== orgId || target.tool !== name || !safeId(target.reviewerId)
            || target.reviewerId.length > 64) reject('INVALID_MAPPING');
        resourceId = plan.spec.resourceId;
        timeoutMs = target.timeoutMs;
        schemaVersion = CUSTOM_RECEIPT_SCHEMA;
      } else if (connected) {
        if (!safeId(reviewerId) || reviewerId.length > 64 || schemaVersion !== requiredSchema || fields.recovery) reject('INVALID_MAPPING');
        const visibilityMs = properties.visibilityMs ? receipt.value.visibilityMs : profile.visibilityMs;
        if (!validWindow(visibilityMs) || !validWindow(timeoutMs) || timeoutMs > 5000) reject('INVALID_MAPPING');
        target = Object.freeze({ connector, visibilityMs, reviewerId });
      }
      const signer = ownerReceiptKey(publicKey);
      if (!signer || !safeId(resourceId) || resourceId.length > 128 || typeof query !== 'function' || types.isProxy(query)
          || (!connected && !custom && ![OWNER_RECEIPT_SCHEMA, OWNER_CLOSURE_RECEIPT_SCHEMA].includes(schemaVersion))) reject('INVALID_MAPPING');
      const resource = Object.freeze({ resource_id: resourceId, key_id: signer.id,
        ...(schemaVersion !== OWNER_RECEIPT_SCHEMA ? { receipt_schema: schemaVersion } : {}) });
      ownerReceipt = Object.freeze({ resource, publicKey, query, target, timeoutMs, customTarget });
    }
    let documentClaim;
    if (fields.documentClaim) {
      try { documentClaim = jsonSnapshot(fields.documentClaim.value, 1024); } catch { reject('INVALID_MAPPING'); }
      if (!validDocumentMapping(documentClaim) || ownerReceipt?.resource.receipt_schema !== OWNER_CLOSURE_RECEIPT_SCHEMA
          || fields.recovery) reject('INVALID_MAPPING');
    }
    const principalDelegation = principalDelegationBinding(fields.principalDelegation);
    let coverage;
    if (fields.coverage) {
      if (!principalDelegation || !Object.hasOwn(fields.coverage, 'value')) reject('INVALID_MAPPING');
      coverage = jsonSnapshot(fields.coverage.value, 1024);
      if (!validCoverageBinding(coverage)) reject('INVALID_MAPPING');
    }
    const recovery = recoveryAdapter(fields.recovery);
    if (principalDelegation && ((ownerReceipt && ownerReceipt.resource.resource_id !== principalDelegation.resourceId)
        || (recovery && recovery.resourceId !== principalDelegation.resourceId))) reject('INVALID_MAPPING');
    const order = orderBinding(fields.order, { ownerReceipt, recovery });
    Object.defineProperty(result, name, { value: Object.freeze({ revision: fields.revision.value,
      describe: fields.describe.value, amount, businessKey, ownerReceipt, documentClaim, delegation, principalDelegation, coverage, recovery, order }), enumerable: true });
  }
  return Object.freeze(result);
}

function publicError(error) {
  if (error instanceof GovernedToolError) throw error;
  if (error?.name === 'OperationJournalError' && /^(CONFLICT|JOURNAL_[A-Z_]+)$/.test(error.code)) {
    reject(error.code, null, error.field ? { field: error.field } : null);
  }
  reject('OUTCOME_UNKNOWN');
}

function checkPrior(prior, record) {
  for (const field of ['inputDigest', 'bindingDigest', 'actionId']) {
    if (prior[field] !== record[field]) reject('CONFLICT', null, { field });
  }
}

function authorityRecord(record, { context, marker, recovery }) {
  return record && { ...record, recovery, nativeAmount: context.native_amount,
    delegationDigest: context.business_authority_assertion && sha256(canonicalJson(context.business_authority_assertion.claims)),
    target: marker.target, document: marker.document, orderDigest: marker.order_digest, revocationEntry: marker.revocation_entry,
    principalTarget: marker.principal_delegation, nativeResource: context.native_resource };
}

async function queryOwner({ query, target, timeoutMs }, request, callerSignal) {
  const deadline = new AbortController();
  const signal = callerSignal ? AbortSignal.any([deadline.signal, callerSignal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  let subscription;
  try {
    if (signal.aborted) return {};
    const stopped = new Promise(resolve => { subscription = addAbortListener(signal, () => resolve(null)); });
    const pending = Promise.resolve().then(() => query(Object.freeze({ ...request, signal })));
    const receipt = await Promise.race([pending, stopped]);
    return signal.aborted ? { timedOut: true } : { response: jsonSnapshot(receipt, target ? 65536 : 8192) };
  } catch { return { timedOut: signal.aborted }; }
  finally {
    clearTimeout(timer);
    subscription?.[Symbol.dispose]();
  }
}

function ownerScope(resource, orgId, actionId) {
  const { receipt_schema: _schema, ...scope } = resource;
  return { ...scope, org_id: orgId, action_id: actionId };
}

// Both the original caller and a document successor must inspect the full
// target result set before submitting a receipt for the winning action.
async function readOwner(adapter, scope, invocation, signal, since, previous) {
  const { target } = adapter;
  if (adapter.customTarget) {
    const { response, timedOut } = await queryOwner(adapter, { action: scope }, signal);
    if (timedOut) return { state: 'verify_timeout' };
    if (response?.kind === 'signed') return { receipt: response.receipt };
    return { state: response?.kind === 'open' && pendingStates.includes(response.state) ? response.state : 'unconfirmed' };
  }
  const request = target ? { ...scope, operationId: invocation.record.operationId,
    ...(targetConnectors[target.connector].includeVisibilityDeadline ? { visibleAt: since + target.visibilityMs } : {}),
    lookupKey: targetLookupKey(target.connector, invocation.params.arguments) } : scope;
  const { response, timedOut } = await queryOwner(adapter, request, signal);
  if (timedOut) return { state: 'verify_timeout' };
  return target ? inspectTarget(response, request, target, since, previous) : { receipt: response };
}

export function createGovernedTools({ config: rawConfig, namespace, journalPath, bindings: rawBindings,
  journalOptions = {}, initializeJournal = false } = {}) {
  if (Number(process.versions.node.split('.')[0]) !== 24) reject('NODE_24_REQUIRED');
  const config = checkedConfig(rawConfig), scope = scopeFor(config, namespace), bindings = registrySnapshot(rawBindings, config.orgId, scope);
  const storage = jsonSnapshot(journalOptions);
  if (typeof initializeJournal !== 'boolean' || !storage || Array.isArray(storage) || typeof storage !== 'object'
      || Object.keys(storage).some(key => !['maxOperations', 'busyTimeoutMs'].includes(key))) reject('INVALID_CONFIGURATION');
  let journal;
  try { journal = new OperationJournal(journalPath, { ...storage, create: initializeJournal }); } catch (error) { publicError(error); }
  let authority;
  try { authority = createStudioAuthority(config, journalPath); } catch { journal.close(); reject('JOURNAL_UNAVAILABLE'); }
  let closed = false, inFlight = 0;
  const local = operationId => journal.get(scope, operationId);
  const status = record => publicStatus(record, config.baseUrl);
  async function bindDelegation(invocation) {
    const { delegation, principalDelegation, coverage } = bindings[invocation.params.name];
    if (!delegation && !principalDelegation) return invocation;
    const { context, record } = invocation;
    const request = Object.freeze({ actionId: record.actionId, inputDigest: record.inputDigest, sessionId: record.sessionId,
      toolUseId: record.toolUseId, operationId: record.operationId, orgId: config.orgId, agentId: config.agentId,
      params: invocation.params, actionType: context.action_type, systemsTouched: context.systems_touched || Object.freeze([]) });
    const additions = {};
    let { marker, summary } = invocation;
    if (delegation) {
      let assertion;
      try { assertion = jsonSnapshot(await delegation(request), 8192); } catch { reject('DELEGATION_REQUIRED'); }
      if (assertion?.claims?.schema_version !== 'osuite.business_authority.v2' || typeof assertion.signature !== 'string') reject('DELEGATION_REQUIRED');
      additions.business_authority_assertion = assertion;
    }
    if (principalDelegation) {
      const resourceId = principalDelegation.resourceId, objectId = invocation.principalObjectId;
      if (!safeId(objectId) || objectId.length > 128) reject('PRINCIPAL_DELEGATION_OBJECT_MISMATCH');
      let chain;
      try { chain = await principalDelegation.authorize(Object.freeze({ ...request, resourceId, objectId })); }
      catch { reject('PRINCIPAL_DELEGATION_MISSING'); }
      if (chain == null) reject('PRINCIPAL_DELEGATION_MISSING');
      try { chain = jsonSnapshot(chain, 52000); } catch { reject('PRINCIPAL_DELEGATION_INVALID'); }
      const target = { resource_id: resourceId, object_id: objectId, action_type: context.action_type,
        chain_digest: principalDelegationDigest(chain) };
      if (!validPrincipalTarget(target)) reject('PRINCIPAL_DELEGATION_INVALID');
      marker = { ...marker, principal_delegation: target };
      additions.principal_delegation = chain;
      summary = { ...summary, osuite_native_call: marker };
      additions.input_summary = canonicalInputSummary(summary);
    }
    const boundContext = jsonSnapshot({ ...context, ...additions });
    return { ...invocation, context: boundContext, marker, summary, revocationVersion: coverage?.version,
      record: { ...record, contextDigest: sha256(canonicalJson(boundContext)) } };
  }

  // The note has an ID of its own, so the same operation can still run once the
  // order is right. The same mistake twice is one note.
  async function noteRefused({ params, record }, check, orders, signal) {
    if (bindings[params.name].principalDelegation) return;
    try {
      const note = makeInvocation({ config, namespace, bindings, params,
        operationId: `refused_${sha256(canonicalJson([record.operationId, record.inputDigest, orders]))}` });
      const marker = { ...note.marker, order_check: orderCode(check) };
      const context = jsonSnapshot({ ...note.context, input_summary: canonicalInputSummary({ ...note.summary, osuite_native_call: marker }) });
      await authority.noteRefused({ context, marker, record: note.record, signal });
    } catch { /* The call is stopped either way. */ }
  }

  // Compares the call with the order before anybody is asked to approve it. The
  // digest is signed with the call, so an approval holds for this order only.
  async function bindOrder(invocation, signal) {
    const binding = bindings[invocation.params.name].order;
    if (!binding) return invocation;
    const { operationId } = invocation.record;
    const request = Object.freeze({ operationId, params: invocation.params });
    const read = () => askOrder(binding.expected, request);
    const [expected, sent] = await Promise.all([read(), askOrder(binding.sent, request)]);
    const check = compareOrders(expected, sent);
    if (check.state !== 'match') {
      await noteRefused(invocation, check, [expected, sent], signal);
      reject(check.state === 'different' ? 'ORDER_DIFFERENT' : 'ORDER_UNCONFIRMED', status(local(operationId)), { phase: 'request', fields: check.fields });
    }
    const digest = orderDigest(expected);
    const marker = { ...invocation.marker, order_digest: digest };
    const summary = { ...invocation.summary, osuite_native_call: marker };
    const context = jsonSnapshot({ ...invocation.context, input_summary: canonicalInputSummary(summary) });
    return { ...invocation, marker, summary, context, record: { ...invocation.record, contextDigest: sha256(canonicalJson(context)) },
      order: { again: async () => compareOrders(expected, await read()),
        confirm: async result => compareOrders(expected, await askOrder(binding.confirmed, result, request)) } };
  }

  async function bindInvocation(invocation) {
    const bound = await bindDelegation(invocation);
    const { record } = bound;
    const prior = journal.get(record.scope, record.operationId);
    if (!prior || prior.contextDigest === record.contextDigest) return bound;
    // Reproduce the legacy wire bytes only after delegation is bound. Never
    // rewrite the journal or skip the full prepare/getBound comparison.
    const context = jsonSnapshot({ ...bound.context, input_summary: JSON.stringify(bound.summary) });
    const contextDigest = sha256(canonicalJson(context));
    return contextDigest === prior.contextDigest ? { ...bound, context, record: { ...record, contextDigest } } : bound;
  }
  const recoveryStatus = operationId => {
    const child = journal.get(recoveryScope(scope), operationId);
    return child ? Object.freeze({ ...status(child), evidenceDigest: child.errorCode?.startsWith('recovery_')
      ? child.errorCode.slice('recovery_'.length) : null }) : null;
  };
  const combinedStatus = operationId => {
    const parent = status(local(operationId)), recoveryAttempt = recoveryStatus(operationId);
    return Object.freeze({ ...(recoveryAttempt || parent), parent, recoveryAttempt });
  };
  function interruptedRedemption(record) {
    return record.state === 'uncertain_redemption' || record.state === 'redeeming';
  }
  function stopForState(record, resume = false) {
    if (resume && interruptedRedemption(record)) {
      if (record.state === 'redeeming' && Date.now() - record.updatedAt <= MAX_REDEMPTION_MS) reject('OUTCOME_UNKNOWN', status(record));
      return;
    }
    if (record.state === 'completed') reject('ALREADY_COMPLETED', status(record));
    if (Object.hasOwn(terminalCodes, record.state)) reject(terminalCodes[record.state], status(record));
    if (!['prepared', 'held', 'requesting', 'uncertain_request'].includes(record.state)) reject('OUTCOME_UNKNOWN', status(record));
  }
  async function checkUnusedApproval(record, signal, details) {
    const observed = await authority.read(record, signal);
    if (!observed.available || !record.fingerprint || record.fingerprint !== cavaFingerprint(observed.body)
        || observed.action.approval_redeemed_at !== null) return false;
    const { action, body } = observed;
    let terminal = terminalReview(action.status, body.approval?.state);
    if (!terminal) {
      if (action.status !== 'running' || action.timestamp_end != null || body.approval?.state !== 'approved'
          || action.approval_decision !== 'allow' || typeof action.approved_by !== 'string' || !action.approved_by.trim()) return false;
      const approved = Date.parse(action.approved_at), expiry = Date.parse(action.approval_expires_at), now = Date.now();
      if (!Number.isFinite(approved) || approved > now || !Number.isFinite(expiry)) return false;
      if (expiry > now) return true;
      terminal = 'expired';
    }
    if (!journal.settle(record.scope, record.operationId, record.owner, record.state, terminal)) reject('OPERATION_BUSY');
    reject(terminalCodes[terminal], status(journal.get(record.scope, record.operationId)),
      details && { ...details, cause: terminalCodes[terminal] });
  }
  function transitionHeld(record, next, owner) {
    if (!journal.claim(record.scope, record.operationId, ['held'], 'redeeming', owner)
        || !journal.settle(record.scope, record.operationId, owner, 'redeeming', next)) reject('OPERATION_BUSY', status(journal.get(record.scope, record.operationId)));
  }

  async function documentResult(invocation, reconcile = false, signal) {
    const claim = documentRequest(config, invocation);
    if (!claim) reject('DOCUMENT_INVALID');
    const operation = documentOperation(config, invocation);
    const adapter = bindings[invocation.params.name].ownerReceipt;
    const request = async (intent, extra = {}) => {
      const result = await authority.documentRequest({ intent, claim, operation, ...extra }, signal);
      if (!result || Object.keys(claim).some(k => canonicalJson(result[k]) !== canonicalJson(claim[k]))
          || !['open', 'pending', 'committed', 'absent'].includes(result.state)
          || (result.state === 'open' ? result.action_id !== null : !/^act_[a-f0-9]{64}$/.test(result.action_id))) reject('BINDING_MISMATCH');
      return result;
    };
    let result = await request('lookup');
    const expected = { ...claim, action_id: result.action_id };
    const { target } = adapter;
    const { operationId, actionId } = invocation.record;
    const sender = reconcile && target && actionId === result.action_id && local(operationId);
    if (sender && ['dispatching', 'uncertain', 'completed'].includes(sender.state)) {
      // Keep the dispatch fence, conflict state and visibility clock in the
      // sender's journal. Studio saves its closure with the claim atomically.
      if (targetItem(sender)) {
        const evidence = await tools.reconcile(operationId, invocation.params, { signal });
        if (evidence.outcome !== 'unknown' && result.state === 'pending') result = await request('lookup');
      }
    } else if (reconcile && result.state === 'pending' && result.context) {
      if (canonicalJson(result.target ?? null) !== canonicalJson(target ?? null)) reject('BINDING_MISMATCH');
      const verification = result.target_verification;
      const review = verification?.review;
      if (review && review.reviewerId !== target?.reviewerId) reject('BINDING_MISMATCH');
      const scope = { org_id: claim.org_id, resource_id: claim.resource_id, key_id: claim.key_id,
        input_digest: claim.input_digest, action_id: result.action_id, schema_version: OWNER_CLOSURE_RECEIPT_SCHEMA,
        previous_proof_digest: result.context.previous_proof_digest, observation_digest: result.context.observation_digest };
      if (verification?.state !== 'conflict' || review) {
        const since = Date.parse(result.verification_since);
        if (target && !Number.isFinite(since)) reject('BINDING_MISMATCH');
        const { receipt, state } = await readOwner(adapter, scope, invocation, signal, since);
        if (state === 'conflict' && !review) {
          result = await request('conflict', { action_id: expected.action_id });
        } else if (verifyOwnerReceipt(receipt, scope, adapter.publicKey, { startedAt: result.started_at })
            && reviewMatches(review, receipt.claims)) {
          result = await request('confirm', { receipt });
          if (result.state !== receipt.claims.outcome || result.reference !== receipt.claims.resource_reference) reject('BINDING_MISMATCH');
        }
      }
    }
    if (result.action_id !== expected.action_id) reject('BINDING_MISMATCH');
    const final = ['committed', 'absent'].includes(result.state);
    if (final && (!verifyOwnerClosure(result.closure, result.receipt, expected, adapter.publicKey)
        || result.state !== result.receipt.claims.outcome || result.reference !== result.receipt.claims.resource_reference)) {
      reject('BINDING_MISMATCH');
    }
    return Object.freeze({ document: claim.document, state: result.state, actionId: result.action_id,
      repeat: result.repeat, reference: final ? result.reference : null, retryAutomatically: false });
  }

  async function perform(invocation, execute, settings, recovery = null) {
    const { waitMs, signal, aborted } = settings;
    const { scope, operationId } = invocation.record;
    const resource = invocation.context.native_resource;
    const local = operationId => authorityRecord(journal.get(scope, operationId), invocation);
    if (aborted()) reject('ABORTED');
    const started = performance.now(), deadline = started + waitMs, owner = randomUUID();
    let record = journal.prepare(invocation.record), waited = false;
    const waiting = () => reject('AWAITING_APPROVAL', { ...status(local(operationId)), elapsedMs: Math.round(performance.now() - started) });
    while (true) {
      record = local(operationId); stopForState(record, !recovery);
      if (recovery && !['prepared', 'held'].includes(record.state)) reject('OUTCOME_UNKNOWN', status(record));
      if (closed) reject('CLOSED');
      if (aborted()) reject('ABORTED', status(record));
      if (interruptedRedemption(record)) {
        if (!await checkUnusedApproval(record, signal)) reject('OUTCOME_UNKNOWN', status(record));
        if (!journal.recoverHeld(scope, operationId, record.fingerprint, record)) reject('OPERATION_BUSY', status(local(operationId)));
      } else if (record.state !== 'prepared') {
        const observed = await authority.read(record);
        if (!observed.available) reject(record.state !== 'held' ? 'OUTCOME_UNKNOWN'
          : observed.mismatch ? 'BINDING_MISMATCH' : 'CURRENT_AUTHORITY_UNAVAILABLE', status(record));
        const action = observed.action;
        if (['requesting', 'uncertain_request'].includes(record.state)) {
          if (action.status !== 'pending_approval' || action.approval_redeemed_at != null || action.timestamp_end != null) reject('OUTCOME_UNKNOWN', status(record));
          const fingerprint = cavaFingerprint(observed.body);
          if (!fingerprint) reject('OUTCOME_UNKNOWN', status(record));
          if (!journal.recoverHeld(scope, operationId, fingerprint)) reject('OPERATION_BUSY', status(local(operationId)));
          record = local(operationId);
        }
        if (!record.fingerprint || record.fingerprint !== cavaFingerprint(observed.body)) reject('BINDING_MISMATCH', status(record));
        const terminal = terminalReview(action.status, observed.body.approval?.state);
        if (terminal) {
          transitionHeld(record, terminal, owner); stopForState(local(operationId));
        }
        if (action.status === 'pending_approval') {
          if (performance.now() >= deadline) waiting();
          waited = true;
          try { await delay(Math.min(200, deadline - performance.now()), undefined, { signal }); }
          catch { reject('ABORTED', status(record)); }
          continue;
        }
        if (action.status !== 'running' || action.timestamp_end != null || action.approval_redeemed_at != null
            || !action.approved_by || !action.approved_at) reject('OUTCOME_UNKNOWN', status(record));
      }
      // The customer may have changed the order while somebody was deciding.
      if (waited && invocation.order) {
        const again = await invocation.order.again();
        if (again.state === 'different') reject('CONFLICT', status(record), { field: 'order' });
        if (again.state !== 'match') reject('ORDER_UNCONFIRMED', status(record), { phase: 'request', fields: again.fields });
      }
      let admitted;
      try { admitted = await authority.admit(invocation, journal, owner, settings); }
      catch (error) {
        const failed = local(operationId);
        if (!(error instanceof GovernedToolError)) reject('OUTCOME_UNKNOWN', status(failed));
        if (!recovery && failed.state === 'uncertain_redemption' && failed.owner === owner
            && error.details?.phase === 'action_registration' && error.details.httpStatus >= 400) {
          // A rejection may race cancellation. Only a later invocation may use a still-valid approval.
          await checkUnusedApproval(failed, signal, error.details);
        }
        throw new GovernedToolError(error.code, status(failed), error.details);
      }
      // Somebody has to decide, however soon they do.
      if (!admitted) { waited = true; if (performance.now() >= deadline) waiting(); continue; }
      const args = [invocation.params];
      if (resource?.receipt_schema) {
        const actionId = admitted.confirmedActionId ?? admitted.response.action.action_id;
        args.push(Object.freeze(ownerScope(resource, config.orgId, actionId)));
      } else if (admitted.confirmedActionId) {
        args.push(Object.freeze({ action_id: admitted.confirmedActionId }));
      }
      const { target, customTarget } = bindings[invocation.params.name].ownerReceipt || {};
      let dispatchPatch = { errorCode: target ? targetCode(target, Date.now(), 'pending', invocation.marker.document) : null };
      if (recovery) {
        try { dispatchPatch = await recovery.beforeDispatch(local(operationId), admitted); }
        catch (error) {
          journal.settle(scope, operationId, owner, admitted.phase,
            admitted.phase === 'redeeming' ? 'uncertain_redemption' : 'uncertain_request');
          throw error;
        }
      }
      // No await or user observer between this last check, the durable fence,
      // and invoking the original tool. This is not resource-side atomicity.
      const grantExpiry = admitted.phase === 'redeeming' ? Date.parse(admitted.response.action.approval_expires_at) : Infinity;
      const ruleExpiry = admitted.ruleExpiresAt == null ? Infinity : Date.parse(admitted.ruleExpiresAt);
      const delegationExpiry = invocation.context.business_authority_assertion ? Date.parse(invocation.context.business_authority_assertion.claims.expires_at) : Infinity;
      const principalExpiry = invocation.marker.principal_delegation
        ? Date.parse(admitted.response.action.action_envelope.principal_evidence.expires_at) : Infinity;
      const current = () => performance.now() < admitted.dispatchDeadline && Date.now() < Math.min(grantExpiry, ruleExpiry, delegationExpiry, principalExpiry)
        && (!recovery || recovery.fresh());
      if (aborted() || closed || !current()) {
        journal.settle(scope, operationId, owner, admitted.phase,
          admitted.phase === 'redeeming' ? 'uncertain_redemption' : 'uncertain_request');
        reject(aborted() ? 'ABORTED' : 'OUTCOME_UNKNOWN', status(local(operationId)));
      }
      if (!journal.settle(scope, operationId, owner, admitted.phase, 'dispatching', dispatchPatch)) reject('OPERATION_BUSY', status(local(operationId)));
      // Durable local I/O can outlive the admission, even without an await.
      if (aborted() || closed || !current()) {
        try { journal.settle(scope, operationId, owner, 'dispatching', 'uncertain'); }
        catch { /* The committed dispatch fence still forbids replay if cleanup cannot write. */ }
        reject(aborted() ? 'ABORTED' : 'OUTCOME_UNKNOWN', status(local(operationId)));
      }
      let result, resultDigest = null, state = 'completed', thrown = false, failed = false;
      try { result = await execute(...args); }
      catch { thrown = true; state = 'uncertain'; }
      if (!thrown) {
        if (result !== null && typeof result === 'object') {
          if (types.isProxy(result)) state = 'uncertain';
          else {
            const errorFlag = Object.getOwnPropertyDescriptor(result, 'isError');
            if (errorFlag && (!Object.hasOwn(errorFlag, 'value') || ![false, undefined].includes(errorFlag.value))) state = 'uncertain';
            failed = errorFlag?.value === true;
          }
        }
        try {
          const value = jsonSnapshot(result);
          resultDigest = sha256(canonicalJson(value));
          if (value?.isError === true) { state = 'uncertain'; failed = true; }
        } catch { if (recovery || target) state = 'uncertain'; /* Recovery cannot claim success from opaque output. */ }
      }
      // Some targets require a separate read even after a clean return.
      if (customTarget || (target && targetConnectors[target.connector].requireReadback)) state = 'uncertain';
      let order = null;
      if (invocation.order) {
        // A tool that says it failed proves nothing about the order, and the caller
        // sees that. Any other answer is compared, whatever its form.
        order = thrown || failed ? { state: 'unknown', fields: [] } : await invocation.order.confirm(result);
        if (order.state !== 'match') state = 'uncertain';
      }
      if (!journal.settle(scope, operationId, owner, 'dispatching', state, { resultDigest, reportState: 'uncertain', ...(order ? { errorCode: orderCode(order) } : {}) })) reject('OUTCOME_UNKNOWN', status(local(operationId)));
      let confirmed = false;
      try { confirmed = await authority.report(local(operationId), state, resultDigest, order); } catch { /* Keep the observed native outcome. */ }
      try { if (confirmed) journal.settle(scope, operationId, owner, state, state, { reportState: 'confirmed' }); }
      catch { /* Reporting bookkeeping cannot hide a durably observed native return. */ }
      const unknown = thrown || ((recovery || target) && state !== 'completed');
      if (invocation.marker.document) {
        let confirmation;
        try { confirmation = await documentResult(invocation, true, signal); }
        catch { /* An interrupted lookup never reopens a dispatched claim. */ }
        if (unknown || confirmation?.state !== 'committed' || confirmation.actionId !== invocation.record.actionId) {
          reject('OUTCOME_UNKNOWN', status(local(operationId)), { document: confirmation });
        }
      } else if (unknown) reject('OUTCOME_UNKNOWN', status(local(operationId)));
      if (order?.state === 'different') reject('ORDER_DIFFERENT', status(local(operationId)), { phase: 'result', fields: order.fields });
      if (order?.fields.length) reject('ORDER_UNCONFIRMED', status(local(operationId)), { phase: 'result', fields: order.fields });
      return result;
    }
  }

  async function work(fn) {
    if (closed) reject('CLOSED');
    inFlight++;
    try { return await fn(); } catch (error) { publicError(error); }
    finally {
      inFlight--;
      if (closed && inFlight === 0) journal.close();
    }
  }

  const tools = Object.freeze({
    async registerDocument(params, repeat, authorize) {
      return work(async () => {
        const invocation = makeInvocation({ config, namespace, bindings, operationId: 'registration', params });
        const claim = jsonSnapshot({ ...documentRequest(config, invocation), repeat });
        if (!validRegistration(claim) || typeof authorize !== 'function') reject('DOCUMENT_INVALID');
        let registration;
        try { registration = jsonSnapshot(await authorize(claim), 8192); } catch { reject('DOCUMENT_OWNER_REQUIRED'); }
        const result = await authority.documentRequest({ intent: 'register', claim, registration });
        if (result?.registered !== true) reject('DOCUMENT_UNAVAILABLE');
        return claim;
      });
    },
    async lookupDocument(operationId, params) {
      return work(() => documentResult(makeInvocation({ config, namespace, bindings, operationId, params })));
    },
    async reconcileDocument(operationId, params, options = {}) {
      return work(() => documentResult(makeInvocation({ config, namespace, bindings, operationId, params }),
        true, runOptions(options).signal));
    },
    async checkCoverage() {
      if (closed) reject('CLOSED');
      const report = await checkRevocationCoverage(config);
      for (const [tool, { coverage, principalDelegation }] of Object.entries(bindings)) {
        if (!coverage) {
          report.alarms.push({ tool, reason: 'uncontrolled_tool' });
          continue;
        }
        const { entryId, approvalSource, version } = coverage;
        const row = report.entries.find(item => item.entryId === entryId && item.tool === tool);
        if (!row) report.alarms.push({ entryId, tool, reason: 'missing_entry' });
        else if (row.version !== version || row.approvalSource !== approvalSource
            || row.agentId !== config.agentId || row.resourceId !== principalDelegation.resourceId) {
          report.alarms.push({ entryId, tool, reason: 'binding_mismatch' });
        }
      }
      return { ...report, ok: report.ok && report.alarms.length === 0 };
    },
    /** With requireActionReadback, execute receives the verified Studio action_id in its second argument. */
    async run(operationId, params, execute, options = {}) {
      return work(async () => {
        const invocation = makeInvocation({ config, namespace, bindings, operationId, params });
        if (typeof execute !== 'function' || types.isProxy(execute)) reject('INVALID_EXECUTOR');
        const settings = runOptions(options, true);
        if (settings.aborted()) reject('ABORTED');
        if (settings.reviewActionId) {
          const held = journal.get(invocation.record.scope, operationId);
          if (!held || (held.state !== 'held' && !interruptedRedemption(held)) || held.actionId !== settings.reviewActionId
              || held.actionId !== invocation.record.actionId) reject('CONFLICT');
          if (held.inputDigest !== invocation.record.inputDigest || held.bindingDigest !== invocation.record.bindingDigest) {
            // A diagnostic Guard read cannot claim the journal, redeem or execute.
            const mismatch = await authority.checkReview(await bindDelegation(invocation), settings);
            reject(mismatch ? 'BINDING_MISMATCH' : 'CONFLICT', status(held));
          }
        }
        if (invocation.marker.document) {
          const prior = local(operationId);
          if (prior) {
            checkPrior(prior, invocation.record);
            stopForState(prior, true);
          }
          const document = await documentResult(invocation, false, settings.signal);
          if (document.state !== 'open') {
            // This operation made the claim, so its approval is spent.
            if (prior && document.actionId === prior.actionId) stopForState(prior);
            reject('DOCUMENT_CLAIMED', status(prior), { document });
          }
        }
        const { order } = bindings[invocation.params.name], prior = order && local(operationId);
        if (prior) { checkPrior(prior, invocation.record); stopForState(prior, true); }
        return perform(await bindInvocation(await bindOrder(invocation, settings.signal)), execute, settings);
      });
    },
    async recover(operationId, params, options = {}) {
      return work(async () => {
        const parent = makeInvocation({ config, namespace, bindings, operationId, params });
        const settings = runOptions(options);
        if (settings.aborted()) reject('ABORTED');
        const { recovery: adapter, ownerReceipt } = bindings[parent.params.name];
        const boundParent = await bindInvocation(parent);
        const record = journal.getBound(boundParent.record);
        if (!adapter || ownerReceipt?.resource.receipt_schema === OWNER_CLOSURE_RECEIPT_SCHEMA) reject('RECOVERY_UNSUPPORTED', status(record));
        if (!record) reject('RECOVERY_UNAVAILABLE');
        if (record.state !== 'uncertain') { stopForState(record); reject('RECOVERY_UNAVAILABLE', status(record)); }
        const { invocation: childInvocation, request } = makeRecoveryInvocation(parent, adapter);
        const invocation = await bindInvocation(childInvocation);
        try {
          const child = journal.get(invocation.record.scope, operationId);
          if (child) {
            journal.prepare(invocation.record);
            stopForState(child);
            if (!['prepared', 'held'].includes(child.state)) reject('OUTCOME_UNKNOWN');
          }
          await checkRecoveryAuthority(authority, authorityRecord(record, boundParent));
          const initial = await observeEvidence(adapter, request);
          let evidence, authorityExpiresAt = Infinity;
          const recovery = {
            async beforeDispatch(child, admitted) {
              evidence = await observeEvidence(adapter, request);
              await checkRecoveryAuthority(authority, authorityRecord(local(operationId), boundParent));
              authorityExpiresAt = await checkRecoveryAuthority(authority, child, admitted);
              return { errorCode: `recovery_${sha256(canonicalJson({ initial, revalidated: evidence }))}` };
            },
            fresh() {
              try { validateEvidence(evidence, request.binding); return Date.now() < authorityExpiresAt; } catch { return false; }
            },
          };
          return await perform(invocation, native => adapter.execute(native,
            Object.freeze({ binding: request.binding, evidence })), settings, recovery);
        } catch (error) {
          if (error instanceof GovernedToolError) throw new GovernedToolError(error.code, combinedStatus(operationId));
          throw error;
        }
      });
    },
    async status(operationId) {
      return work(async () => {
        if (!safeId(operationId) || operationId.length > 128) reject('INVALID_OPERATION_ID');
        const record = local(operationId);
        if (!record) return null;
        const observed = await authority.read(record);
        let failureCode = observed.mismatch ? 'BINDING_MISMATCH' : observed.available ? null : 'CURRENT_AUTHORITY_UNAVAILABLE';
        // Refine held-call guidance without changing durable execution state.
        if (!failureCode && record.state === 'held') {
          const terminal = terminalReview(observed.action.status, observed.body?.approval?.state);
          if (terminal) failureCode = terminalCodes[terminal];
        }
        const attempt = recoveryStatus(operationId);
        const legacyReceipt = observed.body?.owner_receipt?.claims?.schema_version === OWNER_RECEIPT_SCHEMA
          ? observed.body.owner_receipt : null;
        return Object.freeze({ ...publicStatus(record, config.baseUrl, failureCode), ...(attempt ? { recoveryAttempt: attempt } : {}),
          ...(legacyReceipt ? { ownerReceipt: legacyReceipt } : {}), remote: Object.freeze({ available: observed.available,
          status: observed.available ? observed.action.status : null, bindingMismatch: observed.mismatch === true }) });
      });
    },
    async listUnresolved() {
      return work(() => journal.pendingTargets(scope).map(targetItem).filter(Boolean).sort((a, b) => a.since - b.since));
    },
    async verifyUnresolved(loadParams, options = {}) {
      if (typeof loadParams !== 'function' || types.isProxy(loadParams)) reject('INVALID_OPTIONS');
      const settings = runOptions(options);
      const results = [];
      for (const item of await tools.listUnresolved()) {
        if (settings.aborted()) reject('ABORTED');
        const { operationId } = item;
        try {
          const params = await loadParams(Object.freeze(item));
          results.push(await tools.reconcile(operationId, params, options));
        } catch (error) {
          if (settings.aborted()) reject('ABORTED');
          if (closed) reject('CLOSED');
          results.push({ operationId, outcome: 'unknown', verification: item,
            code: error instanceof GovernedToolError ? error.code : 'INPUT_UNAVAILABLE' });
        }
      }
      return results;
    },
    async reconcile(operationId, params, options = {}) {
      return work(async () => {
        const invocation = makeInvocation({ config, namespace, bindings, operationId, params });
        const adapter = bindings[invocation.params.name].ownerReceipt;
        const localRecord = local(operationId);
        if (localRecord) checkPrior(localRecord, invocation.record);
        if (!adapter || !localRecord) reject('OWNER_RECONCILIATION_UNAVAILABLE', status(localRecord));
        const settings = runOptions(options);
        const { target } = adapter;
        const queued = targetItem(localRecord);
        const unknown = { ...status(localRecord), outcome: 'unknown', ...(queued ? { verification: queued } : {}) };
        if (settings.aborted()) reject('ABORTED', status(localRecord));
        if (!['dispatching', 'uncertain', 'completed'].includes(localRecord.state)) return unknown;
        const nativeResource = invocation.context.native_resource;
        const schema = nativeResource.receipt_schema;
        const record = { ...localRecord, nativeResource, nativeAmount: invocation.context.native_amount,
          target, document: invocation.marker.document, revocationEntry: invocation.marker.revocation_entry };
        const expected = ownerScope(nativeResource, config.orgId, record.actionId);
        const storedScope = schema === KEYED_READBACK_SCHEMA
          ? { ...expected, receipt_schema: schema, operation_digest: invocation.marker.operation_digest,
            lookupKey: targetLookupKey(target.connector, invocation.params.arguments) } : expected;
        const observed = await authority.read(record);
        if (!observed.available || settings.aborted()) return unknown;
        const startedAt = observed.action.timestamp_start;
        const context = observed.body.owner_closure_context;
        if (schema && (!/^sha256:[a-f0-9]{64}$/.test(context?.previous_proof_digest || '')
            || !/^[a-f0-9]{64}$/.test(context?.observation_digest || '') || !Number.isFinite(Date.parse(startedAt)))) return unknown;
        const queryScope = { ...expected, ...(schema ? { schema_version: schema,
          previous_proof_digest: context.previous_proof_digest, observation_digest: context.observation_digest } : {}) };
        const custom = adapter.customTarget;
        const dispatch = custom && targetItem(localRecord, true);
        if (custom && !dispatch) return unknown;
        const action = custom && targetAction(invocation.marker, nativeResource, config.orgId, record.actionId,
          operationId, invocation.params.arguments, context);
        const validReceipt = receipt => custom
          ? verifyTargetReceipt({ ...custom, receipt, action, keys: [{ resource_id: nativeResource.resource_id,
            evidence_class: 'keyed_readback', public_key: adapter.publicKey }] })
            && receipt.claims.scan_start_ms >= dispatch.since && receipt.claims.observed_ms <= Date.now()
            && (receipt.claims.outcome !== 'absent' || receipt.claims.scan_start_ms > dispatch.since + target.visibilityMs)
          : verifyOwnerReceipt(receipt, queryScope, adapter.publicKey, { startedAt });
        const validStored = body => schema
          ? body?.owner_receipt?.claims?.observation_digest === context.observation_digest
            && body?.owner_closure?.original?.timestamp_start === new Date(startedAt).toISOString()
            && (custom ? validReceipt(body.owner_receipt)
              && sha256(canonicalJson(body.owner_closure.original)) === context.observation_digest
              && canonicalJson(body.owner_closure) === canonicalJson(buildOwnerClosure(body.owner_receipt.claims, body.owner_closure.original))
              : verifyOwnerClosure(body.owner_closure, body.owner_receipt, storedScope, adapter.publicKey))
          : validReceipt(body?.owner_receipt);
        let body = observed.body;
        const stored = validStored(body);
        const afterClosure = stored && target && !custom && targetConnectors[target.connector].recheckStored;
        const item = queued ?? (afterClosure && targetItem(localRecord, true));
        const review = body.target_verification?.review;
        const conflict = afterClosure ? item?.state === 'conflict'
          : ['conflict', 'reviewed'].includes(item?.state) || body.target_verification?.state === 'conflict';
        if (target && review && review.reviewerId !== target.reviewerId) return unknown;
        const update = state => journal.updateTarget(scope, operationId, record.errorCode, targetCode(target, item.since, state, record.document));
        async function pending(state, details) {
          if (!item || settings.aborted()) return unknown;
          const next = conflict ? 'conflict' : state;
          // Studio closures are historical. Keep later exceptions in the
          // durable worker queue without trying to amend the original proof.
          if (update(review && !afterClosure ? 'reviewed' : next) && !afterClosure && body.target_verification?.state !== next) {
            // A dropped report is retried on the next read. The journal remains authoritative locally.
            await authority.reportVerification(record.actionId, next).catch(() => false);
          }
          const verification = targetItem(local(operationId));
          return { ...unknown, verification,
            ...(!conflict && verification?.state === state ? details : {}) };
        }
        if (target && conflict && (!review || afterClosure)) return pending('conflict');
        const since = target && item ? Math.max(item.since, Date.parse(observed.action.timestamp_end) || 0) : null;
        if (afterClosure) {
          if (!item) return unknown;
          const before = body.owner_receipt.claims.readback;
          const fresh = await readOwner(adapter, { ...queryScope, operationId }, invocation, settings.signal, since, before);
          if (settings.aborted()) return unknown;
          if (!validReceipt(fresh.receipt)) return pending(fresh.state || 'unconfirmed', fresh.details);
          const after = fresh.receipt.claims.readback;
          if (Object.keys(before).some(k => k !== 'request_id' && before[k] !== after[k])) return pending('conflict');
        } else if (!stored) {
          if (target && !item) return unknown;
          const result = await readOwner(adapter, action || { ...queryScope, operationId }, invocation, settings.signal, since);
          if (settings.aborted()) return unknown;
          const submitted = result.receipt;
          if (!validReceipt(submitted) || (target && !reviewMatches(review, submitted.claims))) {
            return pending(result.state || 'unconfirmed', result.details);
          }
          if (target && local(operationId).errorCode !== record.errorCode) return unknown;
          body = await authority.closeOwnerOutcome(record, submitted);
          if (custom && body?.code === 'CUSTOM_TARGET_REVOKED') return { ...unknown, code: body.code };
          if (!validStored(body) || body.owner_receipt.claims.outcome !== submitted.claims.outcome
              || body.owner_receipt.claims.resource_reference !== submitted.claims.resource_reference
              || body.owner_receipt.claims.previous_proof_digest !== submitted.claims.previous_proof_digest) return unknown;
        }
        if (target) {
          const claims = body.owner_receipt.claims;
          if (!reviewMatches(review, claims) || (!custom && claims.outcome === 'absent' && item
              && (Date.now() < since + target.visibilityMs || Date.parse(claims.observed_at) < since + target.visibilityMs))) return unknown;
          if (item && !update(claims.outcome)) return unknown;
        }
        return Object.freeze({ ...status(localRecord), outcome: body.owner_receipt.claims.outcome, ownerReceipt: body.owner_receipt,
          ...(schema ? { ownerClosure: body.owner_closure } : {}) });
      });
    },
    close() { if (!closed) { closed = true; if (inFlight === 0) journal.close(); } },
  });
  return tools;
}
