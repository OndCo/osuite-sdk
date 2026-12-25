import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonicalJson, isObject, isTransientFailure, safeId, sha256, HOOK_RECORDS_CAPABILITY, HOOK_START_CAPABILITY, RULE_ROLLOUT_CAPABILITY } from './protocol.mjs';

export const POSTURE_SCHEMA = 'osuite.runtime_posture.v1';
const MAX_FRESHNESS_MS = 300000;
const MODE_STRENGTH = { observe: 0, enforce: 1, strict: 2 };
export const OBSERVE_WARNING = 'Observe only: actions are not blocked and approvals are not enforced.';

export function effectiveMode(local, remote) {
  const localWins = !remote || MODE_STRENGTH[local] > MODE_STRENGTH[remote];
  const mode = localWins ? local : remote;
  return { mode, mode_source: localWins ? 'local' : 'remote',
    ...(mode === 'observe' ? { warning: OBSERVE_WARNING } : {}) };
}

const scopeKeys = ['org_id', 'runtime_id', 'agent_id', 'provider', 'connection_id'];

function validAcknowledgement(value, config, now) {
  const binding = value?.device_binding, issued = Date.parse(value?.acknowledged_at), expires = Date.parse(value?.expires_at);
  return value?.schema_version === 'osuite.rule_rollout_client.v1' && value.capability === RULE_ROLLOUT_CAPABILITY
    && isObject(value.scope) && Object.keys(value.scope).length === scopeKeys.length && scopeKeys.every(key => safeId(value.scope[key]))
    && value.scope.runtime_id === config.runtimeId && value.scope.agent_id === config.agentId
    && (!config.orgId || value.scope.org_id === config.orgId) && (!config.provider || value.scope.provider === config.provider)
    && isObject(binding) && safeId(binding.credential_id) && binding.capability === RULE_ROLLOUT_CAPABILITY
    && Number.isSafeInteger(binding.connection_generation) && binding.connection_generation >= 1
    && typeof binding.public_key_fingerprint === 'string' && /^[a-f0-9]{64}$/.test(binding.public_key_fingerprint)
    && Number.isFinite(issued) && Number.isFinite(expires) && issued <= now + 30000 && expires > now
    && expires > issued && expires - issued <= 900000;
}

function matchesAcknowledgement(document, acknowledgement) {
  return (!document.rule_rollout?.mcp_destination_enforced || acknowledgement.mcp_destination_capability === 'guard_actions_recheck_v1')
    && document.credential_id === acknowledgement.device_binding.credential_id
    && document.org_id === acknowledgement.scope.org_id
    && canonicalJson(document.rule_rollout?.scope) === canonicalJson(acknowledgement.scope)
    && document.rule_rollout?.credential_id === acknowledgement.device_binding.credential_id
    && document.rule_rollout?.connection_generation === acknowledgement.device_binding.connection_generation;
}

function preservesRolloutFloor(previous, current) {
  const before = previous?.rule_rollout, after = current?.rule_rollout;
  if (!before?.enabled) return true;
  return after?.enabled === true && canonicalJson(before.scope) === canonicalJson(after.scope)
    && before.credential_id === after.credential_id && after.connection_generation >= before.connection_generation
    && after.version >= before.version && (after.version !== before.version || canonicalJson(before) === canonicalJson(after));
}

