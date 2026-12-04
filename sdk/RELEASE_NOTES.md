# SDK 2.18.0 release notes

- Reopen the same governed tools journal and call `reconcile` to read an authenticated owner closure.
- Opt in with `ownerReceipt.schemaVersion` set to `osuite.native_owner_receipt.v2`. A committed closure includes the owner's reference. An absent closure requires a complete scoped read and a resource-side write fence.
- Verify the tamper-evident Studio export offline with `verifyNativeOwnerClosure` and the owner's public key.
- The SDK keeps the original dispatch fence and returns `unknown` for incomplete, invalid or timed-out reads. Existing v1 receipts remain readable.

Use Node 24 on POSIX for the governed tools runtime. Use a Studio version
that supports v2 owner closure. See [native tool configuration](GOVERNED_TOOLS.md#reconcile-with-the-resource-owner).
