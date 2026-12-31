import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const time = '2026-12-10T00:00:00Z';
async function read(name, ...inputs) {
  const { readChanges } = await import('../../sdk/cli/changeInput.mjs');
  const { changeProfiles } = await import('../../sdk/cli/changeProfiles.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'changes-'));
  try {
    const files = inputs.map((records, i) => {
      const file = join(dir, 'input-' + i);
      writeFileSync(file, typeof records === 'string' ? records : JSON.stringify(records));
      return file;
    });
    const profile = typeof name === 'string' ? changeProfiles[name] : { ...changeProfiles.generic, ...name };
    return await readChanges(profile, files, [], { period_from: '2026-12-01', period_to: '2026-12-31' });
  } finally { rmSync(dir, { recursive: true }); }
}

it('keeps a mixed write and a token grant even when the log says read', async () => {
  const entry = (insertId, methodName, ...permissions) => ({ insertId, timestamp: time,
    protoPayload: { methodName, authorizationInfo: permissions.map(permissionType => ({ permissionType })) } });
  const result = await read('google-cloud-audit', { entries: [entry('a', 'GenerateAccessToken', 'ADMIN_READ'),
    entry('b', 'Write', 'data_read', 'data_write'), entry('c', 'Read', 'DATA_READ')] });
  expect(result.rows.map(r => r.operation)).toEqual(['GenerateAccessToken', 'Write']);
  expect(result.skipped.read_only).toBe(1);
});

it('finds a marker after an unrelated detail and never retains its surroundings', async () => {
  const result = await read('entra-audit', { value: [{ id: 1, activityDateTime: time, activityDisplayName: 'Add member to role X',
    additionalDetails: [{ value: 'unrelated' }, { value: 'osuite=abc~1 private' }] }] });
  expect(result.rows[0]).toMatchObject({ action_id: 'abc~1', grants_access: true });
  expect(JSON.stringify(result)).not.toContain('private');
});

it('counts every conflicting copy and rejects invalid calendar dates', async () => {
  const r = { time, id: 'a', operation: 'x' };
  const result = await read('generic', [r, r, { ...r, actor: 'b' }, { ...r, id: 'b', time: '2026-02-30T00:00:00Z' }]);
  expect(result.unread).toBe(4);
  expect(result.rows).toEqual([]);
});

it('reads a quoted AuditData column and counts an invalid expansion', async () => {
  const event = { Id: 0, Workload: 'Exchange', Operation: 'Add-MailboxPermission', CreationTime: time.slice(0, -1), UserId: 'a,b' };
  const csv = 'AuditData\r\n"' + JSON.stringify(event).replaceAll('"', '""') + '"\r\ninvalid';
  const result = await read('microsoft-365', csv);
  expect(result.unread).toBe(1);
  expect(result.rows[0]).toMatchObject({ external_id: '0', operation: 'Exchange:Add-MailboxPermission', actor: 'a,b', grants_access: true });
});

it('uses the Azure fallback ID and checks the period once at the start of the operation', async () => {
  const event = { eventDataId: 'a', eventTimestamp: time, operationName: { value: 'storage/LISTKEYS/action' },
    status: { value: 'Succeeded' }, category: { value: 'administrative' } };
  const result = await read('azure-activity', { value: [event, { ...event, eventTimestamp: '2026-11-26T23:00:00Z', status: { value: 'Started' } }] });
  expect(result.first_record).toBe('2026-11-26T23:00:00.000Z');
  expect(result.last_record).toBe('2026-12-10T00:00:00.000Z');
  expect(result.skipped.outside_period).toBe(1);
  expect(result.skipped.other).toBe(0);
  expect(result.rows).toEqual([]);
  expect((await read('azure-activity', event)).rows[0].grants_access).toBe(true);
});

it('takes each field and its ID match mode from its earliest available stage across files', async () => {
  const { changeProfiles } = await import('../../sdk/cli/changeProfiles.mjs');
  const profile = { same_id: 'merge', fields: { ...changeProfiles.generic.fields,
    id: [{ join: [['parent'], ['child']], with: '/', all: true }, { first: [['id']] }],
    action_id: [{ exact: [['approval']] }, { marked: [['reason']] }] } };
  const start = { time, parent: 'A', child: 'B', id: 'unused', actor: 'x', read_only: true };
  const middle = { id: 'a/B', parent: 'A', time: '2026-12-10T00:01:00Z', operation: 'grant ', reason: 'osuite=abc', actor: 'X' };
  const end = { id: 'A/b', time: '2026-12-10T00:02:00Z', operation: 'GRANT ', target: 'z', approval: 'later', grants_access: true };
  const result = await read(profile, end, [start, middle]);
  expect(result).toEqual(await read(profile, [middle, start], end));
  expect(result.rows).toEqual([{ external_id: 'a/b', operation: 'grant ', target: 'z', actor: 'x',
    action_id: 'abc', marked: true, grants_access: true, occurred_at: '2026-12-10T00:00:00.000Z' }]);
  expect(result.unread).toBe(0);
});

it('counts failures only for nonempty sets of failed outcomes and combines read and access flags', async () => {
  const profile = { same_id: 'merge', begins: [[{ path: ['stage'], in: ['start'] }, { path: ['end'], exists: false }]] };
  const row = (id, extra) => ({ time, id, operation: 'update', ...extra });
  const start = { stage: 'START', failed: true }, failure = { failed: true }, readOnly = { read_only: true };
  const result = await read(profile, [
    row('a', start), row('b', start), row('b', failure), row('b', failure),
    row('c', failure), row('c'), row('d', readOnly), row('d', readOnly),
    row('e', readOnly), row('e'), row('f', readOnly), row('f', { ...readOnly, grants_access: true }),
    row('g', { ...start, end: true }), row('h', { operation: null }), row('h', { operation: null }),
  ]);
  expect(result.rows.map(r => r.external_id)).toEqual(['a', 'c', 'e', 'f']);
  expect(result.skipped).toEqual({ failed: 2, read_only: 1, other: 0, other_actors: 0, outside_period: 0 });
  expect(result.unread).toBe(1);
});

it('orders sub-millisecond stages before rounding and breaks exact ties consistently', async () => {
  const early = { id: 'one', operation: 'z', time: '2026-12-09T19:00:00.123001-05:00' };
  const late = { id: 'one', operation: 'a', time: '2026-12-10T00:00:00.123002Z' };
  const tie = { ...late, operation: 'b', actor: 'other' };
  const profile = { same_id: 'merge' };
  const result = await read(profile, [late, early]);
  expect(result.rows[0]).toMatchObject({ operation: 'z', occurred_at: '2026-12-10T00:00:00.123Z' });
  const separate = await read(profile, [late, { ...early, id: 'two' }]);
  expect(separate.rows.map(r => r.external_id)).toEqual(['two', 'one']);
  expect(await read(profile, [late, tie])).toEqual(await read(profile, [tie, late]));
});

it('counts open Kubernetes connections and ignores log reads', async () => {
  const result = await read('kubernetes-audit', ['attach', 'exec', 'portforward', 'proxy', 'log'].map(subresource => ({
    auditID: subresource, stage: 'ResponseStarted', stageTimestamp: time, verb: 'get', objectRef: { resource: 'pods', subresource },
  })));
  expect(result.rows.map(r => r.operation)).toEqual(['get/pods/attach', 'get/pods/exec', 'get/pods/portforward', 'get/pods/proxy']);
  expect(result.skipped.read_only).toBe(1);
});

it('rejects unsupported merge modes and unknown conditions inside begins', async () => {
  await expect(read({ same_id: 'last' }, [])).rejects.toThrow('same_id');
  await expect(read({ begins: [{ path: ['stage'], regex: '.*' }] }, [])).rejects.toThrow('regex');
});

it('shortens only long IDs and hashes the full case-sensitive or merged value', async () => {
  const id = 'A'.repeat(200), row = id => ({ time, id, operation: 'write' });
  const short = s => s.slice(0, 160) + '~' + createHash('sha256').update(s).digest('hex').slice(0, 32);
  const result = await read('generic', [row(id), row(id + '1'), row(id + '2')]);
  expect(result.rows.map(r => r.external_id)).toEqual([id, short(id + '1'), short(id + '2')]);
  const merged = await read({ same_id: 'merge' }, row(id + 'Z'), row(id.toLowerCase() + 'z'));
  expect(merged.rows.map(r => r.external_id)).toEqual([short(id.toLowerCase() + 'z')]);
});

it('rejects a wrong file even after a valid file and recognizes filtered records', async () => {
  const profile = { only: [{ path: ['type'], in: ['event'] }] };
  const quiet = { id: 'a', time, operation: 'write' };
  expect((await read(profile, [], quiet)).skipped.other).toBe(1);
  await expect(read(profile, quiet, [{ id: 'private' }, { time }])).rejects.toMatchObject({
    code: 'USAGE', message: expect.stringMatching(/input-1.*generic/),
  });
});

it('distinguishes Microsoft 365 operation names including their trailing spaces', async () => {
  const name = 'Update application – Certificates and secrets management';
  const result = await read('microsoft-365', ['', ' ', '  '].map((suffix, Id) => ({
    Id, CreationTime: time, Workload: 'AzureActiveDirectory', Operation: name + suffix,
  })));
  expect(result.rows.map(r => r.grants_access)).toEqual([true, true, false]);
  expect(result.rows[1].operation).toBe('AzureActiveDirectory:' + name + ' ');
});

it('reads GitHub millisecond timestamps and falls back to numeric actor IDs', async () => {
  const result = await read('github-audit', [{ _document_id: '1', '@timestamp': Date.parse(time),
    action: 'integration_installation.repositories_added', actor_id: 12, repo: 'team/product' }]);
  expect(result.rows[0]).toMatchObject({ actor: '12', target: 'team/product', grants_access: true });
});

it('counts a malformed first JSON line even if it has a comma', async () => {
  const result = await read('generic', 'bad,line\n' + JSON.stringify({ id: 'a', time, operation: 'add' }));
  expect(result.unread).toBe(1);
  expect(result.rows).toHaveLength(1);
});

it('rejects a wrong file before checking credentials or contacting Studio', async () => {
  const { changes } = await import('../../sdk/cli/changes.mjs');
  const { parse } = await import('../../sdk/cli/parser.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'changes-')), wrong = join(dir, 'wrong.csv');
  try {
    writeFileSync(wrong, 'time,operation\n' + time + ',private');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('OSUITE_BASE_URL', 'https://studio.example');
    for (const key of [undefined, 'test-key']) {
      vi.stubEnv('OSUITE_API_KEY', key);
      await expect(changes(parse(['changes', 'check', '--file', wrong, '--from', time, '--to', time,
        '--profile', 'generic', '--report', '--source', 'prod']), {})).rejects.toThrow(/wrong\.csv.*generic/);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
});

it('stops before POST if the next page of open entries is missing', async () => {
  const { changes } = await import('../../sdk/cli/changes.mjs');
  const { parse } = await import('../../sdk/cli/parser.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'changes-')), file = join(dir, 'input');
  try {
    writeFileSync(file, '[]');
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ view: 'changes', items: [], next_cursor: null }))
      .mockResolvedValueOnce(Response.json({ total: 2, items: [{ system: 'generic', source: 'prod', status: 'open', kind: 'twice', external_id: 'a' }] }))
      .mockResolvedValueOnce(Response.json({ total: 2, items: [] }));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('OSUITE_BASE_URL', 'https://studio.example');
    vi.stubEnv('OSUITE_API_KEY', 'test-key');
    await expect(changes(parse(['changes', 'check', '--file', file, '--from', time, '--to', time,
      '--profile', 'generic', '--report', '--source', 'prod']), {})).rejects.toThrow('open differences');
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'GET']);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
});

it('splits reused IDs before merging and counts each ambiguous stage', async () => {
  const a = { id: 'x', time, operation: 'delete', actor: 'agent', target: 'a' };
  const rows = [a, { ...a, target: 'b' }, { ...a, actor: 'other' }, { ...a, operation: 'read', read_only: true },
    { ...a, target: null }, { ...a, actor: null }, { ...a, target: 'B', actor: null, grants_access: true }];
  const profile = { same_id: 'merge' };
  const result = await read(profile, rows);
  expect(result).toEqual(await read(profile, rows.reverse()));
  expect(result.unread).toBe(2);
  expect(result.skipped.read_only).toBe(1);
  expect(new Set(result.rows.map(r => r.external_id)).size).toBe(3);
  expect(result.rows.find(r => r.target.toLowerCase() === 'b').grants_access).toBe(true);
});

it('keeps Kubernetes request times and only takes annotations from the audit event', async () => {
  const event = { auditID: 'A', stage: 'ResponseComplete', verb: 'delete', requestReceivedTimestamp: time,
    objectRef: { resource: 'namespaces', name: 'shop', namespace: 'shop' },
    requestObject: { metadata: { annotations: { 'osuite.ai/action-id': 'old' } } } };
  const result = await read('kubernetes-audit', [event, { ...event, requestReceivedTimestamp: null, stageTimestamp: time,
    annotations: { 'gate.osuite.ai/action-id': 'new' } }]);
  expect(result.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ external_id: 'a@' + time.toLowerCase(), action_id: null, target: 'namespaces/shop' }),
    expect.objectContaining({ external_id: 'a', action_id: 'new' }),
  ]));
});

