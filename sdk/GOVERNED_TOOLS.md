# Native Tool Compatibility And Recovery

This opt-in API is introduced in 2.11.0; it is not part of 2.10.2. Confirm the
chosen version with `npm view osuite@2.12.0 version` before installing. A source
checkout alone does not establish npm availability or server compatibility;
consult the verified release record before enabling it for a workspace.

`osuite/governed-tools` is ESM and requires **Node 24 on POSIX**. It uses built-in
SQLite; it adds no production dependency. Existing `osuite` imports, CommonJS,
CLI, advisory MCP tools and Hook support are unchanged. Nothing is installed or
activated in a host by importing it.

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

### Bind a USD amount

For a USD tool that takes integer cents, configure the binding with
`amount: { currency: 'USD', unit: 'minor', path: ['amount_cents'] }`. `path`
selects a field in the original JSON arguments and can include nested keys.
The wrapper signs the integer cents, field path, mapping revision and native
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

`RUNTIME_SIGNING_NOT_CONFIGURED` means the action had no configured signing
identity. `RUNTIME_SIGNATURE_MISSING` means the record lacks the runtime DSSE
evidence. This includes historical native records with only HTTP signatures.
`PROOF_SIGNING_NOT_CONFIGURED` reports a missing Studio export key.
The overall result fails if any required signature or owner finding is missing.
The outcome stays `unknown` when the owner finding cannot be verified.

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
| `ALREADY_COMPLETED` | Do not execute again. Load business output from your own store. |
| `OPERATION_BUSY` | Another caller owns the transition; read status, do not invent an ID. |
| `OUTCOME_UNKNOWN` | Studio admission or the resource outcome is unconfirmed. Preserve the original ID and journal. Retry only `tools.status(operationId)`. Compare the Studio action with the resource's own record or receipt. Keep missing evidence unresolved and never resend the write under the same or a new ID. |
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

Restart can resume a held review. It cannot infer that a request was not sent
from a timeout, missing response, crashed process, or lost completion report.
Only an exact server record that is still pending can repair an uncertain
initial creation into a held state. Redemption/dispatch fences are not reset.
A successful GET showing approval is not a grant to send: a fresh signed POST
must validate and redeem the original request.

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
