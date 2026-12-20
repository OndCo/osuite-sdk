import { createPrivateKey } from 'node:crypto';
import { canonicalJson } from '../runtime/protocol.mjs';
import { keyPin, openDsse, publicKeyPin, signDsse } from './dsse.mjs';

export const NATIVE_RUNTIME_TYPE = 'application/vnd.osuite.native-runtime-call+json';

function runtimeClaims(orgId, agentId, actionId, marker) {
  return {
    schema_version: 'osuite.native_runtime_call.v1', org_id: orgId, agent_id: agentId, action_id: actionId,
    input_digest: marker.input_digest, binding_digest: marker.binding_digest, operation_digest: marker.operation_digest,
    ...(Object.hasOwn(marker, 'document') ? { document: marker.document } : {}),
    ...(Object.hasOwn(marker, 'revocation_entry') ? { revocation_entry: marker.revocation_entry } : {}),
    ...(Object.hasOwn(marker, 'principal_delegation') ? { principal_delegation: marker.principal_delegation } : {}),
  };
}

export function signNativeRuntimeCall(config, { actionId, inputDigest, bindingDigest, operationDigest, document, principalTarget, revocationEntry }) {
  const signer = keyPin(createPrivateKey(Buffer.from(config.privateKeyBase64, 'base64')));
  return signDsse(NATIVE_RUNTIME_TYPE, runtimeClaims(config.orgId, config.agentId, actionId, {
    input_digest: inputDigest, binding_digest: bindingDigest, operation_digest: operationDigest,
    ...(document ? { document } : {}),
    ...(revocationEntry ? { revocation_entry: revocationEntry } : {}),
    ...(principalTarget ? { principal_delegation: principalTarget } : {}),
  }), signer);
}

export const nativeRuntimeKeyPin = value => publicKeyPin(value, 'ed25519') || publicKeyPin(value, 'rsa');

export function verifyNativeRuntimeCall(envelope, pin, { orgId, agentId, actionId, marker }) {
  const opened = pin && openDsse(envelope, NATIVE_RUNTIME_TYPE, pin);
  return Boolean(opened && canonicalJson(opened.value) === canonicalJson(runtimeClaims(orgId, agentId, actionId, marker)));
}
