# SDK 2.24.0 release candidate

## Project CLI

- Use `--help`, `-h` or `osuite help <path>` at any command path. Help runs offline without writing files or starting enrollment. Unknown commands and flags exit 2 and suggest corrections on stderr when a close match exists.
- Start with `osuite login` or select a runtime with `osuite connect`. Studio approval comes before hook installation. Check the selected mode during setup. Observe only: actions are not blocked and approvals are not enforced.
- Run `osuite status` to see the project, agent, workspace, hook posture, host trust and pending approval count. A disconnected project exits 3. Use `osuite doctor` for checks and suggested fixes.
- Browse decisions and traces, watch approvals, resume event streams, export recent activity and inspect policies, agents, runtimes and key metadata. Time filters apply to the page or export window returned by Studio. Policy tests can save a test run in Studio. `osuite api` accepts GET and HEAD.
- Download a tamper-evident receipt with `osuite receipts get <id> -o receipt.json`. Each download counts against the workspace receipt quota. For a basic receipt, compare the file with an independently trusted SHA-256 digest using `osuite receipts verify --file receipt.json --digest "$TRUSTED_DIGEST"`.
- Discover commands with `osuite help --json` and generate completions with `osuite completion <shell>`. Scripts can select a directory with `-C DIR`, disable prompts with `--no-input` and select fields with `--json id,verdict,agent,summary`. Streaming commands in JSON mode emit one JSON object per line. See `osuite help agents`, `osuite help json`, `osuite help exit-codes` and `osuite help environment`.

## Migration and governance

Read data from stdout and diagnostics from stderr. Check the exit code before continuing. On success, `osuite try` writes just the acknowledgement to stdout or includes it in the JSON `output` field. The decision receipts from `test`, `demo` and `login --test` also go to stdout.

`osuite approvals approve` and `osuite approve` print a Studio review link and exit 5 without submitting a vote or a reason. Send the link to a human reviewer and stop. Denials require personal sign-in. When an API request returns `HUMAN_APPROVER_REQUIRED` or `PASSKEY_REQUIRED`, the CLI exits 5 and preserves the error code in JSON on stderr.

The CLI exits 4 on `AGENT_IDENTITY_REVOKED` without retrying, including during hook diagnostics. Reconnect with `osuite connect` and confirm in Studio. A live hook in confirmed observe mode still warns and lets the host continue without granting authorization.

The `approvals`, `review`, `approve`, `deny`, `receipt` and `coverage` spellings still work. Offline receipt verification retains its format-specific result codes. Managed execution retains its host trust checks. This release adds no npm dependencies.

# SDK 2.23.2 release candidate

- Guard refuses revoked agent identities with `AGENT_IDENTITY_REVOKED`. In `enforce` and `strict`, hooks block the call.
- When Studio confirms `observe` for the call, hooks warn the user and let the host continue. The MCP bridge returns `warn` with `authorized: false`. Neither path registers the refused action or grants permission to execute it.

# SDK 2.23.1 release candidate

Codex hooks now default to `enforce` in Studio. Explicit workspace modes persist.
Node runtimes apply the stricter of local and remote requests on live and cached
responses. The session records which side selected the mode. API-key approval
receipts from updated Studio use `programmatic_approver`.

**Migration** — Explicitly save `observe` and remove any stricter local request to keep the old behavior. Studio warns when observation is active.

> Observe only: actions are not blocked and approvals are not enforced.

# SDK 2.23.0 release notes

- Issue signed Ambit receipts locally with `osuite receipt emit` for a synthetic refund or a recorded action on connected tool paths. Choose Ed25519, ML-DSA-65, or both.
- Verify a receipt with `osuite receipt verify FILE` and independently supplied trust and evidence. The command distinguishes a verified observation, missing evidence, and an explicitly unknown outcome.
- Select `file-sha256` or `cava.receipt.v1` to check historical tamper-evident artifacts. See the [receipt guide](RECEIPTS.md) for commands and exit codes.

# SDK 2.22.0 receipt profile

- Verify Studio's tamper-evident hybrid receipts and native checkpoints offline with Ed25519 and ML-DSA-65 on Node 24 LTS.
- Use `osuite receipt sample` to generate local conformance examples and `osuite receipt verify` to check a file. The receipt verifier also accepts legacy Basic Receipts with a trusted file digest and legacy signed native receipts with a trusted Ed25519 key.
- See [offline receipt verification](RECEIPTS.md) for trust inputs, scope, and checkpoint commands.

# SDK 2.21.0 release notes

- Pass a plain JSON object as `input_summary`. The SDK serializes it with sorted keys and raises `InputSummaryError` before sending invalid, oversized, or reserved summaries to Studio.
- Read back the Studio action ID with `confirmActionId(created)`, which raises `StudioActionIdError` if the ID cannot be confirmed. Set `requireActionReadback: true` on a governed tool that needs the confirmed ID as its `decision_id`. If the readback fails, the wrapper blocks the callback and reports `OUTCOME_UNKNOWN`.
- Follow the updated `OUTCOME_UNKNOWN` guidance for governed tools and controlled transfers. Keep the original operation ID, retry only status reads, and reconcile with the resource record or signed receipt. See [the quick path for coding agents](README.md#quick-path-for-coding-agents).

# SDK 2.20.0 release notes

- Opt in to signed multi-hop principal evidence with `principalDelegation` on a governed tool. Studio checks the origin's entitlement, each link, the resource, object, and action before dispatch.
- Sign and carry grants and narrowed hops with `signPrincipalGrant` and `signPrincipalHop`. Return the same chain to resume a held operation.
- Verify an exported chain offline with `verifyNativePrincipalRecord` or `verifyNativeProofPackage` and separately pinned workspace authority. See [multi-hop principal evidence](GOVERNED_TOOLS.md#multi-hop-principal-evidence).

# SDK 2.19.0 release notes

- Export continuous ranges of tamper-evident native records from a Studio with the proof log migration.
- The runtime adds DSSE evidence for the actor and input. Native packages carry v2 owner findings for committed and absent outcomes.
- Run `osuite checkpoint witness` in the custodian's own environment. Run `osuite checkpoint verify` with the custodian's public key, checkpoint, and pinned authority keys.
- Keep using the existing verification functions for older proof formats. See [native proof packages](GOVERNED_TOOLS.md#native-proof-packages-and-independent-checkpoints).

# SDK 2.18.0 release notes

- Reopen the same governed tools journal and call `reconcile` to read an authenticated owner closure.
- Opt in with `ownerReceipt.schemaVersion` set to `osuite.native_owner_receipt.v2`. A committed closure includes the owner's reference. An absent closure requires a complete scoped read and a resource-side write fence.
- Verify the tamper-evident Studio export offline with `verifyNativeOwnerClosure` and the owner's public key.
- The SDK keeps the original dispatch fence and returns `unknown` for incomplete, invalid or timed-out reads. Existing v1 receipts remain readable.
- Governed tools wait through Studio's callback timeout. A block returns `POLICY_DENIED` with the reason. An allow still needs current action registration before dispatch.
- If a Guard response is lost, retry with the same operation ID and input. The updated Studio can return its recorded decision. See [Guard and approval options](GOVERNED_TOOLS.md#guard-and-approval-options).

Use Node 24 on POSIX for the governed tools runtime. Use a Studio version
that supports v2 owner closure. See [native tool configuration](GOVERNED_TOOLS.md#reconcile-with-the-resource-owner).