function validNegotiation(document, config, now) {
  if (config.ruleRolloutCapability !== RULE_ROLLOUT_CAPABILITY) return true;
  const rollout = document.rule_rollout;
  if (!isObject(rollout) || rollout.schema_version !== 'osuite.rule_rollout_negotiation.v1'
      || rollout.capability !== RULE_ROLLOUT_CAPABILITY || typeof rollout.enabled !== 'boolean') return false;
  if (!rollout.enabled) return true;
  return isObject(rollout.scope) && Object.keys(rollout.scope).length === scopeKeys.length && scopeKeys.every(key => safeId(rollout.scope[key]))
    && rollout.scope.org_id === document.org_id && rollout.scope.runtime_id === config.runtimeId
    && rollout.scope.agent_id === config.agentId && (!config.provider || rollout.scope.provider === config.provider)
    && rollout.credential_id === document.credential_id && Number.isSafeInteger(rollout.connection_generation) && rollout.connection_generation >= 1
    && Number.isSafeInteger(rollout.version) && rollout.version >= 1 && Date.parse(rollout.expires_at) > now
    && rollout.strict_floor === true && document.posture?.mode === 'strict'
    && document.posture?.on_guard_unavailable === 'block' && document.posture?.require_signature === true;
}

export function localPosture(config) {
  return {
    runtime_id: config.runtimeId,
    mode: Object.hasOwn(MODE_STRENGTH, config.mode) ? config.mode : 'enforce',
    on_guard_unavailable: config.guardFailureMode === 'block' || config.mode === 'strict' ? 'block' : 'allow',
    require_signature: config.signatureMode === 'required',
    require_assumption_capture: config.requireAssumptionCapture === true,
    approval_timeout_seconds: config.approvalTimeoutSeconds || 600,
  };
}

function offlinePosture(local, cached) {
  if (!cached) return local;
  return {
    ...cached,
    mode: MODE_STRENGTH[local.mode] > MODE_STRENGTH[cached.mode] ? local.mode : cached.mode,
    on_guard_unavailable: local.on_guard_unavailable === 'block' || cached.on_guard_unavailable === 'block' ? 'block' : 'allow',
    require_signature: local.require_signature || cached.require_signature,
    require_assumption_capture: local.require_assumption_capture || cached.require_assumption_capture,
    approval_timeout_seconds: Math.min(local.approval_timeout_seconds, cached.approval_timeout_seconds),
  };
}

function validDocument(value, config, now, allowExpired = false) {
  if (!isObject(value) || value.schema_version !== POSTURE_SCHEMA || value.runtime_id !== config.runtimeId) return false;
  if (typeof value.org_id !== 'string' || !value.org_id || typeof value.credential_id !== 'string' || !value.credential_id) return false;
  if (config.orgId && config.orgId !== value.org_id) return false;
  if (value.credential_fingerprint !== sha256(config.apiKey || '')) return false;
  if (value.targeting?.agent_id !== config.agentId || (value.targeting?.provider || null) !== (config.provider || null)) return false;
  if (typeof value.revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.revision)) return false;
  if (!validNegotiation(value, config, allowExpired ? 0 : now)) return false;
  const posture = value.posture;
  if (!isObject(posture) || posture.runtime_id !== config.runtimeId || !Object.hasOwn(MODE_STRENGTH, posture.mode)) return false;
  if (!['allow', 'block'].includes(posture.on_guard_unavailable)) return false;
  if (typeof posture.require_signature !== 'boolean' || typeof posture.require_assumption_capture !== 'boolean') return false;
  if (!Number.isSafeInteger(posture.approval_timeout_seconds) || posture.approval_timeout_seconds < 1 || posture.approval_timeout_seconds > 3600) return false;
  const issued = Date.parse(value.issued_at);
  const until = Date.parse(value.valid_until);
  return Number.isFinite(issued) && Number.isFinite(until) && issued <= now + 30000
    && until > issued && until - issued <= MAX_FRESHNESS_MS && (allowExpired || until > now);
}

function configurationOnly(document) {
  return Object.fromEntries([
    'schema_version', 'runtime_id', 'org_id', 'credential_id', 'credential_fingerprint',
    'targeting', 'posture', 'revision', 'issued_at', 'valid_until',
    ...(document.rule_rollout ? ['rule_rollout'] : []),
    ...(document.hook_start ? ['hook_start'] : []),
  ].map(key => [key, document[key]]));
}

