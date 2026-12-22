import { inspectMollie, mollieFacts, mollieFields, mollieLookup, mollieStates, validMollieReadback } from './mollie-refund.mjs';
import { inspectPaystack, paystackFacts, paystackFields, paystackLookup, paystackStates, validPaystackReadback } from './paystack-transfer.mjs';
import { inspectTransfer, transferFacts, transferFields, transferLookup, transferStates, validTransferReadback } from './dwolla-transfer.mjs';
import { inspectShopify, shopifyFacts, shopifyFields, shopifyLookup, shopifyStates, validShopifyReadback } from './shopify-refund.mjs';
import { inspectPayment, paymentFacts, paymentFields, paymentLookup, paymentStates, validPaymentReadback } from './modern-treasury-payment-order.mjs';
import { safeId, toolInputDigest } from '../runtime/protocol.mjs';

// Shared by the SDK and Studio. The template selects the required signing role.
function profile(lookupKey, visibilityMs, committed, signer, reviewer) {
  return Object.freeze({ lookupKey: Object.freeze(lookupKey), visibilityMs,
    finalStates: Object.freeze({ committed, absent: 'not_written' }), signer, reviewer });
}

// Keep executable hooks out of serialized profiles and structured clones.
function readerProfile(settings, lookup, inspect, facts, system, validate) {
  return Object.freeze(Object.defineProperties(settings, {
    lookup: { value: lookup }, inspect: { value: inspect }, facts: { value: facts },
    ...(validate ? { system: { value: system }, validate: { value: validate } } : {}),
  }));
}

export const targetConnectors = Object.freeze({
  vendor_master: profile(['supplier', 'changeRequest'], 30000, 'applied', 'Supplier master service', 'Finance reviewer'),
  release: profile(['service', 'environment', 'version'], 120000, 'deployed', 'Deployment controller', 'Release manager'),
  stripe_refund: readerProfile({
    lookupKey: Object.freeze(['payment_intent', 'charge']), visibilityMs: 30000,
    finalStates: Object.freeze({ committed: 'succeeded', absent: Object.freeze(['failed', 'canceled']) }),
    evidenceClass: 'keyed_readback', requireReadback: true, includeVisibilityDeadline: true,
    signer: 'Workspace reader (Stripe read key)', reviewer: 'Finance reviewer',
  }, refundLookup, inspectStripeRefund, refundFacts),
  modern_treasury_payment_order: readerProfile({
    lookupKey: paymentFields, visibilityMs: 30000, finalStates: paymentStates,
    evidenceClass: 'keyed_readback', requireReadback: true, includeVisibilityDeadline: true,
    recheckStored: true, journalCode: 'mtpo',
    signer: 'Workspace reader (Modern Treasury read key)', reviewer: 'Finance reviewer',
  }, paymentLookup, inspectPayment, paymentFacts, 'modern_treasury', validPaymentReadback),
  dwolla_transfer: readerProfile({
    lookupKey: transferFields, visibilityMs: 30000, finalStates: transferStates,
    evidenceClass: 'keyed_readback', requireReadback: true, includeVisibilityDeadline: true,
    recheckStored: true, journalCode: 'dwtr',
    signer: 'Workspace reader (Dwolla access token)', reviewer: 'Finance reviewer',
  }, transferLookup, inspectTransfer, transferFacts, 'dwolla', validTransferReadback),
  shopify_refund: readerProfile({
    lookupKey: shopifyFields, visibilityMs: 30000, finalStates: shopifyStates,
    evidenceClass: 'keyed_readback', requireReadback: true, includeVisibilityDeadline: true, journalCode: 'shrf',
    signer: 'Workspace reader (Shopify read token)', reviewer: 'Finance reviewer',
  }, shopifyLookup, inspectShopify, shopifyFacts, 'shopify', validShopifyReadback),
  paystack_transfer: readerProfile({
    lookupKey: paystackFields, visibilityMs: 30000, finalStates: paystackStates,
    evidenceClass: 'keyed_readback', requireReadback: true, includeVisibilityDeadline: true,
    recheckStored: true, journalCode: 'pstr',
    signer: 'Workspace reader (Paystack API key)', reviewer: 'Finance reviewer',
  }, paystackLookup, inspectPaystack, paystackFacts, 'paystack', validPaystackReadback),
  mollie_refund: readerProfile({
    lookupKey: mollieFields, visibilityMs: 30000, finalStates: mollieStates,
    evidenceClass: 'keyed_readback', requireReadback: true, includeVisibilityDeadline: true,
    recheckStored: true, journalCode: 'mlrf',
    signer: 'Workspace reader (Mollie API key)', reviewer: 'Finance reviewer',
  }, mollieLookup, inspectMollie, mollieFacts, 'mollie', validMollieReadback),
});

