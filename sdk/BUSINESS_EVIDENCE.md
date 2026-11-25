# Read a refund evidence packet

`assessRefundEvidence` is an opt-in, synchronous Node examiner. It answers three historical questions: who approved this refund, what minor-unit limit covered it, and what the named resource owner observed at the specified close. It does not authorize, execute or retry a refund. It makes no callbacks, network requests, file reads or writes.

## Connect the sources

1. **Pin the case outside Studio.** Obtain the expected organization, action, unique refund operation, ledger, account, destination, amount, currency and immutable close ID from the buyer's independently authenticated case record. Never derive these expectations from the packet under examination. Use a stable destination alias, not bank or card details.
2. **Pin the two issuers out of band.** Provision the approver service's verification key through the approval authority, and the ledger read service's key separately through the resource owner. Bind the pins to these roles, organization, resource and relevant historical close in your verifier configuration. Do not accept keys or a trust policy shipped with the proof, and do not use the Studio/operator key for either role.
3. **Collect two optional facts.** The approval source signs a named authorizer and covering limit. The owner independently reads the exact operation at the exact close, then signs one posting and its reference or explicit complete absence. An incomplete read can be marked incomplete or omitted. If the source returns multiple candidates, retain the multiplicity; do not select the favorable record. Producing and authenticating these facts is integration work, separate from reading them.

```js
import { assessRefundEvidence } from './business-evidence.mjs';

// Collection, outside the offline examiner: osuite is an already configured SDK client.
const expected = {
  orgId: 'org-demo', actionId: 'act-41', operationId: 'refund-72',
  resourceId: 'shop-ledger', accountId: 'acct-19', destination: 'card-alias-8',
  amountMinor: 2500, currency: 'CAD', closeId: 'close-004',
};
const proofExport = await osuite.exportProof({ actionId: expected.actionId });

// Offline: verifierConfig is trusted local configuration, not part of the export.
const pins = { approver: verifierConfig.approverSpki, owner: verifierConfig.ownerSpki };
function review(locator, caseFile) {
  return assessRefundEvidence({ proofExport: locator, expected: caseFile.anchor, pins,
    approvalEvidence: caseFile.approval, ownerEvidence: caseFile.owner });
}
const fromReturnsDesk = ticket => review(ticket.proof, ticket.caseFile);
const fromNightlyBatch = row => review(row.exportedLocator, row.reviewFile);
const deskFacts = fromReturnsDesk({ proof: proofExport,
  caseFile: { anchor: expected, approval: approvalRecordList, owner: ownerRecordList } });
// Another refund into the same ledger has its own locator, anchor and signed facts.
const batchFacts = fromNightlyBatch(batchRow);
```

Only the export's own `export_type: "osuite.proof_export.v1"`, `org_id` and `action_id` are read. Equal amounts, entry names, Studio approval, revocation, callback success and a missing receipt establish no posting outcome. These two adapters demonstrate fixture-level portability, not native execution in any other runtime.

## Producer wire format, v1

Each optional evidence argument is a **string**, at most 4096 UTF-8 bytes, containing compact canonical JSON for a list with **one** positional record. Omit the argument or use `"[]"` for no record. There are no JSON objects, optional tuple fields, embedded keys or algorithm selectors in the accepted wire. The tuple order below is normative:

```text
S = [orgId, actionId, operationId, resourceId, accountId, destination, amountMinor, currency, closeId]
A = ["osuite.refund.approval.v1", S, approverId, limitMinor]
O = ["osuite.refund.owner_close.v1", S, complete, outcome, postingRef]
```

For either unsigned tuple `body`, sign exactly the UTF-8 bytes of `JSON.stringify(["osuite.refund_evidence.signature.v1", ...body])` with pure Ed25519 (no prehash or newline). Append the standard padded base64 signature (64 decoded bytes) and transmit `JSON.stringify([[...body, signatureBase64]])`. Example at an authorized **producer**, never in the reader:

```js
const bytes = Buffer.from(JSON.stringify(['osuite.refund_evidence.signature.v1', ...body]), 'utf8');
const signatureBase64 = sign(null, bytes, producerSigningKey).toString('base64'); // node:crypto
const oneRecordList = JSON.stringify([[...body, signatureBase64]]);
```

- Pins are canonical standard padded base64 of the **44-byte RFC 8410 DER SubjectPublicKeyInfo** for Ed25519 (not raw keys, PEM, JWK, private keys or key IDs). Node producer spelling: `publicKey.export({format:'der', type:'spki'}).toString('base64')`. The examiner checks the algorithm and DER round trip, then compares the two pins by canonical public-key bytes. Reuse invalidates both roles. One missing/invalid pin leaves the other role independently assessable.
- All identifiers, including the authorizer and non-null posting reference, are 1 to 128 ASCII characters, start with a letter or digit, and otherwise contain only letters, digits or `._:/@+-`. Currency is exactly three uppercase ASCII letters. Amount and limit are positive safe integers, at most 9007199254740991. Limit is in the scope currency's minor units and must cover the amount. No normalization, currency conversion or close-time tolerance is applied.
- `complete` is a JSON boolean. For a known settlement it must be `true`; `"posted"` requires one non-null posting reference and `"not_posted"` requires explicit `null`. A source with multiple postings must not represent them as a single posting. Both records sign **all** of S, not just amount or account.
- Accepted wire must equal ECMAScript `JSON.stringify` of its validated tuple list: no whitespace, alternate numeric forms, escaped equivalent spellings, extra fields or noncanonical base64. The options, expected scope, pins and export are plain JavaScript data objects (same-realm or null prototype); only named own data properties are projected. Do not pass proxies, accessors, callbacks or instances. Irrelevant export fields are not traversed or size-scanned; bound the transport *before* loading an entire export.

## Read the result

The exact top-level keys are `{ profile: "osuite.refund_evidence.v1", approver, limitMinor, settlement }`. Each fact is `{ status, source, reason, value }`. On success, `status: "known"` and `reason: "verified"`. Approval values are an authorizer ID and integer limit, each with `source: "approver"`. Settlement has `source: "resource_owner"` and value `{ outcome: "posted", postingRef: "ledger-127" }` or `{ outcome: "not_posted", postingRef: null }`. An unknown fact has `status: "unknown"`, the required source, and `value: null`.

| Unknown reason | Meaning |
| --- | --- |
| `invalid_expected_scope`, `locator_mismatch`, `shared_pin` | Global: no facts can be attributed to this case. |
| `missing_pin`, `invalid_pin` | The required issuer has no usable independently pinned verification key. |
| `missing_evidence`, `evidence_too_large`, `invalid_evidence` | Source evidence is absent, exceeds the cap, or is not the exact wire profile. |
| `ambiguous_evidence`, `scope_mismatch` | Multiple candidate records (even duplicates), or a record that does not bind this case. |
| `invalid_signature`, `verification_unavailable` | The pinned verifier rejected the signature or the local crypto provider could not verify it. |
| `insufficient_limit` | The signed limit does not cover this refund. |
| `incomplete_observation`, `contradictory_observation` | The signed read is incomplete or its outcome and reference disagree. |

Global checks precede role checks; within a role, the pin is required before reading its evidence. A usable signature authenticates an assertion, not its truth. The reader cannot discover omitted records, undisclosed key sharing, dishonest signers or subsequent changes. A matching owner observation is **not externally confirmed bank settlement**. Approval is not current authority, and revocation is not reversal.

Offline acceptance from the repository root: `node --test sdk/governed-tools/test/business-evidence.test.mjs`. The tests generate temporary signing keys in process; no private keys are persisted or shipped.
