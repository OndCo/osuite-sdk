import { createPrivateKey, randomUUID } from 'node:crypto';
import { canonicalJson, isObject, safeId, sha256 } from '../runtime/protocol.mjs';
import { exactFields, keyPin, openDsse, publicKeyPin, signDsse } from './dsse.mjs';

const grantType = 'application/vnd.osuite.principal-grant.v1+json';
const hopType = 'application/vnd.osuite.principal-hop.v1+json';
const prefix = 'PRINCIPAL_DELEGATION_';
const codes = new Set(['MISSING', 'INVALID', 'INVALID_SIGNATURE', 'EXPIRED', 'NOT_YET_VALID', 'CROSS_WORKSPACE',
  'OBJECT_MISMATCH', 'PERMISSION_MISSING', 'BROKEN_CHAIN', 'REVOKED', 'COVERAGE_MISMATCH', 'RUNTIME_MISMATCH'].map(code => prefix + code));
const fail = reason => ({ verified: false, code: prefix + reason });
export const isPrincipalDelegationCode = code => codes.has(code);
const id = value => safeId(value) && value.length <= 128;
export const isPrincipalLinkDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const principalDelegationDigest = value => sha256(canonicalJson(value));

function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : NaN;
}

function validPrincipal(principal) {
  return exactFields(principal, ['type', 'id']) && id(principal.id)
    && (principal.type === 'user' || (principal.type === 'service' && !principal.id.startsWith('user.')));
}

export function principalIdentityId(principal) {
  if (!validPrincipal(principal)) return null;
  return principal.type === 'user' ? `user.${principal.id}` : principal.id;
}

const samePrincipal = (a, b) => a?.type === b?.type && a?.id === b?.id;

function idList(values) {
  return Array.isArray(values) && values.length > 0 && values.length <= 32
    && values.every(id) && new Set(values).size === values.length;
}

function validScope(scope) {
  return exactFields(scope, ['resource_id', 'object_ids', 'actions']) && id(scope.resource_id)
    && (scope.object_ids === null || idList(scope.object_ids)) && idList(scope.actions);
}

function scopeWithin(child, parent) {
  return child.resource_id === parent.resource_id && child.actions.every(action => parent.actions.includes(action))
    && (parent.object_ids === null || child.object_ids?.every(object => parent.object_ids.includes(object)) === true);
}

export function validPrincipalTarget(target) {
  return exactFields(target, ['chain_digest', 'resource_id', 'object_id', 'action_type'])
    && isPrincipalLinkDigest(target.chain_digest) && [target.resource_id, target.object_id, target.action_type].every(id);
}

function readLink(envelope, type) {
  if (!exactFields(envelope, ['payloadType', 'payload', 'signatures']) || typeof envelope.payload !== 'string'
      || envelope.payload.length > 16384 || !Array.isArray(envelope.signatures) || envelope.signatures.length !== 1
      || !exactFields(envelope.signatures[0], ['keyid', 'sig']) || !isPrincipalLinkDigest(envelope.signatures[0].keyid)
      || typeof envelope.signatures[0].sig !== 'string' || envelope.signatures[0].sig.length !== 88) return null;
  const value = openDsse({ ...envelope, signatures: [] }, type)?.value;
  if (!exactFields(value, ['id', 'org_id', 'issuer', 'subject', 'scope', 'issued_at', 'expires_at', 'parent_digest'])
      || !id(value.id) || !id(value.org_id) || !validPrincipal(value.issuer) || !validPrincipal(value.subject)
      || !validScope(value.scope) || !(instant(value.issued_at) < instant(value.expires_at))
      || (type === grantType ? value.parent_digest !== null : !isPrincipalLinkDigest(value.parent_digest))) return null;
  return { envelope, type, claims: value, digest: principalDelegationDigest(envelope) };
}

