# Native Tool Compatibility And Recovery

This opt-in API is introduced in 2.11.0; it is not part of 2.10.2. Confirm the
chosen version with `npm view osuite@2.12.0 version` before installing. A source
checkout alone does not establish npm availability or server compatibility;
consult the verified release record before enabling it for a workspace.

`osuite/governed-tools` is ESM and requires **Node 24 on POSIX**. It uses built-in
SQLite; it adds no production dependency. Existing `osuite` imports, CommonJS,
CLI, advisory MCP tools and Hook support are unchanged. Nothing is installed or
activated in a host by importing it.

For refunds see the [Stripe guide](https://github.com/OndCo/osuite-sdk/blob/main/sdk/STRIPE_REFUND_READBACK.md) in the SDK
source or the [included guide](#stripe-refund-read-back) below.

## What Changes In An Application

Keep your native tool name, JSON arguments, callback and successful result.
Configure a trusted mapping and a private journal once; give each business
operation a stable ID. The wrapper calls the original callback only after
current Studio admission. It does not ask the model to use a different tool.

Provision a new journal deliberately: construct once with
`initializeJournal: true`, then close it without running a tool. Normal
application starts use `false` (the default). A missing or uninitialized journal
then fails rather than quietly recreating operation history. Never leave the
initialization flag enabled as a restart/recovery shortcut.

```js
import { createGovernedTools } from 'osuite/governed-tools';

const tools = createGovernedTools({
  config: {
    baseUrl: process.env.OSUITE_BASE_URL,
    orgId: process.env.OSUITE_ORG_ID,
    agentId: process.env.OSUITE_AGENT_ID,
    runtimeId: 'sdk',
    provider: 'sdk',
    apiKey: process.env.OSUITE_API_KEY,
    privateKeyBase64: process.env.OSUITE_PRIVATE_KEY_BASE64,
    mode: 'enforce',
    signatureMode: 'required',
    guardFailureMode: 'block',
  },
  namespace: 'billing-service',
  journalPath: '/absolute/private-directory/billing.sqlite',
  initializeJournal: false,
  bindings: {
    'ledger.append': {
      revision: 'ledger-mapping-1',
      describe: args => ({
        action_type: 'api',
        declared_goal: 'Append the specified billing ledger record',
        systems_touched: ['billing-ledger'],
        reversible: false,
        input_summary: { target: args.target, amount: args.amount },
      }),
    },
  },
});

try {
  const result = await tools.run(
    job.operationId,
    { name: 'ledger.append', arguments: job.arguments },
    ({ arguments: args }, { action_id }) => ledger.append({ ...args, decision_id: action_id }),
    { waitMs: 30000, signal: abortController.signal, requireActionReadback: true },
  );
  // The actual ledger result, not an OSuite-generated substitute.
  consumeNativeResult(result);
} catch (error) {
  if (error.code === 'AWAITING_APPROVAL') {
    showExistingReview(error.status.actionId, error.status.reviewUrl);
    // Resume this same operation later; do not create a replacement ID.
  } else {
    showExplicitFailure(error.code, error.recovery);
  }
} finally {
  tools.close();
}
```

### Assign an operation ID before the first call

Tool names and operation IDs are 1–128 ASCII characters. Start with a letter,
digit or underscore. Later characters may also include dots and hyphens.
Consecutive dots (`..`) and colons are invalid. An identifier such as
`invoice:42` is valid in [business evidence](BUSINESS_EVIDENCE.md#producer-wire-format-v1)
and can serve as the *intent* below. Passing it directly as the operation ID
fails with `INVALID_OPERATION_ID`.

```js
import { buildOperationId, validateInvocation } from 'osuite/governed-tools';

const key = { intent: 'invoice:42', version: '1', sequence: 1 };
const operationId = buildOperationId(key);
const params = { name: 'ledger.append', arguments: { target: 'account-7', amount: 12 } };
const check = validateInvocation({ operationId, params });
if (!check.ok) {
  const { code, path, message } = check;
  throw Object.assign(new Error(message), { code, path });
}
await jobs.insertOnce({ ...key, operationId, params });
```

Use a persistent business reference for `intent`, a version string and a
non-negative safe integer sequence. The SDK hashes the tuple with SHA-256.
Persist the tuple, ID and exact arguments together before dispatch. Reuse
them after a restart or review. A second invoice for the same amount has
its own intent. Increment the sequence only for a distinct operation.

`validateOperationId(id)` and `validateInvocation({ operationId, params })`
work offline and return `{ ok: true }` or `{ ok: false, code, path, message }`.
They check the ID and native input before binding lookup, `describe`, or any
network request. To check only the native call, use `validateInvocation(params)`.
Keep all three error fields when forwarding a failure.
An explicit `reason: undefined` fails with `INVALID_INPUT` at
`params.arguments.reason`. Omit an optional field or use `null` where the
tool accepts it. Inputs must be lossless JSON within 32 KiB, depth 16 and
8,192 nodes. Accessors, proxies and prototype-sensitive keys (`__proto__`,
`prototype`, `constructor`) are rejected.

```sh
id=$(osuite ids build --intent invoice:42 --version 1 --sequence 1)
osuite ids check "$id" --json
```

For a resource that requires `decision_id`, set `requireActionReadback: true`
on `run()`. After fresh admission the wrapper reads the Studio record and
checks the ID, signature binding, and active state before calling the resource.
Use the second callback argument's `action_id` as `decision_id`. If Studio
cannot register or return the matching record, the callback stays blocked.
Never invent an ID or reuse `job.operationId` as a Studio ID.

The description is an application-maintained semantic mapping, **not authority**.
Validate it against the real tool implementation. Include the consequential
target, operation, destination, amount/data boundary and relevant constraints;
the sample is not a universal banking policy. A signature proves who supplied
the mapping, not that the mapping is semantically complete. Studio still owns
the allow/hold/deny decision. Do not put secrets in `input_summary`: that bounded
description is sent to Studio even though full native arguments stay local.

When your application knows who asked for the action, return their Studio user ID
(`usr_…`) as `requested_by` from `describe`. Use 1–128 characters after trimming,
starting with a letter, digit or underscore. Dots and hyphens are also allowed
after the first character, except for consecutive dots. Studio treats this as
an application declaration for review eligibility. It does not prove sign-in
or grant permissions. A signed-in Studio user's identity takes precedence.
Changing or adding the ID changes the approval binding. Omit it when resuming
an earlier request that had no requester.

If an argument is just a file path or URL, include a digest of the content (such as SHA-256) in the `input_summary` returned by `describe` so a change invalidates the old approval. Execute with the exact bytes you checked.

### Explicit redemption

Pass `reviewActionId` in the fourth argument of `run` to name a held Studio
action from the same journal and operation. Changed input or binding triggers
a signed Guard check only. A live grant for different terms returns
`BINDING_MISMATCH`. Unconfirmed conflicts remain `CONFLICT`. Neither authorizes
a callback. The check sends the new mapped description to Studio. Omit this
option for the original local conflict behavior.

### Follow one pending action through review

This example uses the saved job above, a configured `tools` instance and an
`osuite` client for the same workspace. `jobs`, `ledger` and `reviews` are
application services. The review service reads a verified ticket from an
external approval ledger. Keep the operation ID, Studio action ID and external
ticket ID in separate fields.

```js
import { explainOperation } from 'osuite/governed-tools';

async function runJob(job) {
  try {
    return await tools.run(job.operationId, job.params,
      ({ arguments: args }, { action_id }) => ledger.append({ ...args, decision_id: action_id }),
      { waitMs: 0, requireActionReadback: true });
  } catch (error) {
    if (error.code !== 'AWAITING_APPROVAL') throw error;
    const { actionId, reviewUrl } = error.status;
    await jobs.saveReview(job.operationId, { actionId, reviewUrl });
    return { state: 'pending', reviewUrl };
  }
}

async function afterReview(job) {
  const { operationId, actionId } = job;
  const status = await tools.status(operationId);
  if (!status || status.actionId !== actionId || status.state !== 'held'
      || !status.remote.available || status.remote.bindingMismatch) {
    return { state: 'reconcile' };
  }
  const ticket = await reviews.readVerified({ operationId, actionId });
  const result = await explainOperation({ client, actionId, operationId, status });
  if (!ticket || !ticket.id || ticket.operationId !== operationId || ticket.actionId !== actionId) {
    return { state: 'reconcile', result };
  }
  await jobs.saveTicket(operationId, ticket.id);
  if (result.execution.released || result.uncertainty.some(code => code !== 'APPROVAL_OPEN')) {
    return { state: 'reconcile', result };
  }
  if (result.approval.state === 'pending') return { state: 'pending', result };
  if (result.business.decision === 'deny' && ticket.decision === 'deny') {
    return { state: 'denied', result };
  }
  if (result.approval.state !== 'approved' || result.business.decision !== 'allow'
      || ticket.decision !== 'allow') return { state: 'stop', result };
  return runJob(job); // same operation, unchanged input, fresh admission
}
```

First call `runJob(job)`. On a hold, show the existing review URL and stop.
After review, load the original job with its saved action ID and call
`afterReview(job)`. Read-only checks never vote, redeem approval or run the
callback. A missing ticket, changed ID or completed record-keeping tool cannot
prove the payment's outcome. Stop on expiry, cancellation or disagreement.
Respect any new refusal from the fresh admission check.

`client.getApprovalStatus(actionId)` reads the Studio explanation.
`explainOperation({ client, actionId, operationId })` checks the operation
binding and combines available evidence. On an older server a route 404
triggers a read of the same action. Only a successful matching read produces
`source: "local"`. A missing action still fails. With an existing action
response, `await explainOperation({ operationId, action: response })` works
offline. Inspect `basis`, `uncertainty`, and the approval counts before
interpreting the summary.

| Observed evidence | Interpretation |
| --- | --- |
| `failed`, matching denied review, known outcome and no release | The business decision can be `deny`. Stop. |
| `failed` with an execution error alone | Execution failed. There is no evidence of reviewer denial. |
| `failed` with `outcome_unknown`, or a mismatched ID | Preserve the journal and reconcile the resource. Never resend. |
| Review open or quorum incomplete | Wait for the same review. |
| Approved and `released: false` | Approval alone gives no evidence of dispatch. |

### Bind an amount

For a USD tool that takes integer cents, configure the binding with
`amount: { currency: 'USD', unit: 'minor', path: ['amount_cents'] }`. `path`
selects a field in the original JSON arguments and can include nested keys.
For another currency, name it instead of `USD`, for example `BRL` or `EUR`. The
value is then the smallest unit of that currency. For `JPY` and `KRW` that is the
whole amount. An amount rule compares only amounts in its own currency. A Studio
that does not know the currency refuses the call.
The wrapper signs the integer value, field path, mapping revision and native
input digest in both governance requests. Studio uses this evidence for
`amount_usd` threshold policies. `input_summary` can display the amount. If it
also specifies `amount_cents`, `amount_usd` or `currency`, the values must agree
with the mapping. Tool variants without a positive amount can run only when
their policies permit an action without amount evidence. Whole-CAD refunds
continue to use the exact `refund.create` mapping.

Missing, conflicting, unsupported, and unsigned amount evidence has a dedicated
`NATIVE_AMOUNT_*` code and a configuration hint. Studio shows these refusals in
**Policies → Rules → Amount rule errors**. The wrapper refuses a call with an
invalid binding before it can start the native tool. A JavaScript binding that
cannot be safely copied as JSON produces its configuration error locally.

### Check the scope of an amount rule

Save these bindings as `registry.mjs`. Both tools touch the billing system.
Only the effect moves money. The record tool displays a requested amount for
review and has no native amount of its own.

```js
export default {
  'billing.pay': {
    revision: 'v1',
    amount: { currency: 'USD', unit: 'minor', path: ['amount_cents'] },
    describe: () => ({ action_type: 'api', declared_goal: 'Pay invoice', systems_touched: ['billing'] }),
  },
  'billing.record': {
    revision: 'v1',
    describe: args => ({ action_type: 'api', declared_goal: 'Record review', systems_touched: ['billing'],
      input_summary: { amount_cents: args.amount_cents ?? args.amount_minor ?? null } }),
  },
};
```

```js
import registry from './registry.mjs';
import { previewAmountMapping } from 'osuite/governed-tools';

const preview = previewAmountMapping(registry, {
  name: 'billing.pay', arguments: { amount_cents: 1250, currency: 'USD' },
});
console.table(preview.tools);
console.log(preview.unmapped_tools); // ['billing.record']
```

The local view runs the trusted `describe` mappings on sample arguments.
Keep them pure. `signed_evidence_available` indicates that a binding can
produce native evidence for this sample. The preview creates no signature
and evaluates no server policy. Check `issue` for conflicting representations
or missing business keys. Use real arguments for tools with additional
required fields. The CLI can supply a hypothetical amount at the mapped path.

```sh
osuite policies preview-amount --local ./registry.mjs --tool billing.pay --system billing --amount 1250 --currency USD --signed
osuite policies preview-amount --tool billing.pay --system billing --kind effect --amount 1250 --currency USD --signed --json
osuite policies preview-amount --tool billing.record --system billing --kind record --amount 1250 --currency USD --json
```

Without `--local`, Studio previews the matching rules for the connected
workspace. `--signed` models signed evidence. An applicable native amount
rule can reject a display-only amount even with `on_missing: "allow"`.
Scope the monetary rule to the real financial effect and give the record
tool its own accurate policy scope. Never invent an amount to pass a check.

### Check what was ordered

An approval shows that a person agreed to a call. It does not show that the call
buys what the customer asked for, or that the merchant recorded the right item. A
payment can be correct to the cent and still be for the wrong product. Add
`order` to a binding and the wrapper compares the order before the call is sent
and again after the tool returns.

```js
const bindings = {
  'shop.checkout': {
    revision: 'v1',
    amount: { currency: 'BRL', unit: 'minor', path: ['amount_minor'] },
    describe: args => ({ action_type: 'payment', declared_goal: 'Buy what the customer chose',
      systems_touched: ['shop'], input_summary: { items: args.items.map(line => `${line.quantity} x ${line.sku}`) } }),
    order: {
      // What the customer asked for, from your own record of their choice.
      expected: ({ operationId }) => requests.orderFor(operationId),
      // What this call would order.
      sent: ({ params }) => toOrder(params.arguments),
      // What the merchant recorded. Read it from the merchant if the tool's answer has no lines.
      confirmed: async (result, { operationId }) => toOrder(await merchant.readOrder(result.order_id)),
    },
  },
};
```

Each function returns `{ payee, currency, total_minor, lines: [{ item, quantity }] }`
or a Promise for it. `payee` is the merchant or account that receives the money and
`item` is the product ID. For a supplier payment, use the account as `payee` and the
invoice with its version as `item`. The order of the lines does not matter. All three
functions are required. Each has 10 seconds to answer. A missing part, an error or a
late answer counts as unknown and never as a match. The wrapper compares these fields
and no others. If the size, the colour or the delivery date matters, make it part of
`item`, as in `SKU-1042/M/2027-01-15`.

| When | Finding | What happens |
| --- | --- | --- |
| Before sending | The call would order something else | `ORDER_DIFFERENT`. No review is opened and nothing is sent. |
| Before sending | Something is missing on either side | `ORDER_UNCONFIRMED`. No review is opened and nothing is sent. |
| While a person reviews | The customer changes the order | `CONFLICT`. The approval holds only for the order that was reviewed. |
| After the approval | Your record can't be read again | `ORDER_UNCONFIRMED` with the phase `request`. Nothing is sent. Run the same operation again when the record is back. |
| After the tool returns | The merchant recorded something else | `ORDER_DIFFERENT` with `details.phase` set to `result`. The operation stays `uncertain` and is never sent again. |
| After the tool returns | The answer does not say what was ordered | `ORDER_UNCONFIRMED` with the phase `result`. The operation stays `uncertain`. |

`error.details.fields` names what differs or is missing. `tools.status(operationId)`
reports `order: { state, fields }` apart from `state`, and Studio shows the finding
in the replay of the action. A digest of the expected order is signed with the call.
The order itself is not sent to Studio. Put what a reviewer has to see into
`input_summary`, as in the example.

Studio keeps a call that was stopped before sending as a blocked action. It says
which fields differ or are missing, runs no rule and uses up no limit. The same
mistake twice is one record, and the operation can still run once the order is
right. The SDK waits up to 5 seconds for Studio, or until your `signal` stops the
call. If Studio can't be reached, the call stays stopped but there is no record of
it. A binding with `principalDelegation` leaves no record either. If the order
changes while a person reviews the call, the action that was under review is the
record.

The check is as good as its sources. Never take `expected` from the agent, because
an agent that chose the wrong product would confirm its own choice. `confirmed`
repeats what the merchant's system says and is no independent proof of delivery.
`order` cannot be combined with `recovery` or with a connected `ownerReceipt`.
Finish the operations that wait for an approval before you add `order` to a binding.
The approval covers the call without it, so afterwards they end with `CONFLICT`.

### Limit The Cumulative Amount Per Request

Add `businessKey: { path: ['request_id'] }` to each related USD tool binding.
Use the same stable identifier in the native arguments across agents and
tools for a single business request. Nested paths work when they end in the
same field name. The signed evidence contains the field path and a digest of
the value. Supply both bindings before recording the first related action.

Create an `amount_threshold` policy through `POST /api/policies` with the
following JSON encoded as the `rules` string.

```json
{
  "action_types": ["api"],
  "max_amount_usd": 500,
  "action": "require_approval",
  "on_missing": "block",
  "aggregate": { "key": "request_id", "on_denied": "block" }
}
```

Studio reserves an action once and includes completed, in-flight, uncertain
and pending amounts for the same workspace and business key. A confirmed
denial or expiry releases the amount. A reservation whose action record has
been deleted still counts conservatively. Set `on_denied` to `require_approval`
to route later actions for that key through a new review, or omit it to apply
only the cumulative cap. Set `action` to `block` for a hard cap. This policy
requires the direct PostgreSQL connection (`DASHCLAW_DB_DRIVER=postgres`) and
the current Studio schema. Calls from before the business key was configured
have no key to associate with a reservation.

### Reconcile With The Resource Owner

Configure the binding before the first run.

```js
import { OWNER_CLOSURE_RECEIPT_SCHEMA } from 'osuite/native-proof';

const ownerReceipt = {
  resourceId: 'billing-ledger',
  publicKey: ownerPublicKey,
  schemaVersion: OWNER_CLOSURE_RECEIPT_SCHEMA,
  query: ({ operationId, signal, ...scope }) => owner.lookup(scope, { signal }),
};

const result = await tools.reconcile(operationId, unchangedParams);
```

Add `ownerReceipt` to the tool binding when creating `tools`. Use base64 Ed25519
SPKI DER for `publicKey`. A workspace admin pins the same key in the workspace
setting `NATIVE_RESOURCE_OWNERS`. Set its value to a JSON array of
`{ resource_id, public_key }` entries. Keep the private key on the owner side.
Use a read credential scoped to the owner ledger. Give offline verifiers the
public key through a trusted channel.

With this binding, the `run` callback receives `(params, scope)`. Forward the
frozen scope to the resource and store it with the effect. The scope is
`org_id`, `action_id`, `input_digest`, `resource_id` and `key_id`. The key ID
is the SHA-256 digest of the public key's SPKI DER bytes.

Reopen the same journal after a dropped reply or restart. Call `reconcile`
with the original operation ID and arguments. The SDK checks for a recorded
owner receipt first. Otherwise it calls `query` once. The query also receives
`schema_version`, `previous_proof_digest` and `observation_digest` from Studio.
Pass these through to the owner's lookup along with the scope. The owner may
look up a receipt or read its ledger within that scope.

The owner returns `{ claims, signature }`. Copy the scope and the three
additional fields into `claims`. Add `receipt_id`, `observed_at` in UTC ISO
format with milliseconds, `complete: true`, `final: true`, and `outcome`.
Set `outcome` to `committed` and include the owner's `resource_reference`.
Use 1 to 240 letters, digits or characters from `_:/.-` in the reference.
For `absent`, set `resource_reference` to null. Issue absence only after a
complete authoritative read and a resource-side fence against delayed writes.
Use the time of the owner's read for `observed_at`.

Sign the schema version, a newline and canonical JSON of the claims with the
owner's Ed25519 key. `ownerReceiptPayload(claims)` from `osuite/native-proof`
builds these bytes. Encode the signature in base64. The owner signs the two
Studio digests as context for its own resource finding.

Incomplete, invalid and unavailable answers return `outcome: 'unknown'`.
The lookup has a five-second limit and accepts an optional `signal`.
Studio also verifies a receipt before accepting it. An acknowledged closure
returns `outcome`, `ownerReceipt` and `ownerClosure`. The journal retains its
dispatch fence. Reconcile again to read the persisted closure. A new call to
`run` with that ID cannot execute the callback. The write-capable `recover`
API is unavailable for this binding.

Without a connector, omitting `schemaVersion` keeps the earlier v1 receipt contract. V1 receipts
remain readable. The v2 contract applies to actions created with the v2 binding.

Download the ordinary proof export with
`GET /api/proof/export?action_id=…`. Call
`verifyNativeOwnerClosure(bundle, ownerPublicKey)` from `osuite/native-proof`
offline. It accepts the export or its `proof_bundle` member. The Studio
record is tamper-evident. The owner's signature authenticates the scoped
resource finding and binds it to the earlier proof and the runtime observation.

### Target verification queue

Add `connector: 'vendor_master'` or `connector: 'release'` and the assigned
workspace `reviewerId` to `ownerReceipt` to opt into v2 target verification.
The exported `targetConnectors` describes lookup fields, visibility defaults,
final states and signers. Supply `supplier` and `changeRequest` for supplier
changes, or `service`, `environment` and `version` for releases, as nonblank
strings in the native arguments. Optional `visibilityMs` and `timeoutMs`
configure the visibility window and read deadline.

The read-only `query` also receives `lookupKey`. Return
`{ complete: true, records, state, receipt }`. One final row must contain the
lookup fields, `action_id`, `input_digest`, `reference` and `state` of `applied`
or `deployed`, respectively. Include the signed v2 receipt above. Absence
requires an empty set, `state: 'not_written'` and a signed final absence after
the visibility window. Several rows require the named reviewer in Studio’s
Inbox and a subsequent matching signed lookup.

```js
const queue = await tools.listUnresolved();
const results = await tools.verifyUnresolved(({ operationId }) =>
  applicationStore.originalToolParams(operationId));
```

The local list includes operation and action IDs, connector, state, dispatch
time (`since`), `ageMs`, `manual` and `mustAct`. Schedule one pass at a time.
Each pass reuses `reconcile` with unchanged inputs, accepts an optional second
argument `{ signal }`, and returns one result per queued operation. A missing
input leaves the operation unknown. No verification path resends a write.

### Native proof packages and independent checkpoints

Use Studio with the native proof log migration and SDK 2.19 or later.
Configure distinct base64 Ed25519 PKCS8 DER keys in
`OSUITE_NATIVE_PROOF_SIGNING_KEY` and `OSUITE_NATIVE_CHECKPOINT_SIGNING_KEY`.
Enroll the runtime RSA identity in the workspace. Configure the resource owner's
v2 closure adapter. Call `reconcile` to collect its committed or absent finding.

Use a workspace evidence credential for these requests.

| GET `/api/proof/export` query | Result |
| --- | --- |
| `format=native-log` | Workspace ID, log UUID, and latest assigned position. |
| `format=native&first=1&last=100` | Ordered `osuite.native_proof_package.v2` records for an inclusive interval. |
| `format=native-checkpoint&first=1&last=100` | Studio's checkpoint candidate for the same interval. |

Each workspace log starts at position 1. An action gets a position when its
insert commits. Earlier actions get positions in creation order during migration.
Use up to 1,000 positions per request. An export with missing evidence fails.
An action update can change the record digest while keeping its position. Export
after the intended owner findings have settled. Freeze the package and the
checkpoint together.

The Studio candidate is Ed25519 DSSE with payload type
`application/vnd.osuite.native-checkpoint.v2+json`. Its
`osuite.native_checkpoint.v2` payload carries `scope`, `count`, and `head`.
Scope contains `org_id`, `log_id`, `first_position`, and `last_position`.
The head starts with SHA-256 of canonical JSON `[checkpoint_schema, scope]`.
For each record in order, hash canonical JSON `[previous_head, record_digest]`.
The record digest covers the full canonical record, including its DSSE envelope.
Canonical JSON sorts object keys, preserves array order, and uses UTF-8.
Hashes and public key fingerprints are lowercase SHA-256 hex.

### Run the witness offline

The custodian controls a separate machine or account and an Ed25519 key.
Keep the private key in that domain. Give the verifier the witness public key
through a separate trusted channel. Get Studio, runtime and owner public keys
from their authorities. Pin them before collecting the package.

Choose the workspace and position interval under the custodian's own procedure.
Read the log UUID through a workspace evidence credential the custodian controls.
Save the chosen scope in `scope.json`. Collect `bundles.json` and `candidate.json`
for those positions. The witness tool checks the pinned Studio signature, the
chosen scope, and the head over the files it receives. Store its output in the
custodian's archive. Each output path is written once.

```sh
umask 077
openssl genpkey -algorithm Ed25519 -out witness.pem
openssl pkey -in witness.pem -pubout -out witness.pub.pem
osuite checkpoint witness --bundles bundles.json --candidate candidate.json \
  --checkpoint-key studio-checkpoint.pub.pem --scope scope.json \
  --witness-key witness.pem --out witnessed.json
```

The witnessed checkpoint is DSSE with payload type
`application/vnd.osuite.witnessed-native-checkpoint.v1+json`. Its payload is
the entire Studio candidate, including the Studio signature. The witness states
which exact range and bytes it observed. A claim about events that never reached
the log requires the custodian's own intake evidence.

### Verify a package offline

Give the verifier the packages, the authority keys, and the witnessed checkpoint.
Deliver `witnessed.json` and `witness.pub.pem` from the custodian's archive.
The optional scope file pins the independently planned range on the verifier too.

```sh
osuite checkpoint verify --bundles bundles.json --checkpoint witnessed.json \
  --keys authority-keys.json --witness-key witness.pub.pem --scope scope.json
```

Use a JSON key file in this shape. Studio and runtime keys can be PEM or base64
SPKI DER. Owner keys use base64 SPKI DER. Keep old runtime pins for records that
precede a key rotation. Add `issuers` with `id`, `org_id` and `public_key` for
delegated records.

```json
{
  "proof": "STUDIO_PROOF_PUBLIC_KEY",
  "checkpoint": "STUDIO_CHECKPOINT_PUBLIC_KEY",
  "runtimes": [{ "agent_id": "runtime-1", "public_key": "RUNTIME_RSA_PUBLIC_KEY" }],
  "owners": [{ "resource_id": "refund-ledger", "public_key": "OWNER_ED25519_PUBLIC_KEY" }]
}
```

`verifyNativeProofPackage({ bundles, roots, checkpoint, witnessPublicKey, scope })`
from `osuite/native-proof` returns the same JSON as the CLI. It reports the
overall result and reasons for each record. The CLI exits with status 1 on
failure. Studio's records are tamper-evident. The runtime DSSE binds the actor
and input. Each v2 owner signature binds the workspace, action, resource, and
input digest to the original observation and proof. A committed finding names the
resource reference. An absent finding comes from a complete read with a write
fence in that same scope.

When Studio records a refusal before dispatch, there is no owner receipt or
closure. The verifier checks Studio's signed `outcome.non_execution` against
the runtime's signed input, the decision time and the approval or policy
evidence. It reports `outcome: "refused"` and a `refusal` object with
`source`, `actor_id` and `decided_at`. The source can be `approver`, `policy`,
`callback` or `revocation`. The count `outcomes.refused` appears only when
the range contains a verified refusal.

A refusal tells you what Studio recorded. Someone could still have acted
directly on the target system. Compare the action and input with the target
system's own logs to check for changes outside Studio. A signed owner finding
of `committed` that contradicts a refusal fails verification.

`RUNTIME_SIGNING_NOT_CONFIGURED` means the action had no configured signing
identity. `RUNTIME_SIGNATURE_MISSING` means the record lacks the runtime DSSE
evidence. This includes historical native records with only HTTP signatures.
`PROOF_SIGNING_NOT_CONFIGURED` reports a missing Studio export key.
Missing required signatures fail verification. Without a verified refusal,
a missing or invalid owner finding leaves the outcome `unknown` and fails
the range. Pending, expired and cancelled requests and execution errors alone
do not establish a refusal.

Existing single-action exports still use `verifyNativeOwnerClosure`. Existing
`from` and `to` native windows still use `verifyNativeProofCohort` and their
Studio checkpoint. Independent verification uses the position-based format.

### Delegated Calls

Set `delegation: async intent => issuer.authorize(intent)` on a native tool
binding. The callback receives the frozen tool parameters, action and input
commitments and runtime scope. An authenticated workspace issuer supplies an
`osuite.business_authority.v2` assertion bound to the initiating user, tenant,
planner, executing agent, executor credential, resource principal and grant.
Reuse that assertion when resuming the same held operation.

Studio checks the issuer and current grant on both admission requests. Each
issuer in `BUSINESS_AUTHORITY_ISSUERS` can list `grants` with its active grant
IDs, expiry, authorized principals, action scope and eligible reviewer roles.
List the native agent IDs that require v2 assertions in
`NATIVE_DELEGATION_REQUIRED_FOR`. For offline verification of delegated proofs,
include the trusted issuer public keys in `roots.issuers` as entries with
`id`, `org_id` and `public_key`.

### Multi-hop principal evidence

Use `principalDelegation` on a tool binding when a user or service authorizes
other principals to act. Give each principal its own workspace-registered
Ed25519 signing key. Use the member's Studio user ID as the user principal ID
and register its public key under `user.<user ID>` in `/api/identities`. Use the
registered agent ID for a service principal. The executor uses its installed
SDK identity and must be the last recipient. The workspace administrator pins
which origins may delegate and the scope each origin can grant.

The origin signs once. Each recipient signs the next link and supplies the
previous signed link to `signPrincipalHop`. An ID is generated unless the
signer supplies one. In this example `requesterPrivateKey`, `plannerPrivateKey`
and `approverPrivateKey` refer to keys held by their respective signers.

```js
import { signPrincipalGrant, signPrincipalHop } from 'osuite/governed-tools';

const requester = { type: 'user', id: 'usr_123' };
const planner = { type: 'service', id: 'refund-planner' };
const approver = { type: 'user', id: 'usr_456' };
const executor = { type: 'service', id: 'refund-executor' };
const org_id = 'org_example';
const issued_at = new Date().toISOString();
const expires_at = new Date(Date.now() + 300_000).toISOString();
const scope = { resource_id: 'refund-ledger', object_ids: null, actions: ['refund'] };
const grant = signPrincipalGrant({ org_id, issuer: requester, subject: planner,
  issued_at, expires_at, scope }, requesterPrivateKey);
const narrowed = { ...scope, object_ids: ['refund_47'] };
const plan = signPrincipalHop(grant, { org_id, issuer: planner, subject: approver,
  issued_at, expires_at, scope: narrowed }, plannerPrivateKey);
const review = signPrincipalHop(plan, { org_id, issuer: approver, subject: executor,
  issued_at, expires_at, scope: narrowed }, approverPrivateKey);
const chain = { grant, hops: [plan, review] };

const refundBinding = {
  revision: 'refund-v1',
  describe: () => ({ action_type: 'refund', declared_goal: 'Issue the approved refund' }),
  principalDelegation: {
    resourceId: 'refund-ledger',
    objectPath: ['refundId'],
    authorize: async () => chain,
  },
};
```

The binding reads the object ID from the exact frozen tool arguments. The
authorization callback receives the object ID, resource ID, workspace, action
type, executor ID, action ID, input digest, and frozen parameters. Return the
same signed chain when resuming an operation. Each grant and hop has an
absolute UTC validity window with milliseconds, a single resource ID, and up
to 32 exact actions and object IDs. `object_ids: null` grants the entire
resource. A chain can have one grant and up to seven hops. A hop may retain or
narrow the scope, and it must expire by the time its parent expires. Existing
`delegation` assertions and Studio approval policies still apply when configured.

Studio checks the signed chain at Guard and again at action registration or
approval redemption. `PRINCIPAL_DELEGATION_REQUIRED_FOR` lists native executor
IDs that must always supply a chain. An administrator can post
`{ link_digest: principalDelegationDigest(link) }` to
`/api/delegations/revoke` for any grant or hop in that workspace. An SDK refusal
reports a `PRINCIPAL_DELEGATION_` code. See the [Studio reason codes](https://ond.cc/docs/reference/policies#enforce-multi-hop-delegation).

#### Verify principal evidence offline

Use `verifyNativePrincipalRecord(record, roots)` from `osuite/native-proof` for
the signed single-action native export or one signed positioned record. It
returns the verified origin, executor, target, grant chain digest and check
time. Use `verifyNativeProofPackage` for the additional owner outcome and
independent checkpoint. A verified delegated record also returns `principal`.

Extend the existing `roots` object using authority data obtained separately
from the record. Include `org_id` on each delegated executor's `runtimes` entry.
Add `principals` entries with `org_id`, `principal: { type, id }` and `public_key`.
Add `origins` entries with `org_id`, `principal`, `key_id` (the SHA-256 of the
DER SPKI public key), and `scope`. Supply historical keys and entitlements for
the decision being verified. Optionally include independent
`principalRevocations` entries with `org_id`, `link_digest` and `revoked_at`.
The verifier evaluates those entries at the check time recorded in the signed
Studio proof. A later revocation affects a new admission. The offline API
`verifyPrincipalDelegation` can also check a transported chain against a known
target, pins, explicit `checkedAt` and `revokedDigests`.

Use a separately enrolled SDK/MCP identity with a current signing key. A Hook
credential is not interchangeable with an SDK credential. The new `sdk`/`mcp`
posture endpoint must be deployed server-side. Older servers fail explicitly;
there is no unsigned, offline, observe-mode or raw-client fallback. A configured
mandatory scoped policy is never ignored to make this wrapper work.
This profile does not implement assumption-capture workflows; a posture that
requires them is refused rather than silently reported as satisfied. Posture
is current client configuration, not a resource capability or proof that every
unsigned request to the server is prohibited. Actual signed action responses
and fresh admission are checked separately.

### Choose The Intended Configuration Scope

Device enrollment and a tool/provider connection are different records. An
enrolled SDK identity does not by itself create an `agent_connections` entry.
Administrative posture writes to `/api/runtimes/sdk/posture` use these targets:

| POST target fields | Intended scope |
| --- | --- |
| Neither `agent_id` nor `provider` | Workspace SDK defaults. |
| `agent_id`, without `provider` | That agent's SDK posture. |
| Both `agent_id` and `provider: sdk` | An existing provider connection's SDK override. |

Only an authorized administrator may write posture. A device credential's
ability to read effective posture is not permission to manage it. Read the
current complete posture before an intended update, retain its other fields,
and re-read the effective configuration afterward. Do not silently broaden a
connection-targeted update to agent or workspace scope after a 404.

An SDK read with `agent_id` and `provider=sdk` inherits the agent posture when no
connection override exists. Check `scope`, `source` and `targeting`, rather than
inferring writable scope from a successful GET. `Connection not found for posture
override` means the selected connection write target was absent, not that the
agent-scoped route is necessarily unavailable.

POST and GET revision hashes do not currently share an identical input shape:
GET also includes rollout-negotiation metadata. Different target tuples also
change the revision. Check each response against its own declared scope and
content; do not treat POST/GET hash inequality alone as a failed write. A required
capability that this wrapper cannot satisfy must still stop execution; reducing
that requirement is an administrator's policy decision, not an SDK recovery step.

## Guard and approval options

`run` accepts `waitMs` and `signal`. `waitMs` is the approval wait in
milliseconds. It defaults to 0 and accepts integers through 600,000. `signal`
is an optional `AbortSignal`. It can cancel the Guard request or stop an
approval wait.

The SDK waits up to 15,000 ms for `POST /api/guard`. This covers Studio's
10,000 ms maximum callback timeout plus 5,000 ms for Studio and the network.
A callback timeout that blocks returns `POLICY_DENIED` with the reason in
`error.details.reason`. If Guard is unavailable, the SDK fails closed.

Action registration and approval redemption check policy again. When Guard
reports a callback, the SDK adds its budget to the registration limits of
2,500 ms for headers and 5,000 ms for the whole response.

If Guard is cancelled or its response is lost, retry with the same operation
ID, journal, and input. Studio can return the recorded initial Guard decision.
The SDK still needs fresh action registration before dispatch. The journal
prevents a second dispatch for the operation.

## Check ESM imports before startup

For a project-local installation, run from the directory that imports the
SDK. Use the actual service directory in a multi-package workspace.

```sh
./node_modules/.bin/osuite doctor --imports --from . --json
```

For a shared read-only SDK directory, check the package itself and the
application separately. The first command uses the package's own exports.
The second checks what a bare import in the application can resolve.

```sh
node /shared/sdk/cli.js doctor --imports --from /shared/sdk
node /shared/sdk/cli.js doctor --imports --from /srv/billing
```

Each check resolves every public ESM entry in a child process with no
`NODE_PATH` and checks that its target file exists. It neither evaluates the
modules nor checks runtime compatibility. Any failure exits 1. For
`ERR_MODULE_NOT_FOUND`, check the printed specifier and install the package
locally or link the approved directory as `node_modules/osuite` in the
application. If your deployment uses explicit file URLs, load the intended
entry directly, for example `await import('file:///shared/sdk/governed-tools.mjs')`.
A shared directory alone does not make bare imports resolve.

## Connected MCP Client

```js
import { wrapMcpClient } from 'osuite/governed-tools';
const governed = wrapMcpClient(alreadyConnectedMcpClient, tools);
const result = await governed.operation(job.operationId).callTool(
  { name: 'ledger.append', arguments: job.arguments },
  nativeResultSchema,
  { signal: abortController.signal, timeout: 10000 },
);
```

The supplied client's receiver, schema, allowed options and original returned
result are preserved. Its timeout is the native call timeout, not a new approval
wait budget. The adapter defaults to returning a held status promptly; invoke
the same operation after review. `governed.status(id)` reads existing status and
never executes or redeems an approval.

This bounded profile supports ordinary `callTool` with explicit `name` and
object `arguments`, and only `signal` / `timeout` options. The [operation ID and input rules](#assign-an-operation-id-before-the-first-call)
apply here too. Unsupported
metadata, tasks, streams, progress callbacks and arbitrary MCP requests are
rejected, not silently stripped. OAuth, discovery and connection setup remain
with your existing MCP client. This is not a universal MCP gateway certification.

## Recovery Contract

An operation ID means one business intention, not equality of arguments or a
JSON-RPC request number. Persist it in your existing job record. Different IDs
with identical arguments remain different legitimate operations. Reusing an ID
with changed input or mapping is a conflict. Changing the namespace or identity
creates a different scope: never use that as a recovery shortcut.

| State / error | Required application behavior |
| --- | --- |
| `AWAITING_APPROVAL` | Show the existing review; resume the same ID and exact input. |
| `EFFECT_UNRESOLVED` | Check the earlier payment identified by `error.details.previous_action_id`. Only after confirming it had no effect, retry with the same operation ID and exact input while the original approval is valid. |
| `ALREADY_COMMITTED` | The earlier payment identified by `error.details.previous_action_id` already took effect. Do not send it again. |
| `ALREADY_COMPLETED` | Do not execute again. Load business output from your own store. |
| `OPERATION_BUSY` | Another caller owns the transition; read status, do not invent an ID. |
| Interrupted after approval | Reopen the original journal with the same operation ID and input. The SDK can continue only if Studio confirms the same approval is unused and valid. |
| `OUTCOME_UNKNOWN` | Studio admission or the resource outcome is unconfirmed. Preserve the original ID and journal. If the callback was blocked before the approval was used, the same call with the same ID and unchanged input continues. Otherwise it stops again and sends nothing. Compare the Studio action with the resource's own record or receipt. Keep missing evidence unresolved and never send the write under a new ID. |
| `POLICY_DENIED` / expiry / cancellation | Respect the terminal refusal. A new intention needs explicit operator action. |
| `CURRENT_AUTHORITY_UNAVAILABLE` | Restore current server/identity configuration; never fall back to ungoverned execution. |
| `JOURNAL_BUSY` | Preserve the same ID and journal; inspect contention and existing status. No automatic resend or state reset. |
| `JOURNAL_MISSING` / invalid journal | Restore the correct durable journal; do not initialize an empty replacement to replay old IDs. |
| `ABORTED` | The local waiter stopped. This does not revoke approval or undo a dispatched effect. |

Since 2.11.1, `error.recovery` and `status.recovery` expose a bounded `nextStep`,
`preserveOperationId: true`, and an explanatory `message` for the UI. They contain
no native arguments or result payloads. Show them alongside the stable error
code; do not treat them as a grant, a promise of resumability, or an automatic
retry instruction. `retryAutomatically` remains false on errors. After an
unknown dispatch, `reconcile_without_resend` means inspect the resource, not
call the wrapper with a new ID.

When Studio returns either payment conflict for this exact redemption, the
tool never runs and the approval remains unused. `tools.status(operationId)`
shows `held` and the conflict in `errorCode` while the review remains valid.
An incomplete or mismatched refusal still gives `OUTCOME_UNKNOWN`.

Restart can resume a held review. It cannot infer that a request was not sent
from a timeout, missing response, crashed process, or lost completion report.
If Studio was still creating the review, the SDK can resume only a matching
pending request. If the process stopped after approval, the SDK lets any active
worker finish first. It must then [verify the unused approval](GOVERNED_RECOVERY.md#after-an-interruption-during-approval)
and submit a fresh signed request to use it. Once the tool may have run,
the SDK blocks another write.

When the review attached to that exact request is already denied, expired, or
cancelled, a still-pending action summary does not mean "keep waiting." Status
reads advise stopping without changing the journal. Resuming that same held
operation records the terminal reason and stops before tool dispatch; reopening
the journal preserves that reason. This is not evidence about an earlier write.

There is no distributed transaction with an arbitrary SaaS. The journal commits
the dispatch fence before invoking the callback. This prevents automatic local
resend but can leave a request uncertain if the process dies between those two
steps. Third-party resource reconciliation and business idempotency remain
application responsibilities. A new machine must retain the same journal and
scope; deleting or restoring an old journal is not supported recovery.

## Results And Storage

Successful native output is returned unchanged and is **not persisted**. A later
duplicate cannot reconstruct it. The journal stores bounded IDs, commitments,
states and an optional result digest. Opaque/non-JSON native returns can have a
null digest; neither a return nor a digest is independent resource verification.
MCP `isError: true` is returned unchanged but leaves the operation uncertain,
since native errors can occur after partial effects. Exceptions are sanitized;
arbitrary error strings, credentials and full outputs are not stored.

Outcome reporting is separate. If Studio loses the reporting acknowledgement,
the native result remains the return value and `reportState` is `uncertain`.
Do not replay the tool to repair a report. `close()` prevents new work; an
already-started native call is allowed to record its outcome before SQLite closes.

### Read Status At The Correct Layer

Do not collapse the following fields into one business-success flag:

| Observation | Meaning | Does not establish |
| --- | --- | --- |
| Local `state: completed` | The wrapper observed a native return without its error flag. | Independent resource verification, settlement or retention of the full result. |
| Local `state: uncertain` | The operation is fenced without a confirmed native outcome; the callback may not have run. | Failure, rollback or permission to resend. |
| `reportState: confirmed` | Studio acknowledged the wrapper's outcome report. | Successful business execution. An uncertainty report can itself be confirmed. |
| `remote.status: failed` with local `uncertain` | The SDK reports native uncertainty using this lifecycle label with `observation: outcome_unknown`; neither business failure nor reporting failure follows from the label. | Proof that the external resource did not commit. |
| Authorized resource readback | Evidence about the resource's recorded operation and effect. | A new execution grant or an automatic transition of the SDK journal to completed. |

For example, a resource can commit and then lose its acknowledgement. The native
callback throws, the SDK retains `uncertain`, and Studio may show `failed` with
an `osuite.native_tool_observation.v1` summary whose observation is
`outcome_unknown`. A confirmed report of that uncertainty is consistent with a
real resource commit. `status()` is read-only; restarting the adapter does not
resolve this disagreement or authorize redispatch.
Inspect `output_summary` through an authorized action read; SDK `status()` does
not expose that summary.

An application recovery procedure should preserve the original operation ID,
scope and journal, read SDK status, then use its existing authenticated resource
status interface. Check the tenant/resource identity, business operation ID,
target and relevant arguments or commitments against the original job. Missing,
ambiguous or mismatched evidence remains unknown. Even `not_found` may reflect
an incomplete index or an in-flight request, not proof of non-execution. Display
a verified resource result separately from local execution and reporting state;
do not edit the SDK journal, manufacture a receipt, or rerun the callback to make
the labels agree. This release has no general resource-reconciliation callback
that automatically converts an arbitrary tool's uncertain result to completed.
Version 2.14.0 adds an explicit host-selected `recover()` path for bindings with
a preinstalled trusted resource adapter. It preserves the uncertain parent and
uses a separately authorized recovery child; it does not change ordinary
`run()` or `status()`. See [Evidence-bound native recovery](GOVERNED_RECOVERY.md).

Use an owner-only directory and a durable local filesystem. Unsafe ownership,
permissions, symlinks/hardlinks and invalid database paths are rejected. SQLite
uses transactional CAS and full durability. The default limit is 10,000 retained
operations; exhaustion stops new work. Normal opening never creates a missing
database. Explicit initialization is a provisioning action, not recovery.
Version 2.11.2 changes the default `journalOptions.busyTimeoutMs`
from 100 to 1,000 ms; the supported range remains 0-5,000 ms. This is a bounded
local write-lock budget, not extra approval time or an operation retry policy.
After the dispatch fence commits, the SDK checks the registration deadline
again immediately before calling the tool. An expired response leaves an
uncertain fence. The SDK never renews it or retries automatically.
Do not delete completed or unknown rows
to make room: they are replay tombstones. Plan scoped lifecycle/retention with
the operator, retain the WAL correctly, and never share this database over an
unqualified network filesystem. Windows ACL qualification is not included.

## Honest Coverage And Cost

Status reports `coverage: wrapped-call-only` and
`admissionPath: studio-current-action`. The raw client, alternative credentials,
direct resource access and a compromised application can bypass this wrapper.
It is not a resource-side enforcement boundary or a ZeroGate Action Pass path.
There is no claim that old Azure gate latency applies here. Current posture,
guard/action requests, durable writes and reporting all have real costs.
Studio responses are bounded to 1 MiB; larger responses refuse admission rather
than silently dropping evidence. Short configuration-cache contention can cause
bounded fresh configuration reads (at most six), never a repeated action POST
or tool invocation. A persistent cache lock is not removed automatically.

Production gateway deployment requires separate resource IAM, credentials,
network fencing, availability and recovery qualification. This release does not
enable Hook, modify the existing ZeroGate/Matoi algorithms or deploy that gateway.

## Document claims

Use this opt-in binding on connected tool paths where two agents might
release the same change order. Each agent keeps its own journal. Both
connect to the same Studio workspace and pinned v2 resource owner.

```js
import { signDocumentRegistration } from 'osuite/governed-tools';
import { OWNER_CLOSURE_RECEIPT_SCHEMA } from 'osuite/native-proof';

const bindings = {
  release: {
    revision: 'release-mapping-v1',
    describe: args => ({ action_type: 'api', declared_goal: 'Release a change order',
      input_summary: { change: args.change, revision: args.revision } }),
    documentClaim: { numberPath: ['change'], revisionPath: ['revision'] },
    ownerReceipt: { resourceId: 'release-service', schemaVersion: OWNER_CLOSURE_RECEIPT_SCHEMA,
      publicKey: ownerPublicKey, query: lookupByAction },
  },
};
const params = { name: 'release', arguments: { change: 'CO-19', revision: 2 } };

// In the owner service, after checking the proposed input digest and rule.
await ownerTools.registerDocument(params, 'new_revision',
  registration => signDocumentRegistration(registration, ownerSigner));

// On the executor taking over the release.
const claim = await tools.lookupDocument(operationId, params);
if (claim.state === 'committed') {
  displayReference(claim.reference);
} else if (claim.state === 'pending') {
  displayOutcome(await tools.reconcileDocument(operationId, params));
} else if (claim.state === 'open' && releaseStillNeeded) {
  await tools.run(operationId, params, sendRelease);
}
```

Create both tool instances with `createGovernedTools` and the binding above.
Use a workspace operator with resource management privileges for registration.
Keep the Ed25519 signing object in the resource owner service. Each executor
uses its own normal agent configuration. The query adapter receives the
winning action scope even when a different agent asks for reconciliation.

Use `once` to prohibit later revisions. With `new_revision`, register a higher
revision only after signed closure and request fresh authorization.
`absent` closes this revision without a target reference. Keep the same
operation ID and input when resuming a held review. A concurrent winner
can cause `DOCUMENT_CLAIMED`. Look up the claim again. After
`OUTCOME_UNKNOWN`, reconcile without resending. Missing registration,
conflicting bindings and unavailable Studio all stop dispatch.

## Cross-entry revocation coverage

Use the Node 24 ESM entry point `osuite/governed-tools`. Each entry represents one tool path in a hook, agent or workflow. Inventory an expected path even before its connector is ready. Register the controlled path using a workspace administrator connection in deployment tooling. Use the ordinary executor connection in the application.

```js
import { registerRevocationEntry, checkRevocationCoverage, createGovernedTools } from 'osuite/governed-tools';

const path = { entryId: 'invoice-review', kind: 'workflow', tool: 'ledger.append' };
const control = { approvalSource: 'finance-review', agentId: 'ledger-writer', resourceId: 'ledger', version: 1 };

// Initial inventory, before enabling control
await registerRevocationEntry(managerConfig, path);
// Repeat this step with a higher version for each connector deployment.
await registerRevocationEntry(managerConfig, { ...path, control });

const tools = createGovernedTools({
  ...executorOptions,
  bindings: {
    [path.tool]: {
      ...ledgerBinding,
      principalDelegation: { resourceId: control.resourceId, objectPath: ['invoice'], authorize },
      coverage: { entryId: path.entryId, approvalSource: control.approvalSource, version: control.version },
    },
  },
});
const local = await tools.checkCoverage();
const workspace = await checkRevocationCoverage(readerConfig, [path]);
```

Use the same principal delegation setup, stable journal, operation ID, arguments and signed chain described above. The approval source is a stable label for the review system. It conveys no authority. A binding with `coverage` requires `principalDelegation`. Connector versions are positive, increasing integers independent of the tool mapping revision. Changing the mapping revision changes the approval binding. Changing only the connector version preserves it.

Registration returns the workspace report. Check `entries[].checks` before deployment. Freshly registered versions report `sync_unavailable` until Studio checks a live delegation on that path. A mismatch or failed qualification stops admission with `PRINCIPAL_DELEGATION_COVERAGE_MISMATCH`. A revoked link returns `PRINCIPAL_DELEGATION_REVOKED`. An unavailable authority blocks the call. Keep the original journal and follow the SDK recovery guidance.

`checkRevocationCoverage(config, expected)` compares optional inventory triples against Studio. `tools.checkCoverage()` also compares installed bindings, including tools without coverage. Both return `{ schema, ok, entries, alarms }` and reject on transport or protocol failure. `osuite coverage check` uses the CLI's configured Studio connection, prints the workspace report as JSON and exits nonzero on gaps or read failure. No check executes a tool or grants permission.

### Revocation and outstanding releases

With both `coverage` and `documentClaim`, the SDK checks the delegation again
after Studio acknowledges the winning action. If the chain was revoked or
the entry cannot be checked, dispatch stops. Keep the claim pending and use
`reconcileDocument` to query the owner by the winning action. Before a winner
exists, another executor may seek its own approval.

For a dispatch already in the unresolved queue, `verifyUnresolved` and
`reconcile` can still read the original outcome and record signed evidence.
They require read access and never invoke the write callback. A revoked chain
cannot authorize another operation or a higher revision. The final live
check and the external write occur separately. A later revocation cannot
recall a call already sent.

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

## Custom target preflight (experimental)

Use `compileTarget(jsonText)` and `previewTarget(plan, sample)` offline to
check a direct lookup against synthetic data. Neither function makes network
requests, reads files or the system clock, logs data, signs anything, issues
receipts, or produces a `verified` result. Neither function registers a version
or dispatches an action. A candidate grants no permission to write or retry.
For live binding, keep the original plan and the administrator's approved
reference. Changing a field requires approval of a new version.

### Example 1

Run this ES module from the exported source tree's `sdk/` directory on Node 24.
The caller loads the fixtures. Pass the declaration as text so the compiler
can detect duplicate keys. The samples describe a lookup of `op_17` at
`/v1/payments/by-external-id/op_17` for tenant `north`.

```js
import { readFileSync } from 'node:fs';
import { compileTarget, previewTarget } from 'osuite/governed-tools';

const fixture = name => readFileSync(
  './governed-tools/test/fixtures/custom-target/example1.' + name + '.json', 'utf8');
const plan = compileTarget(fixture('spec'));
const posted = JSON.parse(fixture('committed.sample'));
const declined = JSON.parse(fixture('absent.sample'));

previewTarget(plan, posted);
// { kind: 'candidate', proposed: 'committed', id: 'pay_17' }
previewTarget(plan, declined);
// { kind: 'candidate', proposed: 'absent', id: 'pay_17' }
previewTarget(plan, { ...declined, scanStartMs: declined.studioDeadlineMs });
// { kind: 'open', state: 'waiting_visibility', reason: 'scan_started_too_early' }
```

The deeply frozen plan contains `spec` and `ref`. The reference carries
`templateId`, `version`, `engine` (`reader.v1`) and a lowercase SHA-256 digest.
The hash input starts with `osuite.custom-target.v1` and a NUL byte, followed
by the canonical UTF-8 JSON of `{ engine, spec }`. The compiler sorts state
sets, preserves row path order and fills in four defaults.

| Field | Default | Allowed values |
| --- | --- | --- |
| `recheck` | `historical` | `historical` only |
| `visibilityMs` | 30000 | Integers from 1 through 86400000 |
| `timeoutMs` | 5000 | Integers from 1 through 5000 |
| `requestIdHeader` | `x-request-id` | `x-request-id` or `request-id` |

For a candidate, supply one HTTP 200 root object and one request ID in the
configured header. The row must have a nonempty ID and match the operation,
action, tenant, environment and all three arguments. Supply exactly `subject`,
`amount` (positive safe integer in minor units) and `currency` (three uppercase
letters). The SDK computes the expected full input digest from `spec.tool`
and these arguments. A binding mismatch or a conflict status gives
`open/conflict`. Pending and unknown statuses give `open/pending` and
`open/unconfirmed`, respectively.

Only an explicit, case-sensitive terminal status can produce a candidate.
For `absent`, `scanStartMs` must be strictly later than both `studioDeadlineMs`
and `max(dispatchMs, reportedEndMs ?? dispatchMs) + visibilityMs`. Otherwise
the state is `waiting_visibility`, even if the observation arrived later.
An elapsed scan exceeding `timeoutMs` gives `verify_timeout`. Non-200 responses
(including 404), empty responses, arrays and pagination signals stay open.
All times come from the sample. An empty `absent` set disables negative candidates.

### Test a declaration before registration

Run this ES module from the source tree's `sdk/` directory on Node 24.
For your target, use a redacted sandbox HTTP 200 body. Copy the ten facts
from your ledger and classify every status from the provider's documentation.
Keep these inputs independent of the declaration.

```js
import { readFileSync } from 'node:fs';
import { testTarget } from 'osuite/governed-tools';

const load = name => readFileSync(
  './governed-tools/test/fixtures/custom-target/example1.' + name + '.json', 'utf8');
const body = JSON.parse(load('committed.sample')).http.body;
const facts = {
  id: 'pay_17', operationId: 'op_17',
  actionId: 'act_55627090f28abd4505a081c96a9a441eafbe381309aeb84b9507f04fdadf548a',
  inputDigest: 'd672f15a154200a0ea65a79f05075a5fa34c7deb0604a94bba65697af8fe620c',
  tenant: 'north', environment: 'live', subject: 'beneficiary_42',
  amount: 1250, currency: 'USD', status: 'posted',
};
const statuses = {
  posted: 'final_success', declined_final: 'final_failure',
  received: 'in_progress', processing: 'in_progress', disputed: 'reversed',
};
const report = await testTarget({ target: load('spec'), sample: { body, facts, statuses } });
console.log(report.passed, report.sample, report.scenarios.filter(s => !s.passed));
```

`passed` requires a matching sample and all 14 scenarios. Check `sample.issues`
for field paths and zero-based status positions. Review duplicate-value
pointers in `sample.warnings` even on a pass. The nonblocking warning
`undeclared_final_failure[n]` means the status at zero-based position `n`
in `statuses` was omitted from the declaration and stays open for manual
review even after the visibility window. Failed checks show expected
and observed results alongside request, write and receipt counts.
The suite runs on loopback with disposable credentials. A `self_test` is
local testing only. An administrator must still review and approve the
declaration in Studio. A pass proves neither production permissions nor
how the live target behaves.

### Compile errors

The thrown error exposes a stable `code` and a JSON `pointer` (empty at the
root). The message omits input values.

| Code | What to check |
| --- | --- |
| `INVALID_INPUT` | Supply the declaration as a string. |
| `INPUT_TOO_LARGE` | Keep the UTF-8 text within 32 KiB. |
| `INVALID_JSON` | Use strict JSON with no comments or trailing commas. |
| `DUPLICATE_KEY` | Each decoded key must be unique within its object. |
| `UNKNOWN_KEY` | Remove undeclared fields, callbacks and extensions. |
| `MISSING_KEY` | Supply every required field, including all row paths and all four state groups. |
| `INVALID_FIELD` | Check object shapes, schema `osuite.target.v1`, the `custom_` ID prefix, positive safe integer version, identifiers, environment (`test` or `live`), header and time limits. |
| `UNSUPPORTED_CAPABILITY` | Only `direct` lookup and `historical` recheck are supported. |
| `INVALID_ROUTE` | Use a fixed absolute path with a single final `{operationId}` segment. |
| `INVALID_ORIGIN` | Use a canonical public HTTPS origin without credentials, path, trailing slash, query or fragment. Offline checks cannot resolve DNS. |
| `INVALID_PATH` | Use 1–8 literal own-property names. Prototype keys, expressions and indexes are forbidden. |
| `SHARED_PATH` | Assign a distinct path to each row field. |
| `INVALID_STATES` | Use arrays of nonempty strings and at least one committed status. |
| `DUPLICATE_STATE` | Remove repeated statuses within or across groups. |

## Custom target direct reader and receipts (experimental)

Studio accepts `osuite.keyed_readback_receipt.v2` for a matching, approved
custom target. Registration does not install an executor binding. A receipt
grants no authority to retry a write, compensate, or mark a template verified.
An older Studio rejects the schema during Guard admission before the write.

### Register an approved version in Studio

As a workspace owner or admin, compile the reviewed JSON text locally and record
`compileTarget(rawJsonText).ref.digest`. Check it independently because an author
could replace both the declaration and its digest. From a Studio browser session,
submit the original text and the reviewed digest below. Use a passkey if your
workspace requires one. To revoke a version, POST
`{ template_id, version, digest, reason }` to `/api/governance/custom-targets/revoke`.
Revocation blocks future use and preserves the original approval and past evidence.
Studio checks approval at admission, registration, grant redemption and
receipt storage. A new receipt after revocation returns HTTP 403 with
`CUSTOM_TARGET_REVOKED`. Keep the action in the unresolved queue for human
follow-up. An identical stored receipt remains replayable after revocation.

```js
// Same-origin example for a workspace without a passkey requirement.
const response = await fetch('/api/governance/custom-targets', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ target: rawJsonText, digest: reviewedDigest, reason: 'Checked ledger states' })
});
if (!response.ok) throw new Error((await response.json()).code);
```

### Bind the writer and reconcile the same operation

Use Node 24. Supply the approved plan, independent pins and the reader's
public key. The workspace must have exactly one keyed reader for this resource.
The key cannot also sign as a resource owner. Configure `query` to call an
authenticated read-only worker that returns the result of `reader.read`.

```js
import { createGovernedTools } from 'osuite/governed-tools';

const tools = createGovernedTools({
  config, namespace, journalPath, initializeJournal: firstStart,
  bindings: {
    [plan.spec.tool]: {
      revision: 'r1',
      describe: args => ({ action_type: 'api', declared_goal: 'Pay invoice', input_summary: args }),
      ownerReceipt: {
        customTarget: { plan, pins },
        publicKey: readerPublicKey,
        query: ({ action, signal }) => worker.lookup(action.actionId, action.operationId, { signal }),
      },
    },
  },
});
const params = { name: plan.spec.tool, arguments: { subject: 'acct_42', amount: 1250, currency: 'USD' } };
try {
  await tools.run(operationId, params, ({ arguments: args }, scope) =>
    writer.postOnce({ operationId, args, actionId: scope.action_id, inputDigest: scope.input_digest }));
} catch (error) {
  if (error.code !== 'OUTCOME_UNKNOWN') throw error;
}
const result = await tools.reconcile(operationId, params);
```

Use the application's original operation ID, arguments and binding on restart.
Reopen the same journal with `initializeJournal: false`. The dispatch fence
survives a lost reply and a clean return. Only read-back can close the action.
Use `listUnresolved()` and `verifyUnresolved(loadParams)` for retries of the
read. The journal code is `ct`. A missing input or version stays unresolved.
For conflicts, the named reviewer records a finding in Studio. A fresh signed
read must still match the finding. Never send the write again.

Use either `customTarget` or `connector`. The tool name must equal `spec.tool`.
The plan supplies the resource ID, environment, reviewer, timeout and visibility
window. Resource and reviewer IDs must fit native IDs of at most 128 and 64
characters respectively. The SDK signs the complete reference, actual tool
and scope digest in the target marker and binding digest. Return the three
arguments unchanged in `describe().input_summary`. The signed summary including
the marker must fit 4,000 characters. Use opaque subject IDs. Email addresses,
card-like numbers and summaries subject to Studio redaction are refused.
Recovery and document claims cannot be combined with this binding.

### Run in a separate read-only worker

Have an independent administrator check the tenant's unique operation ID
constraint, status meanings, amount units, lookup visibility and exact HTTPS
origin and port. Archive the frozen plan and independently approved
`pins = { org_id, template_id, version, digest }`. A digest calculated from a
newly supplied plan alone cannot establish approval.

Keep the write credential exclusively in the writer. Give the worker its own
read-only bearer token provider and a dedicated Ed25519 private KeyObject.
Do not expose either to the writer or to template authors. Keep resource
owner keys separate. Scope the public key registry to the approved workspace,
resource, template and environment. Supply the full list of relevant pins,
including owner pins, so a key used in both roles is rejected even across
resource IDs. Each reader pin has `resource_id`, `public_key` (base64 DER
SPKI) and `evidence_class: "keyed_readback"`. The key ID is lowercase SHA-256
hex of the DER bytes. A missing class denotes an owner. Retain the original
pins for historical verification when rotating keys.

```js
import { createTargetReader, verifyTargetReceipt } from 'osuite/governed-tools';

// Trusted worker configuration, loaded independently of the read request.
const reader = createTargetReader({
  plan, pins, signer: readerPrivateKey,
  resource: { org_id: workspaceId, resource_id: resourceId, key_id: readerKeyId, keys },
  credential: () => readVault.getToken(),
});

// Load the exact approved projection from an authenticated record.
const result = await reader.read({ action });
if (result.kind === 'signed') {
  const valid = verifyTargetReceipt({ receipt: result.receipt, plan, action, pins, keys });
  if (!valid) throw new Error('Invalid target receipt');
}
```

The worker must authenticate the approval and obtain the original binding and
timing from trusted storage before calling `read`. This SDK does not fetch or
verify a Studio approval envelope. Never forward arbitrary client JSON. Pass
exactly these fields in `action`.

| Fields | Required source |
| --- | --- |
| `orgId`, `ref`, `tool`, `keyId` | Approved organization, complete original plan reference, actual tool name and pinned reader key ID |
| `scope`, `bindingDigest`, `operationId`, `actionId`, `inputDigest` | Original invocation record, including the 64-hex scope and binding digest |
| `args` | Full signed input with exactly `subject`, `amount`, `currency` as in preflight |
| `dispatchMs`, `reportedEndMs`, `studioDeadlineMs` | Copy integer milliseconds from Studio's `owner_closure_context` on the same action read. Keep a missing report end as `null` |
| `previous_proof_digest`, `observation_digest` | Copy both from that same context. They bind the prior proof manifest and the original execution observation |

Studio uses the grant redemption time when present, otherwise the action
start. Its deadline is the later of that time and the report end plus the
approved visibility window. This gives both verifiers identical inputs to
`action_digest`. The SDK independently rejects scans before the journal's
dispatch time. For absence the scan must also start strictly after local
dispatch plus the window. Studio rejects future observations.

The worker rechecks the plan, pinned version, key, input digest and native
action ID (`act_` plus SHA-256 of canonical JSON `[scope, operationId]`).
Invalid configuration or bindings throw before any request. Supply an SDK
operation ID of 1–128 letters, digits, underscores, periods or hyphens, with
no leading period or hyphen and no consecutive periods.

### One read and its limits

The worker fetches a fresh token once per read and makes at most one GET with
the encoded ID in the fixed final segment. It rejects unsafe DNS answers,
pins the connection address, checks the peer and verifies TLS against the
original host. It bypasses proxies and never follows redirects. Also restrict
egress at the network boundary. Keep HTTP tracing and secret logging disabled.
The shared budget defaults to five seconds and cannot exceed five seconds.
Responses are limited to 8 MiB and subject to the preflight snapshot limits.
Return uncompressed UTF-8 JSON with unique keys, an integer amount in plain
decimal notation, and the configured request ID header.

For isolated tests only, use disposable credentials and keys with
`transport: { test: true, origin: "http://127.0.0.1:PORT" }` or literal
`[::1]`. Only the destination changes. A trusted test clock can be supplied
as `now: () => epochMs` at construction. Never expose either setting to callers.

An open result contains only `kind: "open"`, `state` and `reason`. Schedule
any subsequent read externally with backoff. Absence requires an exact failure
row from a **new** scan started strictly after both preflight cutoffs. A 404,
timeout, partial lookup or late response cannot establish absence.

A signed result contains `kind: "signed"`, `outcome` and `receipt`. Its
fixed class means **workspace keyed read-back**. The Ed25519 signature covers
the schema, newline and canonical claims. Claims include the plan reference,
tool and action bindings, canonical action digest, both prior digests, matched facts, scan start
and observation times, request ID and SHA-256 of the raw response body.
An absent result retains the observed object ID and has a null resource
reference. Protect receipts as sensitive data.

### Export and check a custom target

A Studio proof signature covers the normalized spec, reference, approval,
revocation or explicit null, action evidence, reader receipt and closure.
The approval states who Studio recorded, when and why. It proves what
Studio reported. It does not prove that the named person signed anything.

Pin each reviewed `{ org_id, template_id, version, digest }` and the reader
public key outside the export. Keep historical keys and their UTC validity
bounds. Verify the Studio signature with your own trusted key. The offline
verifier rebuilds the action and checks the signed facts against that exact
version. A later revocation appears with its time. An observation after
revocation fails. See [Offline receipt verification](RECEIPTS.md#custom-targets)
for the roots and batch results.

For a direct `verifyTargetReceipt` check, supply independent copies of the
plan, original action, pins and key registry. The verifier returns a boolean and reconstructs the expected claims
and outcome from the signed facts. It authenticates what the worker reported
at observation time. It cannot reconstruct the raw body from a hash, discover
hidden records, establish final settlement, detect a dishonest target or
compensate for a compromised worker, clock or signing key.
