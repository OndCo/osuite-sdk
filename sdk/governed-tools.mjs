import { GovernedToolError } from './governed-tools/contract.mjs';

if (Number(process.versions.node.split('.')[0]) !== 24) {
  throw new GovernedToolError('NODE_24_REQUIRED');
}

// Delay the SQLite import until after the explicit runtime compatibility check.
export const { createGovernedTools } = await import('./governed-tools/executor.mjs');
export const { wrapMcpClient } = await import('./governed-tools/mcp.mjs');
export { GovernedToolError };
export { buildOperationId, validateOperationId, validateInvocation, previewAmountMapping } from './governed-tools/contract.mjs';
export { principalDelegationDigest, signPrincipalGrant, signPrincipalHop,
  verifyPrincipalDelegation } from './governed-tools/principal-delegation.mjs';
export { explainOperation } from './approvalStatus.mjs';
export { targetConnectors } from './governed-tools/target-verification.mjs';
export { signDocumentRegistration } from './governed-tools/document-claim.mjs';
export { checkRevocationCoverage, registerRevocationEntry } from './governed-tools/coverage.mjs';
