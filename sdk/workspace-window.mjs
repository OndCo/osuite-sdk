import { createHash } from 'node:crypto';
import { exactFields } from './governed-tools/dsse.mjs';
import { canonicalJson, safeId, sha256 } from './runtime/protocol.mjs';
import { HYBRID_TRUST_SCHEMA, openHybridEvidence, signHybridEvidence, supportsHybridReceipts } from './receipt-crypto.mjs';
import { customCounts, verifyArchivedReceipt } from './native-proof.mjs';
import { BASIC_RECEIPT_SCHEMA, verifyReceipt } from './receipt.mjs';

export const RECORD_SCHEMA = 'osuite.workspace_window_record.v1';
export const WINDOW_SCHEMA = 'osuite.workspace_window.v1';
export const WINDOW_TYPE = 'application/vnd.osuite.workspace-window.v1+json';
export const DELETION_TYPE = 'application/vnd.osuite.workspace-window-deletion.v1+json';
const deletionSchema = 'osuite.workspace_window_deletion.v1';
const maxRecords = 100_000;
const maxWindows = 4096;
const lineLimit = 1024 * 1024;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const natural = n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
const positive = n => natural(n) && n > 0;
const instant = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const nullable = (v, valid) => v === null || v === 'unknown' || valid(v);

class WindowError extends Error {
  constructor(code, category) {
    super(code);
    this.category = category;
  }
}

function check(ok, code = 'INVALID_INPUT', category = 'input') {
  if (!ok) throw new WindowError(code, category);
}
function integrity(ok, code) {
  check(ok, code, 'invalid');
}

// Bound the tree before recursive canonicalization, including decoded DSSE data.
// Reject accessors, sparse arrays, non-JSON primitives and inherited fields.
function validateTree(value, limit) {
  let budget = limit;
  function visit(v, depth) {
    check(depth <= 16, 'TOO_DEEP');
    check(--budget >= 0, 'TOO_LARGE');
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'string') {
      check((budget -= v.length) >= 0, 'TOO_LARGE');
      check(v.isWellFormed(), 'INVALID_UNICODE');
      return;
    }
    if (typeof v === 'number') return check(natural(v), 'INVALID_NUMBER');
    check(typeof v === 'object', 'INVALID_JSON_VALUE');
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    check(array ? proto === Array.prototype : proto === Object.prototype || proto === null, 'INVALID_PROTOTYPE');
    const keys = Reflect.ownKeys(v);
    check(keys.length <= 8192, 'TOO_LARGE');
    if (array) check(keys.pop() === 'length' && keys.length === v.length, 'INVALID_ARRAY');
    for (const [i, k] of keys.entries()) {
      check(typeof k === 'string' && !['__proto__', 'constructor', 'prototype'].includes(k)
        && (!array || k === String(i)), 'INVALID_KEY');
      check((budget -= k.length) >= 0, 'TOO_LARGE');
      const descriptor = Object.getOwnPropertyDescriptor(v, k);
      check(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'), 'INVALID_PROPERTY');
      visit(descriptor.value, depth + 1);
    }
  }
  visit(value, 0);
}

// Wire input must round-trip byte for byte. This also catches duplicate keys.
export function parseWorkspaceJson(bytes, limit = lineLimit) {
  check(positive(limit) && limit <= lineLimit && (typeof bytes === 'string' || Buffer.isBuffer(bytes)), 'INVALID_BYTES');
  check(Buffer.byteLength(bytes) <= limit, 'TOO_LARGE');
  const raw = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : bytes;
  if (Buffer.isBuffer(bytes)) check(bytes.equals(Buffer.from(raw)), 'INVALID_UTF8');
  let value;
  try { value = JSON.parse(raw); } catch { check(false, 'INVALID_JSON'); }
  validateTree(value, limit);
  check(canonicalJson(value) === raw, 'NON_CANONICAL_JSON');
  return value;
}

function input(value, limit = lineLimit) {
  if (typeof value === 'string' || Buffer.isBuffer(value)) return parseWorkspaceJson(value, limit);
  validateTree(value, limit);
  check(Buffer.byteLength(canonicalJson(value)) <= limit, 'TOO_LARGE');
  return value;
}

