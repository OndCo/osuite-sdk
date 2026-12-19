import { createPrivateKey, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { types } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, safeId, sha256, validatedBaseUrl } from '../runtime/protocol.mjs';
import { terminalReview } from '../approvalStatus.mjs';
import { cavaFingerprint } from '../runtime/admission.mjs';
import { OperationJournal } from './journal.mjs';
import { createStudioAuthority } from './authority.mjs';
import { amountBinding, GovernedToolError, jsonSnapshot, makeInvocation, publicStatus, reject, scopeFor } from './contract.mjs';
import { recoveryAdapter, recoveryScope, makeRecoveryInvocation, observeEvidence, validateEvidence, checkRecoveryAuthority } from './recovery.mjs';
import { ownerReceiptKey, verifyOwnerClosure, verifyOwnerReceipt, OWNER_CLOSURE_RECEIPT_SCHEMA, OWNER_RECEIPT_SCHEMA } from './owner-receipt.mjs';
import { validNativePath } from './amount.mjs';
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

function registrySnapshot(bindings) {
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
      const required = ['resourceId', 'publicKey', 'query'];
      if (required.some(key => !Object.hasOwn(properties, key))
          || Reflect.ownKeys(properties).some(key => ![...required, 'schemaVersion'].includes(key)
            || !Object.hasOwn(properties[key], 'value'))) reject('INVALID_MAPPING');
      const { resourceId, publicKey, query, schemaVersion = OWNER_RECEIPT_SCHEMA } = receipt.value;
      const signer = ownerReceiptKey(publicKey);
      if (!signer || !safeId(resourceId) || resourceId.length > 128 || typeof query !== 'function' || types.isProxy(query)
          || ![OWNER_RECEIPT_SCHEMA, OWNER_CLOSURE_RECEIPT_SCHEMA].includes(schemaVersion)) reject('INVALID_MAPPING');
      const resource = Object.freeze({ resource_id: resourceId, key_id: signer.id,
        ...(schemaVersion === OWNER_CLOSURE_RECEIPT_SCHEMA ? { receipt_schema: schemaVersion } : {}) });
      ownerReceipt = Object.freeze({ resource, publicKey, query });
    }
    const principalDelegation = principalDelegationBinding(fields.principalDelegation);
    const recovery = recoveryAdapter(fields.recovery);
    if (principalDelegation && ((ownerReceipt && ownerReceipt.resource.resource_id !== principalDelegation.resourceId)
        || (recovery && recovery.resourceId !== principalDelegation.resourceId))) reject('INVALID_MAPPING');
    Object.defineProperty(result, name, { value: Object.freeze({ revision: fields.revision.value,
      describe: fields.describe.value, amount, businessKey, ownerReceipt, delegation, principalDelegation, recovery }), enumerable: true });
  }
  return Object.freeze(result);
}

function publicError(error) {
  if (error instanceof GovernedToolError) throw error;
  if (error?.name === 'OperationJournalError' && /^(CONFLICT|JOURNAL_[A-Z_]+)$/.test(error.code)) reject(error.code);
  reject('OUTCOME_UNKNOWN');
}

async function queryOwner(query, request, callerSignal) {
  const deadline = new AbortController();
  const signal = callerSignal ? AbortSignal.any([deadline.signal, callerSignal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), 5000);
  let subscription;
  try {
    if (signal.aborted) return null;
    const stopped = new Promise(resolve => { subscription = addAbortListener(signal, () => resolve(null)); });
    const pending = Promise.resolve().then(() => query(Object.freeze({ ...request, signal })));
    const receipt = await Promise.race([pending, stopped]);
    return signal.aborted ? null : jsonSnapshot(receipt, 8192);
  } catch { return null; }
  finally {
    clearTimeout(timer);
    subscription?.[Symbol.dispose]();
  }
}

function ownerScope(resource, orgId, actionId) {
  const { receipt_schema: _schema, ...scope } = resource;
  return { ...scope, org_id: orgId, action_id: actionId };
}

