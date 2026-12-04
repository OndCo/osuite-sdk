export function proofManifestPayload(proof) {
  return {
    actionEnvelope: proof.action_envelope ?? null,
    riskResult: proof.risk_result ?? null,
    policySnapshot: proof.policy_snapshot ?? null,
    actionCertificate: proof.action_certificate ?? null,
    routeDecision: proof.route_decision ?? proof.action_certificate?.route_decision ?? proof.policy_snapshot?.effective_decision ?? null,
    approvals: Array.isArray(proof.approvals) ? proof.approvals : [],
    approval_receipts: Array.isArray(proof.approval_receipts) ? proof.approval_receipts : [],
    runtime_receipts: Array.isArray(proof.runtime_receipts) ? proof.runtime_receipts : [],
    attestation: proof.attestation ?? null,
    execution: proof.execution ?? null,
    outcome: proof.outcome ?? null,
    external_verifier_refs: Array.isArray(proof.external_verifier_refs) ? proof.external_verifier_refs : [],
  };
}