export const pendingStates = Object.freeze(['pending', 'waiting_visibility', 'verify_timeout', 'unconfirmed', 'conflict']);
export const validWindow = value => Number.isSafeInteger(value) && value > 0 && value <= 86400000;

export function queueItem({ connector, visibilityMs, reviewerId }, since, state, now = Date.now()) {
  const ageMs = Math.max(0, now - since);
  const manual = state === 'conflict' || (state !== 'reviewed' && ageMs >= visibilityMs);
  return { connector, since, ageMs, state, manual, mustAct: manual ? reviewerId : 'SDK verifier' };
}

// The v1 operation journal has a bounded metadata slot and append-only evidence.
// Preserve the original dispatch time across reads, reports and process restarts.
export function targetCode({ connector, visibilityMs, reviewerId }, since, state, document) {
  // A native return alone cannot close a document claim.
  return [document ? 'claim' : 'target', connector === 'custom_target' ? 'ct' : targetConnectors[connector]?.journalCode ?? connector, visibilityMs, since, state, reviewerId].join('.');
}

export function targetItem(record, includeClosed = false) {
  if (!['dispatching', 'uncertain', 'completed'].includes(record?.state)) return null;
  const [prefix, code, window, since, state, ...reviewer] = record?.errorCode?.split('.') || [];
  const connector = code === 'ct' ? 'custom_target' : Object.keys(targetConnectors).find(key => (targetConnectors[key].journalCode ?? key) === code);
  if (prefix !== 'claim' && (prefix !== 'target' || record.state === 'completed')) return null;
  if ((code !== 'ct' && !Object.hasOwn(targetConnectors, connector)) || !validWindow(Number(window))
      || !Number.isSafeInteger(Number(since)) || (![...pendingStates, 'reviewed'].includes(state)
        && !(includeClosed === true && ['committed', 'absent'].includes(state)))) return null;
  const target = { connector, visibilityMs: Number(window), reviewerId: reviewer.join('.') };
  const item = queueItem(target, Number(since), state);
  // A live callback may still be executing. Only surface a stalled dispatch.
  if (record.state === 'dispatching' && state === 'pending' && item.ageMs < target.visibilityMs) return null;
  return { ...item,
    actionId: record.actionId, operationId: record.operationId };
}

function refundLookup(args) {
  if (!Number.isSafeInteger(args?.amount) || args.amount <= 0 || typeof args.currency !== 'string'
      || !/^[a-z]{3}$/.test(args.currency)
      || Object.keys(args).some(k => !['amount', 'currency', 'payment_intent', 'charge'].includes(k))) return null;
  const field = args.payment_intent == null ? 'charge' : 'payment_intent';
  const validId = (value, prefix) => typeof value === 'string' && value.startsWith(prefix) && /^[A-Za-z0-9_]{4,128}$/.test(value);
  if (!validId(args[field], field === 'charge' ? 'ch_' : 'pi_') || (args.charge != null && !validId(args.charge, 'ch_'))) return null;
  return Object.freeze({ [field]: args[field], amount: args.amount, currency: args.currency });
}

export function targetLookupKey(connector, args) {
  const template = targetConnectors[connector];
  if (template.lookup) return template.lookup(args);
  const key = {};
  for (const field of targetConnectors[connector].lookupKey) {
    const value = args?.[field];
    if (typeof value !== 'string' || !value.trim() || value.length > 128) return null;
    key[field] = value;
  }
  return Object.freeze(key);
}

export function reviewMatches(review, claims) {
  return !review || (review.outcome === claims?.outcome && review.reference === claims?.resource_reference);
}

