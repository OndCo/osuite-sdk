## Paystack transfer read-back

Use `createPaystackTransferTools` to initiate one balance transfer and
check its outcome on connected tool paths. The workspace reader signs a
tamper-evident observation. Paystack supplies the API response. The worker
never accepts an OTP, finalizes transfers, resends codes or changes OTP
settings.

### Prepare the worker

Follow the [Node 24 governed tools setup](GOVERNED_TOOLS.md). Use a private
durable journal and a separate namespace, Studio resource and signing key
for each Paystack integration and mode. Configure an eligible finance
reviewer. Add a dedicated Ed25519 reader pin to Studio's
`NATIVE_RESOURCE_OWNERS`, for example
`{"resource_id":"paystack-transfers","public_key":"<base64 DER SPKI>","evidence_class":"keyed_readback"}`.
Keep the private KeyObject in the trusted worker.

Supply two different backend [API keys](https://paystack.com/docs/developer-tools/api-keys/)
for the same integration and mode. Use the least privilege available.
Check Initiate Transfer access for the writer and Verify Transfer access
for the reader. The scope list includes `transfers:write` and
`transfers:read`. Verify the endpoint permissions separately before use.
The SDK cannot inspect grants. Restrict reader egress to GET. Pass
`writeKey` only to the initial create call, including a pre-dispatch
approval resumption if needed. Keep keys out of IDs, inputs and logs.

```js
import { randomUUID } from 'node:crypto';
import { createPaystackTransferTools } from 'osuite/governed-tools';

const transfers = createPaystackTransferTools({
  ...executorSettings, // config, namespace, journalPath, initializeJournal on first setup
  readKey, readerPrivateKey, resourceId: 'paystack-transfers', reviewerId: 'finance',
  visibilityMs: 30_000, timeoutMs: 5_000,
});
const operationId = randomUUID();
const input = { source: 'balance', recipient: recipientCode, amount: 100000, currency: 'NGN' };
await store.save(operationId, input);
const result = await transfers.create(operationId, input, { writeKey });
```

The four fields are mandatory locally. Use an existing recipient code
(`RCP_` plus 1–124 ASCII letters or digits), a positive safe integer in
currency subunits and an uppercase three-letter currency code. For NGN,
100000 kobo represents 1000 naira. Check recipient eligibility, supported
currency, subunit rules, funds and limits separately. No batch, extra
options, alternate source, custom reference or decimal amount is accepted.

### Reference and dispatch

[POST /transfer](https://paystack.com/docs/api/transfer/) sends the four
fields plus `reference`. Use a fresh, opaque lowercase UUID per intent.
Never reuse IDs across workers or applications on the same integration.
The following local encoding preserves identity without truncating a hash.

1. Require an SDK ID starting with an ASCII letter, digit or underscore.
   The remaining characters can also include periods and hyphens. Reject
   consecutive periods and IDs over 50 characters.
2. Keep IDs matching `^[a-z0-9_-]{16,50}$` unchanged.
3. For every other ID start with zero. For each character, multiply by 66
   and add its **one-based** position in
   `0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_.-`.
   Write the integer in lowercase base 36, pad on the left with zeros to
   at least 15 digits and prepend a hyphen. Reject results over 50
   characters before admission. Every SDK ID up to 41 characters fits.

The digits in base 66 are nonzero, so leading characters survive. Encoded
references start with a character no SDK ID can start with. This is a
reversible representation and offers no confidentiality.

Use [Bearer authentication](https://paystack.com/docs/api/authentication/)
at `https://api.paystack.co`. Test and live keys select different modes.
Only literal loopback origins on 127.0.0.1 or [::1] may override `apiBase`
for local tests. The binding includes the origin. No redirect is followed.

The journal records dispatch before the writer runs. After dispatch,
never resend, even after a crash, timeout, negative result or
[duplicate reference error](https://paystack.com/docs/api/errors/transfer/).
Replay semantics and retention are unspecified. An approval hold before
dispatch permits resumption with the same ID and input after approval.
`createReply` reports only the HTTP status and `unconfirmed` or `no_reply`.

### Verification and status

[GET /transfer/verify/:reference](https://paystack.com/docs/v2/api/transfer)
uses the original reference. Require HTTP 200, top-level `status: true`
and one data object. Compare its reference, source, recipient.recipient_code,
integer amount and currency exactly. Require a positive safe integer ID,
a transfer code and a UTC creation timestamp with milliseconds. The
reader checks the original integer token before comparing with BigInt.
Only `data.status` determines the [transfer result](https://paystack.com/docs/transfers/how-transfers-work/).

| Observation | SDK result and action |
| --- | --- |
| `success` | `committed` with the transfer ID. Processing succeeded. Recipient credit may take longer. |
| `pending` | Processing. Keep `unknown` and `pending`. |
| `received` | Awaiting merchant approval. Keep pending. |
| `otp` | Awaiting OTP approval. Keep pending and hand off at the deadline. |
| `failed` | Processing failed. After the visibility window, sign `absent`. |
| `abandoned` | OTP expired unused. Apply the same negative rule. |
| `blocked` | Merchant approval decision missing. Apply the negative rule. |
| `rejected` | Merchant declined. Apply the negative rule. |
| `reversed` | Amount returned. Apply the negative rule and preserve `reversed` in the signed status. |
| Different reference, source, recipient, amount or currency | Immediate `conflict` assigned to the reviewer. |
| Unknown status, missing record, incomplete data, timeout, HTTP 429 or read error | Keep `unknown`. Retry reads only with backoff. |
| Known status changed after closure | Report `conflict`, `previousStatus` and `transferStatus`. Preserve the historical proof. |

The negative window begins at the later of dispatch and report end.
An earlier negative observation waits for another read. A signed negative
has a null closure reference. Its readback retains the transfer ID.
Open operations go to `reviewerId` at the dispatch deadline (default
30 seconds). Reopen the original journal with `initializeJournal: false`,
unchanged inputs, reader credentials and signing key to recover.

```js
await transfers.verifyUnresolved(item => store.load(item.operationId));
const queue = await transfers.listUnresolved();
// Schedule this separately for each closed transfer.
const latest = await transfers.reconcile(operationId, await store.load(operationId));
transfers.close(); // at shutdown
```

### Evidence and limits

- **Periodically recheck closed transfers with reconcile.** The open queue
  omits them. A later reversal or other conflict enters the durable worker
  queue. Forward the finding to finance. The lifecycle does not specify
  every transition after success. A single observation cannot establish
  permanent settlement or actual arrival at the bank.
- The schema is `osuite.keyed_readback_receipt.v1`, class `keyed_readback`.
  The reader signs system `paystack`, object `transfer`, ID as a decimal
  string, transfer_code, createdAt, status, the four inputs, operation_id,
  reference and request_id. The last field is a **local** `reader-` UUID
  for this GET. The documentation specifies no unique GET trace header.
  The example's `data.request` is a body field. Verify with the full reader
  pin. Trust depends on the worker, credential scope and signing key.
- Verification can fail during validation before creation. An empty result
  cannot establish absence. The API gives no visibility bound here.
  A copied reference and identical inputs cannot establish authorship.
  Each response is capped at 8 MiB and each request at five seconds.
  Space out reads and observe [rate limits](https://paystack.com/docs/api/rate-limits/).
- Check grants, account and mode isolation, reference round trips, response
  formats, OTP handling and review timing before rollout. [Test transfers](https://paystack.com/docs/v2/disbursements/transfers/single-transfers)
  always succeed. Exercise failure and reversal handling separately.
