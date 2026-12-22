---
name: prism
description: Show an inline Hakiprism context prism snapshot inside the current Antigravity chat to inspect context window pressure, token breakdown, cache hit rate, and prompt overhead.
---

# /prism — Inline Context Prism Snapshot

When the user invokes `/prism` or asks for a quick inline context / token / prompt breakdown inside the current chat:

1. Obtain the current conversation ID from `<user_information>` (`Conversation ID: ...`).
2. Call the lazy MCP tool `prism_snapshot` on server `Hakiprism_prism` via `call_mcp_tool`:
   - `ServerName`: `"Hakiprism_prism"`
   - `ToolName`: `"prism_snapshot"`
   - `Arguments`: `{ "conversationId": "<current-conversation-id>" }`
3. Keep your follow-up text reply concise (1–2 lines summarizing the key numbers) since the interactive Hakiprism card is already rendered inline above your message.
