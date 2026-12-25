import fs from 'node:fs';
import { nextSteps, usage } from './errors.mjs';
import { proposeRules, rulesPrompt } from './rulesFile.mjs';

export function when(input) {
  if (input === undefined) return null;
  const duration = /^(\d+)([smhdw])$/.exec(input);
  const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  const ms = duration ? Date.now() - Number(duration[1]) * unit[duration[2]] : Date.parse(input);
  if (!Number.isFinite(ms) || Number.isNaN(new Date(ms).valueOf())) throw usage('Use an ISO date or a duration such as 1h or 7d.');
  return ms;
}

export function writeFile(file, contents) {
  fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
}

export function runtimeId(name) {
  const ids = { codex: 'codex_hooks', claude: 'claude_code_hooks', 'claude-code': 'claude_code_hooks', cursor: 'cursor_hooks' };
  return Object.hasOwn(ids, name) ? ids[name] : name;
}

export function posture(client, name) {
  return client._request(`/api/runtimes/${encodeURIComponent(runtimeId(name))}/posture`, 'GET', null, { agent_id: client.agentId });
}

export async function http(client, path, options = {}) {
  if (client.http) return client.http(path, options);
  const res = await fetch(client.baseUrl + path, {
    method: options.method, headers: { 'x-api-key': client.apiKey, ...options.headers },
    signal: options.signal ?? AbortSignal.timeout(15000), redirect: 'error',
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body.error?.message || body.error || `HTTP ${res.status}`), {
      status: res.status, response: body, retryAfter: res.headers.get('retry-after'),
    });
  }
  return res;
}

export function readPath(input, args) {
  const method = (args.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) throw usage('Only GET and HEAD are available.');
  if (!input || /^(?:[a-z]+:|\/\/)|[\\#\s]/i.test(input)) throw usage('Use a relative Studio API path.');
  const path = input.replace(/^\/?(?:api\/)?/, '');
  const url = new URL('/api/' + path, 'https://studio.invalid');
  if (!url.pathname.startsWith('/api/')) throw usage('Use a relative Studio API path.');
  for (const field of args.query || []) {
    const equal = field.indexOf('=');
    if (equal < 1) throw usage('Use --query k=v.');
    url.searchParams.append(field.slice(0, equal), field.slice(equal + 1));
  }
  return { path: url.pathname + url.search, method };
}

function simulation(args) {
  let rules;
  try { rules = JSON.parse(args.rules); } catch { throw usage('Use --rules with a JSON object.'); }
  if (!args['policy-type'] || !rules || typeof rules !== 'object' || Array.isArray(rules)) {
    throw usage('Use --policy-type TYPE --rules JSON.');
  }
  return { policy_type: args['policy-type'], rules, days: Number(args.days ?? 7), evaluator: args.evaluator };
}

export async function inspectStudio({ entry, args }, getClient, io) {
  const [id] = args._;
  const name = entry.path;
  const request = name === 'api' ? readPath(id, args) : null;
  const body = name === 'policies simulate' ? simulation(args) : null;
  if (name === 'policies propose') return proposeRules(args, getClient, io);
  const client = getClient();
  const encoded = encodeURIComponent(id);
  switch (name) {
    case 'api': {
      const response = await http(client, request.path, request);
      if (request.method === 'HEAD') return io.data({ status: response.status });
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      return io.data(data);
    }
    case 'policies list':
    case 'policies show': {
      const { policies } = await client._request('/api/policies');
      if (!id) return io.data(policies);
      const policy = policies.find(p => (p.id || p.policy_id) === id);
      if (!policy) throw Object.assign(new Error('Policy not found.'), { status: 404 });
      return io.data(policy);
    }
    case 'policies prompt':
      return rulesPrompt(args, client, io);
    case 'policies test':
      return io.data(await client._request('/api/policies/test', 'POST', { evaluator: args.evaluator }));
    case 'policies simulate':
      return io.data(await client._request('/api/policies/simulate', 'POST', body));
    case 'agents list':
      return io.data((await client._request('/api/agents')).agents);
    case 'agents show':
      return io.data(await client._request(`/api/agents/${encoded}`));
    case 'agents identities list':
      try { return io.data((await client._request('/api/identities')).identities); }
      catch (error) {
        if (!client.http && error.status === 403) error.hint = nextSteps.ADMIN_REQUIRED[0];
        throw error;
      }
    case 'runtimes list':
      return io.data((await client._request('/api/runtimes')).items);
    case 'runtimes show':
      return io.data(await client._request(`/api/runtimes/${encodeURIComponent(runtimeId(id))}`));
    case 'runtimes posture get':
      return io.data(await posture(client, id));
    case 'keys list': {
      const { keys } = await client._request('/api/keys');
      const fields = ['id', 'key_prefix', 'label', 'role', 'last_used_at', 'created_at', 'revoked_at'];
      return io.data(keys.map(key => Object.fromEntries(fields.filter(k => typeof key[k] === 'string' || key[k] === null).map(k => [k, key[k]]))));
    }
    default: throw usage(entry.usage);
  }
}
