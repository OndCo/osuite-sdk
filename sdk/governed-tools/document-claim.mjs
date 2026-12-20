import { canonicalJson, safeId, sha256 } from '../runtime/protocol.mjs';
import { keyPin, signDsse } from './dsse.mjs';
import { validNativePath } from './amount.mjs';
import { OWNER_CLOSURE_RECEIPT_SCHEMA } from './owner-receipt.mjs';

export function validDocumentMapping(mapping) {
  return mapping && Object.keys(mapping).length === 2
    && validNativePath(mapping.numberPath) && validNativePath(mapping.revisionPath)
    && canonicalJson(mapping.numberPath) !== canonicalJson(mapping.revisionPath);
}

export function validDocument(document) {
  return document && Object.keys(document).length === 2
    && safeId(document.number) && document.number.length <= 128
    && Number.isSafeInteger(document.revision) && document.revision > 0;
}

export function validDocumentRequest(row) {
  return row && Object.keys(row).length === 5 && validDocument(row.document)
    && safeId(row.org_id) && safeId(row.resource_id) && row.resource_id.length <= 128
    && [row.key_id, row.input_digest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

export function validRegistration(row) {
  if (!row) return false;
  const { repeat, ...claim } = row;
  return validDocumentRequest(claim) && ['once', 'new_revision'].includes(repeat);
}

export function documentRequest(config, invocation) {
  const { record, marker, context } = invocation;
  const resource = context.native_resource;
  if (!validDocument(marker.document) || resource?.receipt_schema !== OWNER_CLOSURE_RECEIPT_SCHEMA) return null;
  return { org_id: config.orgId, document: marker.document, resource_id: resource.resource_id,
    key_id: resource.key_id, input_digest: record.inputDigest };
}

export function documentOperation(config, invocation) {
  return { agent_id: config.agentId, action_id: invocation.record.actionId,
    operation_digest: sha256(invocation.record.operationId) };
}

export const DOCUMENT_REGISTRATION_TYPE = 'application/vnd.osuite.document-registration.v1+json';

export function signDocumentRegistration(registration, privateKey) {
  if (!validRegistration(registration)) throw new TypeError('Invalid document registration');
  return signDsse(DOCUMENT_REGISTRATION_TYPE, registration, keyPin(privateKey));
}
