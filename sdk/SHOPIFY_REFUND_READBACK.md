## Shopify order refund read-back

Use `createShopifyRefundTools` for one amount against one existing payment on
an existing order. On connected tool paths, the workspace reader signs a
tamper-evident observation of the refund transactions using its own Ed25519
key. The signer, its read access and the worker are part of the trust boundary.
A successful create response alone cannot close the operation.

### Prepare the worker

- Use Node 24 and the [governed tools setup](GOVERNED_TOOLS.md). Keep a
  private durable journal and a separate namespace and resource ID per shop
  and environment. Store each operation ID and exact input before dispatch.
- Provide two different Admin API access tokens for the same shop. For
  ordinary orders use [write_orders for creation and read_orders for the
  reader](https://shopify.dev/docs/api/usage/access-scopes#orders-permissions).
  Disable writes for the reader. Orders older than the default 60-day
  window require additional `read_all_orders` access and applicable approvals.
  Verify the grants and the writer's refund permissions in your deployment.
  The SDK cannot inspect them. Supply `writeKey` only to `create`.
- Pin a dedicated workspace reader in Studio's `NATIVE_RESOURCE_OWNERS` array,
  for example `{"resource_id":"shop-refunds","public_key":"<base64 DER SPKI>","evidence_class":"keyed_readback"}`.
  Keep the Ed25519 private KeyObject in the worker. Assign an eligible
  workspace reviewer. Keep credentials out of tool inputs and traces.
- Set `shop` to a single lowercase DNS label followed by `.myshopify.com`.
  The [2026-07 GraphQL Admin endpoint](https://shopify.dev/docs/api/admin-graphql/2026-07)
  is `https://<shop>/admin/api/2026-07/graphql.json`. Both operations use
  JSON POSTs with `X-Shopify-Access-Token`. Requests never follow redirects.
  For local tests only, `apiBase` can replace the origin with a literal
  loopback origin on `127.0.0.1` or `[::1]`. The binding includes the shop and URL.

```js
import { randomUUID } from 'node:crypto';
import { createShopifyRefundTools } from 'osuite/governed-tools';

const refunds = createShopifyRefundTools({
  ...executorSettings, // config, namespace, journalPath, initializeJournal only at setup
  shop: 'example.myshopify.com', readKey, readerPrivateKey,
  resourceId: 'shop-refunds', reviewerId: 'finance',
  visibilityMs: 30_000, timeoutMs: 5_000,
});
const operationId = randomUUID();
const input = {
  orderId: 'gid://shopify/Order/123',
  parentId: 'gid://shopify/OrderTransaction/456',
  gateway: 'shopify_payments', amount: '12.50', currency: 'CAD',
};
await store.save(operationId, input);
const finding = await refunds.create(operationId, input, { writeKey });
```

Supply exactly these five fields. Use the original transaction's gateway and
[global IDs](https://shopify.dev/docs/api/usage/gids). Verify the payment is
eligible and refundable before dispatch. The template accepts the indicated
ID types with 1–20 positive decimal digits and no leading zeros. Gateway names
start with an ASCII letter or digit and allow letters, digits, spaces, dots,
hyphens and underscores up to 100 characters without surrounding whitespace.
Store credit names are excluded. The SDK sends one
[OrderTransactionInput](https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/OrderTransactionInput)
of kind `REFUND`, sets `notify: false` and supplies its own note. No custom
note, line items, restocking, shipping, duties, store credit, over-refunding
override or additional inputs are accepted.

Use a positive [Money](https://shopify.dev/docs/api/admin-graphql/2026-07/scalars/Money)
string of at most 64 characters, digits with an optional decimal fraction.
Use the customer's **presentment currency** even when the shop uses another
currency, as required by [RefundInput](https://shopify.dev/docs/api/admin-graphql/2026-07/input-objects/RefundInput).
The SDK accepts active [CurrencyCode](https://shopify.dev/docs/api/admin-graphql/2026-07/enums/CurrencyCode)
values except `XXX`. Check gateway precision and eligibility separately.

### Create once and recover by reading

Use a unique, non-sensitive operation ID. Prefer a random UUID. SDK IDs have
1–128 ASCII letters, digits, underscores, periods or hyphens. Start with a
letter, digit or underscore and avoid consecutive periods. The SDK sends the
operation ID unchanged as the `String!` variable `$key` in
`refundCreate(input: $input) @idempotent(key: $key)`. The
[mutation reference](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/refundCreate)
dates optional keys to 2026-01 and mandatory keys to 2026-07.

The entire refund note is the following ASCII marker.

```text
osuite:v1:<operationId>:<action_id>:<first 24 lowercase hex characters of input_digest>
```

The action ID includes its full `act_` prefix and 64 hex characters. The
fingerprint uses the governed tool input digest. Use opaque IDs without
customer data. The marker is a correlation hint and can be copied.
The SDK accepts only an exact full-note match, including on every detail
page. A missing or changed note counts as no match.

`createReply` contains only `httpStatus` and `kind`. The latter is `accepted`
for a clean HTTP 200 with a refund ID and an empty `userErrors` list,
`unconfirmed` for other received replies and `no_reply` when unavailable.
[GraphQL errors](https://shopify.dev/docs/api/usage/response-codes) can occur
even on HTTP 200, including `errors[].extensions.code` of `THROTTLED`.
Ignore partial data on errors. Use `outcome` for the independently verified
result. After dispatch, never resend the mutation, even after a timeout,
refusal, negative finding, crash or expired idempotency key.

Reopen the same journal with the original settings and
`initializeJournal: false`. Schedule reads with backoff in your worker.
Recovery needs only the read credential and signing key.

```js
const open = await refunds.verifyUnresolved(({ operationId }) => store.load(operationId));
const latest = await refunds.reconcile(operationId, await store.load(operationId));
const queue = await refunds.listUnresolved();
// Route manual findings to verification.mustAct or the queue item's mustAct.
refunds.close(); // at shutdown
```

### What a read establishes

1. Query [Order.refunds](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Order#field-Order.fields.refunds)
   for IDs and notes. This field is a plain array with only a truncating
   `first` argument. Omit it and scan the entire returned array. Ignore
   unrelated refunds even if their transaction amounts match.
2. For one match, query [refund by ID](https://shopify.dev/docs/api/admin-graphql/2026-07/queries/refund).
   Its [transactions](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/Refund)
   form a connection. Request 50 at a time, passing `pageInfo.endCursor` as
   `after` while `hasNextPage` is true. Check refund and transaction orders,
   original parent, gateway, [REFUND kind](https://shopify.dev/docs/api/admin-graphql/2026-07/enums/OrderTransactionKind)
   and every currency. Add [amountSet.presentmentMoney](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/OrderTransaction)
   amounts with scaled integers. Trailing fractional zeros are immaterial.
3. Require a valid [X-Request-ID](https://community.shopify.dev/t/getting-internal-server-error-from-bulk-operation-status-check/19963/4)
   on every read. The reader signs the last transaction page's ID, the
   refund GID, aggregate status, five matched inputs (original amount spelling)
   and operation ID. The receipt uses `osuite.keyed_readback_receipt.v1`,
   `keyed_readback`, `system: shopify` and `object: refund`. Use the full
   reader pin with `verifyNativeOwnerClosure` on exported evidence.

The [transaction status enum](https://shopify.dev/docs/api/admin-graphql/2026-07/enums/OrderTransactionStatus)
defines individual states. The aggregation and review rules below are SDK policy.

| Observed status or condition | SDK outcome and next step |
| --- | --- |
| All transactions `SUCCESS` | `committed` with the refund GID as reference |
| `PENDING` | Processing continues. Keep `unknown` / `pending` and read again |
| `AWAITING_RESPONSE` | Waiting for a response. Keep `unknown` / `pending` |
| Only `FAILURE` | Failed. Wait for visibility, then sign `absent` on a fresh read |
| Only `ERROR` or a mix of `ERROR` and `FAILURE` | Processing error. Same negative rule, report `ERROR` |
| `UNKNOWN` or unrecognized state | Keep open without a signature |
| Success mixed with terminal negatives | Possible partial refund. Escalate as a conflict |
| Duplicate exact marker or mismatch in kind, order, parent, gateway, total or currency | Immediate conflict for the reviewer |
| No match, no transactions, throttling, incomplete pagination, timeout or missing request ID | Keep open. Retry reads only |

A mismatch takes precedence over status. Any pending component prevents
closure. Negative evidence retains the refund ID with a null closure
reference. The visibility window for negative evidence starts at the later
of dispatch and the reported end. Missing data never establishes absence.
After the dispatch deadline (default 30 seconds), unresolved work belongs
to `reviewerId`.

### Limits

- [Idempotency](https://shopify.dev/docs/apps/build/apis/graphql-admin/implementing-idempotency)
  lasts 24 hours from the original request. Within that window a successful
  duplicate can return a cached result. Concurrent duplicates can produce
  `IDEMPOTENCY_CONCURRENT_REQUEST`. Different fingerprinted parameters can
  produce `IDEMPOTENCY_KEY_PARAMETER_MISMATCH`. The refund mutation exposes
  generic [UserError](https://shopify.dev/docs/api/admin-graphql/2026-07/objects/UserError)
  fields, so the client requests only field and message and discards both.
  After expiry a replay is a separate operation and could issue another
  partial refund. Preserve the dispatch journal across deployments.
- The references do not specify a refund-specific key length, note limit,
  all merchant and customer visibility rules or staff edit permissions.
  Treat the note as potentially visible and mutable. A copied marker can
  undermine attribution. Disabling notifications does not establish privacy.
- A read covers visible rows at query time. Pages can race. The reference
  gives no specific default cap for the untruncated refund array. The
  [general pagination rules](https://shopify.dev/docs/api/usage/pagination-graphql)
  describe 250 resources per connection page and a 25,000-object ceiling.
  The SDK conservatively leaves either collection open at 25,000 rows.
  Each response is limited to 8 MiB. A scan shares one timeout budget of up
  to five seconds. Creation has a separate budget. Request IDs accept 1–200
  ASCII letters, digits, underscores or hyphens. A reported API version
  different from the pinned version invalidates the response.
- The [asynchronous refund example](https://shopify.dev/docs/api/commerce-components/pay/graphql-post-payment)
  shows pending resolving to success or failure. Neither it nor the status
  enum documents a later transition from success. The SDK reuses verified
  closures without ongoing monitoring. A successful observation cannot prove
  customer bank arrival, irrevocable settlement or future status.
- Before deployment, use a [dev store and test gateway](https://shopify.dev/docs/apps/build/stores/development-stores)
  to validate grants, note round trips, header format, gateway identity,
  amounts, transaction visibility and paging. Keep real credentials out of tests.