function* rows(source, maxRows, limit, maxBytes) {
  check(source && typeof source !== 'string' && !Buffer.isBuffer(source)
    && typeof source[Symbol.iterator] === 'function', 'EXPECTED_ITERABLE');
  let n = 0, bytes = 0;
  for (const raw of source) {
    check(++n <= maxRows, 'TOO_MANY_ROWS');
    const row = input(raw, limit);
    bytes += Buffer.byteLength(canonicalJson(row)) + 1;
    check(bytes <= maxBytes, 'TOO_LARGE');
    yield row;
  }
}

const customRecordSchema = 'osuite.workspace_window_record.v2';
const recordFields = ['schema_version', 'org_id', 'action_id', 'agent_id', 'ordinal', 'recorded_at',
  'policy_digest', 'status', 'resource_confirmation', 'proof_manifest_digest'];
function validateRecord(r) {
  const custom = r?.schema_version === customRecordSchema;
  check((custom ? exactFields(r, [...recordFields, 'custom_target']) : exactFields(r, recordFields) && r.schema_version === RECORD_SCHEMA)
    && safeId(r.org_id)
    && safeId(r.action_id) && positive(r.ordinal) && r.ordinal <= maxRecords && nullable(r.agent_id, safeId)
    && nullable(r.recorded_at, instant) && nullable(r.policy_digest, digest)
    && nullable(r.proof_manifest_digest, digest) && nullable(r.status, safeId)
    && nullable(r.resource_confirmation, safeId), 'INVALID_RECORD');
  return r;
}

export function buildWorkspaceRecord(fields) {
  const custom = fields && Object.hasOwn(fields, 'custom_target');
  const data = input(fields, custom ? lineLimit - 1024 : 16384);
  check(data && typeof data === 'object' && !Array.isArray(data) && !Object.hasOwn(data, 'schema_version'), 'INVALID_RECORD');
  return validateRecord({ schema_version: custom ? customRecordSchema : RECORD_SCHEMA, agent_id: null, recorded_at: null, policy_digest: null,
    status: 'unknown', resource_confirmation: 'unknown', proof_manifest_digest: null, ...data });
}

function validateScope(s) {
  check(exactFields(s, ['org_id', 'log_id', 'window_number', 'selection', 'from_position', 'through_position'])
    && safeId(s.org_id) && safeId(s.log_id) && positive(s.window_number)
    && s.selection === 'all_action_records' && natural(s.from_position) && natural(s.through_position)
    && s.from_position <= s.through_position, 'INVALID_SCOPE');
}

function validateHead(h) {
  check(exactFields(h, ['schema_version', 'issuer', 'scope', 'scheduled_at', 'as_of', 'retain_until',
    'count', 'root', 'previous_window_digest', 'source_gap', 'conflict']) && h.schema_version === WINDOW_SCHEMA
    && safeId(h.issuer) && instant(h.scheduled_at) && instant(h.as_of) && instant(h.retain_until)
    && h.scheduled_at <= h.as_of && h.as_of < h.retain_until && digest(h.root)
    && typeof h.source_gap === 'boolean' && typeof h.conflict === 'boolean', 'INVALID_HEAD');
  validateScope(h.scope);
  integrity(natural(h.count) && h.count <= maxRecords
    && h.count <= h.scope.through_position - h.scope.from_position, 'INVALID_COUNT');
  integrity(h.scope.window_number === 1 ? h.previous_window_digest === null
    : digest(h.previous_window_digest), 'INVALID_PREVIOUS_DIGEST');
  return h;
}

function attachments(list, withBytes) {
  check(Array.isArray(list) && list.length <= 16, 'INVALID_ATTACHMENTS');
  const seen = new Set();
  return list.map(item => {
    check(exactFields(item, ['kind', 'version', withBytes ? 'base64' : 'file_sha256'])
      && safeId(item.kind) && safeId(item.version), 'INVALID_ATTACHMENT');
    const { kind, version } = item;
    const key = kind + '/' + version;
    check(!seen.has(key), 'DUPLICATE_ATTACHMENT');
    seen.add(key);
    if (!withBytes) {
      check(digest(item.file_sha256), 'INVALID_ATTACHMENT_DIGEST');
      return item;
    }
    check(typeof item.base64 === 'string', 'INVALID_ATTACHMENT_BYTES');
    const bytes = Buffer.from(item.base64, 'base64');
    check(bytes.toString('base64') === item.base64, 'INVALID_ATTACHMENT_BYTES');
    return { kind, version, file_sha256: sha256(bytes) };
  });
}

