import { signDocumentRegistration } from '../document-claim.mjs';
import { fork } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { canonicalJson, sha256 } from '../../runtime/protocol.mjs';
import { OWNER_CLOSURE_RECEIPT_SCHEMA, OWNER_RECEIPT_SCHEMA, ownerReceiptPayload } from '../owner-receipt.mjs';

export async function ownerFixture(orgId, resourceId) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const wrongKey = generateKeyPairSync('ed25519').privateKey;
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = sha256(spki);
  const effects = new Map(), fenced = new Set();
  const submissions = [], lookups = [];
  const control = { reply: 'complete' };
  const readKey = 'isolated-owner-read-key', writeKey = 'isolated-owner-write-key';
  const server = createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks));
      const write = req.url === '/write';
      if (req.method !== 'POST' || (!write && req.url !== '/lookup')
          || req.headers.authorization !== `Bearer ${write ? writeKey : readKey}`) return send(403, {});
      const scope = write ? data.scope : data;
      if (write) submissions.push(scope);
      else lookups.push(scope);
      if (scope.org_id !== orgId || scope.resource_id !== resourceId || scope.key_id !== keyId) return send(403, {});
      const effect = effects.get(scope.action_id);
      if (write) {
        const digest = sha256(canonicalJson({ tool_name: data.params.name, tool_input: data.params.arguments }));
        if (effect || fenced.has(scope.action_id) || digest !== scope.input_digest) return send(409, {});
        const reference = `ledger:${submissions.length}`;
        effects.set(scope.action_id, { reference, digest });
        return send(200, { reference });
      }
      if (control.reply === 'timeout') return;
      if (effect && effect.digest !== scope.input_digest) return send(403, {});
      const schema = scope.schema_version ?? OWNER_RECEIPT_SCHEMA;
      const claims = {
        schema_version: schema, org_id: orgId, action_id: scope.action_id, resource_id: resourceId,
        input_digest: scope.input_digest, key_id: keyId, complete: true, final: true, receipt_id: `lookup-${lookups.length}`,
        observed_at: new Date().toISOString(), outcome: effect ? 'committed' : 'absent',
        ...(schema === OWNER_CLOSURE_RECEIPT_SCHEMA ? {
          resource_reference: effect?.reference ?? null, previous_proof_digest: scope.previous_proof_digest,
          observation_digest: scope.observation_digest,
        } : {}),
      };
      if (!effect && control.reply === 'complete') fenced.add(scope.action_id);
      if (control.reply === 'partial') claims.complete = false;
      if (control.reply === 'unsettled') claims.final = false;
      if (control.reply === 'digest') claims.input_digest = '0'.repeat(64);
      if (control.reply === 'scope') claims.resource_id = 'different-resource';
      if (control.reply === 'no-reference') claims.resource_reference = null;
      const signature = sign(null, ownerReceiptPayload(claims), control.reply === 'key' ? wrongKey : privateKey).toString('base64');
      return send(200, { claims, signature });
    } catch { return send(400, {}); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = (endpoint, key, body, signal) => fetch(origin + endpoint, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal,
  });
  return {
    authorizeDocument: registration => signDocumentRegistration(registration, privateKey),
    origin, writeKey, publicKey: spki.toString('base64'), keyId, control, submissions, lookups, effects,
    async query({ signal, ...request }) {
      const response = await send('/lookup', readKey, request, signal);
      return response.ok ? response.json() : null;
    },
    async write(params, scope) {
      const response = await send('/write', writeKey, { params, scope });
      if (!response.ok) throw new Error('Owner write refused');
      return response.json();
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function killAtOwnerWrite({ config, journalPath, namespace, operationId, params, description, revision,
  resourceId, owner, cut }) {
  const worker = fork(new URL('./owner-closure.child.mjs', import.meta.url), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(worker, 'exit');
  const signal = AbortSignal.timeout(15000);
  try {
    const reached = once(worker, 'message', { signal });
    worker.send({ config, journalPath, namespace, operationId, params, description, revision, resourceId, cut,
      publicKey: owner.publicKey, ownerOrigin: owner.origin, writeKey: owner.writeKey });
    const [checkpoint] = await Promise.race([
      reached,
      exited.then(() => { throw new Error(`Worker exited before ${cut}. ${stderr}`); }),
    ]);
    if (checkpoint.cut !== cut) throw new Error(`Worker missed ${cut}. ${checkpoint.error}`);
    worker.kill('SIGKILL');
    return { scope: checkpoint.scope, termination: await exited };
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await exited;
  }
}
