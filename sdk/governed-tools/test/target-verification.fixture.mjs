import { generateKeyPairSync, sign } from 'node:crypto';
import { createGovernedTools } from '../../governed-tools.mjs';
import { ownerReceiptPayload } from '../owner-receipt.mjs';
import { studioFixture } from './studio.fixture.mjs';

// A synthetic target owns the write log and signs a lookup against that log.
// Production decisions (including timeouts, matching and closure) run in the SDK.
export async function targetFixture(connector, options = {}) {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const studio = await studioFixture({ ownerPublicKey: publicKey });
  const vendor = connector === 'vendor_master';
  const changes = new Map();
  function change(id, scenario = 'written_lost_reply') {
    const key = vendor ? { supplier: 'sample-supplier', changeRequest: id }
      : { service: 'catalog', environment: 'staging', version: id };
    const params = { name: connector, arguments: vendor ? { ...key, previousEnding: '4417', nextEnding: '9902' } : key };
    const record = { params, scenario, rows: [], sends: 0, reads: 0, key };
    changes.set(id, record);
    record.dispatch = async (_, scope) => {
      record.sends++;
      record.scope = scope;
      if (scenario !== 'not_written') {
        const row = { ...key, action_id: scope.action_id, input_digest: scope.input_digest,
          state: vendor ? 'applied' : 'deployed', reference: 'change/' + id };
        record.rows.push(row);
        if (scenario === 'multi_record_conflict') record.rows.push({ ...row, reference: 'other/' + id });
      }
      throw new Error('Reply lost');
    };
    return record;
  }

  async function query({ operationId, signal, lookupKey, ...scope }) {
    const change = changes.get(operationId);
    change.reads++;
    change.lookupKey = lookupKey;
    if (change.scenario === 'verify_timeout') {
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    }
    if (change.scenario === 'delayed_visibility' && change.reads === 1) return { complete: true, records: [] };
    const records = structuredClone(change.rows);
    const claims = { ...scope, receipt_id: 'lookup-' + operationId, observed_at: new Date().toISOString(),
      complete: true, final: true, outcome: records.length ? 'committed' : 'absent',
      resource_reference: records[0]?.reference ?? null };
    const receipt = { claims, signature: sign(null, ownerReceiptPayload(claims), pair.privateKey).toString('base64') };
    const result = { complete: true, state: records.length ? records[0].state : 'not_written', records, receipt };
    change.adjust?.(result);
    return result;
  }

  const open = (initializeJournal = false, overrides = {}) => createGovernedTools({
    config: studio.config, journalPath: studio.journalPath, initializeJournal, namespace: 'verification',
    bindings: { [connector]: { revision: 'v1', describe: () => ({ action_type: 'api',
      declared_goal: vendor ? 'Update supplier payout details' : 'Deploy the reviewed release' }),
    ownerReceipt: { resourceId: connector, publicKey, connector, query, reviewerId: vendor ? 'finance' : 'release-manager',
      ...options, ...overrides } } },
  });
  return { studio, change, open };
}
