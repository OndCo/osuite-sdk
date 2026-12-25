## Stripe refund read-back

A **Keyed read-back** records what a workspace reader observed through
Stripe's API with a read-only key for that account at a particular time.
The reader signs the refund state and the action it belongs to. Studio
verifies that signature and records a tamper-evident closure.

Stripe does not sign this receipt. Trust depends on the workspace's read
credential, the process that runs the reader and its signing key. A
resource-signed receipt instead comes from the service that controls the
resource, signed with that service's own key. Neither observation establishes
when funds reach the customer's bank.

### Prepare the worker

- Use Node 24 and the [governed tools setup](GOVERNED_TOOLS.md).
  Preserve the journal, namespace, original arguments, and a unique opaque
  operation ID (up to 128 SDK identifier characters) across restarts. Use a
  dedicated namespace for one account and mode. Keep the journal private.
- Assign a workspace reviewer with approval review permission. Add
  `{"resource_id":"stripe-shop-us","public_key":"<base64 DER SPKI>","evidence_class":"keyed_readback"}`
  to the workspace array `NATIVE_RESOURCE_OWNERS`. Keep the reader's
  Ed25519 private KeyObject in the trusted worker. Use a distinct signing
  key per role. Existing entries default to `resource_signed`. Studio
  rejects a mismatched receipt schema before dispatch.
