import { findHookInstallations, hookCredentials } from '../projectHooks.js';
import { inspectCodexTrust } from '../codexTrust.mjs';
import { machineInstallations } from '../machineSetup.mjs';
import { OBSERVE_WARNING } from '../runtime/posture.mjs';
import { disconnected } from './errors.mjs';
import { http, posture, runtimeId } from './api.mjs';

async function workspace(client) {
  // Device keys from login can read terminal progress. Other deployments
  // expose the name to admins only, and org_id to regular agent readers.
  try {
    const result = await client._request('/api/onboarding/first-decision');
    if (result.workspace?.id) return result.workspace;
  } catch (error) {
    if (![403, 404].includes(error.status)) throw error;
  }
  try {
    const result = await client._request('/api/orgs');
    const org = (result.organizations || result.orgs)?.[0];
    if (org) return { id: org.id, name: org.name };
  } catch (error) {
    if (error.status !== 403) throw error;
  }
  const { meta } = await client._request('/api/agents?debug=true');
  return { id: meta?.org_id || null, name: null };
}

export async function status({ config, getClient, source, env, version, io, personal, personalText }) {
  const root = process.cwd();
  const connected = !!(config.apiKey && config.baseUrl);
  const client = connected ? getClient() : null;
  const studio = { url: config.baseUrl || null, reachable: false };
  const runtimes = [];
  const result = {
    cli: version, personal, user: null, credential_source: source, workspace: null,
    project: { path: root, agent_id: config.agentId, identity: 'not_connected' },
    runtimes, studio, pending_approvals: null,
  };
  if (client) {
    const response = await fetch(studio.url.replace(/\/$/, '') + '/api/health', {
      signal: AbortSignal.timeout(10000), redirect: 'error',
    });
    if (!response.ok) throw Object.assign(new Error(`Studio health returned HTTP ${response.status}.`), { status: response.status });
    studio.reachable = true;
    const pending = await client.getPendingApprovals(1, 0);
    result.pending_approvals = Number(pending.total ?? pending.actions.length);
    result.workspace = await workspace(client);
    result.project.identity = 'active';
  }
  for (const installation of [...findHookInstallations(root, undefined, { diagnose: true }), ...machineInstallations({ env })]) {
    const id = installation.runtime;
    const trust = id === 'codex' ? (await inspectCodexTrust({ projectRoot: root, installation, env })).status : 'unconfirmed';
    const { hookMode, ...own } = hookCredentials(installation.root || root, installation, env);
    // Each coding agent has its own key and its own setting in Studio.
    let mode = hookMode, posture_source = 'local';
    if (client && own.apiKey && own.agentId && own.baseUrl === studio.url.replace(/\/$/, '')) {
      try {
        const path = `/api/runtimes/${runtimeId(id)}/posture?${new URLSearchParams({ agent_id: own.agentId })}`;
        const document = await (await http(own, path)).json();
        const remote = document.effective_posture?.mode ?? document.posture?.mode;
        if (remote) { mode = remote; posture_source = 'studio'; }
      } catch { /* The local setting is shown with its source. */ }
    }
    runtimes.push({
      id, scope: installation.scope || 'project', hooks: !installation.pretool ? 'missing' : installation.hostEnabled ? 'installed' : 'disabled',
      posture: mode, posture_source, host_trust: trust === 'trusted' ? 'confirmed' : trust,
    });
  }
  if (client && config.runtimeAdapterId) {
    const adapter = runtimeId(config.runtimeAdapterId);
    let runtime = runtimes.find(item => runtimeId(item.id) === adapter);
    if (!runtime) {
      const id = { claude_code_hooks: 'claude', codex_hooks: 'codex', cursor_hooks: 'cursor' }[adapter];
      runtime = { id: id || adapter, hooks: id ? 'missing' : 'n/a', posture: 'unknown', host_trust: 'unconfirmed' };
      runtimes.push(runtime);
    }
    try {
      const document = await posture(client, adapter);
      const mode = document.effective_posture?.mode ?? document.posture?.mode;
      if (mode) Object.assign(runtime, { posture: mode, posture_source: 'studio' });
    } catch (error) {
      if (![403, 404].includes(error.status)) throw error;
      runtime.posture_error = error.status;
    }
  }
  const summary = [
    `OSuite ${version} · ${root}`,
    personalText,
    `Studio       ${studio.url || 'not configured'} · ${studio.reachable ? 'reachable' : 'not checked'}`,
    `Credentials  ${source || 'missing'}`,
    `Agent        ${config.agentId} · ${result.project.identity}`,
    `Workspace    ${result.workspace?.name || result.workspace?.id || 'unknown'}`,
    ...runtimes.map(r => `${r.id.padEnd(12)} hooks ${r.hooks}${r.scope === 'computer' ? ' for every project' : ''} · ${r.posture} (${r.posture_source || 'unavailable'}) · host trust ${r.host_trust}`),
    ...(!runtimes.length ? ['Runtimes     none configured'] : []),
    ...(runtimes.some(r => r.posture === 'observe') ? [OBSERVE_WARNING] : []),
    `Pending approvals  ${result.pending_approvals ?? 'unknown'}`,
  ];
  io.data(result, summary.join('\n'));
  if (!client && personal?.status === 'signed_out') throw disconnected();
}
