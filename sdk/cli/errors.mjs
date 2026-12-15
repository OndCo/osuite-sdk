export const nextSteps = {
  NOT_CONNECTED: ['Connect this project in Studio.', 'osuite login'],
  UNAUTHORIZED: ['Check the project credentials.', 'osuite login'],
  FORBIDDEN: ['Check access with your workspace administrator.', 'osuite status'],
  ADMIN_REQUIRED: ['This command needs a workspace admin key.', 'osuite status'],
  AGENT_IDENTITY_REVOKED: ['Hooks refuse actions until it is reconnected: osuite connect (needs confirmation in Studio)', 'osuite connect'],
  HUMAN_APPROVER_REQUIRED: ['A person must review this action in Studio.', 'osuite approvals list'],
  POLICY_BLOCKED: ['Review the policy in Studio.', 'osuite policies list'],
  NOT_FOUND: ['Check the identifier and Studio URL.', 'osuite status'],
  USAGE: ['Check command usage.', 'osuite help'],
  INTERRUPTED: ['The operation was interrupted.', 'osuite status'],
  NETWORK: ['Check the Studio URL and network connection.', 'osuite doctor'],
  ERROR: ['Check the project configuration.', 'osuite doctor'],
};

export const usage = message => Object.assign(new Error(message), { code: 'USAGE', exit: 2 });
export const disconnected = () => Object.assign(new Error('OSuite is not connected yet.'), { code: 'NOT_CONNECTED' });
export const requiresHumanReview = code => code === 'HUMAN_APPROVER_REQUIRED' || code === 'PASSKEY_REQUIRED';
export const isRevoked = data => [data?.code, data?.error, data?.error?.code].includes('AGENT_IDENTITY_REVOKED');
export const revoked = () => Object.assign(new Error("This project's agent identity was revoked in Studio (AGENT_IDENTITY_REVOKED)."), { code: 'AGENT_IDENTITY_REVOKED' });

// Also protect terminal output when an upstream error or API unexpectedly
// echoes a personal credential. Keep the public OS-XXXXXX handoff visible.
export const redactTokens = value => String(value).replace(/osuite_cli_(?:at|rt|dc)_[\w-]+/g, '[redacted]');

export function reportError(error, json) {
  const status = error.status;
  const fallback = ({ 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND' })[status]
    || (error.exit === 2 ? 'USAGE' : error.name === 'GuardBlockedError' ? 'POLICY_BLOCKED'
      : error.cause?.code || error.name === 'TimeoutError' ? 'NETWORK' : 'ERROR');
  const code = error.response?.code || error.response?.error?.code || error.code || fallback;
  const group = requiresHumanReview(code) ? 'HUMAN_APPROVER_REQUIRED' : Object.hasOwn(nextSteps, code) ? code : fallback;
  const [hint, ...next] = nextSteps[group];
  const message = group === 'AGENT_IDENTITY_REVOKED' ? revoked().message : error.message;
  const detail = { code, message, hint: error.hint || hint, next: error.next || next };
  if (error.exit === 2 && error.path) detail.path = error.path;
  const exit = { USAGE: 2, NOT_CONNECTED: 3, UNAUTHORIZED: 3, FORBIDDEN: 4, ADMIN_REQUIRED: 4,
    AGENT_IDENTITY_REVOKED: 4, HUMAN_APPROVER_REQUIRED: 5, POLICY_BLOCKED: 6, INTERRUPTED: 130 };
  process.exitCode = error.exit || exit[group] || 1;
  const extra = group === 'USAGE' ? '' : `\n${detail.hint}${detail.next.length && group !== 'AGENT_IDENTITY_REVOKED' ? `\nNext  ${detail.next.join(' · ')}` : ''}`;
  const prefix = detail.path ? `${code}  ${detail.path}  ` : '';
  process.stderr.write(redactTokens(json ? JSON.stringify({ error: detail }) : prefix + message + extra) + '\n');
}
