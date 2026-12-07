export default {
  "profile": "osuite.hybrid_receipt.v1",
  "receipt": {
    "receipt_type": "osuite.basic_receipt.v1",
    "workspace_id": "org_synthetic",
    "action_id": "act_synthetic",
    "action_type": "api",
    "recorded_at": "2026-01-01T00:00:00.000Z",
    "authorization": {
      "approval_decision": null,
      "reviews": [],
      "policy_decision": "allow",
      "policy_version": null,
      "rules": []
    },
    "approval_match": "not_required",
    "outcome": {
      "status": "completed",
      "resource_confirmation": { "state": "unconfirmed" }
    },
    "evidence_sources": ["workspace_action_record", "recorded_policy_decision"],
    "integrity": {
      "protection": "tamper-evident",
      "algorithm": "SHA-256",
      "source_manifest": "unavailable"
    }
  },
  "cases": [
    { "name": "valid", "mutation": "none", "verified": true },
    { "name": "broken-ed25519", "mutation": "flip-first-signature-byte", "signature": 0, "verified": false, "code": "INVALID_ED25519_SIGNATURE" },
    { "name": "broken-ml-dsa-65", "mutation": "flip-first-signature-byte", "signature": 1, "verified": false, "code": "INVALID_ML_DSA_65_SIGNATURE" },
    { "name": "changed-field", "mutation": "replace-outcome-status", "value": "failed", "verified": false, "code": "INVALID_ED25519_SIGNATURE" },
    { "name": "missing-signature", "mutation": "remove-ml-dsa-signature", "verified": false, "code": "HYBRID_SIGNATURE_MISSING" },
    { "name": "missing-evidence", "mutation": "remove-envelope", "verified": false, "code": "INVALID_RECEIPT" },
    { "name": "untrusted-issuer", "mutation": "sign-with-another-pair", "verified": false, "code": "UNTRUSTED_HYBRID_SIGNER" },
    { "name": "legacy", "mutation": "legacy-file-and-trusted-digest", "verified": true }
  ]
};
