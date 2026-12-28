import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { deny, runHookProcess, runHook } from '../hook.mjs';
import { createStateStore } from '../state.mjs';
import { createApiClient, unconfirmedReason } from '../protocol.mjs';

function validFields(fields) {
  return Array.isArray(fields) && fields.length > 0 && fields.every((key, index) =>
    typeof key === 'string' && /^[A-Za-z_]\w*$/.test(key)
    && !['__proto__', 'prototype', 'constructor', 'resource_facts'].includes(key)
    && (!index || fields[index - 1] < key));
}

// One atomic file per tool. The store already scopes paths by server, credential
// digest and runtime identity. Include the workspace resolved by remote posture.
export function inputFieldCache(config, toolName) {
  if (process.env.OSUITE_INPUT_FIELD_CACHE === '0' || !config?.apiKey || !config.baseUrl || !toolName) return null;
  const seconds = Number(process.env.OSUITE_INPUT_FIELD_CACHE_TTL_SECONDS);
  const ttl = seconds > 0 ? Math.min(seconds, 300) * 1000 : 300_000;
  const name = 'input-fields:' + JSON.stringify([config.orgId || '', toolName]);
  let store;
  try { store = createStateStore(config, { wait: true }); } catch { return null; }
  return {
    read() {
      try {
        const entry = store.read(name);
        if (!Number.isSafeInteger(entry?.confirmedAt)) return null;
        const age = Date.now() - entry.confirmedAt;
        return age >= 0 && age < ttl && validFields(entry.fields) ? entry.fields : null;
      } catch { return null; }
    },
    replace(fields, confirmedAt) {
      try {
        if (!fields.length) return store.remove(name);
        if (!validFields(fields)) return;
        // Use the store's scoped path and atomic replacement, without forcing a
        // durable sync for a disposable hint on every successful preflight.
        const file = store.path(name);
        const pending = file + '.' + randomUUID();
        try {
          writeFileSync(pending, JSON.stringify({ confirmedAt, fields }), { flag: 'wx', mode: 0o600 });
          renameSync(pending, file);
        } catch (error) {
          if (error.code !== 'EEXIST') unlinkSync(pending);
        }
      } catch { /* A cache miss or failed write must never decide admission. */ }
    },
  };
}

const finalDecisions = new Set(['allow', 'warn', 'block', 'require_approval', 'require_dual_approval', 'simulate_first']);

function confirmedFields(cache, reply, fields, requestedAt) {
  if (!cache || !reply.ok || !finalDecisions.has(reply.body?.decision)) return fields;
  const names = reply.body.required_tool_input_fields;
  if (validFields(names) || (Array.isArray(names) && !names.length)) {
    // Drop stale fields before registration as well as the next preflight.
    cache.replace(names, Date.now());
    return names;
  }
  // Older servers only confirm names in input_required, never on a hit.
  if (names === undefined && requestedAt !== undefined) cache.replace(fields, requestedAt);
  return fields;
}

// One client per invocation. Always project from the hook's original fixed
// fields and the latest request, even when policy changes between attempts.
export function withRequestedInput(api, input, config) {
  let fields = [];
  return {
    async request(method, path, body, options) {
      if (method !== 'POST' || (path !== '/api/guard' && path !== '/api/actions')) {
        return api.request(method, path, body, options);
      }
      const cache = path === '/api/guard' && inputFieldCache(config, body.tool_name);
      if (cache) fields = cache.read() ?? [];
      let requestedAt;
      for (let attempt = 0; ; attempt++) {
        const selected = Object.fromEntries(fields.filter(key => Object.hasOwn(input, key))
          .map(key => [key, input[key]]));
        const reply = await api.request(method, path, {
          ...body, tool_input: { ...body.tool_input, ...selected }, tool_input_fields: fields,
        }, options);
        // Never treat a failed negotiation as an availability fallback.
        if (attempt && !reply.ok) {
          const reasonCode = unconfirmedReason(reply);
          if (reasonCode) return { ...reply, error: 'invalid_response', reasonCode };
          throw new Error('Tool input request failed');
        }
        if (reply.body?.decision !== 'input_required') {
          fields = confirmedFields(cache, reply, fields, requestedAt);
          return reply;
        }
        const required = reply.body.required_tool_input_fields;
        if (!reply.ok || path !== '/api/guard' || attempt >= 2 || !validFields(required)) {
          throw new Error('Invalid or repeated tool input request');
        }
        fields = required;
        requestedAt = Date.now();
      }
    },
  };
}

export function runProjectPreTool(data, config, { apiFactory = createApiClient } = {}) {
  if (data?.hook_event_name && data.hook_event_name !== 'PreToolUse') {
    return deny('Unexpected hook event. No execution was authorized.');
  }
  if (!data?.tool_name?.startsWith('mcp__')) return runHook(data, config, { apiFactory });
  return runHook(data, config, {
    apiFactory, prepareAdmissionApi: (api, runtime) => withRequestedInput(api, data.tool_input ?? {}, runtime),
  });
}

export function runHookCli({ host, installDir, runtimeId, scope }) {
  return runHookProcess({ host, installDir, runtimeId, scope, event: 'PreToolUse' }, runProjectPreTool);
}