it.each(['failed', 'read_only', 'grants_access'])('rejects conflicting %s but counts spare copies', async key => {
  const r = { time, id: 'a', operation: 'write' }, copy = { ...r, id: 'b' };
  const result = await read('generic', [r, { ...r, [key]: true }, copy, copy, copy]);
  expect(result.unread).toBe(2);
  expect(result.rows.map(r => r.external_id)).toEqual(['b']);
  expect(result.skipped.other).toBe(2);
});

it('bounds the file dates and sorts numeric sub-millisecond times', async () => {
  const ms = Date.parse(time);
  const result = await read('generic', [ms + '999999', ms + '001', ms, ms / 1000, 19991231, '2999-12-01T00:00:00Z']
    .map((time, id) => ({ time, id, operation: 'write' })));
  expect(result.rows.map(r => r.external_id)).toEqual(['2', '3', '1', '0']);
  expect(result.unread).toBe(2);
  expect([result.first_record, result.last_record]).toEqual(Array(2).fill(new Date(ms).toISOString()));
  await expect(read('google-cloud-audit', { insertId: 'a', timestamp: time, protopayload_auditlog: {} })).rejects.toThrow('google-cloud-audit');
});

it('rejects invalid when conditions and wildcards outside target.first', async () => {
  const { changeProfiles } = await import('../../sdk/cli/changeProfiles.mjs');
  const fields = changeProfiles.generic.fields;
  await expect(read({ fields: { ...fields, target: { when: { path: ['x'], regex: 'x' }, first: [['x']] } } }, [])).rejects.toThrow('regex');
  await expect(read({ fields: { ...fields, actor: { first: [['x', '*']] } } }, [])).rejects.toThrow('path');
});

