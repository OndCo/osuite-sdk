import test from 'node:test';
import assert from 'node:assert/strict';
import { createGovernedTools } from '../executor.mjs';
import { compareOrders, orderCheck, orderCode, orderSnapshot } from '../contract.mjs';
import { studioFixture } from './studio.fixture.mjs';

const order = (item = 'headphones-a', extra = {}) => ({ payee: 'shop-1', currency: 'BRL', total_minor: 24990, lines: [{ item, quantity: 1 }], ...extra });
const params = (item = 'headphones-a') => ({ name: 'place_order', arguments: { sku: item, amount_minor: 24990, currency: 'BRL' } });

// The shop keeps what it recorded in `shop.recorded`. The customer asked for `asked`.
async function setup(t, { asked = order(), sent, confirmed } = {}) {
  const fixture = await studioFixture(), shop = { asked, writes: 0, recorded: null };
  const bindings = { place_order: {
    revision: 'place_order-v1', amount: { currency: 'BRL', unit: 'minor', path: ['amount_minor'] },
    describe: args => ({ action_type: 'payment', declared_goal: 'Buy one item', systems_touched: ['shop'], input_summary: { sku: args.sku ?? null } }),
    order: {
      expected: async ({ operationId }) => { assert.match(operationId, /^order-/); return shop.asked; },
      sent: sent ?? (({ params: call }) => order(call.arguments.sku)),
      confirmed: confirmed ?? (result => result.order),
    },
  } };
  const tools = createGovernedTools({ config: fixture.config, namespace: 'shop', journalPath: fixture.journalPath, bindings, initializeJournal: true });
  t.after(async () => { tools.close(); await fixture.close(); });
  const buy = (recorded = item => item) => async ({ arguments: args }) => {
    shop.writes++;
    shop.recorded = recorded(order(args.sku));
    return { order: shop.recorded };
  };
  return { ...fixture, shop, tools, bindings, buy };
}
const lastReport = f => JSON.parse([...f.actions.values()].at(-1).output_summary);

test('an order that was asked for, sent and recorded alike is completed', async t => {
  const f = await setup(t);
  await f.tools.run('order-1', params(), f.buy());
  const status = await f.tools.status('order-1');
  assert.equal(status.state, 'completed');
  assert.deepEqual(status.order, { state: 'match', fields: [] });
  assert.deepEqual(lastReport(f).order_check, { state: 'match', fields: [] });
  // The digest of the order is signed with the call.
  const [action] = f.actions.values();
  assert.match(JSON.parse(action.input_summary).osuite_native_call.order_digest, /^[a-f0-9]{64}$/);
});

test('the wrong item is stopped before anybody is asked and before anything is sent', async t => {
  const f = await setup(t);
  await assert.rejects(f.tools.run('order-1', params('headphones-b'), f.buy()), error => {
    assert.equal(error.code, 'ORDER_DIFFERENT');
    assert.deepEqual(error.details.fields, ['lines']);
    assert.match(error.message, /Nothing was sent/);
    assert.equal(error.recovery.nextStep, 'stop');
    return true;
  });
  assert.equal(f.shop.writes, 0);
  assert.equal(f.counts.actionPosts, 0);
  // The journal has nothing on it, so the right call may still use this ID.
  assert.equal(await f.tools.status('order-1'), null);
  await f.tools.run('order-1', params(), f.buy());
  assert.equal(f.shop.writes, 1);
});

for (const [label, sent] of [
  ['no item', () => order(undefined, { lines: [] })], ['no quantity', () => order('x', { lines: [{ item: 'headphones-a' }] })],
  ['nothing', () => null], ['an error', () => { throw new Error('unknown code'); }], ['a Promise that fails', async () => { throw new Error('no'); }],
]) test(`a call that says ${label} about its order is not sent`, async t => {
  const f = await setup(t, { sent });
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), error => error.code === 'ORDER_UNCONFIRMED' && error.details.phase === 'request');
  assert.equal(f.shop.writes, 0);
  assert.equal(f.counts.actionPosts, 0);
});

test('without a record of what the customer asked for nothing is sent', async t => {
  const f = await setup(t, { asked: null });
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), { code: 'ORDER_UNCONFIRMED' });
  assert.equal(f.shop.writes, 0);
});

