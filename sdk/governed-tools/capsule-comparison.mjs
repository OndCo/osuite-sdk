// Field correspondence for the planned, dispatched and confirmed examples in
// the benchmark. A mapped field is never a Capsule signature or a verdict.
export function compareCapsule(bundle, proof) {
  const vote = bundle.approval?.claims;
  const receipt = proof?.outcome?.native_owner_receipt;
  const producer = bundle.record?.dsse_envelope?.signatures?.[0];
  const fields = [];
  function row(capsule, source, value, explanation) {
    const present = value != null && value !== '';
    if (!present && source) {
      const needsProducer = /^(action_envelope|execution|native_owner_receipt)\./.test(source);
      const reason = needsProducer && !proof
        ? 'Unavailable because the producer statement could not be authenticated.'
        : 'Missing ' + source + '.';
      explanation = reason + ' ' + explanation;
    }
    fields.push({ capsule, source, present, explanation });
  }
  row('action_id', 'approval.claims.action_id', vote?.action_id, 'Studio action identifier for this one review.');
  row('action_type', 'params.name', bundle.params?.name, 'The tool name participates in the exact input digest.');
  row('operator', 'action_envelope.agent_id', proof?.action_envelope?.agent_id, 'Executor identity in the producer statement.');
  row('timestamp', 'approval.claims.signed_at', vote?.signed_at, 'Time claimed by the buyer signer, separate from witness time.');
  row('model_attestation.compute_attestation.agent_input_digest', 'approval.claims.input_digest', vote?.input_digest,
    'Covers tool name and arguments. The benchmark Capsule hashes its own input object.');
  row('disposition.decision', 'approval.claims.decision', vote?.decision, 'A signed allow applies only to this action.');
  row('disposition.approver', 'approval.claims.approver', vote?.approver, 'Check the identity against the registered buyer key.');
  row('key_id', 'record.dsse_envelope.signatures[0].keyid', producer?.keyid, 'Fingerprint of the workspace proof key.');
  row('signature', 'record.dsse_envelope.signatures[0].sig', producer?.sig, 'DSSE signs the Studio statement only.');
  row('effect.type', 'params', bundle.params, 'This profile covers a connected tool call.');
  row('effect.status', 'execution.status', proof?.execution?.status, 'Release or dispatch alone leaves the target unknown.');
  row('effect.effect_attestation', 'native_owner_receipt.claims.outcome', receipt?.claims?.outcome,
    'Only an independently verified final owner read can establish committed or absent.');
  row('effect.response_digest', 'native_owner_receipt.claims.observation_digest', receipt?.claims?.observation_digest,
    'Digest of the original execution observation, with different coverage from a Capsule response.');
  row('chain.parent_capsule_id', 'native_owner_receipt.claims.previous_proof_digest', receipt?.claims?.previous_proof_digest,
    'Links to the pre-closure manifest. No parent Capsule is minted.');
  for (const [name, reason] of Object.entries({
    spec_version: 'The bundle has its own version.',
    format_version: 'No Capsule encoding is produced.',
    capsule_id: 'The witness commits to the bundle digest.',
    developer: 'Studio does not identify the model developer in this profile.',
    canonicalization_id: 'The SDK uses its native sorted JSON encoding.',
    'disposition.human_disposed': 'Key custody alone cannot demonstrate human presence.',
    'disposition.verdict_class': 'No Capsule verdict taxonomy is assigned.',
    'model_attestation.compute_attestation.agent_output_digest': 'No model output is attested.',
    'assurance.attestation_mode': 'No Capsule assurance mode is asserted.',
    'assurance.effect_mode': 'The owner signs a separate native receipt.',
    'assurance.ledger_mode': 'The audit domain records a digest outside the producer ledger.',
  })) row(name, null, null, reason);
  row(null, 'action_envelope.native_runtime_signing.dsse_envelope.signatures[0].sig',
    proof?.action_envelope?.native_runtime_signing?.dsse_envelope?.signatures?.[0]?.sig,
    'Runtime identity verification is separate from the four required signatures.');
  row(null, 'approval.signature', bundle.approval?.signature, 'Without a buyer signature a producer can only report a vote.');
  row(null, 'native_owner_receipt.signature', receipt?.signature, 'Without the owner signature there is no target confirmation.');
  row(null, 'checkpoint.signature', bundle.checkpoint?.signature, 'Without a witness signature there is no independent time bound.');
  return { reference: 'draft-mih-scitt-agent-action-capsule-05', format_version: '4', fields };
}