async function check(records, actions, flags = [], fields = {}, options = {}) {
  const { changes } = await import('../../sdk/cli/changes.mjs');
  const { parse } = await import('../../sdk/cli/parser.mjs');
  const { changeProfiles: { generic } } = await import('../../sdk/cli/changeProfiles.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'changes-')), file = join(dir, 'input'), profile = join(dir, 'p.json');
  const exitCode = process.exitCode;
  try {
    writeFileSync(file, JSON.stringify(records));
    writeFileSync(profile, JSON.stringify({ ...generic, ...options, fields: { ...generic.fields, ...fields } }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: actions, view: 'changes', next_cursor: null })));
    vi.stubEnv('OSUITE_BASE_URL', 'https://studio.example');
    vi.stubEnv('OSUITE_API_KEY', 'test-key');
    return await changes(parse(['changes', 'check', '--file', file, '--from', '2026-12-10', '--to', '2026-12-10',
      '--profile', profile, '--json', '--map', 'write=deploy', ...flags]), { data: x => x });
  } finally {
    process.exitCode = exitCode;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
}

const deploy = (action_id, ...values) => ({ action_id, registered_at: time, approved_at: null, released_at: null,
  ended_at: null, action_type: 'deploy', state: 'completed', by_person: false, values_complete: true,
  values: values.map(s => createHash('sha256').update(s).digest('hex').slice(0, 32)) });

