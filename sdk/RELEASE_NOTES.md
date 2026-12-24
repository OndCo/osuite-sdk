# SDK 3.0.0

This release is for agents that run `osuite` with nobody at the terminal. Commands no longer wait for a key press, output fits in a model's context, and the step a person has to take comes back as a link. Some JSON output changed, so read the next section before you upgrade a script.

## Update your scripts

- **Lists are wrapped.** With `--json`, a list returns `items`, `has_more` and `next`. Loop over `.items` instead of the root, and follow `next` while `has_more` is true. Page sizes and field selectors work as before.
- **Records are shorter.** Lists of decisions and approvals, `decisions show` and `approvals show` print the main fields, and `omitted` names the rest. Add `--full` for the complete record, or select a field by name. When a long value is shortened, `truncated` names it and gives the command that prints the full text.
- **`keys create` needs a role.** Before, a call without one proposed an admin key.
- **Waiting is opt-in.** With `--json`, a command that needs a confirmation in Studio checks once and returns. Add `--wait SECONDS`, or use the existing millisecond options, to keep waiting.
- `approvals approve` also returns a `status`, and `waitForApproval` writes its progress to stderr.

The signed formats, the receipts and the success values of the SDK have not changed.

## Run without a person at the terminal

- Start with `osuite help agents`, or add `--json` for a structured version. `osuite status --json` shows both identities. A fresh worker needs `OSUITE_BASE_URL`, `OSUITE_API_KEY` and `OSUITE_AGENT_ID` to read a project.
- When a person has to act, login, enrollment and proposed changes print one JSON handoff and exit with code 5, with `--json` or `--no-wait`. It holds the action, the link, the expiry and any public code. Pass it to the reviewer privately, then run the returned `resume` command in the same project and home directory. Add `--wait 20` to wait a little.
- The CLI checks that an approval exists before it shares the link. With `--json` or `--no-wait`, `approvals approve` and `approvals deny` read the status and do not vote.
- JSON errors on stderr hold a code, a message, suggested commands and whether a retry is safe. Stop when access was revoked. If the outcome of a write is unknown, check the resource before you try again.

## Know why something stopped

- `decisions explain` names the rule that stopped an action or asked for a review. `decisions show` prints a short summary.
- `osuite try` prints the approval link as soon as the review opens. `osuite doctor` no longer reports an unused feature as a fault. Closing a pipe early, as `| head` does, no longer ends in a stack trace.

## In the Node SDK

- Errors carry `code`, `retryable` and, where they apply, `retryAfterSeconds` and `reviewUrl`.
- `waitForApproval` takes an AbortSignal as `signal`. Its timeout now includes the polling requests: the wait ends on time with the code `APPROVAL_TIMEOUT` and does not ask Studio once more.

# SDK 2.29.0

## Review calls to an existing MCP server

- Start any MCP server through `osuite mcp-proxy`, and OSuite reviews each tool call before the server receives it. Nobody has to mention OSuite in a prompt, and the model keeps the original tools. It works with stdio and Streamable HTTP servers in Claude Desktop, Claude Code, Codex and other MCP clients.
- A call that needs approval waits up to 45 seconds for a reviewer, then returns the review link. The approval covers that tool with those exact arguments. If a result never arrives, repeating the call asks a reviewer to settle the earlier one first.
- For ChatGPT and other web clients, add `--listen` and run the proxy between your gateway and your own remote MCP server. The public URL and login stay the same, sign-in requests pass through unchanged, and an approval belongs to the signed-in user who made the call.

## Confirm payments by reading the provider

- Refund and transfer templates now read the outcome back from the provider on connected tool paths. Use `createStripeRefundTools`, `createShopifyRefundTools` and `createMollieRefundTools` for refunds, `createModernTreasuryPaymentTools` for payment orders, and `createDwollaTransferTools` and `createPaystackTransferTools` for transfers. After a lost reply, the reader looks up the same operation and does not resend it. An unclear result stays in the queue for a reviewer.
- A workspace reader signs each observation with its own key and a read-only provider credential. The providers do not sign these receipts. Each template has a guide with the required permissions and limits.
- Declare your own target system with the experimental custom target API. `previewTarget` checks a declaration offline, `testTarget` runs the conformance suite and `verifyTargetReceipt` checks an exported closure. These interfaces can change in a minor release.

## Check evidence offline

- Run `osuite receipt verify-approval --file FILE` to check an approval receipt. Add `--tool-input` and `--tool-name` to confirm that the approval covers those exact values.
- Run `osuite checkpoint verify-workspace` to check hourly workspace windows, including gaps and signed deletions. See [workspace windows](WORKSPACE_WINDOWS.md).
- `verifyNativeProofPackage` and `verifyNativeProofCohort` now accept a delegated action that a workspace reviewer refused. A refusal never counts as authorization for a recorded effect.