test('Studio gets a note of a call that was stopped, one for each mistake', async t => {
  const f = await setup(t), notes = [];
  f.control.sendGuard = (response, body) => {
    notes.push(body);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ decision: 'block' }));
  };
  const wrong = item => assert.rejects(f.tools.run('order-1', params(item), f.buy()), { code: 'ORDER_DIFFERENT' });
  await wrong('headphones-b'); await wrong('headphones-b'); await wrong('headphones-c');
  assert.deepEqual(notes.map(note => JSON.parse(note.input_summary).osuite_native_call.order_check), Array(3).fill('order.different.lines'));
  assert.equal(JSON.parse(notes[0].input_summary).sku, 'headphones-b');
  assert.equal(notes[0].action_id, notes[1].action_id);
  assert.notEqual(notes[0].action_id, notes[2].action_id);
  assert.ok(notes.every(note => note.native_runtime_evidence && note.native_guard_replay === 'v1'));
  assert.equal(f.counts.invalidSignatures, 0);
  // The note does not close the operation itself.
  f.control.sendGuard = null;
  await f.tools.run('order-1', params(), f.buy());
  assert.ok(!notes.some(note => f.actions.has(note.action_id)));
  assert.equal(f.shop.writes, 1);
});

test('a wrong order stays stopped if Studio can’t take the note', async t => {
  const f = await setup(t);
  for (const change of [{ postureUnavailable: true }, { postureUnavailable: false, sendGuard: response => response.destroy() }, { sendGuard: null, guardError: { error: 'no' } }, { guardError: null, decision: 'allow' }]) {
    Object.assign(f.control, change);
    await assert.rejects(f.tools.run('order-1', params('headphones-b'), f.buy()), { code: 'ORDER_DIFFERENT' });
  }
  assert.equal(f.shop.writes, 0);
  assert.equal(f.counts.actionPosts, 0);
});

for (const [label, recorded, fields] of [
  ['another item', o => ({ ...o, lines: [{ item: 'headphones-b', quantity: 1 }] }), ['lines']],
  ['another quantity', o => ({ ...o, lines: [{ item: 'headphones-a', quantity: 2 }] }), ['lines']],
  ['one item more', o => ({ ...o, lines: [...o.lines, { item: 'case', quantity: 1 }] }), ['lines']],
  ['another total', o => ({ ...o, total_minor: 24991 }), ['total_minor']],
  ['another payee and currency', o => ({ ...o, payee: 'shop-2', currency: 'USD' }), ['payee', 'currency']],
]) test(`a merchant that records ${label} is noticed and never sent again`, async t => {
  const f = await setup(t);
  await assert.rejects(f.tools.run('order-1', params(), f.buy(recorded)), error => {
    assert.equal(error.code, 'ORDER_DIFFERENT');
    assert.deepEqual(error.details, { phase: 'result', fields });
    assert.equal(error.status.state, 'uncertain');
    assert.equal(error.recovery.nextStep, 'reconcile_without_resend');
    assert.match(error.message, /was sent.*Do not send it again/);
    return true;
  });
  const status = await f.tools.status('order-1');
  assert.equal(status.state, 'uncertain');
  assert.deepEqual(status.order, { state: 'different', fields });
  assert.deepEqual(lastReport(f).order_check, { state: 'different', fields });
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.shop.writes, 1);
});

for (const [label, confirmed, fields] of [
  ['no lines', result => ({ ...result.order, lines: undefined }), ['lines']],
  ['only that it was paid', () => ({ status: 'paid' }), ['payee', 'currency', 'total_minor', 'lines']],
  ['nothing readable', () => { throw new Error('not found'); }, ['payee', 'currency', 'total_minor', 'lines']],
]) test(`a merchant that answers ${label} leaves the order open`, async t => {
  const f = await setup(t, { confirmed });
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), error => {
    assert.equal(error.code, 'ORDER_UNCONFIRMED');
    assert.deepEqual(error.details.phase, 'result');
    return true;
  });
  const { state, order: check } = await f.tools.status('order-1');
  assert.equal(state, 'uncertain');
  assert.equal(check.state, 'unknown');
  assert.deepEqual([...check.fields].sort(), [...fields].sort());
  assert.equal(f.shop.writes, 1);
});

test('an approval holds only for the order that was reviewed', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), { code: 'AWAITING_APPROVAL' });
  f.approve();
  // The customer raises the quantity, and the agent follows. The arguments stay the same.
  f.shop.asked = order('headphones-a', { lines: [{ item: 'headphones-a', quantity: 2 }] });
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), { code: 'ORDER_DIFFERENT' });
  assert.equal(f.shop.writes, 0);
  f.shop.asked = order();
  await f.tools.run('order-1', params(), f.buy());
  assert.equal(f.shop.writes, 1);
});

test('an approval does not carry over when the call and the order change together', async t => {
  let version = 1;
  const invoice = () => order(`invoice-7-v${version}`);
  const f = await setup(t, { asked: invoice(), sent: invoice, confirmed: result => result.order });
  f.control.decision = 'hold';
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), { code: 'AWAITING_APPROVAL' });
  f.approve();
  version = 2; f.shop.asked = invoice();
  await assert.rejects(f.tools.run('order-1', params(), f.buy()), { code: 'CONFLICT' });
  assert.equal(f.shop.writes, 0);
});