// Incrementally encode exactly [schema,scope,ordered_index], even for [].
export function workspaceIndexHasher(scope) {
  validateScope(scope);
  const hash = createHash('sha256').update('[' + canonicalJson(WINDOW_SCHEMA) + ',' + canonicalJson(scope) + ',[');
  let size = 0;
  return {
    add(entry) {
      check(exactFields(entry, ['ordinal', 'action_id', 'record_digest', 'attachments'])
        && safeId(entry.action_id) && digest(entry.record_digest) && entry.ordinal === size + 1, 'INVALID_INDEX_ENTRY');
      attachments(entry.attachments, false);
      if (size++) hash.update(',');
      hash.update(canonicalJson(entry));
    },
    finish() { return { count: size, root: hash.update(']]').digest('hex') }; },
  };
}

export function workspaceIndexRoot(scope, entries) {
  const hash = workspaceIndexHasher(input(scope, 4096));
  const seen = new Set();
  for (const entry of rows(entries, maxRecords, 16384, 64 << 20)) {
    integrity(!seen.has(entry.action_id), 'DUPLICATE_INDEX_ID');
    seen.add(entry.action_id);
    hash.add(entry);
  }
  return hash.finish();
}

function sign(type, body, signer) {
  check(signer?.publicPair?.role === 'checkpoint', 'CHECKPOINT_SIGNER_REQUIRED');
  return signHybridEvidence(type, body, signer);
}

export function signWorkspaceHead(body, signer) {
  return sign(WINDOW_TYPE, validateHead(input(body, 16384)), signer);
}

function open(envelope, type, trust) {
  check(typeof envelope?.payload === 'string' && envelope.payload.length <= 32768, 'INVALID_PAYLOAD');
  const bytes = Buffer.from(envelope.payload, 'base64');
  parseWorkspaceJson(bytes, 24576);
  const result = openHybridEvidence(envelope, type, trust, 'checkpoint');
  integrity(result.verified, result.code);
  return { body: result.value, digest: sha256(bytes) };
}

// expireStaleApprovalRequests in app/lib/repositories/actions.repository.js
// updates the action after approval expiry and leaves the original proof intact.
export function workspaceRecordConflict(record, proofStatus) {
  if (record.resource_confirmation === 'conflicting') return true;
  if (proofStatus === null) return record.proof_manifest_digest !== null;
  return record.status !== proofStatus && !(record.status === 'expired' && proofStatus === 'pending_approval');
}

// Fixture and snapshot adapter. A slot position is in the mixed source log.
// proof_status is the same action's proof outcome, never its resource effect.
export function buildWorkspaceWindow(metadata, slots, signer) {
  const meta = input(metadata, 8192);
  check(exactFields(meta, ['scope', 'issuer', 'scheduled_at', 'as_of', 'retain_until', 'previous_window_digest']), 'INVALID_METADATA');
  const { scope } = meta;
  validateScope(scope);
  const { window_number } = scope;
  const entries = [], files = [];
  let position = scope.from_position, source_gap = false, conflict = false;
  for (const slot of rows(slots, maxRecords, lineLimit, 256 << 20)) {
    if (slot === null) { source_gap = true; continue; }
    check(positive(slot.position) && slot.position > position && slot.position <= scope.through_position, 'INVALID_POSITION');
    if (slot.position !== position + 1) source_gap = true;
    position = slot.position;
    if (slot.kind === 'activity_log') {
      check(exactFields(slot, ['kind', 'position', 'org_id']), 'INVALID_LOG');
      if (slot.org_id !== scope.org_id) source_gap = true;
      continue;
    }
    check(exactFields(slot, ['kind', 'position', 'action', 'proof_status', 'attachments'])
      && slot.kind === 'action' && nullable(slot.proof_status, safeId), 'INVALID_ACTION_SLOT');
    if (!slot.action || !slot.action.action_id || slot.action.org_id !== scope.org_id) { source_gap = true; continue; }
    check(!Object.hasOwn(slot.action, 'ordinal'), 'INVALID_ACTION_SLOT');
    const ordinal = entries.length + 1;
    const record = buildWorkspaceRecord({ ...slot.action, ordinal });
    if (workspaceRecordConflict(record, slot.proof_status)) conflict = true;
    const refs = attachments(slot.attachments, true);
    entries.push({ ordinal, action_id: record.action_id, record_digest: sha256(canonicalJson(record)), attachments: refs });
    files.push({ window_number, record, attachments: slot.attachments });
  }
  source_gap ||= position !== scope.through_position;
  const body = { schema_version: WINDOW_SCHEMA, ...meta, ...workspaceIndexRoot(scope, entries), conflict, source_gap };
  const head = signWorkspaceHead(body, signer);
  const index = (entries.length ? entries : [null]).map(entry => ({ window_number, entry }));
  return { head, body, digest: sha256(Buffer.from(head.payload, 'base64')), index, files };
}

