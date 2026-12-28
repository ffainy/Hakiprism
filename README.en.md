<div align="center">
  <img src="./assets/logo.svg" alt="Hakiprism Logo" width="112" height="112" />
  <h1>Hakiprism</h1>
  <p><em>Refract every Antigravity conversation into a clear context prism — token spend, prompt budget, file and command footprints, and multi-agent fleets at a glance.</em></p>
  <p><a href="./README.md">简体中文</a> · <strong>English</strong></p>
</div>

When you are tuning models, rewriting prompts, or watching context pressure, the most unsettling part is not knowing how many tokens this turn really burned — or who ate them. **Hakiprism** (`Haki` + `prism`) is the third member of the **Haki\*** family alongside **Hakiaura** (UI/themes/mascot) and **Hakimem** (cross-session memory). Built natively for Antigravity (App 2.0) with zero CDP, it never touches DevTools/CDP or host DOM internals: it reads Antigravity's local conversation data and Language Server state directly, refracting cross-session usage, the live conversation prism, prompt budget audits, file/command activity, and multi-agent fleets into clear engineering insights. For a quick look mid-chat, type `/prism` in any conversation to render an inline context snapshot right inside the chat.

---

## What It Brings

- **Global Full-Page Overview (`MCP App · global`)**: Range switching (`Today` / `7D` / `30D` / `All`) and a Desktop / CLI source filter (read-only inclusion of Antigravity CLI sessions); a 6-metric KPI bar (total tokens, cache hit rate, sessions & turns, tool executions, active duration, reference API value), stacked / iceberg daily token usage chart, clickable 16-week activity heatmap and 15-minute punch card, token-mix donut with top-5 model distribution, top tools/MCP, top skills, top shell programs, and an FTS5 searchable session wall with in-place drill-down. When the Language Server exposes quota data, it also shows hatched depletion forecasts and a reset-cycle view (5h / weekly slices and model breakdown), plus a dedicated Request Log view (date/model/cache-tier/source filters, TTFT, overall vs streaming TPS, per-request cost) and local pricing overrides.

- **Active Session Cockpit (`Sidecar · AUX_PANE`)**: Automatically locks onto the active `conversationId` (with `assets/toolbar-icon.svg` ready for Hakiaura top-bar pinning) and does visibility-aware 2.5s ETag live refresh while running; Context / Token / Timing stat cards, hot/warm/cold cache health with cold-start recovery trajectory, alert banner (HTTP 429 / retries / long first-token or tool waits), a six-band current context prism bar (system prompt, tool schemas, user input, injected/skills, thinking/reply, tool results), and an interactive zoomable/pannable Step/Turn total and delta SVG timeline with cache %, TTFT, TPS, and model-time overlays plus milestones for compaction checkpoints, subagent/swarm events, and tool exit codes.

- **Request Log & Post-Compaction Sync**: Both per-session and global request logs; post-compaction usage syncs immediately via a revision-keyed cached host state stream; host-reported `maxContextTokens` is the sole pressure denominator with model catalog kept as annotation only.

- **`agy` CLI Status Line Adapter**: `scripts/statusline.mjs` follows the official statusLine contract with conservative context, current-request cache share (with reason codes), and quota buckets, plus preview, install, status, and safe reversible uninstall — see [docs/CLI.md](docs/CLI.md).

- **Context DNA Browser & AGY Prompt Budget Audit**: A reading-order DNA spectrum strip, paginated category browser, and lazy full-step expansion; read-only protobuf decoding of the latest `gen_metadata` combines exact host `GetTokenBase` data with host tokenGroups to break down system prompt, tool schemas, global and plugin rules (`AGENTS.md`), system prompt sections, injected skills, and MCP servers — showing exactly what consumes the fixed prompt budget.

- **File Activity, Command History & Multi-Agent Fleet**: Aggregated Read / Write / Edit / Search counts with estimated `+added/-removed` lines and inline file preview that blocks sensitive credential files; shell command execution log and program distribution (success / failure / background, exit codes, output preview); subagent family tree with combined task totals and reference cost, Swarm board view, and cross-session drill-down.

- **Inline Chat Snapshot (`/prism`)**: Run `/prism` in any conversation to render the current context prism snapshot card above the message via `prism_snapshot`, inspecting context pressure, token breakdown, cache hit rate, and prompt overhead on the spot.

- **Bilingual UI & Dual-Theme Live Sync**: Ships with **English** and **简体中文** (`zh-CN`) locales, switchable at runtime with `<html lang>` kept in sync; responds to both native Antigravity theme events and Hakiaura's `hakiaura-theme-vars` live theme bridge across dark/light themes and modern CSS color spaces.

---

## Installation & Technical Overview

- **Requirement**: Node.js `>= 22.5` (pure ESM + built-in `node:sqlite`; zero runtime npm dependencies and zero native compilation on the backend; the frontend uses Preact + TypeScript + esbuild at build time only).

