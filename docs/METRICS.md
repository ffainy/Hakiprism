# Hakiprism Metric Boundaries & Definitions

This document is the canonical reference for every number Hakiprism displays. Where the host or provider does not supply a value, Hakiprism shows `—` (or `null` in JSON) instead of fabricating `0`.

## 1. Token accounting & cache hit rate

- **Prompt inputs are split into three additive counters**:
  - `inputTokens` — uncached input tokens (Antigravity `ModelUsageStats.inputTokens` is uncached input only; `cacheRead > input` is observed in real sessions).
  - `cacheReadTokens` — cache-hit input tokens.
  - `cacheWriteTokens` — cache-creation input tokens (read from transcript `cache_write_tokens` / LS `usage.cacheWriteTokens`).
- **Total input / current context occupancy** = `inputTokens + cacheReadTokens + cacheWriteTokens`.
- **Cache hit rate** = `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`, expressed as a percentage rounded to 1 decimal place. If the denominator is `0`, the value is `null` (`—`), never `0%`.
- **Output split**: `outputTokens = thinkingOutputTokens + responseOutputTokens` when the LS split is available; otherwise estimated from transcript thinking/reply/tool-call lengths and marked approximate.
- **Cache tiers** (request log & cache health): `hot >= 90%`, `warm >= 50%` and `< 90%`, `miss < 50%` (fraction form: `0.90`, `0.50`). A zero denominator yields `null`, not `miss`.
- **Cold-start recovery**: `measuredRequests >= 2 && firstHitRate < 0.2 && (sessionHitRate ?? latestHitRate) >= 0.2`. `turnTrajectory` keeps the most recent 20 turns (chronological), weighted by prompt tokens.

## 2. TPS, TTFT & timing quarantine

- **TTFT** (`ttftMs`) and **streaming duration** (`streamingMs`) come from local Language Server metadata (`GetCascadeTrajectoryGeneratorMetadata`). Transcripts without LS metadata leave timing fields `null`.
- **TPS numerator** prefers `responseOutputTokens` (thinking tokens are usually generated before TTFT and are excluded from streaming duration). Fallbacks: `max(0, outputTokens - thinkingOutputTokens)`, then `outputTokens` (basis marked `response` vs `all-output`).
- **Streaming TPS** = `responseTokens / (streamingMs / 1000)`.
- **Eight quarantine reasons** (`src/core/rate-quality.mjs`, `RATE_VERSION = 3`) isolate unreliable TPS while preserving token counts, cache rates and TTFT:
  1. `token-scope` — output split out of bounds (e.g., response + thinking > output).
  2. `duplicate-scope` — same `responseId`/`messageId` with contradictory usage signatures.
  3. `retry-scope` — `retryInfos` has >= 2 attempts with usage records whose output counts disagree (a single attempt is not a retry).
  4. `short-tool-window` — tool-only call (no text reply) with `duration < 1s`, `ttft >= 2s`, `ttft / duration >= 20`.
  5. `buffered-tail-flush` — response delivered in `< 1.5s` representing `< 6%` of total duration with `outputTokens >= 500` (flagged `isBufferedTail` and excluded BEFORE MAD baseline fitting).
  6. `auxiliary-step` — internal compaction/checkpoint summary call excluded from regular generation speed averages.
  7. `short-outlier` — with >= 5 eligible (`>= 1s`) samples in the same `[apiProvider, model, basis]` profile, `limit = max(8 * median, median + 12 * MAD)`; sub-1s samples above `limit` are quarantined. Long samples (`>= 1s`) only receive an `outlier` warning.
  8. `nonfinite-rate` — non-finite computed rate.
- **Dual-bucket TTFT percentiles** (`summarizeTtftBuckets`): splits TTFT samples into `genuine` (`!isBufferedTail`) and `buffered` (`isBufferedTail`), reporting `avgTtftMs`, `p50TtftMs`, `p90TtftMs`, and `lastTtftMs` from `genuine` whenever non-empty (falling back to `buffered` only when all samples are buffered).
- **Model routing taxonomy** (`src/core/model-routing.mjs`): compares requested vs response model (`matched`, `variant`, `mismatch`, `unknown`) using live LS RPC fields with lightweight `proto-wire` `gen_metadata` summary fallback (`f3/f19/f21/f22` + `usage.13`), tracking session-level `variantSwitched`.
- **Aggregate average TPS** = `sum(eligible.responseTokens) / sum(eligible.duration)` (never the mean of rates).
- **Latest request anomaly**: if the latest request is unreliable, `latestTps` is `null` and the UI shows `Timing uncertain` — it never substitutes an older request's rate.
- **Parallel tool duration**: `toolWallMs` is the union of `[startedAt, completedAt]` intervals (`unionDurationMs`), preventing overlapping tools from collapsing `gapMs`; `toolCumulativeMs` is retained separately.