## Hooks

- Commands over 2,000 characters are evaluated in full, and the reviewer must open the full command before approving. This needs an updated Studio. In enforce mode, an older server makes the hook stop the call and ask for an upgrade.
- When a registration reply is lost, the hook reads that action once before it stops the tool, so an unregistered action can be retried unchanged. Oversized input is reported by field name.
- Claude Code MCP calls now close their action when the server returns a result or a tool error. Codex commands use the exit code in the session record. If the host reports none, the hook asks you to check the result before repeating the command.
- Claude Code and Codex hooks can report which MCP server a call would reach, so a workspace can require a registered destination. The destination comes from local configuration and does not authenticate the remote server.
- The Cursor adapter follows the current Grok Build hook contract.

## Compatibility

- Input summaries use a canonical key order, so reordered keys no longer cause `CONFLICT`. A `CONFLICT` error names the field that differs when Studio reports it. Existing journals remain readable.
- Governed tools require Node 24. This release adds no runtime dependencies.

# SDK 2.28.0 release candidate

## Verify outcomes on connected tool paths

- After a lost reply, use `tools.listUnresolved()` to find supplier changes and releases that still need verification. `tools.verifyUnresolved()` checks the target without resending the write. Conflicting records stay in the queue for the assigned reviewer.
- Register a document number and revision with `tools.registerDocument()`. Agents sharing a workspace and resource owner can look up the winning claim and reconcile its signed outcome before deciding whether a new revision needs approval.
- Use `osuite/buyer-signing` to sign an approval with a buyer-held key and export a tamper-evident evidence bundle for independent offline verification. The bundle links the reviewed input to the workspace proof, resource owner's receipt and audit witness checkpoint. Missing evidence is reported separately.
- Run `osuite coverage check` to find gaps in revocation coverage across hooks, agents and workflows. The command prints JSON and exits nonzero on gaps or read failures. For a covered document claim, the SDK rechecks delegation before dispatch. Revocation stops new calls while authorized readers can still reconcile earlier outcomes.

These features require Node 24 and add no runtime dependencies.

# SDK 2.27.0 release candidate

## Explicit approval redemption

- Governed tools accept `reviewActionId` in the fourth argument of `run` to name a held Studio action from the same journal and operation. If the input or binding changed after that review, the SDK runs a signed Guard check only. A live approval for different terms now returns `BINDING_MISMATCH` and the callback never runs. Unconfirmed conflicts remain `CONFLICT`. Omit the option to keep the original local conflict behaviour.
- Runtime admission and the bundled Codex plugin runtime pass a confirmed `BINDING_MISMATCH` from Studio through with the review ID instead of reporting a generic block.

## Node hooks

Hooks now report their adapter version and Guard failure mode, and mark the end of each turn with `turn_stopped`. Guard's `tool_input` includes only the fields Studio needs for governance configuration holds and read-only observation. It never includes file contents and carries only target lines for patches. The separate `input_summary` omits file bodies by default. Setting `OSUITE_CAPTURE_TOOL_INPUT=full` preserves the original input there for auditing. Governance configuration changes require human review even in observe mode.

This release adds no runtime dependencies.

# SDK 2.26.0 release candidate

## Studio confirmations

- With personal sign-in and confirmations enabled in Studio, propose policy creation, edits and deletion, add exact export pre-approvals, create API keys and request runtime posture changes. Studio still applies eligible tightening changes directly.
- Policy creation and edits accept `--rules` as a JSON object, `--agent-ids` as a JSON array and `--active` as 0 or 1. The CLI sends rules and agent IDs as JSON strings.
- Export pre-approvals require a future UTC `--expires-at` and a lowercase hex fingerprint. Wildcards are forbidden. For policy creation, edits and export pre-approvals, you can also supply a JSON object with `--body`.
- Review each proposal in the same Studio account and workspace and confirm with your passkey. The CLI checks the Studio origin, path and link fragment before displaying or opening a handoff. Use `--no-browser` to open it yourself. A new key's secret appears once in that browser only.
- In a terminal, the CLI waits for the result and reports the affected resource ID when available. Ctrl-C exits 130 without cancelling. Use `osuite confirmations list`, `show ID`, `wait ID` or `cancel ID` to manage your proposals. Proposals expire after ten minutes.
- Without a terminal or with `--no-wait` or `--no-input`, proposals exit 5 and write one JSON object containing `status`, `confirmation_id`, `confirm_url`, `expires_in` and `summary`. When confirmations are disabled, the existing Studio link handoff and exit 5 still apply.

## Approval reviews

`osuite approvals approve ID` and `osuite approve ID` now wait for the existing review in a connected terminal. An allowed review exits 0. Denial or expiry exits 1. The CLI only reads status and never votes. For the previous link-only behaviour, use `--no-wait`. In JSON mode, that handoff includes `review_url` and exits 5.

