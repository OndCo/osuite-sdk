import { generateKeyPairSync, sign } from 'node:crypto';
import { createGovernedTools } from '../../governed-tools.mjs';
import { paystackReference } from '../paystack-transfer.mjs';
import { transferKey } from '../dwolla-transfer.mjs';
import { marker } from '../shopify-refund.mjs';
import { targetConnectors } from '../target-verification.mjs';
import { ownerReceiptPayload } from '../owner-receipt.mjs';
import { studioFixture } from './studio.fixture.mjs';

// A synthetic target owns the write log and signs a lookup against that log.
// Production decisions (including timeouts, matching and closure) run in the SDK.
export async function targetFixture(connector, options = {}) {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const studio = await studioFixture({ ownerPublicKey: publicKey });
  const vendor = connector === 'vendor_master';
  const stripe = connector === 'stripe_refund';
  const template = targetConnectors[connector];
  const mollie = connector === 'mollie_refund';
  const paystack = connector === 'paystack_transfer';
  const transfer = connector === 'dwolla_transfer';
  const shopify = connector === 'shopify_refund';
  const payment = connector === 'modern_treasury_payment_order';
  const changes = new Map();
  const references = paystack ? ['81', '82'] : transfer ? ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555']
    : shopify ? ['gid://shopify/Refund/1', 'gid://shopify/Refund/2']
    : payment ? ['order-first', 'order-second'] : stripe || mollie ? ['re_first', 're_second'] : null;
  function change(id, scenario = 'written_lost_reply') {
    const key = stripe ? { payment_intent: 'pi_sample', amount: 2350, currency: 'cad' }
      : mollie ? { paymentId: 'tr_sample', amount: '23.50', currency: 'EUR' }
      : paystack ? { source: 'balance', recipient: 'RCP_sample', amount: 2350, currency: 'NGN' }
      : transfer ? { subject: 'customers/11111111-1111-4111-8111-111111111111',
        source: '22222222-2222-4222-8222-222222222222', destination: '33333333-3333-4333-8333-333333333333',
        amount: '23.50', currency: 'USD' }
      : shopify ? { orderId: 'gid://shopify/Order/1', parentId: 'gid://shopify/OrderTransaction/2',
        gateway: 'bogus', amount: '23.50', currency: 'CAD' }
      : payment ? { type: 'ach', amount: 2350, currency: 'USD', direction: 'credit',
        originating_account_id: 'origin', receiving_account_id: 'recipient' }
      : vendor ? { supplier: 'sample-supplier', changeRequest: id }
      : { service: 'catalog', environment: 'staging', version: id };
    const params = { name: connector, arguments: vendor ? { ...key, previousEnding: '4417', nextEnding: '9902' } : key };
    const record = { params, scenario, rows: [], sends: 0, reads: 0, key };
    changes.set(id, record);
    record.dispatch = async (_, scope) => {
      record.sends++;
      record.scope = scope;
      if (scenario !== 'not_written') {
        const row = { ...key, action_id: scope.action_id, input_digest: scope.input_digest,
          ...(mollie ? { operationId: id, createdAt: '2025-08-04T09:59:19.000Z',
            requestId: 'reader-03c7f62f-1b19-4a98-8a60-9ba76ef2c371' } : {}),
          ...(paystack ? { operationId: id, transferReference: paystackReference(id), transferCode: 'TRF_sample',
            createdAt: '2025-08-04T09:59:19.000Z', requestId: 'reader-03c7f62f-1b19-4a98-8a60-9ba76ef2c371' } : {}),
          ...(transfer ? { operationId: id, correlationId: transferKey(id), requestId: 'req_example' } : {}),
          ...(stripe ? { operationId: id, requestId: 'req_example', livemode: false } : {}),
          ...(shopify ? { operationId: id, note: marker(id, scope), requestId: 'req_example' } : {}),
          ...(payment ? { operationId: id, external_id: id, requestId: 'req_example', live_mode: false } : {}),
          state: template.finalStates.committed, reference: references?.[0] ?? 'change/' + id };
        record.rows.push(row);
        if (scenario === 'multi_record_conflict') record.rows.push({ ...row, reference: references?.[1] ?? 'other/' + id });
      }
      throw new Error('Reply lost');
    };
    return record;
  }

  async function query({ operationId, signal, lookupKey, visibleAt, ...scope }) {
    const change = changes.get(operationId);
    change.reads++;
    change.lookupKey = lookupKey;
    if (change.scenario === 'verify_timeout') {
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    }
    if (change.scenario === 'delayed_visibility' && change.reads === 1) return { complete: true, records: [] };
    const records = structuredClone(change.rows);
    const claims = { ...scope,
      ...(template.facts && records.length ? { evidence_class: 'keyed_readback', readback: template.facts(records[0], lookupKey) } : {}),
      receipt_id: 'lookup-' + operationId, observed_at: new Date().toISOString(),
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
      declared_goal: transfer || paystack ? 'Create a transfer' : shopify ? 'Refund an order'
        : payment ? 'Create a payment order' : stripe || mollie ? 'Refund a payment' : vendor ? 'Update supplier payout details' : 'Deploy the reviewed release' }),
    ownerReceipt: { resourceId: connector, publicKey, connector, query, reviewerId: vendor || stripe || payment || shopify || transfer || paystack || mollie ? 'finance' : 'release-manager',
      ...options, ...overrides } } },
  });
  return { studio, change, open };
}
