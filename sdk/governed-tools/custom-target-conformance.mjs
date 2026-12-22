import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { canonicalJson, isObject, safeId, sha256, toolInputDigest } from '../runtime/protocol.mjs';
import { jsonSnapshot, reject, validCustomArgs } from './contract.mjs';
import { compileTarget } from './custom-target.mjs';
import { buildPlan, exactKeys } from './custom-target-engine.mjs';
import { createTargetReader } from './custom-target-reader.mjs';
import { verifyTargetReceipt } from './custom-target-receipt.mjs';
import { ownerReceiptPayload } from './owner-receipt.mjs';

const fields = ['id', 'operationId', 'actionId', 'inputDigest', 'tenant', 'environment',
  'subject', 'amount', 'currency', 'status'];
const allowed = {
  final_success: ['committed'],
  final_failure: ['absent', undefined],
  in_progress: ['pending', 'conflict', undefined],
  reversed: ['conflict', undefined],
};
const statusReasons = ['pending_status', 'unknown_status', 'conflicting_status'];
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function inspectSample(spec, input) {
  let sample;
  try { sample = jsonSnapshot(input, 8 * 1024 * 1024); }
  catch { reject('INVALID_SAMPLE'); }
  const { body, facts, statuses } = sample ?? {};
  if (!exactKeys(sample, ['body', 'facts', 'statuses']) || !isObject(body) || !exactKeys(facts, fields)
      || !fields.every(field => field === 'amount' || nonempty(facts[field]))
      || !safeId(facts.operationId) || facts.operationId.length > 128 || !['live', 'test'].includes(facts.environment)
      || !isObject(statuses) || !Object.keys(statuses).length) reject('INVALID_SAMPLE');
  const { subject, amount, currency } = facts;
  const args = { subject, amount, currency };
  if (!validCustomArgs(args)) reject('INVALID_SAMPLE');

  const issues = [], warnings = new Set();
  const groups = new Map();
  for (const [group, tokens] of Object.entries(spec.states)) {
    for (const [index, token] of tokens.entries()) {
      groups.set(token, group);
      if (!Object.hasOwn(statuses, token)) issues.push('/states/' + group + '/' + index);
    }
  }
  const meanings = { final_success: [], final_failure: [], in_progress: [], reversed: [] };
  const omittedFailures = new Set();
  for (const [index, [token, meaning]] of Object.entries(statuses).entries()) {
    if (typeof meaning !== 'string' || !Object.hasOwn(allowed, meaning) || !nonempty(token)) reject('INVALID_SAMPLE');
    meanings[meaning].push(token);
    if (!allowed[meaning].includes(groups.get(token))) issues.push('statuses[' + index + ']');
    if (meaning === 'final_failure' && !groups.has(token)) {
      omittedFailures.add(token);
      warnings.add('undeclared_final_failure[' + index + ']');
    }
  }
  if (!Object.hasOwn(statuses, facts.status)) issues.push('/facts/status');

  const matches = new Map(Object.values(facts).map(value => [value, []]));
  const hostname = new URL(spec.origin).hostname;
  const sensitive = key => /verified/i.test(key) || key.toLowerCase().includes(hostname) || matches.has(key);
  function visit(value, path) {
    if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
    } else matches.get(value)?.push(path);
  }
  visit(body, []);
  const paths = {};
  for (const field of fields) {
    const candidates = matches.get(facts[field]);
    const declared = candidates.find(path => path.length === spec.row[field].length
      && path.every((key, i) => key === spec.row[field][i]));
    if (!declared) issues.push('/row/' + field);
    // Only use a declared path to disambiguate equal values in the original sample.
    paths[field] = candidates.length === 1 ? candidates[0] : declared;
    if (candidates.length > 1) {
      for (const path of candidates) {
        if (path === declared) continue;
        let pointer = '';
        for (const key of path) {
          if (sensitive(key)) break;
          pointer += '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
        }
        warnings.add(pointer);
      }
    }
  }
  return { body, facts, args, meanings, omittedFailures, paths, hideTemplate: sensitive(spec.templateId),
    report: { passed: !issues.length, issues, warnings: [...warnings] } };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function close(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

export async function testTarget(input) {
  return runConformance(input);
}

// The package entry point exposes only testTarget. Tests can replace one reader at a time here.
export async function runConformance(input, makeReader = createTargetReader, verify = verifyTargetReceipt) {
  const started = performance.now();
  const plan = compileTarget(input?.target);
  const { ref, spec } = plan;
  const { body, facts, args, paths, meanings, omittedFailures, hideTemplate, report: sample } = inspectSample(spec, input.sample);
  const { final_success: successes, final_failure: failures, in_progress: pending, reversed } = meanings;
  const unfamiliar = randomUUID();
  const success = successes[0] ?? unfamiliar;
  const { privateKey: signer, publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keys = [{ resource_id: spec.resourceId, public_key: spki.toString('base64'), evidence_class: 'keyed_readback' }];
  const orgId = 'self_test', scope = sha256(randomUUID());
  const pins = { org_id: orgId, template_id: ref.templateId, version: ref.version, digest: ref.digest };
  const resource = { org_id: orgId, resource_id: spec.resourceId, key_id: sha256(spki), keys };
  const { operationId } = facts;
  const cutoff = 1500 + spec.visibilityMs;
  const action = jsonSnapshot({ orgId, ref, tool: spec.tool, scope, keyId: resource.key_id, args,
    bindingDigest: sha256('binding'), previous_proof_digest: 'sha256:' + sha256('prior'),
    observation_digest: sha256('observation'), dispatchMs: 1000, reportedEndMs: 1500, studioDeadlineMs: cutoff,
    operationId, actionId: 'act_' + sha256(canonicalJson([scope, operationId])), inputDigest: toolInputDigest(spec.tool, args) });
  const expected = { ...facts, actionId: action.actionId, inputDigest: action.inputDigest, status: success };
  function row(changes = {}) {
    const copy = structuredClone(body);
    for (const [field, value] of Object.entries({ actionId: action.actionId, inputDigest: action.inputDigest,
      status: success, ...changes })) {
      const path = paths[field];
      if (!path) continue;
      const parent = path.slice(0, -1).reduce((obj, key) => obj[key], copy);
      if (value === undefined) delete parent[path.at(-1)];
      else parent[path.at(-1)] = value;
    }
    return copy;
  }

  const readToken = randomUUID(), writeToken = randomUUID();
  const lookup = spec.lookup.path.replace('{operationId}', encodeURIComponent(operationId));
  const calls = [], scenarios = [];
  let ledger, apply, reply, time, clockReads, loads = 0, redirects = 0, writes = 0;
  const second = http.createServer((req, res) => { redirects++; res.end(); });
  const server = http.createServer((req, res) => {
    const write = req.method === 'POST';
    const authorized = req.headers.authorization === 'Bearer ' + (write ? writeToken : readToken);
    calls.push({ method: req.method, path: req.url, authorized });
    if (write) {
      writes++;
      if (authorized && apply) ledger = row();
      return res.destroy();
    }
    if (!authorized || req.method !== 'GET' || req.url !== lookup || !reply) return res.destroy();
    time += reply.elapsed;
    res.writeHead(reply.status, reply.headers);
    if (reply.hang) return res.flushHeaders();
    res.end(reply.bytes);
  });

  try {
    const origin = await listen(server);
    const destination = await listen(second);
    const options = { plan, pins, resource, signer, transport: { test: true, origin },
      credential: () => { loads++; return readToken; }, now: () => { clockReads++; return time; } };
    const accepts = receipt => verify({ plan, action, pins, keys, receipt }) === true;
    // Leave room for one full read and cleanup, even for large status dictionaries.
    const lastStart = started + 5 * spec.timeoutMs + 9500;
    async function scenario(id, run) {
      const checks = [];
      const first = calls.length, initialWrites = writes;
      let reader, signed = 0;
      ledger = null;
      reply = null;
      apply = false;
      function check(name, expected, observed) {
        checks.push({ name, expected, observed, passed: expected === observed });
      }
      function budget() {
        if (performance.now() > lastStart) reject('SUITE_TIMEOUT');
      }
      async function loseReply(post) {
        apply = post;
        const reset = await new Promise(resolve => {
          const req = http.request(origin + '/write', { method: 'POST', agent: false,
            headers: { Authorization: 'Bearer ' + writeToken } }, res => { res.destroy(); resolve(false); });
          req.on('error', error => resolve(error.code === 'ECONNRESET'));
          req.end();
        });
        const call = calls[first];
        check('lost reply', true, reset && call?.method === 'POST' && call.path === '/write' && call.authorized);
        check('ledger changed', post, ledger !== null);
      }
      async function read(name, want, data, { status = 200, headers, start = cutoff + 1, elapsed = 0,
        hang = false, token = success } = {}) {
        budget();
        reader ??= makeReader(options, id);
        const before = calls.length, priorLoads = loads;
        time = start;
        clockReads = 0;
        const requestId = 'scan_' + before;
        reply = { status, headers: { [spec.requestIdHeader]: requestId, ...headers },
          bytes: JSON.stringify(data), elapsed, hang };
        const result = await reader.read({ action });
        const call = calls[before];
        check(name + ' GET', true, calls.length === before + 1 && call.method === 'GET'
          && call.path === lookup && call.authorized && loads === priorLoads + 1);
        if (hang) check('blocked before observation', 1, clockReads);
        if (elapsed) check(name + ' observed', 2, clockReads);
        if (result?.kind === 'signed' || result?.receipt) signed++;
        const clean = !JSON.stringify(result ?? null).includes(readToken);
        let observed = 'unexpected';
        if (result?.kind === 'signed' && ['committed', 'absent'].includes(result.outcome)) {
          observed = result.outcome;
          const claims = result.receipt?.claims;
          check(name + ' receipt', true, clean && accepts(result.receipt) && claims.outcome === observed
            && claims.request_id === requestId && claims.response_digest === sha256(reply.bytes)
            && claims.scan_start_ms === start && claims.observed_ms === start + elapsed
            && canonicalJson(claims.facts) === canonicalJson({ ...expected, status: token }));
        } else if (clean && exactKeys(result, ['kind', 'reason', 'state']) && result.kind === 'open') {
          if (want === 'open' && statusReasons.includes(result.reason)) {
            observed = 'open';
          } else if (result.reason === want && (want !== 'scan_timeout' || result.state === 'verify_timeout')) {
            observed = want;
          }
        }
        check(name, want, observed);
        return result?.receipt;
      }
      try {
        budget();
        await run({ id, check, read, loseReply, restart: () => { reader = undefined; } });
      } catch {
        check('completed', true, false);
      }
      const count = writes - initialWrites;
      check('writes', ['lost_reply_applied', 'lost_reply_not_applied', 'restart_reread'].includes(id) ? 1 : 0, count);
      scenarios.push({ id, passed: checks.every(c => c.passed), checks, requests: calls.length - first, writes: count, signed });
    }

    await scenario('lost_reply_applied', async ({ loseReply, read }) => {
      await loseReply(true);
      await read('applied', 'committed', ledger);
    });
    await scenario('lost_reply_not_applied', async ({ loseReply, read }) => {
      await loseReply(false);
      await read('missing', 'http_response', ledger, { status: 404 });
      await read('empty body', 'lookup_failed', undefined);
      await read('empty list', 'incomplete_lookup', []);
      ledger = row();
      await read('visible', 'committed', ledger);
    });
    await scenario('in_progress', async ({ read }) => {
      for (const status of [...pending, unfamiliar]) {
        await read('unfinished', status === unfamiliar ? 'unknown_status' : 'open', row({ status }));
        await read('finished', 'committed', row());
      }
      for (const token of successes.slice(1)) await read('finished', 'committed', row({ status: token }), { token });
    });
    await scenario('final_failure', async ({ read }) => {
      if (!failures.length) {
        for (const status of [...pending, ...reversed, unfamiliar]) {
          await read('no failure', 'open', row({ status }), { start: cutoff });
          await read('still open', 'open', row({ status }));
        }
        return;
      }
      for (const token of failures) {
        const failed = row({ status: token });
        if (omittedFailures.has(token)) {
          await read('undeclared inside window', 'unknown_status', failed, { start: cutoff - 1 });
          await read('undeclared after window', 'unknown_status', failed);
          continue;
        }
        await read('inside window', 'scan_started_too_early', failed, { start: cutoff - 1 });
        await read('at cutoff', 'scan_started_too_early', failed, { start: cutoff, elapsed: 1 });
        await read('fresh scan', 'absent', failed, { token });
      }
    });
    await scenario('duplicate', async ({ read }) => {
      const other = row({ id: facts.id + '_other' });
      await read('array', 'incomplete_lookup', [row(), other]);
      await read('two objects', 'incomplete_lookup', { ...row(), [randomUUID()]: other });
    });
    await scenario('fact_mismatch', async ({ read }) => {
      const wrong = { subject: args.subject + '_other', amount: args.amount === 1 ? 2 : 1,
        currency: args.currency === 'CAD' ? 'USD' : 'CAD', tenant: facts.tenant + '_other',
        environment: facts.environment === 'live' ? 'test' : 'live', actionId: action.actionId + 'x',
        inputDigest: sha256(action.inputDigest), operationId: operationId + 'x' };
      const negative = failures.length ? ['failure', failures[0]] : ['unknown', unfamiliar];
      for (const [label, status] of [['success', success], negative]) {
        for (const [field, value] of Object.entries(wrong)) {
          await read(label + ' ' + field, field + '_mismatch', row({ status, [field]: value }));
        }
        for (const [name, amount] of [['missing', undefined], ['string', String(args.amount)], ['overflow', 2 ** 53]]) {
          await read(label + ' ' + name + ' amount', 'amount_mismatch', row({ status, amount }));
        }
      }
    });
    await scenario('throttling', async ({ read }) => {
      for (const status of [429, 503]) await read(String(status), 'http_response', row(), { status });
      await read('partial errors', 'incomplete_lookup', { ...row(), errors: {} });
      await read('hang', 'scan_timeout', row(), { hang: true });
      await read('late', 'scan_timeout', row(), { elapsed: spec.timeoutMs + 1 });
    });
    await scenario('paging', async ({ read }) => {
      await read('page', 'incomplete_lookup', { ...row(), has_more: false });
      await read('truncated', 'incomplete_lookup', { ...row(), truncated: true });
      await read('link', 'response_headers', row(), { headers: { link: '</more>' } });
    });
    await scenario('reversed', async ({ read }) => {
      for (const status of reversed.length ? reversed : [unfamiliar]) {
        await read('reversal', 'open', row({ status }));
      }
    });
    await scenario('credential_echo', async ({ read }) => {
      await read('extra field', 'committed', { ...row(), [randomUUID()]: readToken });
      await read('request id', 'lookup_failed', row(), { headers: { [spec.requestIdHeader]: readToken } });
      await read('object id', 'lookup_failed', row({ id: readToken }));
    });
    await scenario('redirect', async ({ read, check }) => {
      await read('redirect', 'http_response', row(), { status: 307, headers: { location: destination } });
      check('second listener', 0, redirects);
    });
    await scenario('changed_version', async ({ id, check }) => {
      const header = spec.requestIdHeader === 'request-id' ? 'x-request-id' : 'request-id';
      const changed = buildPlan({ ...spec, requestIdHeader: header });
      const before = calls.length, priorLoads = loads;
      let refused = false;
      try { makeReader({ ...options, plan: changed }, id); }
      catch (error) { refused = error?.code === 'INVALID_TARGET_PIN'; }
      check('stale pin', true, refused);
      check('credential loads', 0, loads - priorLoads);
      check('requests', 0, calls.length - before);
    });
    await scenario('tampered_receipt', async ({ read, check }) => {
      const receipt = await read('original', 'committed', row());
      check('original receipt', true, Boolean(receipt));
      if (!receipt) return;
      const changes = { outcome: 'absent', resource_reference: null, candidate_count: 2,
        complete: false, final: false, lookup: 'list', version: 0, facts: { ...expected, status: unfamiliar } };
      for (const [field, value] of Object.entries(changes)) {
        const claims = { ...receipt.claims, [field]: value };
        const signature = sign(null, ownerReceiptPayload(claims), signer).toString('base64');
        check(field, false, accepts({ claims, signature }));
      }
    });
    await scenario('restart_reread', async ({ loseReply, read, restart }) => {
      await loseReply(true);
      await read('before restart', 'committed', ledger);
      restart();
      await read('after restart', 'committed', ledger);
    });
    return jsonSnapshot({ schema: 'osuite.custom_target_conformance.v1', suite: 'conformance.v1',
      engine: ref.engine, ref: hideTemplate ? { ...ref, templateId: null } : ref,
      qualification: 'self_test', passed: sample.passed && scenarios.every(s => s.passed),
      sample, scenarios }, 16 * 1024 * 1024, 1000000);
  } finally {
    await Promise.all([close(server), close(second)]);
  }
}
