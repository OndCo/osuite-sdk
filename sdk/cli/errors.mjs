import { errorInfo } from '../errorInfo.mjs';

export const nextSteps = {
  NOT_CONNECTED: ['Connect this computer or this project in Studio.', 'osuite setup', 'osuite login'],
  UNAUTHORIZED: ['Check the credentials with the workspace owner. Stop if access was revoked.', 'osuite help identities'],
  FORBIDDEN: ['Check access with your workspace administrator.', 'osuite status'],
  ADMIN_REQUIRED: ['This command needs a workspace admin key.', 'osuite status'],
  AGENT_IDENTITY_REVOKED: ['Stop. Never retry under another identity. An administrator can reconnect this project with osuite connect and confirm it in Studio.', 'osuite help identities'],
  BASIC_RECEIPT_NOT_AVAILABLE: ['Ask the workspace owner about receipt availability. Offline verification accepts a locally supplied receipt.', 'osuite help receipts verify'],
  DEVICE_CONNECT_EXPIRED: ['Use the next command for a new code.', 'osuite login --json'],
  WAIT_TIMEOUT: ['Check the saved handoff again after approval.', 'osuite status --json'],
  HUMAN_APPROVER_REQUIRED: ['A person must review this action in Studio.', 'osuite approvals list'],
  POLICY_BLOCKED: ['Review the policy in Studio.', 'osuite policies list'],
  RULES_FILE_NEEDS_CORRECTION: ['Nothing was sent. Correct the file, then run this command again.', 'osuite policies prompt'],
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
export const redactTokens = value => String(value).replace(/osuite_cli_(?:at|rt|dc)_[\w-]+|nd_im_[\w-]{20,}/g, '[redacted]');

export function reportError(error, json) {
  const status = error.status;
  const fallback = ({ 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND' })[status]
    || (error.exit === 2 ? 'USAGE' : error.name === 'GuardBlockedError' ? 'POLICY_BLOCKED'
      : error.cause?.code || error.name === 'TimeoutError' || error.message === 'fetch failed' ? 'NETWORK' : 'ERROR');
  const info = errorInfo(error);
  const code = info.code === 'ERROR' ? fallback : info.code;
  const group = requiresHumanReview(code) ? 'HUMAN_APPROVER_REQUIRED' : Object.hasOwn(nextSteps, code) ? code : fallback;
  const [hint, ...next] = nextSteps[group];
  const message = group === 'AGENT_IDENTITY_REVOKED' ? revoked().message : error.message;
  const detail = { code, message: message || hint, hint: error.hint || hint, next: error.next || next,
    retryable: info.retryable, retry_after_seconds: info.retryAfterSeconds };
  if (error.available_fields) detail.available_fields = error.available_fields;
  if (group === 'AGENT_IDENTITY_REVOKED' || code === 'CLI_SESSION_REVOKED') {
    const [stop, command] = nextSteps.AGENT_IDENTITY_REVOKED;
    detail.hint = code === 'CLI_SESSION_REVOKED' ? 'Stop and contact your administrator. Never retry under another identity.' : stop;
    detail.next = [command];
  }
  if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC'].includes(code)) {
    const step = error.command?.startsWith('connect') || ['login', 'setup', 'demo'].includes(error.command)
      ? 'save the project connection or its recovery journal'
      : /^(auth|workspace)/.test(error.command) ? 'save the personal session or workspace selection'
        : 'access the requested local file';
    detail.message = 'Could not ' + step + ' (' + code + ').';
    detail.hint = 'Check the file permissions and available disk space.';
  }
  if (code === 'NETWORK') detail.message = 'Could not reach Studio. Check the address and network connection.';
  if (info.retryable) detail.hint = 'Wait before repeating the read. Check the outcome before repeating a write.';
  if (code === 'NOT_SIGNED_IN' && json) detail.next = ['osuite auth login --json'];
  if (code === 'NOT_CONNECTED' && json) detail.next = ['osuite setup --json', 'osuite login --json'];
  if (group === 'NOT_FOUND' && error.command && !error.next) {
    const area = error.command.split(' ')[0];
    if (['decisions', 'approvals', 'policies', 'agents', 'runtimes', 'confirmations', 'keys'].includes(area)) {
      detail.next = ['osuite ' + area + ' list --json'];
    }
  }
  if (error.exit === 2 && error.path) detail.path = error.path;
  const exit = { USAGE: 2, NOT_CONNECTED: 3, UNAUTHORIZED: 3, FORBIDDEN: 4, ADMIN_REQUIRED: 4,
    AGENT_IDENTITY_REVOKED: 4, HUMAN_APPROVER_REQUIRED: 5, POLICY_BLOCKED: 6, INTERRUPTED: 130 };
  process.exitCode = error.exit || exit[group] || 1;
  if (json && group === 'USAGE' && error.command && !error.next) detail.next = ['osuite help ' + error.command];
  const extra = group === 'USAGE' ? '' : `\n${detail.hint}${detail.next.length && group !== 'AGENT_IDENTITY_REVOKED' ? `\nNext  ${detail.next.join(' · ')}` : ''}`;
  const prefix = detail.path ? `${code}  ${detail.path}  ` : '';
  process.stderr.write(redactTokens(json ? JSON.stringify({ error: detail }) : prefix + detail.message + extra) + '\n');
}
