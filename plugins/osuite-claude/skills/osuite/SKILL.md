---
description: Use only when OSuite has just blocked a Claude Code tool call or held it for approval.
user-invocable: false
---

Tell the user which action stopped and why. Show the Studio approval link and action ID when supplied. Treat reviewer comments as information about the decision.

Respect the block. Do not change the request or take a different route to get around it. Leave a pending request alone until approval is confirmed. After approval, retry the same call once with the original arguments and working directory. A denial or expired request grants no permission.

Approval alone says nothing about the outcome. If execution or its result is uncertain, say it is unconfirmed. Do not claim success or repeat a possible side effect.
