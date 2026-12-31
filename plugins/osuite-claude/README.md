# OSuite for Claude Code

OSuite checks Claude Code tool calls against your team’s workspace rules. A rule can allow a call, block it or require someone’s approval.

Claude Code runs the plugin’s Node.js scripts when a session starts, before and after each tool call (including failures), and when a turn ends. Before pairing, the hooks send nothing, write no records and let calls through.

## Install and connect

You need Claude Code 2.1.295 or later, Node.js 18 or later, and Git. Run this in Claude Code.

```text
/plugin install osuite --marketplace OndCo/osuite-sdk
```

Check `/hooks` first. If `osuite setup` already installed hooks, keep those and disable the plugin, or remove them before pairing. Ask your administrator about managed hooks.

Run `/osuite:connect`. Follow the instructions in your terminal. Open the link, check the workspace and code, then approve in your browser. Wait for “Connected” in the terminal. If interrupted, run `/osuite:connect` again. Never paste keys into chat.

Pairing sends the runtime, plugin version, installation and agent IDs, computer scope and installation path to [OSuite Studio](https://studio.osuite.ai). The script polls Studio for approval and confirms key delivery. It saves your API key, signing key and settings in `~/.osuite/claude-plugin/connection.json`. It uses a lock file and adds local Git ignore rules. A pending file can hold device and acknowledgement tokens.

## What does Studio receive?

The API key authenticates requests. Signing happens locally. The plugin fetches workspace rules and approval decisions. It sends session, agent and tool IDs, policy checks, action records and result summaries. It sends no raw tool output and never opens chat transcripts.

Checks can include full commands, paths (including your home directory), search terms, URLs, arguments, input digests and payment codes. The plugin can read package scripts, Git metadata and MCP configuration. Studio may receive scripts, repository, branch, commit and server details.

When the plugin shortens a large payment call, Studio receives the payee, the recipient’s account, the amount and the currency of each payment. Notes stay out. Edits usually appear as lengths and hashes. Rules can request specific MCP arguments. Full input capture sends more detail. Keep secrets out of tool arguments. The plugin stores cached rules, pending reviews and receipts in temporary storage.

## What if Studio is unreachable?

The plugin blocks new calls. Unreadable credentials, incomplete pairing or duplicate OSuite hooks also block calls. You can still end the turn. An unconfirmed action may already have taken effect.

## Disconnect and uninstall

Disable OSuite in `/plugin`. Revoke the agent in Studio. Delete `~/.osuite/claude-plugin`, including any pending file, and restart Claude Code. To uninstall, remove OSuite in `/plugin`. Uninstalling alone leaves credentials and earlier records in place.

[Privacy policy](https://ond.cc/privacy) · [Support](mailto:support@osuite.ai)
