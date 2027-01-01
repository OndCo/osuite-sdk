# OSuite SDK

An AI agent asks before it acts. You approve one exact action, it runs once, and you get a receipt anyone can check offline.

This repository holds the `osuite` npm package: the SDK, the command line and the hooks for Claude Code, Codex and Cursor. It is MIT licensed and has no runtime dependencies. [OSuite Studio](https://studio.osuite.ai), where people set the rules and approve, is a separate service.

## Connect an agent

Run this in your project:

```sh
npx osuite@latest connect claude
npx osuite@latest doctor
```

Use `codex`, `cursor`, `sdk` or `mcp` in place of `claude`. Your browser opens once so you can approve the connection. `doctor` then says whether everything is in place. The [guide](https://docs.osuite.ai/docs/getting-started/connect) shows each step.

## Use the Claude Code plugin instead

If you prefer plugins, run these in Claude Code:

```text
/plugin install osuite --marketplace OndCo/osuite-sdk
/osuite:connect
```

Use the plugin or `connect claude`, not both. The [plugin page](plugins/osuite-claude/README.md) lists what it runs, what it sends and how to remove it.

## Review calls to an MCP server you already use

```sh
npx osuite@latest connect mcp
npx osuite@latest mcp-proxy -- npx -y your-mcp-server
```

Run the first line once, then point your MCP client at the second. OSuite sees each tool call before the server does. See [the mcp-proxy section](sdk/README.md#review-calls-to-an-existing-mcp-server) for HTTP servers and web clients.

## Ask from your own code

Start with the [quick path](sdk/README.md#quick-path-for-coding-agents) for one governed write. Two rules matter most:

- Give each business operation a stable ID and keep it.
- If Studio does not return an action record, stop. Never make up a decision ID.

Refund and transfer templates that read the result back from Stripe, Shopify, Mollie, Modern Treasury, Dwolla and Paystack are listed in the [SDK guide](sdk/README.md).

## Check a receipt without an account

```sh
npx osuite@latest receipt emit --synthetic refund --signature ed25519 --out refund
npx osuite@latest receipt verify refund/receipt.json --trust refund/trust.json --evidence-map refund/evidence-map.json
```

The [receipt guide](sdk/RECEIPTS.md) covers real receipts and hybrid signatures, which need Node.js 24.

## What this cannot do

- Hooks only see calls that pass through them. If an agent holds a credential and can reach the system another way, close that path too.
- A model that says it succeeded, an old approval or a finished installation does not show that an action was allowed.
- When a reply is lost, look up the first attempt before you try again. OSuite holds such an action for a person and does not resend it.

## Which Node.js

| What you use | Node.js |
| --- | --- |
| SDK, command line and hooks | 18 or later |
| `osuite/governed-tools` and `osuite/controlled-transfers` | 24, on macOS or Linux |
| Tests in this repository | 20.19 or later |

## Work on this repository

```sh
npm ci
npm run verify:source
npm test
npm run test:compat
npm run test:connect          # Git, also on Windows
npm run test:governed-tools   # Node.js 24 on macOS or Linux
```

To try this source without replacing an installed copy, run `node /path/to/osuite-sdk/sdk/cli.js` in place of `osuite`.

`source-manifest.json` lists every reviewed file with the SHA-256 of its exact bytes. It is an inventory, not a signature. `npm run build:plugin` rebuilds the Codex plugin and `node scripts/build-claude-plugin.mjs` the Claude Code plugin. The tests compare both with the copies here.

## More

- [What changed in this version](sdk/RELEASE_NOTES.md) and [earlier releases](https://github.com/OndCo/osuite-sdk/releases)
- [Command line](sdk/README.md#cli) and [confirming changes in Studio](sdk/README.md#confirming-changes-in-studio)
- [Report a security problem](SECURITY.md), [contribute](CONTRIBUTING.md) and [how we release](RELEASING.md)