// Parse and bound signed input before choosing any workspace identity to read.
export function readPrincipalDelegation(chain, orgId) {
  if (chain == null || (isObject(chain) && chain.grant == null)) return fail('MISSING');
  if (!exactFields(chain, ['grant', 'hops']) || !Array.isArray(chain.hops) || chain.hops.length > 7) return fail('INVALID');
  const links = [readLink(chain.grant, grantType), ...Array.from(chain.hops, hop => readLink(hop, hopType))];
  if (links.some(link => !link) || links.reduce((size, link) => size + link.envelope.payload.length, 0) > 48000) return fail('INVALID');
  if (links.some(link => link.claims.org_id !== orgId)) return fail('CROSS_WORKSPACE');
  return { links };
}

function signedLink(type, claims, privateKey, parentDigest) {
  const key = privateKey?.type === 'private' ? privateKey : createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('Ed25519 principal signing key required');
  const envelope = signDsse(type, { id: randomUUID(), ...claims, parent_digest: parentDigest }, keyPin(key));
  if (!readLink(envelope, type)) throw new TypeError('Invalid principal delegation claims');
  return envelope;
}

export function signPrincipalGrant(claims, privateKey) {
  return signedLink(grantType, claims, privateKey, null);
}

export function signPrincipalHop(previous, claims, privateKey) {
  if (!readLink(previous, grantType) && !readLink(previous, hopType)) throw new TypeError('Invalid previous delegation link');
  return signedLink(hopType, claims, privateKey, principalDelegationDigest(previous));
}

export function verifyPrincipalDelegation({ chain, orgId, agentId, target, principals, origins, checkedAt, revokedDigests = [] } = {}) {
  const { links, code } = readPrincipalDelegation(chain, orgId);
  if (!links) return { verified: false, code };
  if (!validPrincipalTarget(target) || target.chain_digest !== principalDelegationDigest(chain)
      || !Number.isFinite(instant(checkedAt)) || !Array.isArray(revokedDigests)) return fail('INVALID');
  const grant = links[0];
  const seen = new Set([principalIdentityId(grant.claims.issuer)]);
  const usedKeys = new Set();
  let previous;
  for (const { claims, envelope, type, digest } of links) {
    const subject = principalIdentityId(claims.subject);
    if (seen.has(subject) || (previous && (claims.parent_digest !== previous.digest
        || !samePrincipal(claims.issuer, previous.claims.subject) || !scopeWithin(claims.scope, previous.claims.scope)
        || claims.issued_at < previous.claims.issued_at || claims.expires_at > previous.claims.expires_at))) return fail('BROKEN_CHAIN');
    seen.add(subject);
    const keys = Array.isArray(principals) ? principals.filter(entry => entry?.org_id === orgId
      && samePrincipal(entry.principal, claims.issuer)) : [];
    const pin = keys.length === 1 && publicKeyPin(keys[0].public_key, 'ed25519');
    if (!pin || !openDsse(envelope, type, pin)) return fail('INVALID_SIGNATURE');
    if (usedKeys.has(pin.id)) return fail('BROKEN_CHAIN');
    usedKeys.add(pin.id);
    if (revokedDigests.includes(digest)) return fail('REVOKED');
    if (checkedAt < claims.issued_at) return fail('NOT_YET_VALID');
    if (checkedAt >= claims.expires_at) return fail('EXPIRED');
    if (claims.scope.resource_id !== target.resource_id || (claims.scope.object_ids !== null
        && !claims.scope.object_ids.includes(target.object_id))) return fail('OBJECT_MISMATCH');
    if (!claims.scope.actions.includes(target.action_type)) return fail('PERMISSION_MISSING');
    previous = { claims, digest };
  }
  if (!samePrincipal(previous.claims.subject, { type: 'service', id: agentId })) return fail('RUNTIME_MISMATCH');
  const allowedOrigin = Array.isArray(origins) && origins.some(origin => origin?.org_id === orgId
    && samePrincipal(origin.principal, grant.claims.issuer) && validScope(origin.scope)
    && origin.key_id === grant.envelope.signatures[0].keyid && scopeWithin(grant.claims.scope, origin.scope));
  if (!allowedOrigin) return fail('PERMISSION_MISSING');
  return { verified: true, origin: grant.claims.issuer, chain_digest: target.chain_digest, expires_at: previous.claims.expires_at };
}
