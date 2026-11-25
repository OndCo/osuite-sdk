import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { assessRefundEvidence } from '../../business-evidence.mjs';

const approvalType = 'osuite.refund.approval.v1';
const ownerType = 'osuite.refund.owner_close.v1';
const domain = 'osuite.refund_evidence.signature.v1';
const approval = generateKeyPairSync('ed25519');
const owner = generateKeyPairSync('ed25519');
const pin = pair => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const pins = { approver: pin(approval), owner: pin(owner) };
const expected = {
  orgId: 'org-demo', actionId: 'act-41', operationId: 'refund-72',
  resourceId: 'shop-ledger', accountId: 'acct-19', destination: 'card-alias-8',
  amountMinor: 2500, currency: 'CAD', closeId: 'close-004',
};
const proofExport = { export_type: 'osuite.proof_export.v1', org_id: 'org-demo', action_id: 'act-41' };
const scope = s => [s.orgId, s.actionId, s.operationId, s.resourceId, s.accountId,
  s.destination, s.amountMinor, s.currency, s.closeId];

// Source-side fixtures implement the wire contract independently of the examiner.
function record(type, s, fields, key, signingDomain = domain) {
  const body = [type, scope(s), ...fields];
  const sig = sign(null, Buffer.from(JSON.stringify([signingDomain, ...body])), key.privateKey);
  return [...body, sig.toString('base64')];
}
const grant = (s = expected, limit = 3000) => record(approvalType, s, ['staff:ada', limit], approval);
const read = (s = expected, complete = true, outcome = 'posted', ref = 'ledger-127') =>
  record(ownerType, s, [complete, outcome, ref], owner);
const wire = (...records) => JSON.stringify(records);
const input = overrides => ({
  proofExport, expected, pins, approvalEvidence: wire(grant()), ownerEvidence: wire(read()), ...overrides,
});
const known = (source, value) => ({ status: 'known', source, reason: 'verified', value });
const unknown = (source, reason) => ({ status: 'unknown', source, reason, value: null });
const positive = {
  profile: 'osuite.refund_evidence.v1',
  approver: known('approver', 'staff:ada'),
  limitMinor: known('approver', 3000),
  settlement: known('resource_owner', { outcome: 'posted', postingRef: 'ledger-127' }),
};
function unknownBoth(result, reason) {
  assert.deepEqual(result.approver, unknown('approver', reason));
  assert.deepEqual(result.limitMinor, unknown('approver', reason));
  assert.deepEqual(result.settlement, unknown('resource_owner', reason));
}

test('two logical entry fixtures use one examiner, not an entry label or Studio outcome', () => {
  for (const [entry, status] of [['returns-desk', 'pending'], ['nightly-returns', 'revoked']]) {
    const locator = { ...proofExport, action: { entry, status }, verification: { settled: false } };
    assert.deepEqual(assessRefundEvidence(input({ proofExport: locator })), positive);
    const bare = assessRefundEvidence({ expected, pins, proofExport: locator });
    unknownBoth(bare, 'missing_evidence');
  }
});

test('desk and batch adapters use the same ledger and examiner without joining on amount', () => {
  const batchScope = { ...expected, operationId: 'refund-73', actionId: 'act-42' };
  const batchProof = { ...proofExport, action_id: batchScope.actionId };
  const caseA = { anchor: expected, approval: wire(grant()), owner: wire(read()) };
  const caseB = { anchor: batchScope, approval: wire(grant(batchScope)),
    owner: wire(read(batchScope, true, 'not_posted', null)) };
  function examine(proof, c) {
    return assessRefundEvidence({ proofExport: proof, expected: c.anchor, pins,
      approvalEvidence: c.approval, ownerEvidence: c.owner });
  }
  const fromDesk = ticket => examine(ticket.proof, ticket.caseFile);
  const fromBatch = row => examine(row.exportedLocator, row.reviewFile);
  assert.deepEqual(fromDesk({ proof: proofExport, caseFile: caseA }), positive);
  const batch = fromBatch({ exportedLocator: batchProof, reviewFile: caseB });
  assert.deepEqual(batch.settlement, known('resource_owner', { outcome: 'not_posted', postingRef: null }));
  const crossed = fromBatch({ exportedLocator: batchProof, reviewFile: { ...caseB, owner: caseA.owner } });
  assert.deepEqual(crossed.approver, positive.approver);
  assert.deepEqual(crossed.settlement, unknown('resource_owner', 'scope_mismatch'));
});

