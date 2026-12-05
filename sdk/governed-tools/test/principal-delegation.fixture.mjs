import { generateKeyPairSync } from 'node:crypto';
import { keyPin } from '../dsse.mjs';
import { principalDelegationDigest, signPrincipalGrant, signPrincipalHop } from '../principal-delegation.mjs';

export function principalFixture({ orgId = 'workspace-a', agentId = 'executor', resourceId = 'ledger', objectId = 'invoice-123',
  actionType = 'api', now = Date.parse('2026-06-01T00:00:00.000Z'), originType = 'user' } = {}) {
  const user = { type: originType, id: 'requester' };
  const planner = { type: 'service', id: 'planner' };
  const approver = { type: 'user', id: 'approver' };
  const executor = { type: 'service', id: agentId };
  const keys = [user, planner, approver].map(() => generateKeyPairSync('ed25519'));
  const principals = [user, planner, approver].map((principal, index) => ({
    org_id: orgId, principal, public_key: keys[index].publicKey.export({ type: 'spki', format: 'pem' }),
  }));
  const scope = { resource_id: resourceId, object_ids: null, actions: [actionType, 'read'] };
  const narrowed = { ...scope, object_ids: [objectId], actions: [actionType] };
  const time = offset => new Date(now + offset).toISOString();
  const claims = { org_id: orgId, issued_at: time(-60000), expires_at: time(120000), scope };
  const grant = { ...claims, issuer: user, subject: planner };
  const first = { ...claims, issuer: planner, subject: approver, scope: narrowed, expires_at: time(90000) };
  const last = { ...first, issuer: approver, subject: executor, expires_at: time(60000) };
  const makeChain = ({ grantChanges, firstChanges, lastChanges, firstSigner } = {}) => {
    const original = signPrincipalGrant({ ...grant, ...grantChanges }, keys[0].privateKey);
    const hop = signPrincipalHop(original, { ...first, ...firstChanges }, firstSigner || keys[1].privateKey);
    return { grant: original, hops: [hop, signPrincipalHop(hop, { ...last, ...lastChanges }, keys[2].privateKey)] };
  };
  const targetFor = chain => ({ chain_digest: principalDelegationDigest(chain), resource_id: resourceId,
    object_id: objectId, action_type: actionType });
  return { user, planner, approver, executor, keys, time, claims, grant, first, last, makeChain, targetFor,
    origins: [{ org_id: orgId, principal: user, key_id: keyPin(keys[0].publicKey).id, scope }], principals, orgId, agentId };
}
