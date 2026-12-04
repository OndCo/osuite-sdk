import { once } from 'node:events';
import { createGovernedTools } from '../executor.mjs';
import { OWNER_CLOSURE_RECEIPT_SCHEMA } from '../owner-receipt.mjs';

const [{ config, journalPath, namespace, operationId, params, description, revision, resourceId, cut,
  publicKey, ownerOrigin, writeKey }] = await once(process, 'message');
const tools = createGovernedTools({ config, journalPath, namespace, bindings: {
  [params.name]: { revision, describe: () => description,
    ownerReceipt: { resourceId, publicKey, schemaVersion: OWNER_CLOSURE_RECEIPT_SCHEMA, query: () => null } },
} });
async function pause(scope) {
  process.send({ cut, scope });
  await once(process, 'disconnect');
}
try {
  await tools.run(operationId, params, async (native, scope) => {
    if (cut === 'before') return pause(scope);
    const reply = await fetch(ownerOrigin + '/write', { method: 'POST', headers: { authorization: `Bearer ${writeKey}` },
      body: JSON.stringify({ params: native, scope }) });
    if (!reply.ok) throw new Error(`Owner write failed with ${reply.status}`);
    await reply.json();
    return pause(scope);
  });
} catch (error) {
  if (process.connected) process.send({ error: error.message });
} finally {
  tools.close();
  if (process.connected) process.disconnect();
}
