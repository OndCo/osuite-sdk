// A delay from Studio is a lower bound. Never recommend replaying an
// uncertain write just because its transport failed.
export function errorInfo(error, { read = true, origin } = {}) {
  const { status, response } = error;
  const reported = [response?.code, response?.error?.code, error.code,
    typeof response?.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(response.error) && response.error]
    .find(value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,95}$/i.test(value));
  const network = error.name === 'TimeoutError' || error.cause?.code || error.message === 'fetch failed';
  const code = reported || ({ 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 429: 'RATE_LIMITED' })[status]
    || (status >= 500 ? 'STUDIO_UNAVAILABLE' : network ? 'NETWORK' : status ? 'HTTP_ERROR' : 'ERROR');
  const transient = !['CLI_PERSONAL_AUTH_DISABLED', 'CLI_CONFIRMATIONS_DISABLED', 'AGENT_IDENTITY_REVOKED',
    'CLI_SESSION_REVOKED', 'POLICY_BLOCKED', 'OUTCOME_UNKNOWN'].includes(code)
    && ([408, 429, 500, 502, 503, 504].includes(status) || ['NETWORK', 'OSUITE_REQUEST_TIMEOUT', 'SLOW_DOWN',
      'RATE_LIMITED', 'STUDIO_UNAVAILABLE', 'AGENT_IDENTITY_UNAVAILABLE'].includes(code));
  const header = error.retryAfter;
  const delay = /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000);
  const seconds = error.retryAfterSeconds ?? response?.retry_after_seconds ?? delay;
  const retryAfterSeconds = transient ? (Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : status === 429 ? 30 : 2) : undefined;
  let reviewUrl;
  const link = response?.review_url ?? response?.approval?.review_url ?? response?.decision?.review_url
    ?? response?.confirm_url ?? response?.studio_url;
  if (origin && typeof link === 'string') {
    try {
      const url = new URL(link, origin);
      if (url.origin === new URL(origin).origin && !url.username && !url.password && /^https?:$/.test(url.protocol)) reviewUrl = url.href;
    } catch { /* Ignore malformed or foreign links. */ }
  }
  return { code, retryable: error.retryable ?? (read && transient), retryAfterSeconds, reviewUrl };
}