This release adds no runtime dependencies.

# SDK 2.25.0 release candidate

## Behaviour changes

- For a failed action, `waitForApproval()` throws `ApprovalDeniedError` only on a confirmed denial. Otherwise it throws an `Error` with `code` set to `ACTION_FAILED` for a known failure or `OUTCOME_UNKNOWN` when execution is uncertain. For an unknown outcome, keep the operation ID and check the original resource before taking further action. Expired and cancelled reviews still raise `ApprovalDeniedError`.
- `osuite approvals approve` and its alias `osuite approve` always hand off to Studio and exit 5. The CLI prints a review link without submitting a vote or a reason. JSON output includes `status: "needs_human"` and `review_url` even when selecting fields. Use `--base-url` to override the project or default Studio URL.
- Personal sign-in requires a Studio with personal CLI access enabled. If access is disabled, `osuite auth login` returns `CLI_PERSONAL_AUTH_DISABLED`.
- If Studio lacks personal CLI sign-in, `osuite auth login` returns `CLI_PERSONAL_AUTH_UNAVAILABLE` without touching the credential store. Project access still works with `osuite login`.

## Personal sign-in and workspace access

Sign in with `osuite auth login`, list memberships with `osuite workspace list` and save a default with `osuite workspace use ID`. Use `--workspace ID` or `-w ID` for one command. Access follows your current role. Run `osuite auth logout` to revoke the session.

Ordinary reads, including logs, tamper-evident receipts and decision explanations, use your personal session when signed in and the project key otherwise. Connected amount previews follow the same rule. A failed request never switches identities. Project login, hooks, SDK clients and MCP continue to use project credentials.

The CLI stores personal sessions in the operating system credential store. A missing or locked store, an expired session or an uncertain refresh exits 3. Check both identities with `osuite status` or `osuite doctor`. See `osuite help identities`, grouped help, shell completions and the command registry in `osuite help --json`.

## Governance

- Sign in personally to list agent identities, key metadata and export pre-approvals. With the appropriate role, you can deny an approval, revoke an agent identity, export pre-approval or API key, or raise a runtime's enforcement mode.
- Review the current and proposed posture before updating it. If a concurrent edit conflicts, the CLI shows the difference and exits 1.
- If Studio returns `HUMAN_APPROVER_REQUIRED` or `PASSKEY_REQUIRED`, the CLI exits 5 and preserves `error.code` on stderr in JSON mode. Stop and have a person review the action in Studio. Personal commands that require broader access return `studio_url` and exit 5. The generic API command accepts only GET and HEAD.

## CLI output for scripts

After Studio confirms redemption, `osuite try` writes one acknowledgement line to stdout. Progress, evidence links and the completion message go to stderr. `--quiet` keeps the acknowledgement. With `--json`, read the `output` field of the single result object. Denied, expired and blocked requests leave stdout empty.

`osuite test`, `osuite demo` and `osuite login --test` write decision receipts to stdout and setup progress to stderr. Check the exit code before consuming a result.

## Governed operations

- Derive a stable operation ID with `buildOperationId({ intent, version, sequence })`. Check an ID or a native call offline with `validateOperationId` and `validateInvocation`. Validation errors identify the field separately from the code and message. The CLI exits 2 for an invalid ID.
- Read approval counts, missing votes, release state and decision evidence with `client.getApprovalStatus(actionId)`. Approval alone does not confirm release. Use `explainOperation` to compare the result with local evidence. If the status route returns 404, the explanation reports `source: "local"` only after a successful read of the matching action.
- Preview signed USD amount evidence with `previewAmountMapping`. Check for tools in the same system with display-only amounts or missing mappings before enabling a rule. A connected preview evaluates workspace policies. A local preview runs trusted application mappings offline.

```sh
osuite ids build --intent invoice:42 --version 1 --sequence 1
osuite ids check invoice_42 --json
osuite decisions explain act_123 --json
osuite policies preview-amount --tool billing.pay --system billing --amount 1250 --currency USD --signed
osuite policies preview-amount --local ./registry.mjs --tool billing.pay --amount 1250 --currency USD
osuite doctor --imports --from ./service --json
```

`doctor --imports` resolves every public ESM entry from the selected directory in a child process without `NODE_PATH`. This offline check exits 1 if any entry fails. Running governed tools still requires Node 24 on POSIX. This release adds no runtime dependencies.

## Fixes

- Fixed a race that could cause a false `JOURNAL_PERMISSIONS` error when several processes first opened the same operation journal while SQLite repeatedly removed sidecar files. The SDK checks each path up to eight times and rejects unsafe replacements immediately.
- Concurrent first opens now retry SQLite lock contention for up to five seconds to avoid premature `JOURNAL_BUSY` errors. Ordinary operations keep their configured `busyTimeoutMs`.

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