function mac(document, config, generation = 0, rejected = false, fenceId = null) {
  const hash = createHmac('sha256', config.apiKey || '').update('osuite.posture-cache.v1\n').update(canonicalJson(document));
  if (generation > 0) hash.update(`\nrejection-generation:${generation}:${rejected}`);
  if (fenceId !== null) hash.update(`\nrejection-fence:${fenceId}`);
  return hash.digest('hex');
}

function cacheEntry(value, config, now) {
  try {
    if (!isObject(value)) return null;
    const generation = value.generation ?? 0, rejected = value.rejected ?? false;
    const fenceId = value.fenceId ?? null;
    if (!Number.isSafeInteger(generation) || generation < 0 || typeof rejected !== 'boolean'
        || (fenceId !== null && !safeId(fenceId))
        || (rejected && generation === 0)
        || (value.document !== null && !validDocument(value.document, config, now, true))
        || !/^[a-f0-9]{64}$/.test(value.mac)) return null;
    if (!timingSafeEqual(Buffer.from(value.mac, 'hex'), Buffer.from(mac(value.document, config, generation, rejected, fenceId), 'hex'))) return null;
    return { document: value.document, generation, rejected, fenceId };
  } catch { return null; }
}

function signedCache(document, config, generation = 0, rejected = false, fenceId = null) {
  return { document, mac: mac(document, config, generation, rejected, fenceId),
    ...(generation > 0 ? { generation, rejected } : {}), ...(fenceId !== null ? { fenceId } : {}) };
}

function readEntry(store, config, now) {
  try { return cacheEntry(store.read('posture'), config, now); } catch { return null; }
}

function fenceMac(id, config) {
  return createHmac('sha256', config.apiKey || '').update(`osuite.posture-rejection.v1\n${id}`).digest('hex');
}

function readFence(store, config) {
  try {
    const value = store.read('posture-rejection');
    if (value == null) return { valid: true, id: null };
    if (value.schema !== 'osuite.posture-rejection.v1' || !safeId(value.id)
        || !/^[a-f0-9]{64}$/.test(value.mac)
        || !timingSafeEqual(Buffer.from(value.mac, 'hex'), Buffer.from(fenceMac(value.id, config), 'hex'))) return { valid: false };
    return { valid: true, id: value.id };
  } catch { return { valid: false }; }
}

export function captureRejectionFence(config, store) {
  try {
    const fence = readFence(store, config), raw = store.read('posture');
    const entry = cacheEntry(raw, config, Date.now());
    return Object.freeze({ valid: fence.valid && (raw == null || entry !== null), id: fence.id,
      generation: entry?.generation || 0, rejected: entry?.rejected === true || (entry?.fenceId ?? null) !== fence.id });
  } catch { return Object.freeze({ valid: false, rejected: true }); }
}

export function rejectionFenceUnchanged(config, store, before) {
  const current = captureRejectionFence(config, store);
  return before?.valid === true && before.rejected === false && current.valid && !current.rejected
    && before.id === current.id && before.generation === current.generation;
}

export function invalidatePostureCache(config, store, now = Date.now()) {
  const id = randomUUID();
  // Independent atomic marker survives contention on the configuration lock.
  // Never delete it to recover: a fresh response must bind the current marker.
  store.write('posture-rejection', { schema: 'osuite.posture-rejection.v1', id, mac: fenceMac(id, config) });
  return cacheEntry(store.update('posture', value => {
    const latest = cacheEntry(value, config, now);
    const generation = (latest?.generation || 0) + 1;
    if (!Number.isSafeInteger(generation)) throw new Error('Cache generation exhausted');
    return signedCache(latest?.document || null, config, generation, true, id);
  }), config, now);
}

function savePosture(config, store, document, { id, generation }, now) {
  // The comparison and replacement share a cross-process lock. A stale
  // response must not replace a stronger configuration published meanwhile.
  return cacheEntry(store.update('posture', value => {
    const latest = cacheEntry(value, config, now), previous = latest?.document;
    // A request that began before a rejection cannot clear that rejection.
    const currentFence = readFence(store, config);
    if (!currentFence.valid || currentFence.id !== id || (latest?.generation || 0) !== generation) return value;
    return previous && (Date.parse(previous.issued_at) > Date.parse(document.issued_at) || !preservesRolloutFloor(previous, document))
      ? value : signedCache(document, config, generation, false, id);
  }), config, now);
}