it('requires one approval for all targets, including suggestions', async () => {
  const row = (id, ...names) => ({ id, time, operation: 'write', names });
  const result = await check([row('a', 'x', 'y'), row('b', 'x', 'x/a', 'x/a', 'x:b'), row('c', 'dir/x', 'dir/y'),
    row('d', 'x', 'z'), row('e', 'dir/x', 'dir/z'), { ...row('f', 'x', 'y'), action_id: 'one' }],
  [deploy('one', 'x', 'z'), deploy('two', 'y')], [], { target: { when: { path: ['names'], exists: true }, first: [['names', '*']] } });
  expect(result).toMatchObject({ matched: 2, no_person: 2, id_only: 1 });
  expect(result.items.map(i => i.kind)).toEqual(['no_approval', 'no_approval', 'no_approval', 'possible_match']);
  expect(result.items[1].target).toBe('x/a, x:b');
});

it('reserves IDs, keeps time order and excludes filtered IDs from missing records', async () => {
  const row = (id, extra) => ({ id, time, operation: 'write', target: 'web', actor: 'bot', ...extra });
  const result = await check([row('a'), row('b', { time: '2026-12-10T00:00:01Z', action_id: 'direct' }),
    row('c', { actor: 'other', action_id: 'human' }), row('d', { time: '2026-12-09T23:50:00Z', action_id: 'old' }),
    row('e', { action_id: 'late', actor: 'a\0b', target: 'x\ud800y' }), row('f', { operation: '  ' })],
  [deploy('direct', 'web'), deploy('human'), deploy('old'), { ...deploy('late'), registered_at: '2026-12-10T00:01:01Z' }],
  ['--once', '--actor', 'bot', '--actor', 'a*', '--action-type', 'deploy']);
  expect(result.items.map(i => i.kind)).toEqual(['twice', 'outside_time']);
  expect(result.items[1]).toMatchObject({ actor: 'a�b', target: 'x�y' });
  expect(result.unread).toBe(1);
  await expect(check([row('old', { time: '2026-12-09T23:55:00Z' })], [])).rejects.toThrow('period');
});

