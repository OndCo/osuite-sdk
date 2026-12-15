import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { buildOperationId, createGovernedTools, validateInvocation, validateOperationId, previewAmountMapping } from '../../governed-tools.mjs';
import { makeInvocation } from '../contract.mjs';
import { studioFixture, bindings, params } from './studio.fixture.mjs';

const intent = { intent: 'invoice:42', version: '1', sequence: 1 };
test('the business identifier, version and sequence survive process restarts', () => {
  const id = buildOperationId(intent);
  assert.match(id, /^op_[a-f0-9]{64}$/);
  const module = new URL('../../governed-tools.mjs', import.meta.url).href;
  const again = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
    `import { buildOperationId } from '${module}'; console.log(buildOperationId(${JSON.stringify(intent)}));`], { encoding: 'utf8' });
  assert.equal(again.trim(), id);
  assert.equal(buildOperationId({ ...intent, version: 1 }), id);
  for (const change of [{ intent: 'invoice:43' }, { version: '2' }, { sequence: 2 }]) {
    assert.notEqual(buildOperationId({ ...intent, ...change }), id);
  }
  assert.notEqual(buildOperationId({ ...intent, intent: 'a:b', version: 'c' }),
    buildOperationId({ ...intent, intent: 'a', version: 'b:c' }));
  for (const change of [{ intent: ' ' }, { version: '' }, { sequence: -1 }, { sequence: 1.5 }]) {
    assert.throws(() => buildOperationId({ ...intent, ...change }), { code: 'INVALID_INPUT', path: Object.keys(change)[0] });
  }
  assert.deepEqual(validateOperationId('_a.B-9' + '1'.repeat(122)), { ok: true });
  assert.deepEqual(validateInvocation({ operationId: id, params: params() }), { ok: true });
  assert.deepEqual(validateInvocation(params()), { ok: true });
});

test('preflight and run reject identical paths before a description, fetch or callback', async t => {
  const fixture = await studioFixture();
  let calls = 0;
  const unexpected = () => { calls++; throw new Error('Unexpected call'); };
  t.mock.method(globalThis, 'fetch', unexpected);
  const tools = createGovernedTools({ config: fixture.config, namespace: 'billing', journalPath: fixture.journalPath,
    initializeJournal: true, bindings: { 'ledger.append': { ...bindings['ledger.append'], describe: unexpected } } });
  t.after(async () => { tools.close(); await fixture.close(); });
  for (const operationId of ['x3:case:ref:1', 'ev2:case:ref:1', 'x'.repeat(129), 'a..b', '.start', '支付', '', undefined]) {
    const check = validateOperationId(operationId);
    assert.equal(check.ok, false);
    assert.equal(check.code, 'INVALID_OPERATION_ID');
    assert.equal(check.path, 'operationId');
    assert.ok(check.message && !check.message.includes(check.code));
    assert.deepEqual(validateInvocation({ operationId, params: params() }), check);
    await assert.rejects(tools.run(operationId, params(), unexpected), { code: check.code, path: check.path, message: check.message });
  }
  for (const [args, path] of [[{ reason: undefined }, 'params.arguments.reason'],
    [{ lines: [{ reason: undefined }] }, 'params.arguments.lines[0].reason'],
    [{ get private() { unexpected(); } }, 'params.arguments.private'],
    [{ amount: Infinity }, 'params.arguments.amount']]) {
    const input = { operationId: 'valid', params: { name: 'ledger.append', arguments: args } };
    const check = validateInvocation(input);
    assert.equal(check.ok, false);
    assert.equal(check.code, 'INVALID_INPUT');
    assert.equal(check.path, path);
    assert.deepEqual(validateInvocation(input.params), check);
    await assert.rejects(tools.run(input.operationId, input.params, unexpected), { code: check.code, path, message: check.message });
  }
  assert.equal(calls, 0);
});

const amount = { currency: 'USD', unit: 'minor', path: ['payment', 'cents'] };
function binding(system, summary = {}) {
  return { revision: 'r1', describe: () => ({
    action_type: 'api', declared_goal: 'Check scope', systems_touched: [system], input_summary: summary,
  }) };
}
const registry = {
  pay: { ...binding('billing'), amount },
  record: binding('billing', { amount_usd: 12 }),
  other: binding('warehouse'),
};

test('amount evidence is distinct from display and scoped to the actual system', () => {
  const request = { name: 'pay', arguments: { payment: { cents: 1200 }, memo: 'private' } };
  const result = previewAmountMapping(registry, request);
  assert.equal(result.source, 'local');
  assert.deepEqual(result.unmapped_tools, ['record']);
  assert.deepEqual(result.tools.map(tool => [tool.name, tool.amount_path, tool.signed_evidence_available, tool.amount_source]),
    [['pay', amount.path, true, 'signed'], ['record', null, false, 'display'], ['other', null, false, 'missing']]);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal(previewAmountMapping(registry, { ...request, name: 'record' }).amount_source, 'display');
  const unsigned = previewAmountMapping(registry, { tool: { name: 'pay' },
    request: { amount_minor: 1200, signed_amount: false, currency: 'USD' } });
  assert.equal(unsigned.amount_source, 'display');
  assert.equal(unsigned.tools[2].amount_source, 'missing');
  assert.equal(previewAmountMapping(registry, { tool: { name: 'pay' },
    request: { amount_minor: 1200, signed_amount: true, currency: 'EUR' } }).tools[0].issue, 'NATIVE_AMOUNT_CONFLICT');
});

test('preview agrees with enforcement for missing, zero, conflicting and unsupported amounts and keys', () => {
  const config = { baseUrl: 'https://studio.example', orgId: 'org', agentId: 'agent', runtimeId: 'sdk' };
  for (const [payment, patch] of [[{}, {}], [{ cents: 0 }, {}], [{ cents: -1 }, {}], [{ cents: 1.2 }, {}],
    [{ cents: 1200, currency: 'CAD' }, {}], [{ cents: 1200 }, { amount: { ...amount, unit: 'major' } }],
    [{ cents: 1200 }, { businessKey: { path: ['request'] } }], [{ cents: 1200 }, {}]]) {
    const bindings = { pay: { ...registry.pay, ...patch } };
    const params = { name: 'pay', arguments: { payment } };
    const { context } = makeInvocation({ config, namespace: 'billing', operationId: 'test', bindings, params });
    const { tools: [row] } = previewAmountMapping(bindings, params);
    assert.equal(row.issue, context.native_amount_issue ?? null);
    assert.equal(row.signed_evidence_available, !!context.native_amount);
  }
});
