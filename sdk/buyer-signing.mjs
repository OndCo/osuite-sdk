import { sign, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, safeId, sha256, validatedBaseUrl } from './runtime/protocol.mjs';
import { jsonSnapshot } from './governed-tools/contract.mjs';
import { exactFields, keyPin } from './governed-tools/dsse.mjs';
import { instant, resolveBuyerRoot } from './governed-tools/buyer-roots.mjs';
import { ownerReceiptPayload, verifyNativeOwnerClosure, verifyNativeReceipt, NATIVE_RANGE_RECORD_SCHEMA } from './native-proof.mjs';
import { compareCapsule } from './governed-tools/capsule-comparison.mjs';

export { openBuyerRoots, resolveBuyerRoot } from './governed-tools/buyer-roots.mjs';

const approvalType = 'osuite.buyer_approval.v1';
const checkpointType = 'osuite.buyer_checkpoint.v1';
const bundleType = 'osuite.buyer_bundle.v1';
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = value => sha256(canonicalJson(value));
const inputDigest = params => digest({ tool_name: params.name, tool_input: params.arguments });

function signerId(key) {
  if (key?.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('ED25519_SIGNER_REQUIRED');
  return keyPin(key).id;
}

function signed(claims, key) {
  return { claims, signature: sign(null, ownerReceiptPayload(claims), key).toString('base64') };
}

function authentic(receipt, root) {
  if (!root || !exactFields(receipt, ['claims', 'signature']) || typeof receipt.signature !== 'string') return false;
  const signature = Buffer.from(receipt.signature, 'base64');
  return signature.length === 64 && signature.toString('base64') === receipt.signature
    && verify(null, ownerReceiptPayload(receipt.claims), root.key, signature);
}

// Run at the buyer's review boundary. The private key never travels with the vote.
export function buyerApprovalClaims({ org_id, action_id, agent_id, resource_id, approver, params, key_id, signed_at }) {
  const call = jsonSnapshot(params, 32768);
  if (![org_id, action_id, agent_id, resource_id, approver, call?.name].every(safeId)
      || !/^act_[a-f0-9]{64}$/.test(action_id) || !exactFields(call, ['name', 'arguments'])
      || !instant(signed_at) || !hex(key_id)) throw new Error('INVALID_BUYER_APPROVAL');
  return { schema_version: approvalType, org_id, action_id, agent_id, resource_id, approver,
    input_digest: inputDigest(call), decision: 'allow', key_id, signed_at };
}

export function signBuyerApproval(review, privateKey) {
  return signed(buyerApprovalClaims({ ...review, signed_at: new Date().toISOString(), key_id: signerId(privateKey) }), privateKey);
}

// Install in the separate audit domain. Persist the first observation before
// replying, so resubmission after a lost response preserves its timestamp.
export function openAuditWitness(path, domain, privateKey) {
  if (!safeId(domain)) throw new Error('INVALID_AUDIT_DOMAIN');
  const key_id = signerId(privateKey);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS audit_checkpoints (
    domain TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(domain, digest)
  ) STRICT`);
  const append = db.prepare('INSERT OR IGNORE INTO audit_checkpoints VALUES (?, ?, ?)');
  const read = db.prepare('SELECT receipt FROM audit_checkpoints WHERE domain = ? AND digest = ?');
  return {
    submit(request) {
      if (!exactFields(request, ['digest']) || !hex(request.digest)) throw new Error('INVALID_CHECKPOINT_REQUEST');
      const receipt = signed({ schema_version: checkpointType, domain, digest: request.digest, key_id,
        observed_at: new Date().toISOString() }, privateKey);
      append.run(domain, request.digest, JSON.stringify(receipt));
      return JSON.parse(read.get(domain, request.digest).receipt);
    },
    close: () => db.close(),
  };
}

export async function submitBuyerCheckpoint(endpoint, request) {
  const url = validatedBaseUrl(endpoint);
  if (!url || !exactFields(request, ['digest']) || !hex(request.digest)) throw new Error('INVALID_CHECKPOINT_REQUEST');
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ digest: request.digest }) });
  if (!response.ok) throw new Error('CHECKPOINT_UNAVAILABLE');
  const chunks = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > 4096) throw new Error('CHECKPOINT_TOO_LARGE');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks));
}

// Preserve incomplete exports for diagnosis. Only the offline examiner issues
// a verdict, using its own case file and historical pins.
export async function exportBuyerBundle({ record, params, approval, roots, auditDomain, submit }) {
  const core = jsonSnapshot({ schema_version: bundleType, record: record ?? null,
    params: params ?? null, approval: approval ?? null }, 2_000_000);
  const issues = [];
  const request = { digest: digest(core) };
  let checkpoint = null;
  if (submit) {
    try {
      checkpoint = jsonSnapshot(await submit({ ...request }), 4096);
    } catch {
      issues.push('CHECKPOINT_UNAVAILABLE');
    }
  }
  const stamp = checkpoint?.claims;
  const time = stamp?.observed_at;
  const root = (role, subject, id, at = time) => {
    const pin = resolveBuyerRoot(roots, role, subject, id, at);
    return instant(time) ? pin && resolveBuyerRoot(roots, role, subject, id, time) : pin;
  };
  if (!checkpoint) issues.push('CHECKPOINT_MISSING');
  else if (!exactFields(stamp, ['schema_version', 'domain', 'digest', 'key_id', 'observed_at'])
      || stamp.schema_version !== checkpointType || stamp.digest !== request.digest || stamp.domain !== auditDomain
      || !instant(time) || time > new Date().toISOString() || !authentic(checkpoint, root('witness', auditDomain, stamp.key_id))) {
    issues.push('CHECKPOINT_INVALID');
  }

  const producerId = core.record?.dsse_envelope?.signatures?.[0]?.keyid;
  // Without a checkpoint we can still inspect a pinned producer's statement.
  // Its signing window remains unconfirmed until the witness responds.
  const registration = roots?.history?.find(row => row.key_id === producerId);
  const producer = root('producer', roots?.org_id, producerId, registration?.valid_from);
  let proof;
  if (core.record?.schema_version !== NATIVE_RANGE_RECORD_SCHEMA || !producer
      || !verifyNativeReceipt(core.record, { proof: producer.public_key }).verified) {
    issues.push('PRODUCER_INVALID');
  } else {
    proof = JSON.parse(Buffer.from(core.record.dsse_envelope.payload, 'base64')).predicate?.proof_bundle;
  }
  const action = proof?.action_envelope;
  const resource = action?.native_resource;
  const target = proof?.outcome?.native_owner_receipt?.claims;
  if (!target) issues.push(proof ? 'TARGET_PROOF_MISSING' : 'TARGET_PROOF_UNAVAILABLE');
  else {
    const owner = root('owner', resource?.resource_id, target.key_id, target.observed_at);
    if (!owner || target.observed_at > time || !verifyNativeOwnerClosure(proof, owner.public_key).verified) {
      issues.push('TARGET_PROOF_INVALID');
    }
  }
  const vote = core.approval?.claims;
  const reviews = Array.isArray(proof?.approval_receipts) ? proof.approval_receipts.filter(v => v?.source === 'workspace') : [];
  const review = reviews[0];
  if (proof && (reviews.length !== 1 || review.action_id !== action?.action_id || review.decision !== 'allow'
      || review.workflow_state !== 'approved' || review.actor_id !== vote?.approver || !instant(review.decided_at)
      || review.decided_at < vote?.signed_at || review.decided_at > target?.observed_at)) {
    issues.push('WORKSPACE_REVIEW_MISMATCH');
  }
  if (!vote) issues.push('BUYER_APPROVAL_MISSING');
  else {
    try {
      const expected = buyerApprovalClaims({ ...vote, org_id: roots.org_id, action_id: action?.action_id,
        agent_id: action?.agent_id, resource_id: resource?.resource_id, params: core.params });
      if (canonicalJson(vote) !== canonicalJson(expected) || action.org_id !== roots.org_id
          || vote.input_digest !== resource.input_digest || vote.signed_at > (target?.observed_at ?? time)
          || !authentic(core.approval, root('approver', vote.approver, vote.key_id, vote.signed_at))) {
        issues.push('BUYER_APPROVAL_INVALID');
      }
    } catch { issues.push('BUYER_APPROVAL_BINDING_UNAVAILABLE'); }
  }
  const bundle = { ...core, checkpoint };
  return { bundle, comparison: compareCapsule(bundle, proof), issues };
}
