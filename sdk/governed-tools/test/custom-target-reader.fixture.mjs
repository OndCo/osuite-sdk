import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { makeInvocation } from '../contract.mjs';
import { compileTarget } from '../custom-target.mjs';
import { createTargetReader } from '../custom-target-reader.mjs';
import { verifyTargetReceipt } from '../custom-target-receipt.mjs';
import { sha256 } from '../../runtime/protocol.mjs';

const example = name => JSON.parse(readFileSync(new URL('./fixtures/custom-target/example1.' + name + '.json', import.meta.url)));
const spec = example('spec');
const sample = example('committed.sample');

export async function listen(handle) {
  const server = http.createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

export async function fixture(changes = {}, operationId = sample.operationId) {
  const plan = compileTarget(JSON.stringify({ ...spec, ...changes }));
  const { ref, spec: { tool, resourceId } } = plan;
  const { args, dispatchMs, reportedEndMs, studioDeadlineMs } = sample;
  const config = { baseUrl: 'https://studio.example', orgId: 'org-a', agentId: 'agent-a', runtimeId: 'sdk' };
  const { record, marker, context } = makeInvocation({ config, namespace: 'reader-test', operationId,
    params: { name: tool, arguments: args }, bindings: { [tool]: { revision: '1',
      describe: () => ({ action_type: 'api', declared_goal: 'Pay beneficiary' }) } } });
  const { privateKey: signer, publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keys = [{ resource_id: resourceId, public_key: spki.toString('base64'), evidence_class: 'keyed_readback' }];
  const pins = { org_id: config.orgId, template_id: ref.templateId, version: ref.version, digest: ref.digest };
  const resource = { org_id: config.orgId, resource_id: resourceId, key_id: sha256(spki), keys };
  const action = { orgId: config.orgId, ref, tool, scope: record.scope, keyId: resource.key_id,
    bindingDigest: record.bindingDigest, operationId, actionId: record.actionId, inputDigest: record.inputDigest,
    previous_proof_digest: 'sha256:' + sha256('prior'), observation_digest: sha256('observation'),
    args: { ...args }, dispatchMs, reportedEndMs, studioDeadlineMs };
  const row = { ...sample.http.body, external_id: operationId,
    meta: { action_id: record.actionId, input_digest: record.inputDigest } };
  const state = { row, status: 200, headers: { 'x-request-id': 'req_17' }, calls: [], writes: 0, loads: 0,
    time: 33000, token: randomUUID(), authorized: 0 };
  const { origin, close } = await listen((req, res) => {
    if (req.method === 'POST') {
      state.writes++;
      if (state.apply) state.row = row;
      req.socket.destroy(); // Lose the reply independently of the ledger update.
      return;
    }
    state.calls.push([req.method, req.url, req.headers.host]);
    if (req.headers.authorization === 'Bearer ' + state.token) state.authorized++;
    if (state.respond) return state.respond(res);
    res.writeHead(state.row ? state.status : 404, state.headers);
    res.end(JSON.stringify(state.row));
  });
  const options = { plan, pins, signer, resource, transport: { test: true, origin },
    credential: () => { state.loads++; return state.token; }, now: () => state.time };
  const reader = createTargetReader(options);
  const expected = { action, plan, pins, keys };
  return { options, expected, context, marker, state, close, reader, read: () => reader.read({ action }),
    verify: (receipt, changes) => verifyTargetReceipt({ ...expected, receipt, ...changes }) };
}