## 3. Request log

- **Total duration** = `ttftMs + streamingMs`. If both are missing, request-log falls back to the adjacent step wall-clock delta and marks `totalMsEstimated: true` (`≈` in UI).
- **Overall TPS** (main row value) = `outputTokens / (totalMs / 1000)` (includes TTFT).
- **Streaming TPS** (secondary / tooltip) = the rate-quality quarantined `responseTokens / streamingMs` (`null` when quarantined).
- **Deduplication**: LS metadata dedupes by `response:${apiProvider}:${responseId}` > `message:${messageId}` > `index:${index}`; transcripts dedupe by explicit `step_index` keeping the last appended revision (protects against rewind/undo double counting). `request_log` retains the most recent 1000 rows per conversation.

## 4. Context window denominator (single-source rule)

- **The host-reported `maxContextTokens` for the current request is the only denominator** for window pressure percentages.
- Sources in priority order: post-compaction host stream `maxContextTokens` → active request's host `maxContextTokens` (LS call or transcript step value) → host `StreamAgentStateUpdates` `maxContextTokens`. If none exists, `maxContextTokens = null`, `maxContextTokensSource = 'unknown'`, `pressurePct = null` (`—` in UI).
- **Switching models** never carries over a prior model's window limit.
- **Model provider reference** (`src/core/context-ref.mjs`) is annotation-only (`modelReferenceMaxContextTokens` / `modelReferenceLabel`): Gemini families `1M`, Claude 4.6/5.5 `1M` (label `1M`, not a fabricated 1,048,576), GPT-OSS 120B `128K`, GPT `272K`. Unknown models and placeholders return `null` and never inherit family references.
- Pressure above 100% is preserved honestly (e.g. `150%`).
- **Largest-remainder apportioning** (`src/core/context-math.mjs`, `apportionCounts`): all 6-band context splits and host `chatMessages` sub-splits use Hamilton largest-remainder rounding so partitions sum strictly to the target total without rounding drift.
- **Compaction pending estimate** (`compactedPending`): when a genuine summary checkpoint (`field 30` containing `field 5`, excluding non-summary title checkpoints and `status === 5` CLEARED steps) occurs after the latest non-compaction model call and the host has not yet emitted a post-compaction `StreamAgentStateUpdates` reading, Hakiprism displays an `≈` fallback estimate (`min(preCompactUsedTokens, fixedTokens + summaryTokens)`) alongside `preCompactUsedTokens` / `preCompactPressurePct` until the next turn restores exact API usage.

## 5. Quota calibration & reset cycles

- **`RetrieveUserQuotaSummary`** groups are isolated by bucket family (`gemini`, `gemini-argon`, `3p`) so `gemini-argon-wtu-weekly` never overwrites regular Gemini weekly. `remainingFraction = 0` stays `0`; missing values stay `null`.
- **Full-capacity calibration** (`src/core/quota.mjs`):
  - USD cost-space primary estimation when priced coverage `>= 95%` (`Δcost / ΔusedFraction`), converted back to tokens via recent USD/token; falls back to token space otherwise.
  - Theil-Sen median pairwise slope (needs >= 3 samples, span `>= 0.02` weekly / `0.03` 5h, pair `du >= 0.01`). Divergent whole-cycle ratio vs slope discards ratio and uses slope; otherwise `0.6 * ratio + 0.4 * slope`.
  - Empirical Bayes shrinkage `w = effUsed / (effUsed + u0)` (`u0 = 0.025` weekly / `0.04` 5h); regime shift outside `[0.68, 1.45]` follows observation immediately and requires a second confirming segment before accelerating prior EMA (`0.30 -> 0.65`).
  - Mid-cycle bounce debounce & token-verified restore (`classifyQuotaRestore`): a drop `> 0.03` sets `pendingBounce` and suppresses output until the next reading. For large jumps (`>= 0.08`), if the reading reverts within `0.015` while `tokensDelta` is below `25%` of the implied drop (`(revertUsed - nextUsed) * estimatedFullTokens`, or `<= 0` when uncalibrated), it is classified as `bad_spike` and ignored without corrupting the anchor or Theil-Sen ETA; sustained drops commit a new anchor (`partial_restore`).
