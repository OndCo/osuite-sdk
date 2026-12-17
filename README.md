# OSuite SDK And Hooks

Dependency-free runtime clients for governing consequential agent actions.
This repository contains the public MIT-licensed SDK, Node Hook sources, Codex
plugin assets and standalone tests. It does not contain OSuite Studio's commercial
application, customer records, credentials or unrelated research source.

## Quick Path For Coding Agents

For one governed resource write, start with the [SDK quick path](sdk/README.md#quick-path-for-coding-agents).
Save a stable business operation ID. Pass the confirmed Studio `action_id` as
the resource's `decision_id`. Stop if Studio cannot create or return the action
record. Never invent a decision ID.

## CLI in this checkout

See the [CLI command guide](sdk/README.md#cli) for personal sign-in,
workspace selection and governance. With confirmations enabled, use
`osuite confirmations list` to find [proposed changes](sdk/README.md#confirming-changes-in-studio)
and `osuite confirmations wait ID` to resume waiting for a decision.
Run `node sdk/cli.js help --json` for
the command registry. Personal sign-in requires a Studio with the feature
enabled. Project login and runtime enrollment remain separate.

## Start

Version 2.14.0 is [published on npm](https://www.npmjs.com/package/osuite/v/2.14.0)
through the trusted publisher, with verified registry signature and provenance.
It adds explicit
[evidence-bound native recovery](sdk/GOVERNED_RECOVERY.md) on Node 24/POSIX.
It requires an application-owned resource adapter installed before the original
call and fresh authorization. It does not silently retry ordinary tool calls or
guarantee exactly-once effects for arbitrary resources. Confirm availability with
`npm view osuite@2.14.0 version`; a source release alone is not npm publication.

Version 2.13.0 is [published on npm](https://www.npmjs.com/package/osuite/v/2.13.0)
through the trusted publisher. It adds explicit `doctor --runtime sdk|mcp`
connection diagnostics and fixes credential-file/recovery handling. The
diagnostic does not execute tools, install a Hook, enable controlled transfers
or attest a complete customer workflow.

For hosted Studio, install Node.js and Git on the client, then run from the
project you intend to connect. You do not need to install the Studio server.
Select SDK or MCP explicitly; these paths do not install local hooks:

```sh
npx osuite@2.14.0 connect sdk
npx osuite@2.14.0 doctor --runtime sdk
# For an MCP connection instead:
npx osuite@2.14.0 connect mcp
npx osuite@2.14.0 doctor --runtime mcp
```

Finish Studio approval and return to the original terminal for delivery and
acknowledgement. Preserve recovery files and the original project/runtime;
approval alone does not mean the connection is ready. Native-tool wrappers
still require Node 24/POSIX, a trusted mapping and a durable journal.

Version 2.12.0 adds the explicit Node 24
[`osuite/controlled-transfers`](sdk/CONTROLLED_TRANSFERS.md) entry. Its deployment
qualification is incomplete: the server feature and workspace gates must remain
closed until separately qualified. It does not enable a Hook, enroll existing
clients, or provide a bank/blockchain settlement integration.

Version 2.12.0 is [published on npm](https://www.npmjs.com/package/osuite/v/2.12.0)
through the trusted publisher. Its [versioned release](https://github.com/OndCo/osuite-sdk/releases/tag/v2.12.0)
includes the same verified archive. `npm view osuite version` reports the current
registry version; publishing source alone is not proof of npm availability.
To test this source without replacing a globally installed CLI:

```sh
node /absolute/path/to/osuite-sdk/sdk/cli.js connect
node /absolute/path/to/osuite-sdk/sdk/cli.js doctor
node /absolute/path/to/osuite-sdk/sdk/cli.js try
```

Run those commands from a project you intend to connect. Connection requires
Studio approval. The harmless `try` walkthrough needs a signed-in human review;
it does not execute an arbitrary shell command. Existing disabled/custom hooks
are preserved. Do not interpret a direct diagnostic as proof of full host coverage.

For optional local-agent setup, use `npx osuite@2.14.0 connect`. A version-pinned
Homebrew formula is documented in [release instructions](RELEASING.md). A formula
in this repository is an Ond-maintained tap, not Homebrew core endorsement.

## Inspect And Test

```sh
npm ci
npm run verify:source
npm test
npm run test:compat
# Node 24/POSIX only:
npm run test:governed-tools
```

Contributor tests use Node 20.19+ because of Vitest. The shipped SDK has no npm
runtime dependencies and targets Node 18+. A separate built-in test runner checks
Node 18 compatibility, independent of Vitest. The opt-in `osuite/governed-tools`
entry requires Node 24/POSIX; it preserves supported native calls and recovers
held operations without automatically repeating possibly sent effects. See the
[native-tool integration guide](sdk/GOVERNED_TOOLS.md). CI records the actual
tested Node and operating-system combinations; it does not certify untested
vendor hosts.

Version 2.11.1 defaults handled Hook guard failures to blocking, separates
service outages from rejected or malformed requests, retains rejection across
posture-cache reuse, and adds same-ID recovery guidance. Explicit optional
non-strict outage allowances are ungoverned, not approvals. See the
[failure-handling boundary](sdk/README.md#failure-handling-in-2111); this does not
change what a vendor host does when its Hook process crashes or times out.

Version 2.11.2 corrects concurrent atomic state replacement,
bounded journal contention and admission aging during local durable I/O. It
does not replay action POSTs, native effects or uncertain operations. The
immutable 2.11.1 package does not include these follow-up changes. Upgrade
explicitly and retain existing business operation IDs and durable journals;
an uncertain operation must not be recreated or automatically resent.

`source-manifest.json` lists the reviewed files and SHA-256 of their exact bytes.
It is an inventory, not a cryptographic publisher signature or authorization.
The Codex bundle can be reproduced with `npm run build:plugin`; tests compare
the generated result with the checked-in bundle.

See [SDK documentation](sdk/README.md), [security reporting](SECURITY.md),
[contribution guidance](CONTRIBUTING.md) and [release controls](RELEASING.md).

## Offline receipt verification

Use SDK 2.23.0 on a current Node 24 LTS release to issue and verify Ambit
receipts offline. The CLI also verifies Studio hybrid artifacts with trusted
public keys and older Studio receipt files with their original trust inputs.
See [the receipt guide](sdk/RECEIPTS.md) for the exact commands.

## Boundary

OSuite separates proposed action identity, current authorization, admission and
execution evidence. A model's success message, a cached approval, a tool name or
a completed installation is not proof that an effect was authorized. Cooperative
Hooks cannot close direct resource/credential bypasses on their own. Unknown
post-dispatch outcomes must be reconciled, not silently retried.

Project: <https://ond.cc/osuite>. Studio: <https://studio.osuite.ai>.