// Only the selected payment identifier belongs in the signed projection.
export function readbackScope(summary) {
  const marker = summary?.osuite_native_call;
  const target = marker?.target;
  if (typeof target?.connector !== 'string' || targetConnectors[target.connector]?.evidenceClass !== 'keyed_readback' || !validWindow(target.visibilityMs)
      || !safeId(target.reviewerId) || target.reviewerId.length > 64
      || typeof marker.operation_digest !== 'string' || !/^[0-9a-f]{64}$/.test(marker.operation_digest)) return null;
  const args = { amount: summary.amount, currency: summary.currency };
  for (const key of targetConnectors[target.connector].lookupKey) {
    if (Object.hasOwn(summary, key)) args[key] = summary[key];
  }
  if (marker.input_digest !== toolInputDigest(target.connector, args)) return null;
  const lookupKey = targetLookupKey(target.connector, args);
  return lookupKey && { lookupKey, operation_digest: marker.operation_digest };
}

export function refundFacts(row, lookupKey) {
  const field = lookupKey.payment_intent ? 'payment_intent' : 'charge';
  return { system: 'stripe', object: 'refund', id: row.reference, status: row.state,
    amount: row.amount, currency: row.currency, [field]: row[field], operation_id: row.operationId,
    request_id: row.requestId, livemode: row.livemode };
}

// Only a terminal refund can prove a negative. Missing rows never do.
// Classify the same projection before signing and again before submission.
export function inspectStripeRefund(records, request, visibleAt) {
  if (!records.length) return { state: Date.now() < visibleAt ? 'waiting_visibility' : 'unconfirmed' };
  if (records.length > 1) return { state: 'conflict' };
  const [row] = records;
  if (row?.operationId !== request.operationId || row.action_id !== request.action_id
      || row.input_digest !== request.input_digest
      || !Object.entries(request.lookupKey).every(([key, value]) => row[key] === value)) return { state: 'conflict' };
  const { finalStates } = targetConnectors.stripe_refund;
  if (row.state === finalStates.committed) return { outcome: 'committed', reference: row.reference };
  if (finalStates.absent.includes(row.state)) {
    if (Date.now() < visibleAt) return { state: 'waiting_visibility', details: { refundStatus: row.state } };
    return { outcome: 'absent', reference: null };
  }
  if (['pending', 'requires_action'].includes(row.state)) return { state: 'pending', details: { refundStatus: row.state } };
  return { state: 'unconfirmed' };
}

// A read must describe the entire result set for this exact action. A receipt
// by itself is insufficient if the lookup returned several matching rows.
export function inspectTarget(response, request, target, since, previous) {
  const pending = { state: 'unconfirmed' };
  const rows = response?.records;
  if (!Array.isArray(rows)) return pending;
  if (rows.length > 1) return { state: 'conflict' };
  if (response.complete !== true) return pending;
  const { finalStates, inspect, facts: project } = targetConnectors[target.connector];
  const claims = response.receipt?.claims;
  if (inspect) {
    const visibleAt = since + target.visibilityMs;
    const result = inspect(rows, request, visibleAt, previous);
    if (result.state) return result;
    const facts = project(rows[0], request.lookupKey);
    if (!Object.entries(facts).every(([key, value]) => claims?.readback?.[key] === value)
        || claims?.outcome !== result.outcome || claims.resource_reference !== result.reference
        || (result.outcome === 'absent' && !(Date.parse(claims.observed_at) >= visibleAt))) return pending;
    return { receipt: response.receipt };
  }
  if (!rows.length) {
    const visibleAt = since + target.visibilityMs;
    if (Date.now() < visibleAt) return { state: 'waiting_visibility' };
    if (response.state !== finalStates.absent || claims?.outcome !== 'absent'
        || !(Date.parse(claims.observed_at) >= visibleAt)) return pending;
  } else {
    const [row] = rows;
    if (row?.action_id !== request.action_id || row.input_digest !== request.input_digest
        || !Object.entries(request.lookupKey).every(([key, value]) => row[key] === value)
        || row.state !== finalStates.committed || claims?.outcome !== 'committed'
        || row.reference !== claims.resource_reference) return pending;
  }
  return { receipt: response.receipt };
}
