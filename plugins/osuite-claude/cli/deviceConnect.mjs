export const DEFAULT_BASE_URL = 'https://studio.osuite.ai';

export function normalizedBaseUrl(value) {
  return String(value || DEFAULT_BASE_URL).replace(/\/$/, '');
}

async function postJson(url, body, timeoutMs = 15000) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const text = await response.text();
  let payload = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text };
    }
  }
  return { response, payload };
}

export async function startDeviceConnect({ baseUrl, runtime, agentId, previousKey, installationId, onboarding, sample, requests, expectedOrgId, projectRoot = process.cwd(), installScope }, clientVersion) {
  const { response, payload } = await postJson(`${normalizedBaseUrl(baseUrl)}/api/onboarding/device-connect/start`, {
    runtime,
    agent_id: agentId,
    ...(installationId ? { installation_id: installationId } : {}),
    project_root: projectRoot,
    ...(installScope ? { install_scope: installScope } : {}),
    protocol_version: 2,
    client_version: clientVersion,
    ...(previousKey ? { previous_key: previousKey } : {}),
    ...(onboarding ? { onboarding: true, sample_only: Boolean(sample), runtime_requests: requests || [] } : {}),
    ...(expectedOrgId ? { expected_org_id: expectedOrgId } : {}),
  });
  if (!response.ok) {
    const failure = { status: response.status, code: payload.code, retryAfter: response.headers.get('retry-after') };
    if (onboarding) {
      const reasons = {
        DEVICE_CONNECT_V2_DISABLED: 'Studio has not enabled terminal enrollment. Check Setup Status or ask your workspace administrator.',
        LOCAL_DEMO_REQUIRED: 'Use osuite demo with a loopback Studio running in local Demo mode.',
      };
      throw Object.assign(new Error(reasons[payload.code] || `Could not start terminal enrollment (HTTP ${response.status}).`), { ...failure, publicOnboardingError: true });
    }
    throw Object.assign(new Error(`Could not start the browser handoff (HTTP ${response.status}).`), failure);
  }
  if (!payload.device_code || !payload.poll_token || !payload.user_code) {
    throw new Error('Studio did not return a complete device-connect payload.');
  }
  return payload;
}

export function pollDevice(baseUrl, { device_code, poll_token }, timeoutMs) {
  return postJson(`${normalizedBaseUrl(baseUrl)}/api/onboarding/device-connect/poll`, { device_code, poll_token }, timeoutMs);
}

export function acknowledgeDevice(baseUrl, session, credential) {
  return postJson(`${normalizedBaseUrl(baseUrl)}/api/onboarding/device-connect/ack`, {
    protocol_version: 2, device_code: session.device_code, poll_token: session.poll_token,
    key_id: credential.key_id, ack_token: credential.ack_token,
  });
}

export function assertConnectionCredentialScope(credential, { baseUrl, runtime, agentId }) {
  const adapter = { codex: 'codex_hooks', claude: 'claude_code_hooks', cursor: 'cursor_hooks' }[runtime] || runtime;
  const env = credential?.env;
  if (credential?.protocol_version !== 2 || !env || !credential.key_id || !credential.ack_token
    || !env.OSUITE_API_KEY || !env.OSUITE_PRIVATE_KEY_BASE64
    || typeof env.OSUITE_BASE_URL !== 'string' || normalizedBaseUrl(env.OSUITE_BASE_URL) !== baseUrl
    || env.OSUITE_AGENT_ID !== agentId || env.OSUITE_RUNTIME_ADAPTER_ID !== adapter
    || (credential.runtime !== undefined && credential.runtime !== runtime)
    || (credential.agent_id !== undefined && credential.agent_id !== agentId)) {
    throw new Error('Delivered credentials do not match this connection. No acknowledgement or local replacement was attempted; inspect this enrollment in Studio.');
  }
}