function validateDeletion(d) {
  check(exactFields(d, ['schema_version', 'window_digest', 'action_id', 'record_digest', 'reason', 'effective_at'])
    && d.schema_version === deletionSchema && digest(d.window_digest) && safeId(d.action_id)
    && digest(d.record_digest) && safeId(d.reason) && instant(d.effective_at), 'INVALID_DELETION');
  return d;
}

export function signWorkspaceDeletion(fields, signer) {
  return sign(DELETION_TYPE, validateDeletion({ schema_version: deletionSchema, ...input(fields, 4096) }), signer);
}

function expectedRange(value) {
  check(value, 'EXPECTED_SCOPE_REQUIRED');
  const e = input(value, 4096);
  const required = ['issuer', 'org_id', 'log_id', 'first_window', 'last_window', 'initial_position',
    'previous_window_digest', 'checked_at'];
  const optional = ['last_window_digest', 'expired_through'];
  check(e && exactFields(e, [...required, ...optional.filter(key => Object.hasOwn(e, key))])
    && safeId(e.org_id) && safeId(e.log_id) && safeId(e.issuer) && instant(e.checked_at)
    && positive(e.first_window) && positive(e.last_window) && e.first_window <= e.last_window
    && e.last_window - e.first_window < maxWindows && natural(e.initial_position)
    && (e.first_window === 1 ? e.previous_window_digest === null : digest(e.previous_window_digest))
    && (e.last_window_digest === undefined || digest(e.last_window_digest))
    && (e.expired_through === undefined || (positive(e.expired_through) && e.expired_through <= e.last_window)),
    'INVALID_EXPECTED_SCOPE');
  return { ...e };
}

function readHeads(expected, trust, heads, result) {
  const windows = new Map();
  const { first_window, last_window } = expected;
  let previous;
  for (const envelope of rows(heads, maxWindows, 65536, 32 << 20)) {
    const opened = open(envelope, WINDOW_TYPE, trust);
    const h = validateHead(opened.body);
    const s = h.scope, n = s.window_number;
    integrity(s.org_id === expected.org_id && s.log_id === expected.log_id && h.issuer === expected.issuer, 'WRONG_SCOPE');
    integrity(n >= first_window && n <= last_window, 'WINDOW_OUT_OF_RANGE');
    if (windows.has(n)) integrity(false, windows.get(n).body.root === h.root ? 'DUPLICATE_WINDOW' : 'TWO_ROOTS');
    if (previous) {
      integrity(n > previous.body.scope.window_number && h.scheduled_at > previous.body.scheduled_at
        && h.as_of >= previous.body.as_of && s.from_position >= previous.body.scope.through_position, 'WINDOW_ORDER');
    }
    integrity(h.as_of <= expected.checked_at, 'FUTURE_WINDOW');
    if (n === first_window) {
      integrity(h.previous_window_digest === expected.previous_window_digest
        && s.from_position === expected.initial_position, 'BROKEN_CHAIN');
    } else if (windows.has(n - 1)) {
      integrity(h.previous_window_digest === previous.digest
        && s.from_position === previous.body.scope.through_position, 'BROKEN_CHAIN');
    }
    if (n === last_window) {
      if (expected.last_window_digest) integrity(opened.digest === expected.last_window_digest, 'WRONG_LAST_HEAD');
      result.last_window_digest = opened.digest;
    }
    if (h.source_gap) result.source_gap.push(n);
    result.declared_count += h.count;
    windows.set(n, opened);
    previous = opened;
  }
  for (let n = first_window; n <= last_window; n++) {
    if (!windows.has(n)) {
      result.missing_window.push(n);
      result.count_unknown = true;
      result.declared_count = null;
      if (n <= expected.expired_through) result.expired_unverifiable.push(n);
    }
  }
  return windows;
}

