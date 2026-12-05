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