export function createGovernedTools({ config: rawConfig, namespace, journalPath, bindings: rawBindings,
  journalOptions = {}, initializeJournal = false } = {}) {
  if (Number(process.versions.node.split('.')[0]) !== 24) reject('NODE_24_REQUIRED');
  const config = checkedConfig(rawConfig), scope = scopeFor(config, namespace), bindings = registrySnapshot(rawBindings);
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
    const { delegation, principalDelegation } = bindings[invocation.params.name];
    if (!delegation && !principalDelegation) return invocation;
    const { context, record } = invocation;
    const request = Object.freeze({ actionId: record.actionId, inputDigest: record.inputDigest, sessionId: record.sessionId,
      toolUseId: record.toolUseId, operationId: record.operationId, orgId: config.orgId, agentId: config.agentId,
      params: invocation.params, actionType: context.action_type, systemsTouched: context.systems_touched || Object.freeze([]) });
    const additions = {};
    let marker = invocation.marker;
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
      additions.input_summary = JSON.stringify({ ...JSON.parse(context.input_summary), osuite_native_call: marker });
      if (additions.input_summary.length > 4000) reject('INVALID_MAPPING');
    }
    const boundContext = jsonSnapshot({ ...context, ...additions });
    return { ...invocation, context: boundContext, marker,
      record: { ...record, contextDigest: sha256(canonicalJson(boundContext)) } };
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
  function stopForState(record) {
    if (record.state === 'completed') reject('ALREADY_COMPLETED', status(record));
    if (Object.hasOwn(terminalCodes, record.state)) reject(terminalCodes[record.state], status(record));
    if (!['prepared', 'held', 'requesting', 'uncertain_request'].includes(record.state)) reject('OUTCOME_UNKNOWN', status(record));
  }
  function transitionHeld(record, next, owner) {
    if (!journal.claim(record.scope, record.operationId, ['held'], 'redeeming', owner)
        || !journal.settle(record.scope, record.operationId, owner, 'redeeming', next)) reject('OPERATION_BUSY', status(journal.get(record.scope, record.operationId)));
  }

  async function perform(invocation, execute, settings, recovery = null) {
    const { waitMs, signal, aborted } = settings;
    const { scope, operationId } = invocation.record;
    const resource = invocation.context.native_resource;
    const local = operationId => {
      const record = journal.get(scope, operationId);
      return record && { ...record, recovery: invocation.recovery, nativeAmount: invocation.context.native_amount,
        delegationDigest: invocation.context.business_authority_assertion && sha256(canonicalJson(invocation.context.business_authority_assertion.claims)),
        principalTarget: invocation.marker.principal_delegation,
        nativeResource: invocation.context.native_resource };
    };
    if (aborted()) reject('ABORTED');
    const started = performance.now(), deadline = started + waitMs, owner = randomUUID();
    let record = journal.prepare(invocation.record);
    const waiting = () => reject('AWAITING_APPROVAL', { ...status(local(operationId)), elapsedMs: Math.round(performance.now() - started) });
    while (true) {
      record = local(operationId); stopForState(record);
      if (recovery && !['prepared', 'held'].includes(record.state)) reject('OUTCOME_UNKNOWN', status(record));
      if (closed) reject('CLOSED');
      if (aborted()) reject('ABORTED', status(record));
      if (record.state !== 'prepared') {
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
          try { await delay(Math.min(200, deadline - performance.now()), undefined, { signal }); }
          catch { reject('ABORTED', status(record)); }
          continue;
        }
        if (action.status !== 'running' || action.timestamp_end != null || action.approval_redeemed_at != null
            || !action.approved_by || !action.approved_at) reject('OUTCOME_UNKNOWN', status(record));
      }
      let admitted;
      try { admitted = await authority.admit(invocation, journal, owner, settings); }
      catch (error) {
        if (error instanceof GovernedToolError) throw new GovernedToolError(error.code, status(local(operationId)), error.details);
        reject('OUTCOME_UNKNOWN', status(local(operationId)));
      }
      if (!admitted) { if (performance.now() >= deadline) waiting(); continue; }
      const args = [invocation.params];
      if (resource?.receipt_schema === OWNER_CLOSURE_RECEIPT_SCHEMA) {
        const actionId = admitted.confirmedActionId ?? admitted.response.action.action_id;
        args.push(Object.freeze(ownerScope(resource, config.orgId, actionId)));
      } else if (admitted.confirmedActionId) {
        args.push(Object.freeze({ action_id: admitted.confirmedActionId }));
      }
      let dispatchPatch = {};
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
      let result, resultDigest = null, state = 'completed', thrown = false;
      try { result = await execute(...args); }
      catch { thrown = true; state = 'uncertain'; }
      if (!thrown) {
        if (result !== null && typeof result === 'object') {
          if (types.isProxy(result)) state = 'uncertain';
          else {
            const errorFlag = Object.getOwnPropertyDescriptor(result, 'isError');
            if (errorFlag && (!Object.hasOwn(errorFlag, 'value') || errorFlag.value !== false)) state = 'uncertain';
          }
        }
        try {
          const value = jsonSnapshot(result);
          resultDigest = sha256(canonicalJson(value));
          if (value?.isError === true) state = 'uncertain';
        } catch { if (recovery) state = 'uncertain'; /* Recovery cannot claim success from opaque output. */ }
      }
      if (!journal.settle(scope, operationId, owner, 'dispatching', state, { resultDigest, reportState: 'uncertain' })) reject('OUTCOME_UNKNOWN', status(local(operationId)));
      let confirmed = false;
      try { confirmed = await authority.report(local(operationId), state, resultDigest); } catch { /* Keep the observed native outcome. */ }
      try { if (confirmed) journal.settle(scope, operationId, owner, state, state, { reportState: 'confirmed' }); }
      catch { /* Reporting bookkeeping cannot hide a durably observed native return. */ }
      if (thrown || (recovery && state !== 'completed')) reject('OUTCOME_UNKNOWN', status(local(operationId)));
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

  return Object.freeze({
    /** With requireActionReadback, execute receives the verified Studio action_id in its second argument. */
    async run(operationId, params, execute, options = {}) {
      return work(async () => {
        const invocation = makeInvocation({ config, namespace, bindings, operationId, params });
        if (typeof execute !== 'function' || types.isProxy(execute)) reject('INVALID_EXECUTOR');
        const settings = runOptions(options, true);
        if (settings.aborted()) reject('ABORTED');
        if (settings.reviewActionId) {
          const held = journal.get(invocation.record.scope, operationId);
          if (!held || held.state !== 'held' || held.actionId !== settings.reviewActionId
              || held.actionId !== invocation.record.actionId) reject('CONFLICT');
          if (held.inputDigest !== invocation.record.inputDigest || held.bindingDigest !== invocation.record.bindingDigest) {
            // A diagnostic Guard read cannot claim the journal, redeem or execute.
            const mismatch = await authority.checkReview(await bindDelegation(invocation), settings);
            reject(mismatch ? 'BINDING_MISMATCH' : 'CONFLICT', status(held));
          }
        }
        return perform(await bindDelegation(invocation), execute, settings);
      });
    },
    async recover(operationId, params, options = {}) {
      return work(async () => {
        const parent = makeInvocation({ config, namespace, bindings, operationId, params });
        const settings = runOptions(options);
        if (settings.aborted()) reject('ABORTED');
        const { recovery: adapter, ownerReceipt } = bindings[parent.params.name];
        const record = journal.getBound((await bindDelegation(parent)).record);
        if (!adapter || ownerReceipt?.resource.receipt_schema === OWNER_CLOSURE_RECEIPT_SCHEMA) reject('RECOVERY_UNSUPPORTED', status(record));
        if (!record) reject('RECOVERY_UNAVAILABLE');
        if (record.state !== 'uncertain') { stopForState(record); reject('RECOVERY_UNAVAILABLE', status(record)); }
        const { invocation: childInvocation, request } = makeRecoveryInvocation(parent, adapter);
        const invocation = await bindDelegation(childInvocation);
        try {
          const child = journal.get(invocation.record.scope, operationId);
          if (child) {
            journal.prepare(invocation.record);
            stopForState(child);
            if (!['prepared', 'held'].includes(child.state)) reject('OUTCOME_UNKNOWN');
          }
          await checkRecoveryAuthority(authority, record);
          const initial = await observeEvidence(adapter, request);
          let evidence, authorityExpiresAt = Infinity;
          const recovery = {
            async beforeDispatch(child, admitted) {
              evidence = await observeEvidence(adapter, request);
              await checkRecoveryAuthority(authority, local(operationId));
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
    async reconcile(operationId, params, options = {}) {
      return work(async () => {
        const invocation = makeInvocation({ config, namespace, bindings, operationId, params });
        const adapter = bindings[invocation.params.name].ownerReceipt;
        const localRecord = local(operationId);
        if (localRecord && ['inputDigest', 'bindingDigest', 'actionId'].some(key => localRecord[key] !== invocation.record[key])) reject('CONFLICT');
        if (!adapter || !localRecord) reject('OWNER_RECONCILIATION_UNAVAILABLE', status(localRecord));
        const settings = runOptions(options);
        const unknown = { ...status(localRecord), outcome: 'unknown' };
        if (settings.aborted()) reject('ABORTED', status(localRecord));
        if (!['dispatching', 'uncertain', 'completed'].includes(localRecord.state)) return unknown;
        const nativeResource = invocation.context.native_resource;
        const schema = nativeResource.receipt_schema;
        const record = { ...localRecord, nativeResource, nativeAmount: invocation.context.native_amount };
        const expected = ownerScope(nativeResource, config.orgId, record.actionId);
        const observed = await authority.read(record);
        if (!observed.available || settings.aborted()) return unknown;
        const startedAt = observed.action.timestamp_start;
        const context = observed.body.owner_closure_context;
        if (schema && (!/^sha256:[a-f0-9]{64}$/.test(context?.previous_proof_digest || '')
            || !/^[a-f0-9]{64}$/.test(context?.observation_digest || '') || !Number.isFinite(Date.parse(startedAt)))) return unknown;
        const queryScope = { ...expected, ...(schema ? { schema_version: schema,
          previous_proof_digest: context.previous_proof_digest, observation_digest: context.observation_digest } : {}) };
        const validReceipt = receipt => verifyOwnerReceipt(receipt, queryScope, adapter.publicKey, { startedAt });
        const validStored = body => schema
          ? body?.owner_receipt?.claims?.observation_digest === context.observation_digest
            && body?.owner_closure?.original?.timestamp_start === new Date(startedAt).toISOString()
            && verifyOwnerClosure(body.owner_closure, body.owner_receipt, expected, adapter.publicKey)
          : validReceipt(body?.owner_receipt);
        let body = observed.body;
        if (!validStored(body)) {
          const submitted = await queryOwner(adapter.query, { ...queryScope, operationId }, settings.signal);
          if (!validReceipt(submitted) || settings.aborted()) return unknown;
          body = await authority.closeOwnerOutcome(record, submitted);
          if (!validStored(body) || body.owner_receipt.claims.outcome !== submitted.claims.outcome
              || body.owner_receipt.claims.resource_reference !== submitted.claims.resource_reference
              || body.owner_receipt.claims.previous_proof_digest !== submitted.claims.previous_proof_digest) return unknown;
        }
        return Object.freeze({ ...status(localRecord), outcome: body.owner_receipt.claims.outcome, ownerReceipt: body.owner_receipt,
          ...(schema ? { ownerClosure: body.owner_closure } : {}) });
      });
    },
    close() { if (!closed) { closed = true; if (inFlight === 0) journal.close(); } },
  });
}
