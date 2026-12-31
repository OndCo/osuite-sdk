import { it, expect, vi } from 'vitest';
import { parse } from '../../sdk/cli/parser.mjs';

it('keeps every action type and value, including when using JSON output', () => {
  const parsed = parse('gate check --action-type deploy --action-type rollback --value a --value b --allow-without-person --json'.split(' '));
  expect(parsed.args).toMatchObject({ 'action-type': ['deploy', 'rollback'], value: ['a', 'b'], 'allow-without-person': true });
  expect(parsed.opts.json).toBe(true);
  expect(() => parse(['gate', 'check', '--target', 'a', '--target', 'b'])).toThrow();
});

it('never turns a value that looks like a flag into a help page', () => {
  for (const flag of ['-h', '--help']) expect(() => parse(['gate', 'check', '--target', 'a', '--value', flag])).toThrow();
  expect(parse(['gate', 'check', '--help']).help).toBe(true);
});

it('requires a matching, unambiguous Studio decision', async () => {
  const { checkGate } = await import('../../sdk/cli/gate.mjs');
  const input = { action_id: 'a', target: 't', action_types: ['deploy'] };
  const result = { action_id: 'a', allowed: true, schema_version: 'osuite.gate.v1', code: 'ALLOWED', checked_at: new Date().toISOString() };
  const request = vi.fn(async () => ({ status: 200, body: result }));
  expect(await checkGate({ request }, input)).toEqual(result);
  expect(request).toHaveBeenCalledWith('POST', '/api/gate/check', input);
  await expect(checkGate({ request }, { ...input, values: Array(21).fill('a') })).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
  for (const change of [{ action_id: 'b' }, { schema_version: 'v2' }, { allowed: 1 }, { allowed: false },
    { code: 'NOT_APPROVED' }, { code: 'constructor' }, { checked_at: null }, { checked_at: 'yesterday' }, { checked_at: '2026-02-30T00:00:00.000Z' }]) {
    const client = { request: async () => ({ status: 200, body: { ...result, ...change } }) };
    await expect(checkGate(client, input)).rejects.toThrow();
  }
});

it('checks new images across container lists and never reuses an annotation', async () => {
  const { admit } = await import('../../sdk/cli/gateKubernetes.mjs');
  const object = id => ({ metadata: { name: 'web', annotations: { 'osuite.ai/action-id': id } },
    spec: { containers: [{ image: 'old' }] } });
  const req = { userInfo: { username: 'agent' }, operation: 'UPDATE', resource: { resource: 'pods' }, namespace: 'n',
    name: 'web', oldObject: object('a'), object: object('b') };
  req.object.spec.ephemeralContainers = [{ image: 'new' }];
  const check = vi.fn(async () => ({ allowed: true, code: 'ALLOWED' }));
  const run = (extra, users = []) => admit({ ...req, ...extra }, users, check);
  expect((await run({})).allowed).toBe(true);
  expect(check).toHaveBeenCalledWith(expect.objectContaining({ target: 'n/pods/web', values: ['new'], action_id: 'b' }));
  for (const extra of [{ object: object('a') }, { oldObject: null }, { subResource: 'scale' }, { operation: 'CONNECT' },
    { operation: 'DELETE' }, { userInfo: {} }]) expect((await run(extra, ['agent'])).allowed).toBe(false);
  expect((await run({ operation: 'DELETE' }, ['agent2'])).allowed).toBe(true);
  expect(check).toHaveBeenCalledTimes(1);
  const create = { operation: 'CREATE', oldObject: null, dryRun: true };
  await run({ ...create, resource: { resource: 'namespaces' }, name: 'n', object: { ...object('a'), metadata: {
    name: 'n', annotations: { 'osuite.ai/action-id': 'a' },
  } } }, ['ag*']);
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ target: 'namespaces/n', values: ['old'] }));
  await run({ ...create, name: '', object: object('c') });
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ target: 'n/pods/web', action_id: 'c' }));
  check.mockClear();
  for (const extra of [{ resource: { resource: 'pods' }, subResource: 'eviction' }, { resource: { resource: 'serviceaccounts' }, subResource: 'token' }]) {
    expect((await run({ ...create, ...extra })).allowed).toBe(false);
  }
  expect(check).not.toHaveBeenCalled();
  const spec = { containers: [{ image: 'app' }], volumes: [{ name: 'data' }, { image: { reference: 'files' } }] };
  await run({ ...create, resource: { resource: 'podtemplates' }, object: { metadata: object('d').metadata, template: { spec } } });
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ values: ['app', 'files'] }));
});
