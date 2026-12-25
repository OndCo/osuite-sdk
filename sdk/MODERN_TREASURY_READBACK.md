## Modern Treasury payment order read-back

Use `createModernTreasuryPaymentTools` for a single payment order on connected tool paths.
The workspace reader observes the order through a read-only API key and signs a
tamper-evident record of that observation. A successful create response alone
cannot confirm posting. The evidence depends on the credentials, the worker
and its Ed25519 key. Modern Treasury does not sign the receipt.

### Prepare the worker

- Use Node 24 and the [governed tools setup](GOVERNED_TOOLS.md). Keep a private,
  durable journal and a separate namespace and resource ID for each organization
  and mode. Persist the operation ID and exact input before dispatch.
- Provision two [restricted API keys](https://docs.moderntreasury.com/platform/docs/api-key-permissions)
  for the same organization and environment. Give the writer Payment Orders
  **Create** access for the originating account. Give the reader Payment Orders
  **View** access covering individual and list reads, with writes and approval
  disabled. Check account scope and any additional dependencies in your
  [permission settings](https://docs.moderntreasury.com/platform/docs/standard-permission-set-reference).
  These describe the required operations. The SDK cannot inspect the grants.
- Supply the Modern Treasury `organizationId` separately from the Studio org.
  [HTTP Basic authentication](https://docs.moderntreasury.com/platform/reference/authentication)
  uses that ID as username and the respective API key as password. The default
  origin is `https://app.moderntreasury.com`. A trusted `apiBase` override takes
  an origin without a path. Only loopback permits HTTP. The client never
  follows redirects. The organization and origin are part of the binding.
- Register a dedicated reader key in Studio's `NATIVE_RESOURCE_OWNERS` array,
  e.g. `{"resource_id":"mt-payables","public_key":"<base64 DER SPKI>","evidence_class":"keyed_readback"}`.
  Keep the Ed25519 private KeyObject inside the worker. Assign an eligible
  workspace reviewer. Keep keys out of arguments, metadata and logs.

```js
import { createModernTreasuryPaymentTools } from 'osuite/governed-tools';

const payments = createModernTreasuryPaymentTools({
  ...executorSettings, // config, namespace, journalPath, initializeJournal only at setup
  organizationId, readKey, readerPrivateKey,
  resourceId: 'mt-payables', reviewerId: 'finance',
  visibilityMs: 30_000, timeoutMs: 5_000,
});
const input = {
  type: 'ach', amount: 1250, currency: 'USD', direction: 'credit',
  originating_account_id: internalAccountId,
  receiving_account_id: recipientAccountId,
};
await store.save(operationId, input);
const finding = await payments.create(operationId, input, { writeKey });
```

Use only these six arguments. The template accepts a positive safe integer in
minor units, three uppercase currency letters and existing account IDs.
It accepts `ach`, `wire`, `rtp`, `book` and `check` credits and limits debit
inputs to `ach` and `book`. Check rail and account eligibility separately.
A credit sends money out and a debit pulls money in. Additional rail-specific
fields, inline account creation and bulk orders are outside this template.
See the [order fields](https://docs.moderntreasury.com/platform/reference/payment-order-object).

### Write once and read again

Choose a unique opaque operation ID across all writers and routes. The SDK
accepts 1–128 ASCII letters, digits, underscores, periods and hyphens, starting
with a letter, digit or underscore, without consecutive periods.
[External IDs](https://docs.moderntreasury.com/platform/reference/external-ids)
are immutable after assignment. The provider permits up to 180 characters,
including letters, numbers, spaces, newlines and `_ - . , : # & / = + " ' { }`.
The narrower SDK alphabet works in the journal, URL and header.

The synchronous [create request](https://docs.moderntreasury.com/platform/reference/create-payment-order)
posts JSON to `/api/payment_orders` with the operation ID as `external_id`,
`Idempotency-Key` and `metadata.osuite_operation_id`. The other metadata keys
are `osuite_action_id` and `osuite_input_digest`. The dispatch fence precedes
the POST. The writer reports only `createReply.httpStatus`, null if unavailable.
Read `outcome` for the verified result. Treat a refusal, timeout or lost reply
as insufficient evidence. Never resend a dispatched create.

Reopen with the same settings, original arguments and `initializeJournal: false`
after a restart. No write credential is needed. Schedule reads in your worker.

```js
const open = await payments.verifyUnresolved(({ operationId }) => store.load(operationId));
const latest = await payments.reconcile(operationId, await store.load(operationId));
const queue = await payments.listUnresolved();
// Route manual findings to verification.mustAct or the queue item's mustAct.
payments.close(); // at worker shutdown
```

The reader first [gets one order](https://docs.moderntreasury.com/platform/reference/get-payment-order)
at `/api/payment_orders/{external_id}`. It also [lists orders](https://docs.moderntreasury.com/platform/reference/list-payment-orders)
by `metadata[osuite_operation_id]` to catch copied tags even after a hit.
A 404 allows a list lookup. Other direct read errors leave the outcome open.
The client requests `per_page=100` and passes each `X-After-Cursor` back as
`after_cursor`, including after empty pages, until the [header is absent](https://docs.moderntreasury.com/platform/reference/pagination).
It expects a JSON array. A direct match needs corroboration in the list.
The same record on both paths counts once. The reader compares both operation
tags, action, input digest, six inputs and status locally.

Every read needs [X-Request-Id](https://docs.moderntreasury.com/platform/reference/development#api-response-headers).
A missing header, broken scan, unknown status or timeout keeps the operation
open. A unique match uses the direct request ID or, after a direct miss,
the matching page's ID. Both signed outcomes use `keyed_readback` and
`osuite.keyed_readback_receipt.v1`. The signed `readback` contains
`system: modern_treasury`, `object: payment_order`, the order ID, status,
six payment fields, `operation_id`, `request_id` and `live_mode`. Supply the
full reader pin to `verifyNativeOwnerClosure` when checking an export.

### Status and review

The [payment order status table](https://docs.moderntreasury.com/platform/reference/payment-orders-overview#payment-order-statuses)
and the [PSP status table](https://docs.moderntreasury.com/platform/reference/payment-order-object#payment-order-statuses)
describe the order lifecycle. Use the order status independently of webhook
event names and reconciliation status.

| Status | Meaning | SDK result |
| --- | --- | --- |
| `needs_approval` | Internal reviews outstanding | `unknown`, pending |
| `pending` | In the API status list, without a description | `unknown`, pending |
| `approved` | Internal approvals passed | `unknown`, pending |
| `processing` | Preparation for execution | `unknown`, pending |
| `sent` | Sent for processing, posting still unconfirmed | `unknown`, pending |
| `held` | A hold is recorded | `unknown`, pending |
| `completed` | Executed and posted on the originating ledger | `committed`, order ID as reference |
| `failed` | Execution failed | Wait, then `absent` |
| `denied` | Approval refused | Wait, then `absent` |
| `cancelled` | Cancelled before processing | Wait, then `absent` |
| `stopped` | Check positive pay file revoked or cancelled | `unknown`, conflict for review |
| `returned` | A return was recorded, possibly after completion | `unknown`, conflict for review |
| `reversed` | The order shows a reversal | `unknown`, conflict for review |

A [check stop](https://docs.moderntreasury.com/platform/reference/payment-actions)
can precede bank acknowledgement. Treat it conservatively. Only a fresh
negative read after the visibility window can establish `absent`. The order
ID remains in the receipt with a null closure reference. The window starts
at the later of dispatch and the reported end. Missing orders never prove
absence. The worker assigns unresolved work to `reviewerId` at the dispatch
deadline (30 seconds by default). Multiple orders or a binding mismatch
trigger immediate review. No automatic choice or redraft occurs.

### Limits

- [Idempotency keys](https://docs.moderntreasury.com/platform/reference/idempotent-requests)
  have a 180-character limit. Successful results are cached for 24 hours
  per API key across routes. Within that period the same credentials and
  key can replay a response regardless of the supplied external ID.
  After expiry, do not rely on the cache. A repeat could create a second
  order if it lacks the original external ID or uses a different one.
  For a fresh create reusing an assigned external ID, the documented
  response is HTTP 409 with `errors.message` equal to
  `external_id has been taken`. The docs do not specify an exact post-expiry
  replay example or uniqueness boundaries across organizations, object types
  and modes. An in-flight idempotency collision can also yield 409. Read back
  before drawing conclusions and preserve the journal.
- The shared external ID guide and create reference cover payment orders.
  The separate [bank integration form](https://docs.moderntreasury.com/platform/reference/create-payment-order-byob)
  omits that field. Check the deployment in [sandbox](https://docs.moderntreasury.com/payments/docs/payments-sandbox-overview)
  before use. Confirm both key scopes, identifier lookup, metadata visibility,
  array format, boolean mode and response headers. The SDK accepts request IDs
  of 1–200 letters, digits, underscores or hyphens. These parsing limits are
  local choices. Each complete scan has one timeout budget of up to five
  seconds. Creation has its own budget. Each response is limited to 8 MiB.
- A scan covers only visible records. [Metadata](https://docs.moderntreasury.com/platform/reference/metadata)
  can change, pages can race, and a redraft can reuse an order ID.
  Posting alone cannot establish reconciliation, beneficiary receipt or
  irrevocable settlement. [Returns](https://docs.moderntreasury.com/payments/docs/returns-overview)
  and [reversals](https://docs.moderntreasury.com/payments/docs/reverse-an-ach-payment)
  have their own lifecycles. The reader does not initiate or settle them.
- Explicitly schedule `reconcile` for previously closed IDs to detect later
  changes. `verifyUnresolved` scans open work only. A fresh matching read
  preserves the original Studio receipt and timestamp. A subsequent exception
  puts a conflict in the local journal for the named reviewer. Studio retains
  the historical closure and cannot reopen it through this API. Monitor the
  worker queue and escalate those conflicts through your review process.