test('each role stands alone; only a complete signed absence establishes not_posted', () => {
  const absence = wire(read(expected, true, 'not_posted', null));
  const a = assessRefundEvidence(input({ approvalEvidence: undefined, ownerEvidence: absence }));
  assert.deepEqual(a.approver, unknown('approver', 'missing_evidence'));
  assert.deepEqual(a.limitMinor, unknown('approver', 'missing_evidence'));
  assert.deepEqual(a.settlement, known('resource_owner', { outcome: 'not_posted', postingRef: null }));
  const b = assessRefundEvidence(input({ ownerEvidence: '[]' }));
  assert.deepEqual(b.approver, positive.approver);
  assert.deepEqual(b.limitMinor, positive.limitMinor);
  assert.deepEqual(b.settlement, unknown('resource_owner', 'missing_evidence'));
  const partial = assessRefundEvidence(input({ ownerEvidence: wire(read(expected, false, 'not_posted', null)) }));
  assert.deepEqual(partial.settlement, unknown('resource_owner', 'incomplete_observation'));
});

test('an explicit owner outcome and its posting reference must agree', () => {
  for (const [outcome, ref] of [['not_posted', 'ledger-1'], ['posted', null]]) {
    const facts = assessRefundEvidence(input({ ownerEvidence: wire(read(expected, true, outcome, ref)) }));
    assert.deepEqual(facts.settlement, unknown('resource_owner', 'contradictory_observation'));
    assert.deepEqual(facts.approver, positive.approver);
  }
});

test('one role cannot vote twice, even with identical records; no last-write-wins', () => {
  const g = grant(), r = read();
  for (const records of [[g, g], [g, grant(expected, 4000)], [g, g, g]]) {
    const facts = assessRefundEvidence(input({ approvalEvidence: wire(...records) }));
    assert.deepEqual(facts.approver, unknown('approver', 'ambiguous_evidence'));
    assert.deepEqual(facts.limitMinor, unknown('approver', 'ambiguous_evidence'));
    assert.deepEqual(facts.settlement, positive.settlement);
  }
  for (const records of [[r, r], [r, read(expected, true, 'not_posted', null)]]) {
    const facts = assessRefundEvidence(input({ ownerEvidence: wire(...records) }));
    assert.deepEqual(facts.settlement, unknown('resource_owner', 'ambiguous_evidence'));
    assert.deepEqual(facts.approver, positive.approver);
  }
});

test('all nine independently pinned scope fields bind both records, including op and exact close', () => {
  for (const field of Object.keys(expected)) {
    const changed = { ...expected, [field]: field === 'amountMinor' ? 2501
      : field === 'currency' ? 'EUR' : expected[field] + '-2' };
    const a = assessRefundEvidence(input({ approvalEvidence: wire(grant(changed)) }));
    assert.deepEqual(a.approver, unknown('approver', 'scope_mismatch'), field);
    assert.deepEqual(a.settlement, positive.settlement, field);
    const b = assessRefundEvidence(input({ ownerEvidence: wire(read(changed)) }));
    assert.deepEqual(b.settlement, unknown('resource_owner', 'scope_mismatch'), field);
    assert.deepEqual(b.approver, positive.approver, field);
  }
});

test('type, org and action come from the real export locator, never nested fields', () => {
  for (const field of ['export_type', 'org_id', 'action_id']) {
    const bad = { ...proofExport, [field]: 'other', action: proofExport };
    unknownBoth(assessRefundEvidence(input({ proofExport: bad })), 'locator_mismatch');
  }
  unknownBoth(assessRefundEvidence(input({ proofExport: { type: proofExport.export_type, action: proofExport } })), 'locator_mismatch');
});

test('pins are role-bound, independent, and not taken from either export or records', () => {
  const sameKeyRead = record(ownerType, expected, [true, 'posted', 'r1'], approval);
  unknownBoth(assessRefundEvidence(input({
    pins: { approver: pins.approver, owner: Buffer.from(pins.approver, 'base64').toString('base64') },
    ownerEvidence: wire(sameKeyRead),
  })), 'shared_pin');
  const a = assessRefundEvidence(input({ ownerEvidence: wire(sameKeyRead) }));
  assert.deepEqual(a.settlement, unknown('resource_owner', 'invalid_signature'));
  assert.deepEqual(a.approver, positive.approver);
  const b = assessRefundEvidence(input({ pins: { approver: pins.approver },
    proofExport: { ...proofExport, pins, owner: pins.owner, settlement: 'posted' } }));
  assert.deepEqual(b.settlement, unknown('resource_owner', 'missing_pin'));
  assert.deepEqual(b.approver, positive.approver);
  const otherCurve = generateKeyPairSync('x25519');
  for (const invalid of [pin(otherCurve), pins.approver + '\n', {}, approval.publicKey]) {
    const c = assessRefundEvidence(input({ pins: { approver: invalid, owner: pins.owner } }));
    assert.deepEqual(c.approver, unknown('approver', 'invalid_pin'));
    assert.deepEqual(c.settlement, positive.settlement);
  }
});

