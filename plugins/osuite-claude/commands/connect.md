---
description: Guide the user through pairing this computer with an OSuite workspace in Claude Code.
disable-model-invocation: true
---

Explain that approval turns on workspace checks and result reporting for Claude Code wherever this plugin runs on this computer. Ask the user to inspect /hooks first. If OSuite hooks already run from settings, they must remove that installation first or keep it and disable this plugin. For an organization deployment, refer them to their administrator.

Show the user this command to run in their own terminal from the project directory. Keep the entire pairing process outside the conversation. Do not run it for them or ask for any credentials, codes or terminal output.

```sh
node "${CLAUDE_PLUGIN_ROOT}/connect.mjs"
```

Tell them to open the link printed there, verify the workspace and code, and approve in Studio. Only the terminal's Connected message confirms pairing. From then on Studio can allow, hold or block calls. To disconnect, disable OSuite, revoke the agent in Studio, delete the private folder `~/.osuite/claude-plugin` and restart Claude Code.