const memberKey = (n, id) => `${n}:${id}`;

function readIndex(expected, windows, index, result) {
  const members = new Map(), unique = new Map(), reused = new Set();
  let prior = 0, hash;
  function finish() {
    if (!hash) return;
    const { count, root } = hash.finish();
    const window = windows.get(prior);
    integrity(count === window.body.count, 'COUNT_MISMATCH');
    integrity(root === window.body.root, 'ROOT_MISMATCH');
    window.indexed = true;
  }
  for (const row of rows(index, maxRecords + maxWindows, 16384, 64 << 20)) {
    check(exactFields(row, ['window_number', 'entry']), 'INVALID_INDEX_ROW');
    const { window_number: n, entry } = row;
    integrity(positive(n) && n >= expected.first_window && n <= expected.last_window && n >= prior, 'INDEX_WINDOW_ORDER');
    const window = windows.get(n);
    if (n !== prior) {
      finish();
      prior = n;
      hash = window && workspaceIndexHasher(window.body.scope);
    } else integrity(entry !== null && !window?.empty, 'DUPLICATE_EMPTY_INDEX');
    if (!window) continue; // No authenticated inventory for this window.
    if (entry === null) { window.empty = true; continue; }
    hash.add(entry);
    const id = entry.action_id, key = memberKey(n, id);
    integrity(!members.has(key), 'DUPLICATE_INDEX_ID');
    check(members.size < maxRecords, 'TOO_MANY_RECORDS');
    const member = { n, id, digest: entry.record_digest,
      refs: entry.attachments.length ? sha256(canonicalJson(entry.attachments)) : null };
    members.set(key, member);
    if (unique.has(id)) {
      reused.add(id);
      window.recordConflict = true;
      unique.set(id, null);
    } else unique.set(id, member);
  }
  finish();
  for (const [n, window] of windows) {
    if (!window.indexed) result.missing_index.push(n);
  }
  result.reused_ids = [...reused];
  return { members, unique };
}

function checkDeletion(row, window, trust, members, checkedAt, result) {
  check(exactFields(row, ['window_number', 'deletion']), 'INVALID_DELETION_ROW');
  const d = validateDeletion(open(row.deletion, DELETION_TYPE, trust).body);
  if (!window?.indexed) return; // No deletion can be credited without its authenticated entry.
  const member = members.get(memberKey(row.window_number, d.action_id));
  integrity(member?.n === row.window_number && window?.digest === d.window_digest
    && member.digest === d.record_digest && window.body.as_of <= d.effective_at && d.effective_at <= checkedAt
    && !member.deleted && !member.received, 'DELETION_MISMATCH');
  member.deleted = true;
  result.deleted.push({ window_number: row.window_number, action_id: d.action_id, reason: d.reason, effective_at: d.effective_at });
}

// Once the attachment digest matches, malformed receipt bytes are a failure
// of the receipt itself. Keep the same strict parser for both nested objects.
function parseReceiptPart(bytes) {
  try {
    return parseWorkspaceJson(bytes);
  } catch (error) {
    if (error instanceof WindowError) return null;
    throw error;
  }
}

function validReceipts(list, record, trust) {
  for (const item of list) {
    if (item.kind !== 'basic_receipt') continue;
    const bytes = Buffer.from(item.base64, 'base64');
    const receipt = parseReceiptPart(bytes);
    if (item.version !== 'v2' || receipt?.receipt_type !== BASIC_RECEIPT_SCHEMA
        || typeof receipt.dsse_envelope?.payload !== 'string') return false;
    const body = parseReceiptPart(Buffer.from(receipt.dsse_envelope.payload, 'base64'))?.body;
    if (!body || !verifyReceipt(bytes, { keys: trust, requireHybrid: true }).verified
        || body.action_id !== record.action_id || body.workspace_id !== record.org_id
        || body.outcome?.status !== record.status || body.resource_confirmation?.state !== record.resource_confirmation) return false;
  }
  return true;
}