- The only Stripe credential the reader needs is a **restricted key** with
  [`charge_read`](https://docs.stripe.com/keys/permissions-reference).
  Stripe groups `GET /v1/refunds` and charge reads under that permission.
  Leave writes disabled. Supply `readKey` or set `STRIPE_REFUND_READ_KEY`.
  The existing writer supplies its separate write key only to `create`.
  Both credentials must address the same account and mode.
- Keep credentials out of tool arguments, metadata, traces and logs.
  Use the default `https://api.stripe.com` origin. Trusted configuration can
  set `apiBase` to a test origin. HTTP is allowed only on loopback. The SDK
  rejects redirects and ignores URLs in list responses. Changing the origin
  changes the binding digest.

```js
import { createStripeRefundTools } from 'osuite/governed-tools';

const refunds = createStripeRefundTools({
  ...executorSettings, // config, namespace, journalPath, initializeJournal only on first setup
  resourceId: 'stripe-shop-us',
  reviewerId: 'finance-reviewer',
  readerPrivateKey, // Ed25519 KeyObject held by the workspace reader
  readKey: process.env.STRIPE_REFUND_READ_KEY,
  visibilityMs: 30_000,
  timeoutMs: 5_000,
});

const args = { payment_intent: paymentIntentId, amount: 1250, currency: 'usd' };
await store.save(operationId, args);
const result = await refunds.create(operationId, args, { writeKey: writerCredential });
```

Show `result.createReply` only to the operator. It describes the writer's
reply for this call. `kind` is `accepted` for a refund response, `refused`
for HTTP 4xx, or `no_reply` when no definitive reply is available (including
a lost reply, HTTP 5xx or a call that did not resend). `httpStatus`,
`type`, `code` and `requestId` are nullable. The SDK drops messages and
response bodies. It never persists this diagnostic or uses it to decide
whether the refund posted. Even a refusal leaves the operation open until
independent read-back resolves it.

Run this separately on the application's schedule, including after a restart.
Reopen with the original settings and `initializeJournal: false`. Keep the
write key out of this process. Use `refunds.close()` at shutdown.

```js
const findings = await refunds.verifyUnresolved(({ operationId }) => store.load(operationId));
// For one operation, use the same read-only path.
const finding = await refunds.reconcile(operationId, await store.load(operationId));
```

### What the reader checks

[Create](https://docs.stripe.com/api/refunds/create) uses `POST /v1/refunds`
with the payment intent (or charge) and positive integer amount in minor
units. Supply the expected three-letter lowercase currency for comparison.
The operation ID goes in both `Idempotency-Key` and
`metadata[osuite_operation_id]`. The other two metadata keys are
`osuite_action_id` and `osuite_input_digest`. [Stripe metadata](https://docs.stripe.com/metadata)
allows 50 pairs, keys up to 40 characters without square brackets, and values
up to 500 characters. Brackets in the form encoding delimit fields.

The reader [lists refunds](https://docs.stripe.com/api/refunds/list) by
`payment_intent`, falling back to `charge` only when the former is absent.
It asks for 100 per page and uses the last ID as `starting_after` while
[`has_more`](https://docs.stripe.com/api/pagination) is true. Each request
expands `data.charge`, because the mode (`livemode`) is a field of the charge
and not of the refund. The same read permission covers both. It filters by
exact operation ID locally and checks the payment, action ID, input digest,
amount, currency and [refund status](https://docs.stripe.com/api/refunds/object).
Every page needs a valid `Request-Id` response header. A missing header
leaves the scan incomplete. Both terminal results use
`osuite.keyed_readback_receipt.v1`. The signature binds the v2 closure
fields, `evidence_class` and `readback` including the payment filter,
refund ID, status, amount, currency, mode, metadata operation ID and the
request ID of the page containing that refund.

| Observation | SDK outcome and queue state | Meaning and next action |
| --- | --- | --- |
| One exact match, `succeeded`, verified closure | `committed` | The reader observed a successful Stripe refund. The signed reference is the refund ID. |
| `pending` or `requires_action` | `unknown` / `pending` | Inspect `refundStatus`, address any required action, and read again. |
| One exact `failed` or `canceled` | `unknown` / `waiting_visibility` before the deadline, then `absent` after a fresh verified read | `refundStatus` reports the failure immediately during the wait. The signed negative means no posting for this operation. A refund object exists. The closure reference is null. The refund ID remains in `readback.id`. |
| Amount, currency, payment or binding mismatch, or multiple matching IDs | `unknown` / `conflict` | Assigned to the reviewer immediately. No automatic selection. |
| No matching operation | `unknown` / `waiting_visibility`, then `unconfirmed` | Keep open. An empty scan can never establish absence. |
| Read failure, broken pagination or unknown status | `unknown` / `unconfirmed` | Retry reads only. A read deadline produces `verify_timeout`. |

Read `outcome` for the verified result. The original dispatch stays
`uncertain` (Studio reports the native observation as failed) or
`dispatching` after a crash. A stored closure takes precedence. Missing
authority or an unverified closure leaves the result unknown. The journal
prevents another dispatch, even after an `absent` closure.

The default visibility window is 30 seconds. The SDK assigns open work to
`reviewerId` at the deadline. A stalled dispatch appears after the window.
For negative evidence the window runs from the later of dispatch and the
reported end. Studio uses its own action timestamps. A conflict requires
review and another matching read.
A reviewer cannot turn an empty list into a signed negative.

### Export and verify

Use `evidence_classes=1` on `/api/proof/export` for explicit classes on
both types of receipt. Use the same option for the native package and
its checkpoint. The class appears in the verifier's redacted outcome and
the signed native predicate. Older resource-only exports retain their
original bytes by default. Mixed native exports label both classes automatically.
Reader evidence always carries its class.

Pin each reader in `roots.owners` with the same three fields as above.
Pass the full pin to `verifyNativeOwnerClosure` for a single proof.
A bare public key denotes a resource signer. `verifyNativeProofPackage`
and `verifyNativeProofCohort` report counts in `evidenceClasses` for
verified findings. Check the verification result before using any count.

### Limits

- The original writer must use the template. Historical refunds without the
  tags and unrelated refunds from other systems cannot be attributed by
  amount alone. Copied or edited metadata can undermine attribution.
- The result covers the visible pages for one payment and credential scope.
  Changes during pagination, records outside that scope and later changes
  can escape the observation. There is no continuous monitoring after
  closure. A [successful refund](https://docs.stripe.com/refunds) does not
  prove arrival in the customer's bank account.
- Each full scan has one timeout budget (default and maximum 5 seconds).
  Creation has a separate budget of the same duration. The response limit
  is 8 MiB per request. An incomplete read cannot close the operation.
- [Stripe API v1 idempotency keys](https://docs.stripe.com/api/idempotent_requests)
  can be removed once at least 24 hours old. Reuse after removal is a new
  request. If enough refundable value remains, replaying a partial refund
  **can create a second refund**. The connector never resends the POST.
  Preserve the dispatch fence and investigate before authorizing any new
  business operation.
