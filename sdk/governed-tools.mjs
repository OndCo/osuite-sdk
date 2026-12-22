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
// Experimental custom targets use per-tool bindings and Studio approval.
export { compileTarget, previewTarget } from './governed-tools/custom-target.mjs';
export { testTarget } from './governed-tools/custom-target-conformance.mjs';
export { createTargetReader } from './governed-tools/custom-target-reader.mjs';
export { verifyTargetReceipt } from './governed-tools/custom-target-receipt.mjs';
export { signDocumentRegistration } from './governed-tools/document-claim.mjs';
export { checkRevocationCoverage, registerRevocationEntry } from './governed-tools/coverage.mjs';
export const { createStripeRefundTools } = await import('./governed-tools/stripe-refund.mjs');
export const { createModernTreasuryPaymentTools } = await import('./governed-tools/modern-treasury.mjs');
export const { createShopifyRefundTools } = await import('./governed-tools/shopify.mjs');
export const { createDwollaTransferTools } = await import('./governed-tools/dwolla.mjs');
export const { createPaystackTransferTools } = await import('./governed-tools/paystack.mjs');
export const { createMollieRefundTools } = await import('./governed-tools/mollie.mjs');