test('signatures cover the versioned domain, role, scope and entire role payload', () => {
  const altered = grant();
  altered[3] += 1;
  const oldDomain = record(approvalType, expected, ['staff:ada', 3000], approval, 'other-profile');
  for (const r of [altered, oldDomain, record(approvalType, expected, ['staff:ada', 3000], owner)]) {
    const facts = assessRefundEvidence(input({ approvalEvidence: wire(r) }));
    assert.deepEqual(facts.approver, unknown('approver', 'invalid_signature'));
    assert.deepEqual(facts.limitMinor, unknown('approver', 'invalid_signature'));
    assert.deepEqual(facts.settlement, positive.settlement);
  }
  const changedRef = read();
  changedRef[4] = 'other-receipt';
  assert.deepEqual(assessRefundEvidence(input({ ownerEvidence: wire(changedRef) })).settlement,
    unknown('resource_owner', 'invalid_signature'));
  const under = assessRefundEvidence(input({ approvalEvidence: wire(grant(expected, 2499)) }));
  assert.deepEqual(under.approver, unknown('approver', 'insufficient_limit'));
  assert.deepEqual(under.limitMinor, unknown('approver', 'insufficient_limit'));
  assert.deepEqual(under.settlement, positive.settlement);
});

test('finite bounded wire, exact record shape, canonical JSON and base64 only', () => {
  for (const evidence of [null, [], {}, '', '[', '[{}]', wire(read()), wire([...grant(), pins.approver]),
    wire([...grant().slice(0, -1), 'abc']), ' ' + wire(grant()), wire(grant()).replace('2500', '25e2'),
    wire(record(approvalType, expected, ['x'.repeat(129), 3000], approval)),
    wire(record(approvalType, expected, ['demo', 2.5], approval))]) {
    const facts = assessRefundEvidence(input({ approvalEvidence: evidence }));
    assert.equal(facts.approver.status, 'unknown');
    assert.deepEqual(facts.settlement, positive.settlement);
  }
  assert.deepEqual(assessRefundEvidence(input({ ownerEvidence: ' '.repeat(4097) })).settlement,
    unknown('resource_owner', 'evidence_too_large'));
  for (const change of [{amountMinor:0}, {amountMinor:1.1}, {amountMinor:2 ** 53}, {currency:'cad'},
    {closeId:''}, {operationId:'x'.repeat(129)}, {destination:'a\nb'}, {accountId:undefined}]) {
    unknownBoth(assessRefundEvidence(input({ expected: {...expected, ...change} })), 'invalid_expected_scope');
  }
});

test('documented upper boundaries are usable with frozen or null-prototype caller data', () => {
  const s = Object.assign(Object.create(null), expected, {
    operationId: 'o'.repeat(128), amountMinor: Number.MAX_SAFE_INTEGER,
  });
  const facts = assessRefundEvidence(Object.freeze(input({ expected: Object.freeze(s),
    proofExport: Object.freeze({ ...proofExport }), pins: Object.freeze({ ...pins }),
    approvalEvidence: wire(grant(s, s.amountMinor)), ownerEvidence: wire(read(s)),
  })));
  assert.deepEqual(facts.limitMinor, known('approver', Number.MAX_SAFE_INTEGER));
  assert.deepEqual(facts.settlement, positive.settlement);
});

test('reads only own data fields; no getters, proxy traps, callbacks or toJSON hooks', () => {
  let calls = 0;
  const touched = () => { calls++; throw new Error('must not run'); };
  const proxy = new Proxy({}, { get: touched, getOwnPropertyDescriptor: touched,
    getPrototypeOf: touched, ownKeys: touched });
  const noisy = { ...proofExport, get action() { return touched(); }, toJSON: touched };
  assert.deepEqual(assessRefundEvidence(input({ proofExport: noisy, onDecision: touched })), positive);
  for (const locator of [proxy, Object.create(proofExport), { ...proofExport, get org_id() { return touched(); } }]) {
    unknownBoth(assessRefundEvidence(input({ proofExport: locator })), 'locator_mismatch');
  }
  for (const v of [proxy, { toJSON: touched }, touched]) {
    const facts = assessRefundEvidence(input({ approvalEvidence: v }));
    assert.equal(facts.approver.status, 'unknown');
    assert.deepEqual(facts.settlement, positive.settlement);
  }
  for (const v of [null, undefined, proxy]) {
    assert.equal(assessRefundEvidence(v).settlement.status, 'unknown');
  }
  const partial = input({});
  Object.defineProperty(partial, 'ownerEvidence', { get: touched });
  assert.deepEqual(assessRefundEvidence(partial).approver, positive.approver);
  assert.equal(assessRefundEvidence(partial).settlement.status, 'unknown');
  assert.equal(calls, 0);
});
