# Hakiprism

Native, zero-CDP context prism and diagnostics plugin for **Antigravity (App 2.0)** — the third member of the **Haki\*** family alongside **Hakiaura** (UI/themes/mascot) and **Hakimem** (cross-session memory).

Hakiprism refracts Antigravity conversations into clear engineering insights without touching DevTools/CDP or host DOM internals:

- **Global Full-Page Overview (`MCP App · global`)**: Range switching (`Today` / `7D` / `30D` / `All`), 6-metric KPI bar, stacked daily token usage chart, clickable 16-week activity heatmap, Hakiaura element-colored model distribution, 3D cross-filtering (Tools/MCP, Skills, Shell Programs), and FTS5 searchable session wall with in-place drill-down.
- **Active Session Cockpit (`Sidecar · AUX_PANE`)**: Automatically locks onto the active `conversationId` (with `assets/toolbar-icon.svg` ready for Hakiaura top-bar pinning), visibility-aware 2.5s ETag live refresh while running, Context/Token/Timing stats, six-band current context prism bar, and interactive Step/Turn Total/Delta SVG timeline with metric overlays and milestones.
- **Context DNA Browser & AGY Prompt Budget Audit**: Reading-order DNA spectrum strip, paginated category browser with lazy full-step expansion, and read-only protobuf decoding of the latest `gen_metadata` to rank global rules, plugin `AGENTS.md` files, system prompt sections, skills, and tool schemas.
- **File Activity, Commands & Multi-Agent Fleet**: Aggregated Read/Write/Edit/Search counts with estimated `+added/-removed` lines (native MCP `toggle-aux-pane` `fileView` + safe inline preview fallback blocking sensitive files), shell command history & program distribution, Subagent family tree, and Swarm board view.
- **Inline Chat Snapshot (`/prism`)**: Run `/prism` inside any chat to render an inline context prism view via `prism_snapshot`.

## Architecture & Footprint

- **Zero runtime npm dependencies on the backend**: Pure Node.js (`node:sqlite`, `node:http`, minimal protobuf wire decoder, zero-dependency stdio MCP server).
- **Single frontend, split-transport dual build (`esbuild`)**: TypeScript + Preact + modern CSS (`oklch()`, native Nesting, `@container`), outputting:
  - Sidecar static UI (`sidecars/prism/public/`): ~94 KB
  - Self-contained MCP App HTML (`dist/mcp-app.html`): ~604 KB
- **Live dual-theme sync**: Responds to both native Antigravity theme events and Hakiaura's `hakiaura-theme-vars` live theme bridge across dark/light themes and modern CSS color spaces.
- **Strict lazy loading**: Incremental WAL summary cache in `${PLUGIN_DATA}/hakiprism-index.db`, bounded 3-session LRU detail cache (5 min idle eviction), zero background polling when hidden or idle.

## Repository Layout

- `src/core/`: Pure Node.js data engine (`paths`, `pricing`, `summaries`, `transcript`, `ls-client`, `proto-wire`, `activity`, `index-db`, `service`)
- `src/ui/`: Shared Preact + TypeScript UI, split transports (`transport-sidecar.ts`, `transport-mcp.ts`), theme bridge (`theme-sync.ts`), i18n (`i18n/`), and view components
- `scripts/`: `build.mjs` (dual `esbuild` pipeline) and `mcp-server.mjs` (stdio MCP server)
- `sidecars/prism/`: `sidecar.json` and `main.mjs` (`sidecar_sdk` HTTP API + ETag + `/healthz` watchdog)
- `skills/prism/SKILL.md`: `/prism` inline snapshot skill
- `tests/`: `node:test` unit, integration, and 360-step stress tests

## Internationalization (i18n)

The UI ships with **English** and **简体中文** (`zh-CN`) locales. The active locale is resolved in this order:

1. `?lang=zh` / `?lang=en` query parameter
2. `hakiprism.locale` value in `localStorage`
3. Browser `navigator.language` (falls back to `en`)

Use the language pill in the header to switch at runtime; the choice is persisted and `<html lang>` is updated automatically. UI copy lives in `src/ui/i18n/en.ts` and `src/ui/i18n/zh-CN.ts` via `t('key', { vars })` from `src/ui/i18n/index.ts` (`zh-CN.ts` is type-checked against every key in `en.ts`). Fixed strings returned by the core engine are mapped to localized copy at render time in `src/ui/i18n/core-text.ts`.

## Development & Verification

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm validate
```

## Local Mounting

Mount the source directory directly via `~/.gemini/config/plugins.json` (add `"Hakiprism"` under `entries[].include_only` pointing to the parent directory such as `G:/_dev`), then run `pnpm build`.

- After editing `src/ui/`: run `pnpm build` and reopen the panel/view (no app restart required).
- After editing `scripts/mcp-server.mjs`: reload `Hakiprism_prism` via MCP settings or `RefreshMcpServers`.
- After editing `sidecars/prism/main.mjs`: toggle the plugin off/on or restart Antigravity to restart the sidecar process.

## Data Accuracy Boundaries

- **Exact host ground truth**: Input / cache-read / output tokens, thinking vs. response output split (via local LS RPC), TTFT, streaming TPS, tool wall-clock durations, exit codes, checkpoints, and subagent parent-child links.
- **Approximate (`≈`)**: Sub-block token attribution inside system prompts and messages (aligned to provider totals) and reference equivalent API cost estimates.
- **Host retention boundary**: Antigravity retains full system prompt and tool schema blobs only on the latest `gen_metadata` row of `conversations/<id>.db`; historical turns remain inspectable via `transcript*.jsonl` and LS metadata.
