# Hakiprism CLI Status Line (`agy`)

Hakiprism ships a standalone `agy` CLI status line adapter at `scripts/statusline.mjs`. It uses the official statusLine contract (the CLI sends JSON to stdin and renders stdout), requires **Node.js 20+**, has zero runtime dependencies, and never touches the network, transcripts, credentials, or background timers.

## Preview and run

```powershell
# Synthetic preview (writes no files)
node scripts/statusline.mjs --preview --language zh-CN --no-color
node scripts/statusline.mjs --preview --language en --width 60

# Normalized whitelisted JSON (no email, workspace, session IDs, or transcript paths)
node scripts/statusline.mjs --preview --json
```

Pipe a live official payload into stdin to render the status line:

```powershell
'{"version":"1.3.2","model":{"id":"claude-sonnet-4-6","display_name":"Claude Sonnet 4.6 (Thinking)"},"agent_state":"idle","terminal_width":100,"context_window":{"used_percentage":44.2,"current_usage":{"input_tokens":190,"output_tokens":346,"cache_read_input_tokens":17244,"cache_creation_input_tokens":0}},"quota":{"gemini-5h":{"remaining_fraction":0.72,"reset_in_seconds":8100}}}' |
  node scripts/statusline.mjs --no-color
```

Options:

| Flag | Behavior |
| :--- | :--- |
| `--preview` | Render built-in synthetic sample data (writes nothing). |
| `--json` | Print normalized, whitelisted JSON (`contextPct`, `cacheRate`, `quotaBuckets`, `model`, `state`, `width`, ...). |
| `--language en\|zh-CN` | Override language. When omitted, reads `${HAKIPRISM_DATA_DIR}/prefs.json` (default `~/.gemini/config/plugin-data/hakiprism/prefs.json`), falling back to `en`. Never writes CLI config. |
| `--width 1..500` | Override terminal columns. |
| `--details` | Append capacity and current request input/output/cache-write counts. |
| `--no-color` | Disable ANSI (also honors `NO_COLOR` and `TERM=dumb`). |
| `--help` | Print usage. |

## Install / status / uninstall

```powershell
node scripts/statusline.mjs --install
node scripts/statusline.mjs --install --language zh-CN
node scripts/statusline.mjs --status
node scripts/statusline.mjs --uninstall
```

Inside `agy`, `/statusline off` suspends rendering and `/statusline on` resumes it.

Safety rules:

- Only the `statusLine` field of `~/.gemini/antigravity-cli/settings.json` is modified; all other keys are preserved.
- Before installing, the original `statusLine` value is backed up to `~/.gemini/antigravity-cli/.hakiprism-statusline-backup.json`.
- Writes are atomic (temp file + rename) and guarded by a lightweight lock file (`settings.json.hakiprism.lock`) to block overlapping install/uninstall operations.
- Symlink or non-regular settings/backup paths are rejected.
- Reinstalling over the Hakiprism adapter keeps the original backup intact.
- `--uninstall` restores the previous `statusLine` (or removes the key if none existed) **only** when the current `statusLine` still points to the Hakiprism adapter. If another status line was configured later, it is left untouched.
- Desktop plugin data is never modified. Tests can redirect paths with `HAKIPRISM_CLI_SETTINGS_PATH` and `HAKIPRISM_CLI_BACKUP_PATH`.
- On Windows, the command is a readable quote-free PowerShell `-Command` invocation with CMD metacharacter escaping (`%`/`!`/spaces isolated as PowerShell character expressions) so it survives `agy`'s Go/CMD command transport.

## Metric boundaries (conservative, honest `--`)

| Field | Source & rule |
| :--- | :--- |
| **Context** | Prefer explicit `context_window.used_percentage`, else `100 - remaining_percentage` when valid. Never sums cumulative input/output counters. Missing/invalid → `--`; `0` stays `0%`. Turns amber at `60%`, red with `!` at `90%`. |
| **Cache** | Current-request cached-read share of the CLI payload. Never carries a percentage over across invocations and never uses output tokens, cumulative totals, or context occupancy in the denominator. |
| **Quota** | Only buckets supplied by the host payload are rendered, grouped by known family (Gemini / Claude & GPT); unknown buckets keep their supplied ID. No guessed reset schedule. Reset prefers absolute `reset_time`, falling back to `reset_in_seconds`; an elapsed reset does not force 100% balance. Colors: remaining `>=70%` green, `30%–70%` yellow, `<30%` red with `!`. |
| **Model / State** | Explicit `model.id` takes precedence over `model.display_name`. Known `agent_state` values: `idle`, `thinking`, `working`, `tool_use`, `initializing`. |
| **Width** | Unicode display width (CJK/emoji wide cells) truncation. Drops details by priority (details → countdowns → read count → state/model → quota buckets), always attempting to keep context and cache percentages. |

### Cache percentage policy

- `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens` must all be valid non-negative safe integers; otherwise `--` (`missing-or-invalid-counts`).
- While busy (`thinking`/`working`/`tool_use`/`initializing`) and `cache_read_input_tokens === 0`, the percentage is `--` and the read count is hidden (`awaiting-stable-usage`), because zero reads can be a transient reset rather than settled usage.
- Idle with valid counters and zero reads shows `0%` (`zero-read`).
- Empty total input (`input + read + write === 0`) shows `--` (`empty-input`); unsafe integer overflow shows `unsafe-total`.
- Non-zero `cache_creation_input_tokens` is unverified for this formula and shows `--` (`unverified-cache-write`).
- Non-zero cached-read percentages are enabled only for empirically verified CLI versions/models: Windows CLI `1.3.2` and Linux CLI `1.3.3` with `Claude Sonnet 4.6 (Thinking)` or `GPT-OSS 120B (Medium)`, plus `Gemini 3.8 Flash (High)` on CLI `1.3.3` (`separate-input-cli-<version>`). Other combinations show `--` (`unverified-cli-version` / `unverified-model`) until verified.
- `--json` always exposes the raw numeric counters alongside `cacheRate: { percentage, basis, reason }` so callers can distinguish unavailable values from zero.
