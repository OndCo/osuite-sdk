import { createApiClient, validatedBaseUrl } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';
import { gateTypes, validGateInput } from './gateInput.mjs';

const reasons = {
  ALLOWED: 'The approval covers this change.',
  NOT_FOUND: 'No matching action was found in this workspace.',
  ACTION_TYPE: 'The action type is not accepted here.',
  NOT_APPROVED: 'The action has no qualifying approval in use.',
  STOPPED: 'The agent is stopped, or its identity was revoked.',
  FINISHED: 'The action has already ended.',
  EXPIRED: 'The 60-minute window has closed.',
  TARGET: 'The target was not found in the approved request.',
  VALUE: 'A required value was not found in the approved request.',
};

export async function checkGate(client, input) {
  if (!validGateInput(input)) throw usage('Check the action ID, target, types and values. Run osuite help gate check.');
  const { status, body, error } = await client.request('POST', '/api/gate/check', input);
  if (error === 'timeout') throw usage('Studio did not answer within 10 seconds.');
  if (status !== 200) throw usage(status ? 'Studio returned HTTP ' + status + '.' : 'Could not reach Studio.');
  if (body?.schema_version !== 'osuite.gate.v1' || body.action_id !== input.action_id
      || typeof body.code !== 'string' || !Object.hasOwn(reasons, body.code) || body.allowed !== (body.code === 'ALLOWED')
      || typeof body.checked_at !== 'string' || new Date(body.checked_at).toJSON() !== body.checked_at.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')) {
    throw usage('Studio returned an invalid gate decision.');
  }
  const { schema_version, action_id, allowed, code, checked_at } = body;
  return { schema_version, action_id, allowed, code, checked_at };
}

export async function runGate({ args, opts, entry }, io) {
  const { OSUITE_BASE_URL: baseUrl, OSUITE_API_KEY: apiKey } = process.env;
  const action_types = args['action-type'];
  if (args._.length || opts.workspace || opts['base-url'] || typeof opts.json === 'string' || !gateTypes(action_types)) throw usage(entry.usage);
  if (!validatedBaseUrl(baseUrl) || !apiKey) throw usage('Set OSUITE_BASE_URL and OSUITE_API_KEY.');
  const client = createApiClient({ baseUrl, apiKey }, { timeoutMs: 10000, maxResponseBytes: 16384 });
  const check = input => checkGate(client, { ...input, action_types, allow_without_person: args['allow-without-person'] });
  if (entry.path === 'gate kubernetes') {
    const { serve } = await import('./gateKubernetes.mjs');
    return serve(args, async input => {
      const result = await check(input);
      return { allowed: result.allowed, reason: reasons[result.code] };
    });
  }
  const result = await check({ action_id: args['action-id'] ?? process.env.OSUITE_ACTION_ID,
    target: args.target, values: args.value, operation: args.operation });
  process.exitCode = result.allowed ? 0 : 1;
  const reason = reasons[result.code];
  io.data(result.allowed ? result : { ...result, reason }, reason);
}