function reconcile(expected, windows, { members, unique }, files, trust, result, roots) {
  const custom = [], pending = [];
  let pendingBytes = 0;
  function verifyCustom(r, member, index, deferMissing = false) {
    const window = windows.get(member.n);
    window.archives ??= new Map();
    let outcome = verifyArchivedReceipt(r.custom_target, roots, window.archives, false, { deferMissing });
    if (!outcome) {
      // Snapshot only unresolved records. A streaming caller may reuse its row object.
      const bytes = Buffer.from(canonicalJson(r));
      if (pending.length < 1024 && pendingBytes + bytes.length <= (16 << 20)) {
        pendingBytes += bytes.length;
        pending.push({ bytes, member, index });
        custom.push(null);
        return;
      }
      outcome = { verified: false, code: 'TARGET_ARCHIVE_PENDING_LIMIT' };
    }
    if (outcome.verified && (!outcome.customTarget || outcome.actionId !== r.action_id || outcome.orgId !== r.org_id
        || outcome.manifest !== 'sha256:' + r.proof_manifest_digest
        || outcome.agentId !== r.agent_id || outcome.status !== r.status || outcome.confirmation !== r.resource_confirmation)) {
      outcome = { verified: false, code: 'INVALID_RECORD_BINDING' };
    }
    if (!outcome.verified) member.unverifiedReceipt = true;
    custom[index] = { window_number: member.n, action_id: r.action_id, ...outcome };
  }
  const seen = new Set(), changed = new Set(), duplicates = new Set(), unexpected = new Set(), received = [];
  const hasProofKeys = trust.pairs.some(pair => pair.role === 'proof');
  let position = 0;
  for (const row of rows(files, maxRecords, lineLimit, 256 << 20)) {
    const n = row?.window_number;
    check(positive(n) && n >= expected.first_window && n <= expected.last_window, 'INVALID_FILE_WINDOW');
    const window = windows.get(n);
    if (Object.hasOwn(row, 'deletion')) {
      checkDeletion(row, window, trust, members, expected.checked_at, result);
      continue;
    }
    check(exactFields(row, ['window_number', 'record', 'attachments']), 'INVALID_FILE_ROW');
    const r = validateRecord(row.record), id = r.action_id;
    const refs = attachments(row.attachments, true);
    check(hasProofKeys || !refs.some(ref => ref.kind === 'basic_receipt'), 'RECEIPT_TRUST_REQUIRED');
    position++;
    if (r.org_id !== expected.org_id) {
      result.foreign.push({ window_number: n, org_id: r.org_id, action_id: id });
      continue;
    }
    const key = memberKey(n, id);
    if (seen.has(key)) duplicates.add(id);
    seen.add(key);
    // Preserve the wrong-window diagnostic only for an unambiguous ID.
    const member = members.get(key) ?? unique.get(id);
    if (!member) {
      if (window?.indexed) unexpected.add(id);
      continue;
    }
    integrity(!member.deleted, 'DELETED_RECORD_PRESENT');
    if (!member.received) received.push({ member, position });
    member.received = true;
    if (n !== member.n || sha256(canonicalJson(r)) !== member.digest
        || (refs.length ? sha256(canonicalJson(refs)) : null) !== member.refs) {
      member.changed = true;
      changed.add(id);
      continue;
    }
    if (r.schema_version === customRecordSchema) verifyCustom(r, member, custom.length, true);
    if (r.resource_confirmation === 'conflicting') window.recordConflict = true;
    if (!validReceipts(row.attachments, r, trust)) member.unverifiedReceipt = true;
  }

  for (const { bytes, member, index } of pending) verifyCustom(JSON.parse(bytes), member, index);
  for (const [n, window] of windows) {
    if (window.body.conflict || window.recordConflict) result.conflict.push(n);
  }
  // Compare the relative order of the surviving unique members. A deletion
  // alone should not classify every later record as displaced.
  let i = 0;
  const incomplete = new Set(result.missing_index);
  for (const member of members.values()) {
    if (member.deleted) continue;
    const { id } = member;
    if (!member.received) {
      result.missing_ids.push(id);
      incomplete.add(member.n);
      continue;
    }
    if (member.unverifiedReceipt && !member.changed) result.unverified_receipts.push(id);
    const actual = received[i++];
    if (actual.member !== member && !result.out_of_order) {
      result.out_of_order = { position: actual.position, expected_id: id, actual_id: actual.member.id };
      if (actual.member.n !== member.n) {
        result.out_of_order.expected_window = member.n;
        result.out_of_order.actual_window = actual.member.n;
      }
    }
  }
  if (custom.length) {
    result.customTargets = customCounts(custom);
    result.customRecords = custom;
  }
  result.unexpected_ids = [...unexpected];
  result.duplicate_ids = [...duplicates];
  result.changed_ids = [...changed];
  result.missing_count = result.count_unknown || result.missing_index.length ? null : result.missing_ids.length;
  for (const n of incomplete) {
    if (windows.get(n).body.retain_until <= expected.checked_at || n <= expected.expired_through) {
      result.expired_unverifiable.push(n);
    }
  }
}

