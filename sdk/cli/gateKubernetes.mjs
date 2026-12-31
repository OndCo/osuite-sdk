import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { redactTokens, usage } from './errors.mjs';
import { gateText } from './gateInput.mjs';

const version = 'admission.k8s.io/v1';
const annotation = obj => obj?.metadata?.annotations?.['osuite.ai/action-id'];
const deny = reason => ({ allowed: false, reason });

function images({ spec, template }) {
  const result = [];
  for (const pod of [spec, spec?.template?.spec, spec?.jobTemplate?.spec?.template?.spec, template?.spec]) {
    for (const field of ['containers', 'initContainers', 'ephemeralContainers']) {
      for (const container of pod?.[field] ?? []) result.push(container.image);
    }
    if (Array.isArray(pod?.volumes)) {
      for (const volume of pod.volumes) if (volume?.image) result.push(volume.image.reference ?? volume.image);
    }
  }
  return result;
}

function targetOf(request) {
  const resource = request.resource?.resource;
  const name = request.name || request.object?.metadata?.name;
  const ns = request.namespace;
  if (!gateText(name, 253) || !gateText(resource, 253) || (ns && !gateText(ns, 253))) return '';
  return (ns && resource !== 'namespaces' ? ns + '/' : '') + resource + '/' + name;
}

export async function admit(request, users, check) {
  const { userInfo, operation, subResource, object, oldObject } = request;
  const user = userInfo?.username;
  if (!gateText(user, 1024)) return deny('The request has no valid username.');
  if (users.length && !users.some(pattern => pattern.endsWith('*') ? user.startsWith(pattern.slice(0, -1)) : user === pattern)) {
    return { allowed: true, reason: 'This user is outside the gate.' };
  }
  // A subresource does something else to the object. An eviction deletes a pod, and a token request issues a key.
  if (!['CREATE', 'UPDATE'].includes(operation) || subResource) {
    return deny('This operation cannot carry a fresh action ID.');
  }
  const target = targetOf(request);
  if (!target) return deny('The resource needs a name before it can be checked.');
  const action_id = annotation(object);
  if (!gateText(action_id, 128)) return deny('Set the osuite.ai/action-id annotation on the object.');
  const update = operation === 'UPDATE';
  if (update && (!oldObject?.metadata || action_id === annotation(oldObject))) {
    return deny('An update needs a new action ID and the previous object.');
  }
  const previous = new Set(update ? images(oldObject) : []);
  const values = images(object).filter(image => !previous.has(image));
  if (values.length > 20) return deny('This change has more than 20 images to check.');
  if (!values.every(image => gateText(image, 256))) return deny('A container image is missing or too long to check.');
  return { ...await check({ action_id, target, operation, system: 'kubernetes', values }), action_id };
}

async function handle(req, res, users, check) {
  const end = status => res.writeHead(status).end();
  // Kubernetes adds ?timeout=15s to the address.
  const path = req.url.split('?')[0];
  if (path === '/healthz') return end(req.method === 'GET' ? 200 : 405);
  if (path !== '/') return end(404);
  if (req.method !== 'POST') return end(405);
  let review;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 3 * 1024 * 1024) return end(413);
      chunks.push(chunk);
    }
    review = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { return end(400); }
  const request = review?.request;
  if (review?.kind !== 'AdmissionReview' || review.apiVersion !== version || !gateText(request?.uid, 256)) return end(400);
  let decision;
  try { decision = await admit(request, users, check); }
  catch { decision = deny('OSuite could not complete the approval check.'); }
  const { allowed, reason, action_id } = decision;
  const user = request.userInfo?.username;
  console.log(redactTokens(JSON.stringify({ time: new Date().toISOString(), user: gateText(user, 1024) ? user : '',
    operation: gateText(request.operation, 32) ? request.operation : '', target: targetOf(request), allowed, reason })));
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ kind: 'AdmissionReview', apiVersion: version,
    // Kubernetes records this in its own audit log under the webhook's name.
    response: { uid: request.uid, allowed, status: { message: reason },
      ...(allowed && action_id && { auditAnnotations: { 'action-id': action_id } }) } }));
}

export async function serve({ listen, cert, key, user: users = [] }, check) {
  const address = /^(\[[\da-f:]+\]|[^:\s]+):(\d{1,5})$/i.exec(listen);
  if (!address || !Number(address[2]) || Number(address[2]) > 65535 || !cert || !key
      || users.some(user => !gateText(user, 1024) || !/^[^*]*\*?$/.test(user))) {
    throw usage('Check --listen, --cert, --key and --user. Only a trailing wildcard is supported.');
  }
  const credentials = () => ({ cert: readFileSync(cert), key: readFileSync(key) });
  let current = credentials();
  const server = createServer(current, (req, res) => handle(req, res, users, check));
  server.listen(Number(address[2]), address[1].replace(/^\[|\]$/g, ''));
  await once(server, 'listening');
  setInterval(() => {
    try {
      const next = credentials();
      if (current.cert.equals(next.cert) && current.key.equals(next.key)) return;
      server.setSecureContext(next);
      current = next;
    } catch { console.error('Could not reload TLS files. Keeping the previous certificate.'); }
  }, 10000).unref();
}
