import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputSummaryError, OSuite } from '../../sdk/osuite.js';

const options = { baseUrl: 'https://studio.example.test', apiKey: 'synthetic', agentId: 'agent-test' };
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
let client, request;

beforeEach(() => {
  client = new OSuite(options);
  request = vi.fn(async () => reply({ action_id: 'act_studio' }, 201));
  vi.stubGlobal('fetch', request);
});
afterEach(() => vi.unstubAllGlobals());

function sentSummary(index = 0) {
  return JSON.parse(request.mock.calls[index][1].body).input_summary;
}

describe('createAction input_summary', () => {
  it('sends deterministic compact JSON for equivalent objects without mutating them', async () => {
    const first = Object.freeze({ z: [{ b: 1, a: '中' }, null, false], a: 42 });
    const second = Object.assign(Object.create(null), { a: 42, z: [{ a: '中', b: 1 }, null, false] });
    await client.createAction({ action_type: 'api', input_summary: first });
    await client.createAction({ action_type: 'api', input_summary: second });
    expect(request.mock.calls[0][0]).toBe(`${options.baseUrl}/api/actions`);
    expect(request.mock.calls[0][1].method).toBe('POST');
    expect(sentSummary()).toBe('{"a":42,"z":[{"a":"中","b":1},null,false]}');
    expect(sentSummary(1)).toBe(sentSummary());
    expect(first).toEqual(JSON.parse(sentSummary()));
  });

  it('preserves text, existing JSON strings and omitted summaries', async () => {
    const formatted = ' { "z": 1, "a": 2 } ';
    for (const summary of ['  legacy text  ', formatted, '']) await client.createAction({ input_summary: summary });
    await client.createAction();
    expect(request.mock.calls.map((_, i) => sentSummary(i))).toEqual(['  legacy text  ', formatted, '', undefined]);
  });

  it('checks the Studio length after serialization including escapes and UTF-16 character lengths', async () => {
    const unicode = '中'.repeat(4000);
    const exactObject = { v: '😀'.repeat(1996) };
    await client.createAction({ input_summary: unicode });
    await client.createAction({ input_summary: exactObject });
    expect(sentSummary()).toBe(unicode);
    expect(sentSummary(1).length).toBe(4000);
    for (const summary of [unicode + 'a', { v: exactObject.v + 'a' }, { v: '"'.repeat(1997) }]) {
      await expect(client.createAction({ input_summary: summary })).rejects.toMatchObject({
        name: 'InputSummaryError', code: 'INVALID_INPUT_SUMMARY', field: 'input_summary', limit: 4000,
        message: 'input_summary is too long. Studio limits this field to 4,000 characters.',
      });
    }
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('rejects non-JSON values without calling getters, toJSON or Studio', async () => {
    const cyclic = {}; cyclic.self = cyclic;
    const getter = vi.fn(() => 'hidden');
    const toJSON = vi.fn(() => ({ a: 1 }));
    const values = [null, undefined, 1, false, [], new Date(), new Map(), new String('text'), cyclic,
      { invalid: undefined }, { invalid: NaN }, { invalid: 1n }, { invalid: new Date() },
      { list: Array(1) }, { toJSON }, Object.defineProperty({}, 'hidden', { enumerable: true, get: getter })];
    for (const summary of values) {
      await expect(client.createAction({ input_summary: summary })).rejects.toBeInstanceOf(InputSummaryError);
    }
    expect(request).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
  });

  it.each(['osuite_native_call', 'osuite_native_recovery'])('protects the reserved top-level field %s in objects and strings', async field => {
    for (const summary of [{ [field]: null }, `{"\\u006fsuite${field.slice('osuite'.length)}":null}`]) {
      await expect(client.createAction({ input_summary: summary })).rejects.toThrow(`reserved top-level field ${field}`);
    }
    expect(request).not.toHaveBeenCalled();
    await client.createAction({ input_summary: { business: { [field]: 'plain business data' } } });
    expect(JSON.parse(sentSummary()).business[field]).toBe('plain business data');
  });
});

describe('confirmActionId', () => {
  it('returns the matching Studio ID from a POST followed by a GET', async () => {
    request.mockResolvedValueOnce(reply({ action_id: 'act_server.1', action: { action_id: 'act_server.1' } }, 201));
    request.mockResolvedValueOnce(reply({ action: { action_id: 'act_server.1', status: 'running' } }));
    const created = await client.createAction({ action_type: 'api' });
    await expect(client.confirmActionId(created)).resolves.toBe('act_server.1');
    expect(request.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      [`${options.baseUrl}/api/actions`, 'POST'], [`${options.baseUrl}/api/actions/act_server.1`, 'GET'],
    ]);
  });

  it('fails before a GET when the creation response has a missing, malformed or conflicting ID', async () => {
    for (const data of [{}, { decision_id: 'act_server' }, { action_id: '../act_server' }, { action_id: 42 },
      { action_id: 'act_a', action: { action_id: 'act_b' } }, { action_id: 'act_a', action: null }]) {
      await expect(client.confirmActionId(data)).rejects.toMatchObject({
        name: 'StudioActionIdError', code: 'STUDIO_ACTION_ID_UNCONFIRMED', phase: 'create',
      });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('fails closed on a missing, inaccessible or substituted stored record', async () => {
    const created = { action: { action_id: 'act_server' } };
    for (const get of [reply({}, 404), reply({ action: { action_id: 'act_other' } }), reply({}), new Response('not JSON')]) {
      request.mockResolvedValueOnce(get);
      await expect(client.confirmActionId(created)).rejects.toMatchObject({
        name: 'StudioActionIdError', code: 'STUDIO_ACTION_ID_UNCONFIRMED', phase: 'readback',
      });
    }
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
  });
});

describe('agent error metadata and cancellation', () => {
  it('keeps the server code and delay and accepts only same-origin review URLs', async () => {
    request.mockImplementationOnce(async () => Response.json({ code: 'RATE_LIMITED', review_url: '/approvals' },
      { status: 429, headers: { 'retry-after': '12' } }));
    await expect(client.getActions()).rejects.toMatchObject({
      code: 'RATE_LIMITED', retryable: true, retryAfterSeconds: 12, reviewUrl: options.baseUrl + '/approvals',
    });
    request.mockResolvedValueOnce(reply({ review_url: 'https://elsewhere.invalid/' }, 503));
    await expect(client.createAction({})).rejects.toMatchObject({
      code: 'STUDIO_UNAVAILABLE', retryable: false, retryAfterSeconds: 2, reviewUrl: undefined,
    });
  });

  it('stops a request in flight and a long sleep without waiting for a second poll', async () => {
    const controller = new AbortController();
    request.mockImplementationOnce((_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const result = client.waitForApproval('act_1', { signal: controller.signal, print: false });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError', code: 'ABORTED', retryable: false });
    request.mockResolvedValueOnce(reply({ action: { action_id: 'act_1', status: 'pending_approval' } }));
    await expect(client.waitForApproval('act_1', { timeout: 50, interval: 60000, print: false }))
      .rejects.toMatchObject({ code: 'APPROVAL_TIMEOUT', reviewUrl: options.baseUrl + '/approvals?action=act_1' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not ask again when the last sleep wakes before the deadline', async () => {
    let now = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      request.mockImplementationOnce(async () => {
        now = 1990;
        return reply({ action: { action_id: 'act_1', status: 'pending_approval' } });
      });
      await expect(client.waitForApproval('act_1', { timeout: 1000, interval: 60000, print: false }))
        .rejects.toMatchObject({ code: 'APPROVAL_TIMEOUT', retryable: true });
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('still accepts a wait without a limit', async () => {
    request.mockResolvedValueOnce(reply({ action: { action_id: 'act_1', status: 'running', approved_by: 'usr_1' } }));
    await expect(client.waitForApproval('act_1', { timeout: Infinity, print: false })).resolves.toMatchObject({ action_id: 'act_1' });
    await expect(client.waitForApproval('act_1', { timeout: -1 })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('does not contact Studio with a pre-aborted signal', async () => {
    await expect(client.waitForApproval('act_1', { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(request).not.toHaveBeenCalled();
  });
});