// The settings of the last check, for a request in which the server confirms
// that they still apply before it decides. On their own they allow nothing, so
// it does not matter that they may be too old for a call without the server.
function keptPosture(config, { store, now = Date.now() }, local) {
  const rejectionFence = captureRejectionFence(config, store);
  const document = readEntry(store, config, now)?.document;
  if (!rejectionFence.valid || rejectionFence.rejected || document?.hook_start !== HOOK_START_CAPABILITY
      || document.rule_rollout?.enabled || effectiveMode(local, document.posture.mode).mode === 'observe') return null;
  return { available: true, blocked: false, source: 'cache', posture: document.posture, remote_mode: document.posture.mode,
    revision: document.revision, validUntil: document.valid_until, orgId: document.org_id, credentialId: document.credential_id,
    ruleRollout: document.rule_rollout, bundleHookRecords: true, rejectionFence,
    // Keep them fresh for a call that cannot reach the server.
    confirm({ revision, issued_at, valid_until } = {}) {
      const renewed = { ...document, issued_at, valid_until };
      if (revision === document.revision && Date.parse(document.valid_until) - now < 30000 && validDocument(renewed, config, now)) {
        savePosture(config, store, renewed, rejectionFence, now);
      }
    } };
}

// Cache only the verified workspace document. A local floor belongs to this
// invocation and must be reapplied even when the same key reuses a cache.
export async function resolveRemotePosture(config, dependencies) {
  const local = config.mode === config.defaultMode ? null : config.mode;
  const result = (dependencies.kept && keptPosture(config, dependencies, local)) || await readRemotePosture(config, dependencies, local);
  const remote = result.remote_mode ?? (result.source === 'remote' ? result.posture.mode : null);
  const selected = remote ? effectiveMode(local, remote) : effectiveMode(result.posture.mode, null);
  const posture = { ...result.posture, mode: selected.mode };
  if (remote && selected.mode_source === 'local') {
    if (config.guardFailureMode === 'block') posture.on_guard_unavailable = 'block';
    if (config.signatureMode === 'required') posture.require_signature = true;
    if (config.requireAssumptionCapture) posture.require_assumption_capture = true;
  }
  if (selected.mode === 'strict') posture.on_guard_unavailable = 'block';
  return { ...result, posture, mode_source: selected.mode_source, local_mode: local,
    remote_mode: remote, ...(selected.warning ? { warning: selected.warning } : {}) };
}

