# Hakiprism

Native, zero-CDP context prism and diagnostics plugin for **Antigravity (App 2.0)**.

Hakiprism refracts your Antigravity conversations into clear engineering insights without touching DevTools/CDP or host DOM internals:

- **Global Full-Page Overview (`MCP App · global`)**: Cross-session KPIs, daily token trends, 16-week clickable activity heatmap, Hakiaura element-colored model distribution, 3D cross-filtering (Tools/MCP, Skills, Shell Programs), and FTS5 searchable session wall with in-place drill-down.
- **Active Session Cockpit (`Sidecar · AUX_PANE`)**: Automatically locks onto the active conversation ID with visibility-aware ETag live updates while running, Context/Token/Timing stats, six-band current context prism bar, and interactive Step/Turn Total/Delta SVG timeline.
- **Context DNA Browser & AGY Prompt Budget Audit**: Reading-order DNA spectrum strip, paginated category tree with lazy full-step expansion, and read-only protobuf decoding of the latest `gen_metadata` to rank global rules, plugin `AGENTS.md` files, system prompt sections, skills, and tool schemas.
- **File Activity, Commands & Multi-Agent Fleet**: Aggregated Read/Write/Edit/Search counts with estimated `+added/-removed` lines (native `toggle-aux-pane` preview in MCP App + safe inline preview fallback), shell command history & program breakdown, Subagent family tree, and Swarm board view.
- **Inline Chat Snapshot (`/prism`)**: Trigger `/prism` inside any chat to render a compact inline context prism card.

## Architecture & Footprint

- **Zero runtime npm dependencies on the backend**: Pure Node.js (`node:sqlite`, `node:http`, minimal protobuf wire decoder, zero-dependency stdio MCP server).
- **Single frontend, dual build (`esbuild`)**: TypeScript + Preact + modern CSS (`oklch()`, native Nesting, `@container`), outputting both the lightweight Sidecar bundle (`sidecars/prism/public/`) and self-contained MCP App HTML (`dist/mcp-app.html`).
- **Strict lazy loading**: Incremental WAL cache in `${PLUGIN_DATA}/hakiprism-index.db`, bounded 3-session LRU detail cache, zero background polling when idle or hidden.

## Development

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm validate
```

## Local Mounting

Add `"Hakiprism"` to `~/.gemini/config/plugins.json` under `entries[].include_only` pointing to your local source parent directory (for example `G:/_dev`), then build once with `pnpm build`.

## Data Accuracy Boundaries

- **Exact host ground truth**: Input / cache-read / output tokens, thinking vs. response output split (via local LS RPC), TTFT, streaming TPS, tool durations, exit codes, checkpoints, and subagent parent-child links.
- **Approximate (`≈`)**: Sub-block token attribution inside system prompts/messages (aligned to provider totals) and reference equivalent API cost estimates.
- **Host retention boundary**: Antigravity retains full system prompt and tool schema blobs only on the latest `gen_metadata` row of `conversations/<id>.db`; historical turns remain inspectable via `transcript*.jsonl` and LS metadata.