- **Global `weeklyQuota` range**: `overview` and `requestLog.query` accept `range: 'weeklyQuota'`, reusing `computeCycleWindow({ windowKind: 'weekly' })` to align KPIs, models, and request logs to `[resetAt - 7d, resetAt)` (gracefully degrading to `estimated` when no reset boundary is recorded).
- **Burn Rate & ETA**: computed from timestamped active-cycle samples (`%/hour`, ETA vs `resetAt`), feeding the shared `computeQuotaPace` projection (`comfortable` / `tight` / `runs_out_early` / `depleted`) used by both `quota.summary` and `hud.snapshot`.
- **Reset-cycle view (`quota.cycle`)** boundary sources:
  - `live` — current live `resetAt` (offset 0).
  - `recorded` — real reset boundaries persisted in `quota_reset_history` (up to 90 per group/window).
  - `estimated` — fixed window length (`5h = 5h`, `weekly = 7d`) stepped back when no recorded boundary exists.
  - Slices: 5h = 12 × 25-minute slices; weekly = 7 × 1-day slices, closed-open `[startAt, endAt)` to avoid double counting across adjacent cycles. If `request_log` is empty, `available: false` with an explicit reason is returned instead of synthetic data.

## 6. Pricing provenance & overrides

- **Resolution priority** (`resolveModelPricing`): local override (`${HAKIPRISM_DATA_DIR}/pricing.json`, matched by canonicalKey or raw lowercase key) > official date-aware price table (`getModelPriceSpec`, including `[100K, 200K, 272K]` long-context step-ups and promo schedules) > family default fallback (`classifyModel`).
- **Provenance** (`pricingSource`): `override` | `official` | `fallback`.
- **Accounting** (`estimateCostWithMeta`): `pricedTokens` counts tokens priced by `official` or `override`; `unpricedTokens` (alias `fallbackTokens`) counts tokens priced by family fallback. Costs are reference equivalent API USD estimates (`≈`), rounded to 4 decimal places.
- Overrides are sanitized (non-negative finite numbers `<= 10000`, no prototype-pollution keys, optional `longAt` + `long` tier, file size cap 256 KiB, atomic write). Saving/resetting overrides reprices existing `request_log` rows; session/overview costs are recomputed live.

## 7. Alerts & CLI status line

- **Alerts** (`src/core/alerts.mjs`): error kinds `rate_limited`, `timeout`, `overloaded`, `auth`, `network`, `server_error`, `cancelled`, `other` (with optional fine-grained `subkind`: `stream_stall`, `eof`, `region`, `connection`, `unavailable`); `retryCount = max(0, retryInfos.length - 1)`; snippets are sanitized and `<= 120` chars (credentials redacted). Active wait alerts only fire while `status === 'running'` (first token `>= 30s`, tool `>= 60s`, stream silent `>= 90s` by default; `<= 0` disables). Completed slow requests are recorded as `slowRequests`, never as active waits.
- **Host log / safety precheck monitor** (`src/core/safety-monitor.mjs`): strictly read-only 64 KiB incremental scanner over Antigravity desktop `language_server.log` and up to 16 recent CLI logs (byte-offset + head SHA-256 fingerprint, 16 KiB line cap, 4096-event ring buffer, zero background polling). Tracks `sir_flash_lite`, `severe_internal_risks_agy`, `agy_tool_safety`, and background HTTP 429 / `RESOURCE_EXHAUSTED` events, correlating 429s within 10s on the same thread ID. UI stays silent when all counts are 0.
- **CLI statusLine** (`scripts/statusline.mjs`, details in [CLI.md](./CLI.md)): context from explicit `used_percentage` or `100 - remaining_percentage`; cache percentage conservative with reason codes (`missing-or-invalid-counts`, `awaiting-stable-usage`, `unsafe-total`, `empty-input`, `unverified-cache-write`, `unverified-cli-version`, `unverified-model`); no `tok/s`.
