# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed

- **The CLI no longer calls itself VibeScore.** The `init` welcome text and the browser page shown after login now say VibeUsage.

## [0.8.3] - 2026-12-29

After upgrading, run `npx --yes vibeusage@0.8.3 init` once. Background syncs run from a local copy of the CLI that only `init` refreshes.

### Fixed

- **`sync --rebuild` no longer erases usage whose logs are gone.** It used to upload zeros for every hour it could not re-read, so deleted logs, a partly deleted log or an unreadable OpenCode database wiped that history in the cloud. An hour is now replaced only if the logs behind it are complete or the re-read total is at least as high; otherwise the previous total stays, per project too. A missing Codex, Every Code, Claude Code, Kimi, Pi or Antigravity log only holds back the hours between its first and last usage, so overcounts elsewhere are still corrected. The command prints how many hours it kept. With complete logs, a rebuild still corrects overcounts and clears buckets of renamed models. (#268, #269)
- **An interrupted `sync --rebuild` is finished by the next sync** from the untouched previous totals. (#268)
- **`init` recognizes an installed Claude Code plugin** instead of reporting it as skipped; `status`, `diagnostics` and `uninstall` do too. (#267)
- **`init` tells you how to finish the OpenClaw setup** when OpenClaw wants you to confirm the plugin source: it prints the exact command to copy. Run it, then run `init` again. (#267)

### Added

- **`sync --rebuild <source> --allow-data-loss`** counts only the logs that still exist and discards the rest. (#268)

### Known limitations

- The first sync after upgrading reads every log once more to note which hours it covers. Logs deleted before that sync hold back all hours up to the last sync that read them, and missing Gemini messages hold back all Gemini hours.
- A log that was rewritten without getting shorter is not recognized as incomplete if the end of the part already read is unchanged, or if it was rewritten in place before that first sync.
- History already zeroed by a rebuild in 0.8.2 or earlier is not restored.

## [0.8.2] - 2026-12-29

After upgrading, run `npx --yes vibeusage@0.8.2 init` once. Background syncs run from a local copy of the CLI that only `init` refreshes.

### Fixed

- **Usage is no longer lost when a log is read mid-write.** Sync could move past a line that was still being written and never count it (Codex, Every Code, Claude Code, Kimi, OpenClaw), and could count Kimi lines twice if they were appended during the read. Incremental log reads now stop after the last complete line and pick up the rest on the next sync. A complete last line without a trailing newline is counted right away, once. (#258)
- **Damaged rows no longer hold up or corrupt uploads.** A row cut short by a crash no longer takes the complete row after it down with it, rows with an invalid time are skipped, and token counts are always sent as non-negative integers, so one bad row cannot get a whole batch rejected. (#258)
- **Kimi forks, Codex projects and invalid timestamps.** A Kimi fork synced before its fork marker was written is no longer counted twice, Codex sessions keep their project when sync resumes partway through a log, and an out-of-range timestamp no longer aborts the sync. (#258)
- **`init` and `uninstall` preserve your config.** (#263)
  - Codex / Every Code: only the top-level `notify` is changed, never one inside a table such as `[profiles.x]` or a multi-line string. `uninstall` restores the value that install replaced, exactly as written, and keeps third-party wrappers around `notify`.
  - Gemini: a `settings.json` that is not plain JSON (for example, one with comments) is left untouched and reported as unreadable instead of being overwritten. Your own hook is kept even if it is named `vibeusage-tracker`.
  - Kimi: an existing `hooks = [...]` array is extended in place, so `config.toml` stays valid.
  - Hermes: large integers, values such as `0022` and comments on emptied lists survive edits to `config.yaml`, and a partly installed plugin can be uninstalled.
  - Edits to these files, and to Antigravity's hooks file, follow symlinks, keep file permissions and are atomic, so a crash cannot leave a half-written file.
- **`init --dry-run` lists Claude Code and Kimi correctly** when their integration would be installed, instead of showing them as skipped. (#263)

### Changed

- **`uninstall` puts Gemini's `tools.enableHooks` back** to what it was before `init` (on, off or unset) instead of leaving it on. This applies when 0.8.2 or later turned it on. (#263)

### Known limitations

- **Some usage missed by 0.8.1 or earlier cannot be recovered.** If an older version already read past a half-written line, 0.8.2 can recover it only in some cases. Upgrading does not backfill past undercounts.
- **Config already altered by 0.8.1 or earlier is not repaired.** For example, Gemini hooks that `init` switched on stay on, and a `notify` it replaced inside a Codex `[profiles.x]` table stays replaced, even after `uninstall`. To recover the old value, look in the `settings.json.bak.*` or `config.toml.bak.*` files next to the config.

## [0.8.1] - 2026-12-14

### Fixed

- **Merge Antigravity reasoning-effort suffixes into canonical base models.** Antigravity appends the session's `--effort` tier (`none | low | medium | high | xhigh | max`) to the `model` string in `transcript.jsonl` (e.g. `gemini-4-neon-xhigh`, `gemini-4-neon-medium`, `gemini-4-neon-high`, `claude-opus-5-5-high`), splitting a single model across multiple Top Models rows. `normalizeAntigravityModel` now strips trailing effort tokens during rollout parsing (and across `lastModel` resume for `CHECKPOINT` steps), `dashboard/src/ui/vu1/grouping.ts` merges pre-existing Antigravity effort variants on the client while dropping zero-token rows, and `vibeusage sync --rebuild <source>` now enqueues zero-token retraction buckets (`cursors.pendingRetractBuckets` → `enqueueRetractedBuckets`) for obsolete model keys so rebuilding cleanly zeroes legacy effort-suffixed buckets in the cloud without double counting.

## [0.8.0] - 2026-12-11

### Added

- **Google Antigravity support (`source=antigravity`, CLI `agy` / Antigravity 2.0 / Antigravity IDE).** `vibeusage sync` now discovers compact transcripts across `~/.gemini/antigravity{,-cli,-ide}/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (overridable via `ANTIGRAVITY_CLI_HOME`/`AGY_HOME`, `ANTIGRAVITY_HOME`, `ANTIGRAVITY_IDE_HOME`) and aggregates disjoint `input_tokens`, `cache_read_tokens`, and `output_tokens` on `MODEL` `PLANNER_RESPONSE` and `SYSTEM` `CHECKPOINT` summarization steps (attributing model-less checkpoints to the conversation's `lastModel`). Steps are deduped via a bounded 10k sliding window in `cursors.antigravitySeen`, public-repo project attribution optionally resolves `workspace_uris` from `conversation_summaries.db`, and `vibeusage init` / `uninstall` manages a `Stop` hook in `~/.gemini/config/hooks.json` with valid protojson `{"decision":""}` stdout. Supports `sync --rebuild antigravity` (and `--rebuild agy`) plus `doctor --audit-tokens --source antigravity` (and `--source agy`). (#253)
- **Kimi Code CLI support (`source=kimi`).** `vibeusage sync` now parses `usage.record` events from `${KIMI_CODE_HOME:-~/.kimi-code}/sessions/*/*/agents/*/wire.jsonl` (skipping `step.end` loop echoes and fork-copied history prior to `{type:"forked"}` markers) while preserving legacy `~/.kimi` support, and `vibeusage init` installs managed hooks into `~/.kimi-code/config.toml`. (#249)
- **Dashboard VU-1 hardware redesign.** Rebuilt Dashboard, Leaderboard, and Landing on the SPEC-01 hardware kit with first-party InsForge auth refresh proxy and hover/tap usage bar readouts. (#223–#242)

### Fixed

- **OpenCode v1/v2 SQLite accounting and plugin loading.** Count `opencode.db` v1 rows lacking `id`/`sessionID` in JSON data, read OpenCode v2 `session_message` usage rows, and load/trigger the plugin and audit strategy on OpenCode v2 databases. (#245, #250, #251)
- **Gemini `.jsonl` sessions and per-call usage.** Support Gemini CLI `>= 0.65` `.jsonl` replay records (`$rewindTo`, `$patch`, `$set.messages`) and deduplicate per-call message IDs across sessions. (#248)
- **Claude Code advisor iterations and thinking tokens.** Include advisor iteration usage and thinking output tokens in Claude session parsing. (#246)
- **OpenClaw session plugin hook permissions.** Grant the OpenClaw session plugin conversation hook access so sanitized usage events emit reliably. (#247)
- **Idempotent `init` notify wrapping.** Preserve wrapped `vibeusage` notify handlers across repeated `vibeusage init` runs instead of nesting or dropping user hooks. (#244)

## [0.7.1] - 2026-11-12

### Fixed

- **Local runtime crashed with `Cannot find module 'yaml'` after `npx vibeusage init`.** `init` copies only the package's own `node_modules` into `~/.vibeusage/tracker/app`, but `yaml` and `proper-lockfile` were not bundled, so under npx they were hoisted outside the package and never copied; every hook-triggered sync then crashed before uploading. A second `bundleDependencies` key in `package.json` also overrode the intended list. Both runtime deps are now bundled (single key), with a test asserting every runtime dependency is bundled. (#209)

## [0.7.0] - 2026-11-12

### Added

- **Pi coding agent support (`source=pi`).** `vibeusage sync` now reads Pi session logs from `~/.pi/agent/sessions/**/*.jsonl` (or `$PI_CODING_AGENT_DIR/sessions`) and queues usage from assistant messages and `type:"usage"` entries (cache-warm refreshes) into half-hour buckets, attributing it to the project in the session header's `cwd`. `~` in `PI_CODING_AGENT_DIR` is expanded the same way pi expands it. Channels: `input_tokens = input + cacheWrite`, `cached_input_tokens = cacheRead`, `output_tokens = output − reasoning`, `reasoning_output_tokens = reasoning`, total = sum of all four. Parsing resumes by byte offset, only consumes complete lines, and dedupes each entry by a stable key (`responseId`, else entry id + timestamp; the most recent 10k keys are kept in the cursor), so entries copied by `/fork` are counted once. No Pi extension is installed; Pi usage is picked up whenever sync runs from another client's hook or manually. `sync --rebuild pi` is supported. (#205, #206)
- **Pi compaction usage counted.** Pi `compaction` entries carry the summarization call's `usage` but no model; they are now counted under the session's most recent model (tracked across syncs in the file cursor). (#207)

## [0.6.5] - 2026-11-06

### Fixed

- **CLI uploads failing with `fetch failed` (dashboard shows 0).** `@insforge/sdk@1.2.2` routes `functions.invoke` to `https://{appKey}.functions.insforge.app` first and only falls back to `${baseUrl}/functions` on HTTP 404, so a network-level failure on that host (TLS reset since 2026-10-29) broke every ingest. `createInsforgeClient` now pins `functionsUrl` to `${baseUrl}/functions`. (#202, #203)

## [0.6.4] - 2026-04-30

### Fixed

- **Hermes usage field name fallback.** The `post_api_request` hook in Hermes may pass usage dicts with short field names (`output`, `input`, `cache_read`, etc.) instead of the expected long names (`output_tokens`, `input_tokens`, `cache_read_tokens`, etc.). The plugin template now falls back from the long name to the short name for all six fields (`input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `total_tokens`). This fixes the bug where `output_tokens` was permanently 0 in the ledger because the plugin only looked for the long field name while Hermes passed the short name.
- **Sync total_tokens safety net.** `parseHermesUsageLedger` now routes `total_tokens` into `output_tokens` when all fine-grained channels are 0 but `total_tokens > 0`. This prevents events from being silently dropped when an upstream plugin only reports the total.

## [0.6.3] - 2026-04-28

### Fixed

- **`sync.lock` orphan deadlock.** The pre-fix `openLock` used `fs.open(path, "wx")` and never wrote a payload — when a sync died abnormally (SIGKILL, system restart, panic before `release()`), the leftover zero-byte lock file froze every subsequent run with `Another sync is already running.` until the operator manually `rm`'d it. Reproduced in the wild: a 01:50 UTC crash blocked all auto-sync attempts for ~24h, so 04-27 reached the dashboard with `db=0` while local jsonl had 339 sessions. `openLock` now uses [`proper-lockfile`](https://www.npmjs.com/package/proper-lockfile) — mkdir-based atomic acquire + 10s heartbeat / 60s stale window. Holders that die abnormally release the lock automatically once the heartbeat goes stale; no operator action needed.
- **Pre-fix legacy lock files migrate safely.** Earlier installs left zero-byte `sync.lock` *files* on disk. `proper-lockfile` expects a directory at the same path, so naive upgrade would crash with `mkdir EEXIST → rmdir ENOTDIR`. New code lstats the path on entry: directory ⇒ already migrated; file with PID payload + dead pid ⇒ unlink and migrate; file with PID payload + alive pid ⇒ yield (an old-format sync may genuinely still be running); zero-byte / corrupt payload ⇒ yield with a stderr notice including the exact `rm` command (refusing to auto-delete a file we cannot prove orphaned, since a still-running legacy holder owns that exact file).

### Added

- **`vibeusage sync --rebuild=<source>`** (sources: `claude | codex | every-code | gemini | kimi | opencode | hermes | openclaw`). Atomically scrubs every cursor surface that participates in re-aggregation for the named source, then drains: `cursors.files` entries under the source's session root, `cursors.hourly.buckets` keyed `<source>|...`, `cursors.hourly.groupQueued` for the source, `cursors.projectHourly.buckets` keyed `<project>|<source>|<hour>` (middle-segment match — a project key like `codexlab/foo` paired with `claude` source survives a `--rebuild=codex`), and per-source ledger fields (`opencode`, `opencodeSqlite`, `hermesLedger`, `openclawLedger`). For OpenClaw, `parseArgs` also forces `fromOpenclaw=true` so the gated ledger-parse branch actually runs on a rebuild path. Implicitly enables `--drain` so the rebuilt buckets upload immediately. Validated end-to-end: max Claude drift across the 14-day window dropped from 100% (post-doubling-bug) to 0.51% after a single rebuild + drain.

### Changed

- **doctor's audit-tokens failure hint** now points at `vibeusage sync --rebuild=<source>` instead of the previous "scrub the Claude/OpenCode cursor block in cursors.json and rerun sync --drain" guidance. Following the old hint literally only cleared `cursors.files` while `cursors.hourly.buckets` retained the previous accumulated totals, so the re-parse added on top of the cached values and roughly doubled every Claude row in the DB. The new flag clears all four cursor surfaces in lockstep, which is the only safe rebuild sequence.

## [0.6.2] - 2026-04-25

### Fixed

- **Claude audit no longer under-counts subagent tokens.** `src/lib/ops/sources/claude.js#walkSessions` only walked `~/.claude/projects/<project>/*.jsonl`, missing every Task/Agent thread Claude Code writes under `<sessionId>/subagents/agent-*.jsonl`. Subagents consume real Anthropic tokens, so doctor's `truth` column under-counted by 0.5%–11% per day (worst: 19.9M tokens / day). Sync's `walkClaudeProjects` already recursed, so the DB had the right numbers — the audit was comparing an incomplete `truth` against a correct `db`, producing phantom drift signals (e.g. 22.6% on 04-16, 22.5% on 04-17).
- After the fix, `doctor --audit-tokens --source claude` scans 844 jsonl (was 161); `truth ≈ db` on every settled day in the 14-day window (04-13/15/18/22 sit at 0.0% drift; 04-14/16/19/20/23 ≤0.4%). Remaining drift on the current/previous day is sync lag, not a calculation bug.
- Cross-checked against Claude Code itself: SDK `usage` JSON returned by `claude -p ... --fork-session` matches the same message's `usage` field in the written jsonl byte-for-byte (input / cache_creation / cache_read / output).

### Notes

- No parser formula or DB schema changed. Other sources (codex, opencode, gemini, kimi, hermes, openclaw) verified via filesystem inspection to lack nested subagent dirs, so they are unaffected.

## [0.6.1] - 2026-04-25

### Security

- **Close SQL-interpolation face in audit helpers**. A post-merge Codex review (2026-04-24) flagged that `queryDbTotalsViaInsforge` and `resolveUserIdViaInsforge` in `src/lib/ops/audit-source.js` interpolated `userId`, `source`, and `windowStartIso` into a SQL string handed to `insforge db query` via argv. The subprocess reaches a SQL executor with service-role authority, so a maintainer-only typo such as `--user-id "foo'; DROP TABLE users; --"` could have run arbitrary SQL. Inputs are now gated by strict regexes (UUID for user/device ids, lowercase-kebab for source ids, ISO-8601 with Z for timestamps); malformed values short-circuit with `{ok: false, error: "invalid-*"}` and never reach `spawnSync`.
- No change for end-users: CLI flags and config values that were already well-formed (all production callers use UUID device ids and the hardcoded source whitelist) continue to work.

## [0.6.0] - 2026-04-24

### Added

- **Per-source token audit** across every CLI vibeusage knows about. `vibeusage doctor --audit-tokens --source <id>` walks local sessions (or ledgers), dedupes by upstream id where available, sums channels to a day total, and compares against `vibeusage_tracker_hourly`. Exit 0 within threshold, 1 over threshold, 2 on hard errors.
  - Supported ids: `claude`, `opencode`, `codex`, `every-code`, `gemini`, `kimi`, `hermes`, `openclaw`.
  - `--source all` runs every strategy and prints one status row per source so you can eyeball drift without memorising names.
  - `--days N --threshold PCT --db-json PATH --json` flags behave the same as in 0.5.0; `--db-json` stays a single-source concept.
- **Strategy framework** in `src/lib/ops/audit-source.js` + `src/lib/ops/sources/<id>.js`. New sources plug in by filling a small strategy object (`sessionRoot`, `walkSessions`, `extractUsage`, optional `iterateRecords`). The backwards-compatible `audit-claude.js` shim stays for any downstream import.
- **Token-conservation property test** (`test/parser-total-conservation.test.js`) fuzzes every `normalize*Usage` with ~200 deterministic LCG inputs and asserts `total_tokens === input + cached + output + reasoning` on compose-based normalizers (Claude / Kimi / OpenCode). The April 2026 Claude under-count would have failed this on the first fuzz input.
- **`AGENTS.md` "新 AI CLI Source 接入 Checklist" (强制)**: documents the three invariants every new source PR must satisfy (dedupe key, total_tokens covers all channels, fixture-backed regression tests).
- **Defensive ops**:
  - `scripts/ops/compare-claude-ground-truth.cjs` CLI wrapper for maintainers who want a standalone script instead of `doctor`.
  - Claude parser now returns a `dedupSkipped` metric; `sync` writes a `claude_dedup_spike` line to `notify.debug.jsonl` when the skip ratio goes above 50% — early-warning signal if Claude Code ever changes its session-log write pattern again.

### Changed

- CI workflows bumped from Node 18 to Node 20 (`deploy-preflight.yml`, `guardrails.yml`, `release.yml preflight`). `npm-publish` stays on Node 22 because Trusted Publishing requires npm ≥ 11.5.1.
- Landing copy and dashboard `CLIENTS` registry updated to include Kimi and Hermes alongside Codex / Claude Code / Gemini / OpenCode / OpenClaw.
- Integration labels brought in line with official brand names: "Claude" → "Claude Code", "Opencode Plugin" → "OpenCode Plugin".

### Notes

- No parser formula changed in this release — the 0.5.0 cache_read + dedupe fixes remain authoritative. 0.6.0 is the "observability + framework" cut: the thing that stops a similar bug from lasting months next time.
- Retrospective at `docs/retrospective/vibeusage/2026-04-24-claude-usage-parser-under-counting.md` remains the reference post-mortem for the April incident.

## [0.5.0] - 2026-04-24

### Fixed

- **Claude Code / OpenCode token under-counting (Severity S1)**. The parser was producing dashboard numbers that were roughly 5–15% of actual consumption. Two independent bugs in `src/lib/rollout.js`:
  - `normalizeClaudeUsage` (and `normalizeOpencodeTokens`) composed `total_tokens` without `cache_read_input_tokens`. On long Claude Opus sessions cache-read is ~99% of spend, which alone caused ~200× under-count.
  - `parseClaudeFile` aggregated each raw `"usage"` line it saw, but Claude Code writes the same assistant message to its session `.jsonl` multiple times (different outer `uuid`, identical `message.id` / `requestId`). A ground-truth survey found 35,163 usage rows collapsing to only 15,046 unique `message.id`s — a 2.337× multiplier (some messages duplicated up to 14×).
- Parser now dedupes on `message.id` (falling back to `requestId`) and persists the last 500 seen ids into the per-file cursor so duplicates that straddle sync invocations are still skipped. `total_tokens` includes cache-read for both Claude and OpenCode when upstream payload omits `total_tokens` (Anthropic's Messages API always does).

### Notes

- Rewinding your historical data is optional. On each machine: back up `~/.vibeusage/tracker/cursors.json`, scrub the `files` entries whose path contains `.claude/projects/` or `/opencode/storage/` and the `hourly.buckets` entries keyed by `claude|…` or `opencode|…`, then run `vibeusage sync --drain`. The ingest endpoint upserts with `resolution=merge-duplicates` against `(user_id, device_id, source, model, hour_start)`, so corrected values replace the old ones.
- Full retrospective: `docs/retrospective/vibeusage/2026-04-24-claude-usage-parser-under-counting.md`.

## [0.4.0] - 2026-04-23

### Added

- Kimi CLI integration: `vibeusage init` now writes a managed `[[hooks]]` block (SessionEnd / Stop) into `~/.kimi/config.toml`, routing events through the existing `notify.cjs` + `sync --auto` pipeline.
- Incremental Kimi session parser reads `~/.kimi/sessions/<project>/<session>/wire.jsonl`, maps `StatusUpdate.token_usage` (`input_other`, `input_cache_read`, `input_cache_creation`, `output`) into hourly buckets tagged `source=kimi`.
- Dashboard Kimi client entry: `KimiIcon` added to `CLIENTS` in `ClientLogos.jsx` so `source=kimi` rows render with a dedicated logo.

### Notes

- Backend `vibeusage_tracker_hourly.source` remains a free-form `text` column with no CHECK constraint; accepting `kimi` required no schema or edge-function changes.
- Kimi's `StatusUpdate` payload does not include a model field, so buckets are recorded with `model=unknown`.

## [0.3.0] - 2026-04-02

### Changed

- Hard-cut the CLI integration lifecycle around `src/lib/integrations/`; `init` is now the only supported command that mutates local AI CLI integration config.
- `status`, `diagnostics`, `doctor`, and `sync` are now read-only with respect to local integration setup.
- Legacy Claude Code installs that only configured `SessionEnd` are now reported as `unsupported_legacy` and require `vibeusage init`.

### Removed

- Runtime auto-heal for older installs.
- Legacy activation flow built around `activation-check` and `activate-if-needed`.

### Fixed

- Normalize equivalent Claude hook command strings during probe/remove/install checks so quoted and unquoted notify paths resolve to the same hook identity.

## [0.2.24] - 2026-04-02

### Fixed

- Install Claude Code sync hooks on both `Stop` and `SessionEnd` instead of waiting for session end only.
- Auto-heal older Claude Code installs on the next CLI run when the local notify shim is already present.

## [0.2.21] - 2026-02-18

### Changed

- Release workflow now hard-gates publish/deploy on `ci:local` success.
- Added a single local CI entrypoint: `npm run ci:local`.

### Fixed

- `init` no longer deletes its own runtime when run from the installed local app path.
- Added regression coverage for re-running `init` from the local runtime (`test/init-local-runtime-reinstall.test.js`).

## [0.2.16] - 2026-02-01

### Changed

- Project usage summary now always returns all-time totals, ignoring date filters.

### Fixed

- Dashboard auth callback storage tests now use complete Storage stubs for type safety.

## [0.2.15] - 2026-01-23

### Changed

- Bundle @insforge/sdk with the CLI package to avoid missing dependency errors at runtime.

## [0.2.14] - 2026-01-19

### Changed

- Maintenance release; no CLI behavior changes.
- Align scheduled ops workflows to vibeusage endpoints.

## [0.2.12] - 2026-01-09

### Changed

- Default CLI dashboard URL now points to https://www.vibeusage.cc.

## [0.2.11] - 2026-01-07

### Fixed

- Count Opencode cache write tokens in input totals.
- Include Claude cache creation input tokens in input totals.
- Avoid cross-message fallback totals when Opencode message index is missing.
- Surface a clear error when @insforge/sdk is missing at runtime.

## [0.2.10] - 2026-01-06

### Added

- Local Opencode usage audit CLI for comparing local usage with server totals.

### Changed

- Opencode audit defaults to ignoring missing hourly slots (use `--include-missing` to enforce).

### Fixed

- Prevent Opencode message rewrites or re-saves from double counting tokens.
- Fall back to legacy file totals when Opencode state metadata is missing.
- Defer Opencode total usage updates until timestamps are present.
- Preserve Opencode totals when message files are temporarily empty.
- Rollup backfill uses timestamptz to avoid timezone ambiguity.

## [0.2.9] - 2026-01-04

### Changed

- Opencode plugin now triggers on session.updated for auto sync.
- Opencode parser falls back to model/modelId when modelID is missing.

### Fixed

- Opencode plugin acceptance checks now align with shared plugin constants.

## [0.2.6] - 2026-01-01

### Changed

- Refresh CLI init install flow copy (local report → auth transition → success).
- Update confirmation prompt and success box messaging.

## [0.2.4] - 2025-12-30

### Fixed

- Skip Codex notify install when Codex config is missing.
- Uninstall now respects CODEX_HOME when restoring Codex notify.

## [0.2.3] - 2025-12-30

### Added

- Install Gemini CLI SessionEnd hook and enable Gemini hooks automatically for auto sync.

### Fixed

- Opencode plugin command template no longer escapes the `$` command in the generated plugin.

## [0.2.2] - 2025-12-30

### Added

- Opencode CLI usage ingestion via global plugin and local message parsing.

### Changed

- Init installs the Opencode plugin even when the config directory does not yet exist.
- Dashboard install copy now surfaces the link-code init command and removes the Opencode hint.

## [0.2.1] - 2025-12-29

### Changed

- Dashboard install panel restores the copy button and link code fetch flow.
- Init now runs a drain sync to upload all queued buckets immediately.

### Fixed

- Link code exchange uses records API to avoid RPC gateway 404s.

## [0.2.0] - 2025-12-28

### Added

- One-login link code install flow (Dashboard copy + CLI `init --link-code`).
- Link code init/exchange edge functions + RPC for short-lived codes.
- Retry-safe link code exchange in CLI via persisted request_id.

### Changed

- Dashboard shows a non-blocking session-expired banner with copy actions.
- Link code expiry auto-refreshes and re-requests on expiry.

### Fixed

- Link code exchange payload now matches RPC parameter names.
- Link code inserts allow authenticated users without service role key.

### Release

- Published to npm as `vibeusage@0.2.0`.

## [0.1.2] - 2025-12-27

### Changed

- Backfill unknown totals into the dominant known model within the same source + half-hour bucket.
- Align every-code unknown buckets to the nearest codex dominant model with deterministic tie-breakers.
- Retract prior every-code alignments and unknown buckets when newer information changes attribution.

## [0.1.1] - 2025-12-26

### Fixed

- Preserve per-model half-hour buckets (avoid collapsing multi-model hours into `unknown`).

## [0.1.0] - 2025-12-26

### Added

- Gemini CLI session parsing from `~/.gemini/tmp/**/chats/session-*.json` with UTC half-hour aggregation.
- Gemini token mapping that includes tool tokens in `output_tokens` and captures model metadata.

### Documentation

- Document Gemini CLI log location and `GEMINI_HOME`.

### Release

- Published to npm as `vibeusage@0.1.0`.

## [0.0.7] - 2025-12-24

### Added

- Auto-configure Every Code notify when `~/.code/config.toml` (or `CODE_HOME`) exists; skip if missing.

### Changed

- Notify handler supports `--source=every-code`, chains the correct original notify, and avoids self-recursion.
- Diagnostics output includes Every Code notify status and paths.

### Compatibility

- No breaking changes.