it('does not use a cut marker as a prefix or fall back to the target', async () => {
  const prefix = 'a'.repeat(20);
  const result = await check([':other', '@', '#', '=', '+', '%', '\\', 'b'.repeat(81), '/', ')', ','].map((suffix, id) =>
    ({ time, id, operation: 'write', target: 'web', reason: 'osuite=' + prefix + suffix })),
  [deploy(prefix + 'b'.repeat(80), 'web')], [], { action_id: { marked: [['reason']] } });
  expect(result.matched).toBe(3);
});

it('rejects old Studio pages and limits a rejection message to the field name', async () => {
  const { readActions, sendReport, studioClient } = await import('../../sdk/cli/reconciliation.mjs');
  const client = { request: async () => ({ ok: true, body: { items: [], next_cursor: null } }) };
  await expect(readActions(client, { period_from: time, period_to: time }, 'changes')).rejects.toThrow('Studio');
  vi.stubEnv('OSUITE_BASE_URL', 'https://studio.example');
  vi.stubEnv('OSUITE_API_KEY', 'test');
  const answer = (status, body) => vi.stubGlobal('fetch', async () => Response.json(body, { status }));
  answer(400, { field: 'items.0.actor', error: 'private' });
  const real = studioClient();
  await expect(sendReport(real, {})).rejects.toThrow(/^(?!.*private).*items\.0\.actor/);
  for (const [status, body] of [[400, { field: 'private text' }], [400, null], [500, { field: 'items' }]]) {
    answer(status, body);
    await expect(sendReport(real, {})).rejects.toThrow('Could not confirm the report');
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('retains boundaries for target comparison and tries the next rule when the condition fails', async () => {
  const target = [{ when: { path: ['batch'], in: [true] }, first: [['names', '*']] }, { first: [['target']] }];
  const row = { time, operation: 'write', action_id: 'one', names: ['a, b', 'c'], target: 'c' };
  const result = await check([{ ...row, id: 'many', batch: true }, { ...row, id: 'one' }],
    [deploy('one', 'a', 'b', 'c')], [], { target }, { compare_target: true });
  expect(result.matched).toBe(1);
  expect(result.items).toEqual([expect.objectContaining({ external_id: 'many', kind: 'target_differs', target: 'a, b, c' })]);
});

it('does not carry an ID from an ambiguous stage into a different partial change', async () => {
  const r = { time, id: 'x', operation: 'write', actor: 'bot', target: 'a' };
  const records = [r, { ...r, target: 'b', actor: null }, { ...r, target: null, action_id: 'ambiguous' }];
  const result = await read({ same_id: 'merge' }, records);
  expect(result.rows.map(r => r.action_id)).toEqual([null, null]);
  expect(result.unread).toBe(1);
});

it('attaches single fields only after separating incomplete combinations', async () => {
  const r = { id: 'x', time };
  const rows = [{ ...r, operation: 'write' }, { ...r, target: 'b', action_id: 'second' },
    { ...r, operation: 'write', target: 'a' }, { ...r, operation: 'delete', target: 'b' }];
  const result = await read({ same_id: 'merge' }, rows);
  expect(result.rows).toHaveLength(2);
  expect(result).toEqual(await read({ same_id: 'merge' }, rows.reverse()));
  expect(result.rows.find(row => row.target === 'b')).toMatchObject({ operation: 'delete', action_id: 'second' });
});
