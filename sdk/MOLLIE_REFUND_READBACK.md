## Mollie payment refund read-back

Use `createMollieRefundTools` for one refund against an existing payment
on connected tool paths. The workspace reader signs a tamper-evident
observation. Mollie supplies the API data. A lost creation reply always
leads to a read, even when there is no refund ID.

### Prepare the worker

Follow the [Node 24 governed tools setup](GOVERNED_TOOLS.md). Give each
account, profile and mode its own durable private journal, namespace,
resource and Ed25519 reader key. Configure a finance reviewer and pin
the reader in Studio's `NATIVE_RESOURCE_OWNERS` with
`{"resource_id":"mollie-refunds","public_key":"<base64 DER SPKI>","evidence_class":"keyed_readback"}`.
Keep the private KeyObject in the trusted worker.

Provide two distinct Bearer credentials for the same profile and mode.
Prefer scoped tokens with [refunds.write](https://docs.mollie.com/reference/create-refund)
for creation and [refunds.read](https://docs.mollie.com/reference/list-refunds)
for listing. Verify grants separately and restrict reader egress to GET.
The SDK cannot audit grants or detect a profile mismatch. It sends no
`testmode` override. Use credentials that select the intended mode.
Pass `writeKey` only at creation. Never put credentials in IDs or logs.

```js
import { randomUUID } from 'node:crypto';
import { createMollieRefundTools } from 'osuite/governed-tools';

const refunds = createMollieRefundTools({
  ...executorSettings, // config, namespace, journalPath, initializeJournal on first setup
  readKey, readerPrivateKey, resourceId: 'mollie-refunds', reviewerId: 'finance',
  visibilityMs: 30_000, timeoutMs: 5_000,
});
const operationId = randomUUID();
const input = { paymentId: 'tr_5B8cwPMGnU', amount: '23.50', currency: 'EUR' };
await store.save(operationId, input);
const result = await refunds.create(operationId, input, { writeKey });
```

Only these three fields are accepted. Use a `tr_` payment ID with 1–29
ASCII letters, digits, underscores or hyphens following the prefix.
Use a positive decimal string up to 64 characters and an uppercase
code from the [payment currency table](https://docs.mollie.com/docs/multicurrency).
JPY and ISK take whole units such as `"2350"`. The other listed currencies
require exactly two decimal places. No rounding or floating point
conversion occurs. Check payment method eligibility separately, especially
PayPal's rounding rules for HUF and TWD. Exclude order refunds, split
payments, routing reversals and batches.

### Dispatch and metadata

The worker sends one `POST /v2/payments/{paymentId}/refunds` with
`{"amount":{"value":"23.50","currency":"EUR"},"metadata":{"osuite_operation_id":"<operationId>"}}`.
The marker preserves case and punctuation. Use a unique, opaque SDK ID
of at most 128 characters per intent. No other business data goes in
metadata, which has an approximate 1 kB limit.

`Idempotency-Key` is the lowercase hex SHA-256 digest of UTF-8
`mollie_refund:v1:` followed by the original ID. This is a local convention.
[Keys expire after one hour](https://docs.mollie.com/reference/api-idempotency).
After an hour the same key is treated as a new request. Rotating credentials
also loses replay recognition. The journal records dispatch before the POST.
Never resend after dispatch, even after a crash, timeout, HTTP 409,
[same-amount duplicate check](https://docs.mollie.com/docs/refunds) or
other error. A pre-dispatch approval hold can resume the first attempt
with the original ID and input. The template never cancels a refund.
`createReply` contains only a status code or null and a local diagnostic.

### Read-back and status

Read `GET /v2/payments/{paymentId}/refunds?limit=250` on
`https://api.mollie.com`. For local tests only, `apiBase` also accepts
literal loopback origins on 127.0.0.1 or [::1]. The binding includes the
origin. Redirects are never followed. Validate every `_links.next.href`
against the exact origin and path, including payment ID. Rebuild only
`from` and `limit`, check the inclusive cursor and page count, and continue
until explicit `next: null`. Inspect all pages even after a match.

Require exactly one object with the original string in
`metadata.osuite_operation_id`. Check paymentId and currency verbatim.
Compare amount.value as BigInt minor units. The signed amount uses the
original spelling after that comparison. Other markers and unmarked
refunds never establish this operation's outcome.

| Observation | SDK result and action |
| --- | --- |
| `refunded` | Confirm `committed` with the refund ID. Funds may still be on their way. |
| `queued` | Insufficient balance. Keep pending. |
| `pending` | Awaiting processing. Keep pending. |
| `processing` | Bank processing. Keep pending. |
| `failed` | Processing failed. After the visibility window sign `absent` with status `failed`. |
| `canceled` | Processing stopped. Apply the same negative rule and retain `canceled`. |
| Multiple matching IDs or a different payment, currency or amount | Immediate conflict for finance review. |
| No match, unknown status, incomplete scan or HTTP 429 | Remain unknown. Back off and repeat reads only. |
| Known status changed after closure | Report conflict with `previousStatus` and `refundStatus`. Keep historical evidence. |

Negative evidence requires a fresh observation after the visibility
window measured from the later of dispatch and report end. Its closure
reference is null and the read-back retains the refund ID. The review
deadline runs from dispatch (30 seconds by default). Forward manual
results to `verification.mustAct`. For a complete scan, include
`unmarkedSameAmountCount` from the result, the number of other refunds
of the same amount and currency. An unavailable count is unknown.
Do not forward other refund data. The queue lists assignments only.
Recover with the same journal, namespace, inputs, configuration and
reader keys, with `initializeJournal: false`.

```js
const checks = await refunds.verifyUnresolved(item => store.load(item.operationId));
for (const check of checks) {
  if (check.verification?.manual) {
    await notifyFinance(check.verification, check.unmarkedSameAmountCount);
  }
}
// Schedule this separately for closed operations.
const latest = await refunds.reconcile(operationId, await store.load(operationId));
refunds.close(); // at shutdown
```

### Evidence and limits

- Periodically recheck closed refunds with `reconcile`. The open queue
  omits them. Mollie does not document immutability after `refunded`.
  Forward later discrepancies from the durable worker queue to finance.
- The class is `keyed_readback`, schema `osuite.keyed_readback_receipt.v1`.
  The reader signs system `mollie`, object `refund`, ID, status, createdAt,
  the three inputs, operation_id and a local `reader-` UUID as request_id
  per scan. A unique GET trace header is undocumented. Verify with the
  full reader pin. Trust depends on the worker and its keys.
- There is no documented direct lookup by operation ID, metadata filter,
  marker uniqueness, snapshot isolation or visibility bound. A copied
  marker and identical inputs cannot prove authorship. A complete miss
  cannot establish absence. No observation proves bank arrival.
- Local limits are 40 pages, 8 MiB across the scan and at most five
  seconds per scan or creation attempt. A repeated refund ID, malformed
  page, invalid cursor, failed page or exceeded limit discards the scan.
  Account for [dynamic rate limits](https://docs.mollie.com/reference/rate-limiting).
  Check credential scopes, pagination, metadata round trips, currency
  rules and review timing in a controlled integration before rollout.