test('an order that changes while a person decides is not sent', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  setTimeout(() => { f.shop.asked = order('headphones-c'); f.approve(); }, 300);
  await assert.rejects(f.tools.run('order-1', params(), f.buy(), { waitMs: 5000 }), error => {
    assert.equal(error.code, 'CONFLICT');
    assert.equal(error.details.field, 'order');
    assert.match(error.message, /has changed since.*Nothing was sent/);
    return true;
  });
  assert.equal(f.shop.writes, 0);
});

test('a failed call says nothing about the order and stays unknown', async t => {
  const f = await setup(t);
  await assert.rejects(f.tools.run('order-1', params(), async () => { throw new Error('timeout'); }), { code: 'OUTCOME_UNKNOWN' });
  assert.deepEqual((await f.tools.status('order-1')).order, { state: 'unknown', fields: [] });
  const result = await f.tools.run('order-2', params(), async () => ({ isError: true }));
  assert.deepEqual(result, { isError: true });
  assert.equal((await f.tools.status('order-2')).state, 'uncertain');
});

test('the binding names all three answers and no other recovery', async t => {
  const f = await setup(t);
  const open = change => () => createGovernedTools({ config: f.config, namespace: 'shop', journalPath: f.journalPath,
    bindings: { place_order: { ...f.bindings.place_order, ...change } } });
  const { expected, sent, confirmed } = f.bindings.place_order.order;
  for (const value of [null, {}, { expected, sent }, { expected, sent, confirmed: null }, { expected, sent, confirmed, extra: 1 }]) {
    assert.throws(open({ order: value }), { code: 'INVALID_MAPPING' });
  }
});

test('orders are compared by their parts, not by their spelling', () => {
  const split = order('a', { lines: [{ item: 'b', quantity: 1 }, { item: 'a', quantity: 1 }, { item: 'b', quantity: 2 }] });
  const joined = order('a', { lines: [{ item: 'a', quantity: 1 }, { item: 'b', quantity: 3 }], note: 'gift' });
  assert.equal(compareOrders(orderSnapshot(split), orderSnapshot(joined)).state, 'match');
  for (const value of [undefined, null, 5, 'x', [], {}, { lines: 'a' }, { lines: [null] }, { lines: [{ item: 'a', quantity: 0 }] },
    { lines: [{ item: 'a', quantity: 1.5 }] }, { total_minor: '1', currency: 'brl', payee: ' ' }, new Proxy({}, {})]) {
    assert.deepEqual(orderSnapshot(value), {});
  }
  // One difference is enough. A missing part cannot hide it.
  assert.deepEqual(compareOrders(orderSnapshot(order()), { currency: 'USD' }), { state: 'different', fields: ['currency'] });
  assert.equal(compareOrders({}, {}).state, 'unknown');
  for (const check of [{ state: 'match', fields: [] }, { state: 'different', fields: ['payee', 'currency', 'total_minor', 'lines'] }]) {
    assert.deepEqual(orderCheck(orderCode(check)), check);
  }
  assert.equal(orderCheck('target_pending'), null);
  assert.equal(orderCheck(null), null);
});

test('a wrong order never comes back as a normal result', async t => {
  const f = await setup(t);
  for (const [id, answer] of [['u', { isError: undefined }], ['n', { isError: null }]]) {
    await assert.rejects(f.tools.run(`order-${id}`, params(), async () => ({ ...answer, order: order('headphones-b') })), { code: 'ORDER_DIFFERENT' });
  }
  await assert.rejects(f.tools.run('order-proxy', params(), async () => new Proxy({ order: order('headphones-b') }, {})), { code: 'ORDER_DIFFERENT' });
  // A tool that says it failed is no order at all. The caller reads the answer.
  assert.equal((await f.tools.run('order-failed', params(), async () => ({ isError: true, order: order('headphones-b') }))).isError, true);
  assert.equal((await f.tools.status('order-failed')).state, 'uncertain');
});

test('an approval that comes at once still leads to a second look at the order', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  f.control.sendReceipt = (response, status, body) => {
    f.control.sendReceipt = null;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
    f.approve();
    f.shop.asked = order('headphones-c');
  };
  await assert.rejects(f.tools.run('order-1', params(), f.buy(), { waitMs: 5000 }), error => error.code === 'CONFLICT' && error.details.field === 'order');
  assert.equal(f.shop.writes, 0);
});

test('an order that nobody can read again is unconfirmed, and the approval stays', async t => {
  const f = await setup(t);
  f.control.decision = 'hold';
  setTimeout(() => { f.shop.asked = undefined; f.approve(); }, 300);
  await assert.rejects(f.tools.run('order-1', params(), f.buy(), { waitMs: 5000 }), error => error.code === 'ORDER_UNCONFIRMED' && error.details.phase === 'request');
  assert.equal(f.shop.writes, 0);
  f.shop.asked = order();
  await f.tools.run('order-1', params(), f.buy());
  assert.equal(f.shop.writes, 1);
});