async function readRemotePosture(config, { api, store, now = Date.now() }, local) {
  const capable = config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY;
  const startedFence = readFence(store, config);
  if (!startedFence.valid) return { available: false, blocked: true, source: 'unavailable', posture: localPosture(config), revision: null };
  // Detect existing storage failure before learning a decision we cannot retain.
  // This probe is not authority and does not promise durability through later I/O failure.
  try { store.write('posture-storage-probe', { schema: 'osuite.state-probe.v1', at: now }); }
  catch { return { available: false, blocked: true, source: 'unavailable',
    posture: offlinePosture(localPosture(config), readEntry(store, config, now)?.document?.posture), revision: null }; }
  const startedGeneration = readEntry(store, config, now)?.generation || 0;
  const rejectionFence = Object.freeze({ valid: true, id: startedFence.id, generation: startedGeneration, rejected: false });
  let acknowledged = null;
  if (capable) {
    const acknowledgement = await api.request('PUT', `/api/runtimes/${encodeURIComponent(config.runtimeId)}/posture`, {
      capability: RULE_ROLLOUT_CAPABILITY, runtime_id: config.runtimeId, agent_id: config.agentId, issued_at: new Date(now).toISOString(),
    }, { timeoutMs: 2000, ...(['claude_code_hooks', 'codex_hooks'].includes(config.runtimeId)
      ? { mcp_destination_capability: 'guard_actions_recheck_v1' } : {}) });
    const value = acknowledgement.body;
    if (!acknowledgement.ok || !validAcknowledgement(value, config, now)) {
      if (!isTransientFailure(acknowledgement)) {
        try { invalidatePostureCache(config, store, now); } catch { /* This invocation still blocks. */ }
      }
      return { available: false, blocked: true, source: 'unavailable', posture: localPosture(config), revision: null };
    }
    acknowledged = value;
  }
  const query = new URLSearchParams({ agent_id: config.agentId });
  if (config.provider) query.set('provider', config.provider);
  if (local) query.set('local_mode', local);
  const response = await api.request('GET', `/api/runtimes/${encodeURIComponent(config.runtimeId)}/posture?${query}`, undefined, { timeoutMs: 2000 });
  const validResponse = response.ok && response.status === 200 && validDocument(response.body, config, now)
    && (!capable || matchesAcknowledgement(response.body, acknowledged));
  const rejected = !validResponse && !isTransientFailure(response);
  let entry = readEntry(store, config, now), cached = entry?.document;
  if (rejected) {
    try {
      entry = invalidatePostureCache(config, store, now);
      cached = entry?.document;
    } catch {
      return { available: false, blocked: true, source: 'unavailable',
        posture: offlinePosture(localPosture(config), cached?.posture), revision: cached?.revision || null };
    }
  }
  if (validResponse && preservesRolloutFloor(cached, response.body)
      && (!cached || Date.parse(response.body.issued_at) >= Date.parse(cached.issued_at))) {
    const document = configurationOnly(response.body);
    try {
      entry = savePosture(config, store, document, rejectionFence, now); cached = entry?.document;
      if (rejectionFenceUnchanged(config, store, rejectionFence) && cached && canonicalJson(cached) === canonicalJson(document)) {
        return { available: true, blocked: false, source: 'remote', posture: document.posture, revision: document.revision,
          ...(response.body.hook_records === HOOK_RECORDS_CAPABILITY ? { bundleHookRecords: true } : {}),
          validUntil: document.valid_until, scope: response.body.scope, ruleRollout: document.rule_rollout, orgId: document.org_id, credentialId: document.credential_id, rejectionFence };
      }
    } catch {
      const posture = offlinePosture(offlinePosture(localPosture(config), readEntry(store, config, now)?.document?.posture), document.posture);
      return { available: false, blocked: true, source: 'unavailable', posture, revision: cached?.revision || null };
    }
  }
  const posture = offlinePosture(localPosture(config), cached?.posture);
  // Rejection is retained across requests; a fresh valid response must clear it.
  const fenced = !rejectionFenceUnchanged(config, store, rejectionFence);
  // A call that runs in parallel may have saved a newer verified document meanwhile.
  const superseded = validResponse && cached && Date.parse(cached.issued_at) >= Date.parse(response.body.issued_at);
  if (!rejected && !entry?.rejected && !fenced && !(capable && response.ok && !superseded) && cached && Date.parse(cached.valid_until) > now
      && validNegotiation(cached, config, now)) {
    if (capable && !matchesAcknowledgement(cached, acknowledged)) return { available: false, blocked: true, source: 'unavailable', posture, revision: cached.revision };
    return { available: true, blocked: false, source: 'cache', posture, remote_mode: cached.posture.mode, revision: cached.revision,
      validUntil: cached.valid_until, ruleRollout: cached.rule_rollout, orgId: cached.org_id, credentialId: cached.credential_id, rejectionFence };
  }
  return { available: false, blocked: rejected || fenced || entry?.rejected === true || capable || posture.mode !== 'observe',
    source: 'unavailable', posture, revision: cached?.revision || null, rejectionFence };
}
