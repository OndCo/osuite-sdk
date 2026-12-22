## Dwolla transfer read-back

Use `createDwollaTransferTools` for one USD transfer on connected tool paths.
The workspace reader checks the Dwolla API and signs a tamper-evident
observation with its own Ed25519 key. A writer response alone cannot
establish that funds moved.

### Prepare the worker

1. Follow the [Node 24 governed tools setup](GOVERNED_TOOLS.md). Keep a
   private durable journal. Use a dedicated namespace, resource and reader
   for each environment and lookup subject. Save the exact inputs and an
   opaque operation ID before asking for admission.
2. Select exactly one subject in trusted configuration. Use `customerId`
   for a participating customer or `accountId` for the main account.
   Verify that the two funding sources are eligible and that the subject
   can see the transfer. The worker adds the subject to the governed input.
   The API origin and subject also enter the binding digest.
3. Supply two distinct [OAuth 2 application access tokens](https://developers.dwolla.com/docs/api-reference/api-fundamentals/making-requests-and-authentication)
   for the same environment and scope. The writer needs POST access to
   transfers. Pass its token as `writeKey` only to `create`. The reader
   needs GET access to the subject's transfer list and individual transfers.
   Use least privilege and restrict reader egress to GET. The reference
   does not specify a transfer-only read grant. Check actual permissions
   with your provider. The SDK uses Bearer authentication and cannot
   inspect grants. Application tokens expire after one hour. Obtain fresh
   tokens outside this adapter and reopen with the same journal.
4. Register a dedicated reader pin in Studio's `NATIVE_RESOURCE_OWNERS`
   array, for example
   `{"resource_id":"vendor-transfers","public_key":"<base64 DER SPKI>","evidence_class":"keyed_readback"}`.
   Keep the private KeyObject inside the trusted worker. Assign an eligible
   finance reviewer. Keep all credentials out of inputs, IDs and logs.

```js
import { randomUUID } from 'node:crypto';
import { createDwollaTransferTools } from 'osuite/governed-tools';

const transfers = createDwollaTransferTools({
  ...executorSettings, // config, namespace, journalPath, initializeJournal on first setup
  apiBase: 'https://api-sandbox.dwolla.com',
  customerId, readKey, readerPrivateKey,
  resourceId: 'vendor-transfers', reviewerId: 'finance',
  visibilityMs: 30_000, timeoutMs: 5_000,
});
const operationId = randomUUID();
const input = {
  source: sourceFundingSourceId, destination: destinationFundingSourceId,
  amount: '12.50', currency: 'USD',
};
await store.save(operationId, input);
const finding = await transfers.create(operationId, input, { writeKey });
```

Use UUID strings for both distinct funding sources and the subject. Supply
exactly the four input fields above. The local amount format is a positive
decimal string of at most 64 characters, with digits before the optional
point and one or two digits after it. No floats, extra fees, batching,
custom metadata, clearing options, currency conversion or rail selection.
Check account limits separately. The default origin is the sandbox.
Set `https://api.dwolla.com` explicitly for production. Test overrides
accept only literal loopback origins on 127.0.0.1 or [::1]. Requests never
follow redirects or fetch a URL taken from a response.

### Operation ID and idempotency

[POST /transfers](https://developers.dwolla.com/docs/api-reference/transfers/initiate-a-transfer)
sends `_links.source.href` and `_links.destination.href` built from the
configured origin and the two funding source IDs, plus `amount.value`,
`amount.currency` and `correlationId`. Use a fresh random UUID for every
distinct intent, unique across workers, namespaces and other applications
using the account. An SDK ID has 1–128 ASCII letters, digits, underscores,
periods or hyphens, starts with a letter, digit or underscore and excludes
consecutive periods. Keep it free of personal information.

Both `Idempotency-Key` and `correlationId` use the same deterministic value.
Keep 1–36 ASCII letters, digits or hyphens unchanged unless the ID starts
with the reserved prefix `dw1-`. Otherwise use `dw1-` followed by the first
32 lowercase hexadecimal characters of SHA-256 over the UTF-8 operation ID.
This local convention follows the [UUID example and correlation guidance](https://developers.dwolla.com/docs/transfer-lifecycle).
The transfer schema gives no exhaustive alphabet, length bound, edit policy
or server-enforced uniqueness rule. A copied or reused ID can undermine
attribution. A truncated digest also has a residual collision risk.

[Idempotency](https://developers.dwolla.com/docs/api-reference/api-fundamentals/idempotency-key)
covers the same key with an identical request body for 24 hours. A completed
request can yield its original 201 response. An in-flight repeat can return
409. The reference leaves different-body and post-expiry behavior unspecified.
Assume a replay could move money again. The SDK records dispatch durably
before calling the writer. Never resend a dispatched POST, even after a
timeout, crash, refusal, negative read or key expiry. For an approval hold
before dispatch, follow the review URL and resume the same operation with
unchanged inputs after approval.

`createReply` is a local diagnostic containing only `httpStatus` and `kind`.
201 maps to `accepted`, other replies to `unconfirmed`, and missing replies
to `no_reply`. Only an independent read can resolve the operation.

### Lookup and status

The reader lists [customer transfers](https://developers.dwolla.com/docs/api-reference/transfers/list-and-search-transfers-for-a-customer)
at `GET /customers/{id}/transfers` or [account transfers](https://developers.dwolla.com/docs/api-reference/accounts/list-and-search-transfers-for-an-account)
at `GET /accounts/{id}/transfers`. It sets `correlationId`, `limit=25` and
`offset=0`, advances by the number of returned rows and scans through
`total`. It filters again locally by exact correlation ID. For a single
match, check the [funding source links](https://developers.dwolla.com/docs/api-reference/transfers)
`source-funding-source` and `destination-funding-source`. The plain source
and destination links can identify parties. If funding links are missing,
read [GET /transfers/{id}](https://developers.dwolla.com/docs/api-reference/transfers/retrieve-a-transfer)
and require a consistent transfer, correlation ID, amount, currency and
status. Compare decimal strings as scaled integers, keeping the input
spelling only after equality. Require [X-Request-ID](https://developers.dwolla.com/docs/api-reference/api-fundamentals/debugging)
on every GET. The signed request ID belongs to the matching page or the
detail read that supplied missing links.

| Observation | SDK finding and action |
| --- | --- |
| One exact `processed` | `committed` with transfer ID. For a wallet, funds cleared. For a bank, the expected time to clear elapsed. |
| `pending` | `unknown` with `pending`. Unsent or awaiting processing. Read again. |
| `failed` | Unsuccessful transfer, including ACH returns. Wait for visibility and read again before signing `absent`. |
| `cancelled` | Stopped by Dwolla or application request. Same negative rule. |
| Multiple matching transfers or different funding source, destination, amount or currency | `unknown` with immediate `conflict` for the reviewer. |
| No match, unknown status, incomplete data, missing request ID, timeout, [HTTP 429](https://developers.dwolla.com/docs/api-reference/api-fundamentals/rate-limits) or read error | Keep open and retry reads with backoff. An empty scan cannot establish absence. |
| Changed known status after confirmation | Return `unknown` and `conflict` with `previousStatus` and `transferStatus`. Preserve the original proof. |

Both signed outcomes use `osuite.keyed_readback_receipt.v1` and
`keyed_readback`. The readback contains system `dwolla`, object `transfer`,
the transfer ID, status, subject, four input fields, operation ID, correlation
ID and request ID. For `absent`, the transfer ID stays in the readback and
the closure reference is null. Verify exports with the full reader pin.
The workspace reader is the signer. Treat its credentials, process and key
as part of the trust boundary.

### Recovery and limits

Reopen with `initializeJournal: false` and the original configuration,
inputs and signing key. Recovery requires only the reader credential.
The negative visibility window starts at the later of dispatch and report
end. Open work goes to `reviewerId` at the dispatch deadline (default
30 seconds). Choose a review schedule suitable for bank processing times.

```js
const open = await transfers.verifyUnresolved(item => store.load(item.operationId));
const queue = await transfers.listUnresolved();
// Also run this periodically for each closed operation in your own store.
const current = await transfers.reconcile(operationId, await store.load(operationId));
transfers.close(); // at shutdown
```

- **Schedule periodic rechecks of closed transfers.** The open queue alone
  omits them. The [lifecycle](https://developers.dwolla.com/docs/transfer-lifecycle)
  describes processing by destination. [Unauthorized ACH returns](https://developers.dwolla.com/docs/transfer-failures)
  can arrive up to 60 calendar days after settlement. There is no complete
  documented transition matrix. A confirmation cannot establish permanent
  settlement or recipient bank arrival. Route later conflicts from the
  worker queue to finance. Studio retains the original observation.
- The template checks a single transfer visible to this subject. It cannot
  reconstruct a chain of funding transfers, detect an invisible duplicate
  or prove authorship of a copied correlation ID. A later ID change,
  duplicate or different transfer ID can prevent reconfirmation.
- Offset pages can race. Changing totals, repeated IDs, incomplete pages
  and totals at or above 10,000 leave the scan open. This conservative cap
  applies the documented account boundary to both paths. Each response is
  limited to 8 MiB. A scan has one timeout budget of up to five seconds.
  The writer has a separate budget. Request IDs accept 1–200 ASCII letters,
  digits, underscores or hyphens.
- Before deployment, check token privileges and renewal, identifier round
  trips, funding links on each leg, visibility, pagination, request headers,
  returns and operational review timing in the sandbox.