- **Validate, Build & Test**:

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm validate    # equivalent to agy plugin validate --strict .
```

- **Local Development Mounting**: `dist/` and `sidecars/prism/public/` are build artifacts (gitignored); run `pnpm build` after cloning. Then point `~/.gemini/config/plugins.json` directly at the parent directory (avoid `mklink /J` on Windows, as Antigravity Language Server skips NTFS Junctions):

```json
{
  "entries": [
    {
      "path": "G:/_dev",
      "include_only": ["Hakiprism"]
    }
  ]
}
```

You can also run `agy plugin install .` to install it into the local Antigravity global plugins directory.

- **Reloading After Edits**:
  - After editing `src/ui/`: run `pnpm build` and reopen the panel/view (no app restart required).
  - After editing `scripts/mcp-server.mjs`: reload `Hakiprism_prism` in MCP settings or run `RefreshMcpServers`.
  - After editing `sidecars/prism/main.mjs`: toggle the plugin off/on or restart Antigravity to restart the sidecar process.

- **Repository Layout** (one shared Preact view layer compiled by esbuild into Sidecar and MCP App transports):
  - `src/core/`: Pure Node.js data engine — `paths`, `pricing`, `summaries`, `transcript`, `ls-client`, `proto-wire`, `activity`, `index-db`, `quota`, `rate-quality`, `cli-usage`, `alerts`, `cache-health`, `context-ref`, `service`
  - `src/ui/`: Shared Preact + TypeScript UI — split transports (`transport-sidecar.ts`, `transport-mcp.ts`), theme bridge (`theme-sync.ts`), i18n (`i18n/`, where `zh-CN.ts` is type-checked against every key in `en.ts`), and view components
  - `scripts/`: `build.mjs` (dual `esbuild` pipeline producing both the Sidecar static UI and single-file MCP App HTML), `mcp-server.mjs` (zero-dependency stdio MCP server), and `statusline.mjs` (`agy` CLI status line adapter)
  - `sidecars/prism/`: `sidecar.json` and `main.mjs` (`sidecar_sdk` HTTP API, ETag, `/healthz` watchdog)
  - `skills/prism/SKILL.md`: the `/prism` inline snapshot skill
  - `tests/`: `node:test` unit, integration, and 360-step stress tests
  - `assets/`: plugin logo `logo.svg` and Hakiaura top-bar icon `toolbar-icon.svg`

- **MCP Tools & Skill**: `prism_open` (open the global overview, optionally jumping straight to a `conversationId`), `prism_snapshot` (render an inline context snapshot card in the current chat), `prism_query` (app-only internal query dispatcher); skill `/prism`.

- **Bundle Size & Lazy Loading**: Sidecar static UI is about 201 KB and the self-contained MCP App HTML about 712 KB; the local WAL incremental index lives at `${PLUGIN_DATA}/hakiprism-index.db` (default `~/.gemini/config/plugin-data/hakiprism/hakiprism-index.db`), with a bounded 3-session LRU detail cache (5-minute idle eviction) and zero background polling when hidden or idle; transcript scanning resumes incrementally from byte offsets in 64 KiB chunks (25ms time-gated yields) and automatically rescans on rewind or truncation; SQLite migrations upgrade in place inside `BEGIN IMMEDIATE` while preserving sibling tables.

- **Interface Language (i18n)**: UI copy lives in `src/ui/i18n/en.ts` and `src/ui/i18n/zh-CN.ts` via `t('key', { vars })`; fixed strings from the core engine are mapped to localized copy at render time in `src/ui/i18n/core-text.ts`. The initial locale is resolved in this order:

  1. `?lang=zh` / `?lang=en` query parameter (normalizing `zh-*` / `en-*`)
  2. `hakiprism.locale` in `localStorage`
  3. Browser `navigator.language` (falls back to `en`)

- **Environment Variables**: `HAKIPRISM_DATA_DIR` (overrides the plugin data directory, falling back to `PLUGIN_DATA`), `HAKIPRISM_AGY_ROOT` (default `~/.gemini/antigravity`), `HAKIPRISM_AGY_CLI_ROOT` (default `~/.gemini/antigravity-cli`), `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` (Language Server RPC, default `127.0.0.1:5387`), `HAKIPRISM_APP_HTML` (overrides the MCP App HTML path).

- **Data Accuracy Boundaries**:
  - **Exact host ground truth**: Input / cache-read / cache-write / output tokens, thinking vs. response output split (via local LS RPC), TTFT, response-only streaming TPS (anomalous samples quarantined), parallel-tool wall-clock union, exit codes, compaction checkpoints, and subagent parent-child links.
  - **Approximate (`≈`)**: Sub-block token attribution inside system prompts and messages (aligned to provider totals) and reference equivalent API cost estimates.
  - **Host retention boundary**: Antigravity retains the full system prompt and tool schema blobs only on the latest `gen_metadata` row of `conversations/<id>.db`; historical turns remain inspectable via `transcript*.jsonl` and LS metadata.
  - **Single context-denominator rule**: The host-reported `maxContextTokens` for the current request is the sole authoritative denominator for window pressure percentages. Provider window limits (e.g., Gemini 1M, Claude 4.6/5.5 `1M` reference label, GPT-OSS 120B 128K) are shown only as annotations; when the host omits or returns an invalid limit the percentage stays `—`, and switching models never carries over the prior model's limit.

- **Documentation**: metric definitions and boundaries in [docs/METRICS.md](docs/METRICS.md), long-conversation & storage guarantees in [docs/ROBUSTNESS.md](docs/ROBUSTNESS.md), and the `agy` CLI status line adapter in [docs/CLI.md](docs/CLI.md).

---

## Credits

- **The Haki\* family**: [Hakiaura](https://github.com/ffainy/Hakiaura) (Antigravity UI / themes / mascot suite) and [Hakimem](https://github.com/ffainy/Hakimem) (cross-session global memory plugin) are Hakiprism's two siblings. Live light/dark sync hooks into Hakiaura's `hakiaura-theme-vars` theme bridge, and `assets/toolbar-icon.svg` follows Hakiaura's top-bar pinning spec; the prompt budget audit also recognizes Hakimem's `SessionStart` / `PreInvocation` injections and reflection blocks.