function readTrust(value) {
  const trust = input(value, 256 << 10);
  check(exactFields(trust, ['schema_version', 'pairs']) && trust.schema_version === HYBRID_TRUST_SCHEMA
    && Array.isArray(trust.pairs) && trust.pairs.length <= 64 && trust.pairs.some(p => p?.role === 'checkpoint'), 'INVALID_TRUST');
  const roles = new Map();
  for (const pair of trust.pairs) {
    check(exactFields(pair, ['role', 'keys']) && ['proof', 'checkpoint'].includes(pair.role)
      && Array.isArray(pair.keys) && pair.keys.length === 2, 'INVALID_TRUST_PAIR');
    for (const [i, key] of pair.keys.entries()) {
      check(exactFields(key, ['alg', 'keyid', 'spki']) && key.alg === ['Ed25519', 'ML-DSA-65'][i]
        && digest(key.keyid) && typeof key.spki === 'string', 'INVALID_TRUST_KEY');
      const bytes = Buffer.from(key.spki, 'base64');
      check(bytes.toString('base64') === key.spki && sha256(bytes) === key.keyid, 'INVALID_TRUST_KEY');
      integrity(!roles.has(key.keyid) || roles.get(key.keyid) === pair.role, 'KEY_ROLE_REUSE');
      roles.set(key.keyid, pair.role);
    }
  }
  return JSON.parse(canonicalJson(trust));
}

function classify(result) {
  if (result.missing_window.length) return 'missing_window';
  if (result.missing_index.length || result.expired_unverifiable.length || result.conflict.length
      || result.source_gap.length || result.unverified_receipts.length) return 'unverifiable';
  if (result.out_of_order || result.missing_ids.length || result.duplicate_ids.length || result.changed_ids.length
      || result.unexpected_ids.length || result.foreign.length || result.deleted.length) return 'difference';
  return 'clean';
}

export function verifyWorkspaceWindows(options) {
  try {
    check(supportsHybridReceipts(), 'ML_DSA_RUNTIME_UNAVAILABLE', 'runtime');
    const expected = expectedRange(options?.expected);
    check(exactFields(options, ['expected', 'trust', 'heads', 'index', 'files']), 'INVALID_ARGUMENTS');
    const trusted = input(options.trust, 256 << 10);
    const { native, ...pairs } = trusted;
    const trust = readTrust(pairs);
    const result = { missing_ids: [], missing_count: null, duplicate_ids: [], unexpected_ids: [], changed_ids: [],
      unverified_receipts: [], out_of_order: null, foreign: [], missing_window: [], count_unknown: false, declared_count: 0,
      missing_index: [], expired_unverifiable: [], deleted: [], conflict: [], source_gap: [], last_window_digest: null };
    const windows = readHeads(expected, trust, options.heads, result);
    const inventory = readIndex(expected, windows, options.index, result);
    reconcile(expected, windows, inventory, options.files, trust, result, native);
    const category = classify(result);
    return { verified: category === 'clean', class: category, ...result };
  } catch (err) {
    if (err instanceof WindowError) {
      return { verified: false, class: err.category, code: err.message, missing_count: null };
    }
    const fileErrors = ['ENOENT', 'EACCES', 'INVALID_FILE_OR_SIZE', 'TOO_LARGE', 'LINE_TOO_LONG', 'FILE_SIZE_CHANGED'];
    return { verified: false, class: 'input', code: fileErrors.includes(err?.code) ? err.code : 'INVALID_INPUT', missing_count: null };
  }
}
