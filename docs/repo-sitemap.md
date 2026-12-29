# Repository Sitemap

## Purpose

This document is the single source of truth for repository navigation. Use it to locate the active modules, find the current entrypoints, and understand which files should be read first for non-trivial changes.

## How To Use

1. Start with the top-level map.
2. Open only the section that matches the area you are changing.
3. Follow the listed file paths before reading broader directories.
4. Update this document when a change alters active module boundaries, data flow, or the preferred entry files.

## Top-Level Map

- `bin/`
  - CLI entrypoints shipped to users.
- `src/`
  - Local tracker runtime, parsing, sync, auth, storage, and command implementation.
- `dashboard/`
  - React/Vite web app and public web assets.
- `insforge-src/functions-esm/`
  - Authoritative source for all live `vibeusage-*` InsForge edge functions.
- `insforge-src/shared/`
  - Shared backend helpers; ESM authoring helpers live in `*.mjs`.
- `insforge-src/functions/`
  - Retired legacy CommonJS path. Do not use for authoring, tests, or deploy decisions.
- `insforge-functions/`
  - Generated single-file ESM deploy artifacts. Do not edit by hand.
- `scripts/`
  - Operational scripts, validation scripts, build helpers, smoke checks, and acceptance tooling.
- `test/`
  - Node test suite for CLI, edge functions, scripts, and regression coverage.
- `docs/`
  - Runbooks, plans, PR notes, retrospective records, and navigation docs.
- `db/migrations/`
  - Historical database migration SQL, one folder per change.

## Core Runtime Areas

### CLI Runtime

- Start here for user-facing CLI behavior:
  - `bin/tracker.js`
  - `src/commands/`
  - `src/lib/`
- Integration lifecycle source of truth:
  - `src/lib/integrations/`
  - `src/commands/init.js`
  - `src/commands/status.js`
  - `src/lib/diagnostics.js`
  - `src/commands/uninstall.js`
- Common hotspots:
  - init/install flow: `src/commands/init.js`, `src/lib/integrations/`, `src/lib/hermes-config.js`, `src/templates/hermes-vibeusage-plugin/`
  - integration status/diagnostics: `src/commands/status.js`, `src/lib/diagnostics.js`, `src/lib/hermes-usage-ledger.js`
  - sync pipeline: `src/commands/sync.js`, `src/lib/rollout.js`, `src/lib/hermes-usage-ledger.js`, `src/lib/opencode-sqlite.js`, `src/lib/upload.js`
  - local state/config: `src/lib/runtime-config.js`, `src/lib/tracker-paths.js`, `src/lib/fs.js`, `src/lib/hermes-config.js`
  - InsForge CLI wrappers and device-token flows: `src/lib/insforge-client.js`, `src/lib/vibeusage-api.js`
- Sync/data-source contract:
  - OpenCode local accounting is SQLite-only via `OPENCODE_HOME/opencode.db`; `storage/message/**` JSON files are no longer fallback truth for sync or audit.
  - SQLite health surfaces through `src/commands/status.js`, `src/lib/diagnostics.js`, and `src/commands/doctor.js`; these paths should report reader health, not revive legacy message-file reads.
  - Pi (`source=pi`) is sync-only, with no integration under `src/lib/integrations/`, so it is picked up whenever any sync runs. Sessions: `resolvePiAgentDir()` (`PI_CODING_AGENT_DIR` with `~` expanded, else `~/.pi/agent`) + `/sessions/<cwd-slug>/*.jsonl`. Entrypoints in `src/lib/rollout.js`: `listPiSessionFiles` → `parsePiIncremental` → `parsePiFile` / `normalizePiUsage`. It counts assistant `message` entries, top-level `type:"usage"` entries, and `compaction` entries (summarization usage, attributed to the session's most recent model from assistant `model` / `model_change.modelId`). Cursor: per-file byte offset + inode + `lastModel` in `cursors.files` (only complete lines are consumed; parser-owned fields such as `lastModel` carry forward on resume and reset when the inode changes). Dedupe: a stable key (`responseId`, else `${id}|${timestamp}`) is kept in `cursors.piSeen` (last 10k) across files and syncs, which covers `/fork` copies. Project attribution uses the session header `cwd`. `sync --rebuild pi` clears both cursor stores (`src/lib/cursor-scrub.js`).
  - Antigravity (`source=antigravity`, CLI `agy` / Antigravity 2.0 / Antigravity IDE) integrates via `src/lib/integrations/antigravity.js` + `src/lib/antigravity-config.js`, installing a `Stop` hook block (`vibeusage-tracker`) into `${ANTIGRAVITY_CONFIG_DIR:-~/.gemini/config}/hooks.json` (`notify.cjs --source=antigravity` emits `{"decision":""}` to satisfy strict protojson hook stdout). Transcripts: `resolveAntigravityBrainDirs()` (`~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-ide/brain`, overridable via `ANTIGRAVITY_CLI_HOME`/`AGY_HOME`, `ANTIGRAVITY_HOME`, `ANTIGRAVITY_IDE_HOME`) + `/<conversationId>/.system_generated/logs/transcript.jsonl`. Entrypoints in `src/lib/rollout.js`: `listAntigravityTranscriptFiles` → `parseAntigravityIncremental` → `parseAntigravityFile` / `normalizeAntigravityUsage` / `normalizeAntigravityModel`. Strips trailing session reasoning-effort suffixes (`-(none|low|medium|high|xhigh|max)`) so variants like `gemini-4-neon-xhigh`/`-medium`/`-high` merge under `gemini-4-neon`, and counts `MODEL` `PLANNER_RESPONSE` and `SYSTEM` `CHECKPOINT` summarization lines (attributing model-less checkpoints via per-file `lastModel`). Dedupe: bounded sliding window (last 10k `${conversationId}:${step_index}` keys) persisted in `cursors.antigravitySeen`. Optional project attribution resolves `workspace_uris` from `<appDataDir>/conversation_summaries.db` when `sqlite3` is available. `sync --rebuild antigravity` (or alias `agy`) clears file cursors, buckets, and `antigravitySeen` and enqueues zero-token retraction buckets (`cursors.pendingRetractBuckets` → `enqueueRetractedBuckets`) for any obsolete model keys not regenerated by the rebuild; `doctor --audit-tokens --source antigravity` (or `agy`) runs `src/lib/ops/sources/antigravity.js`.
- Hard-cut CLI integration contract:
  - `init` is the only supported command that mutates local AI CLI integration config.
  - `status`, `diagnostics`, `doctor`, and `sync` are read-only with respect to integration setup.
  - Legacy activation/auto-heal files were removed; do not reintroduce alternate integration entrypoints outside `src/lib/integrations/`.
- Root InsForge SDK loading contract:
  - Start at `src/lib/insforge-client.js` before touching CLI/device-token InsForge behavior.
  - Root CommonJS entrypoints load the official SDK via async `import("@insforge/sdk")`; direct `require("@insforge/sdk")` is not the repository-supported path.

### Dashboard

- Start here for web UI work:
  - `dashboard/src/main.jsx`
  - `dashboard/src/App.jsx`
  - `dashboard/src/pages/`
  - `dashboard/src/hooks/`
- UI layers (design rules in `dashboard/DESIGN.md`):
  - `dashboard/src/main.jsx` wraps the router in `dashboard/src/Shell.jsx`, the stable skin and toast root. `dashboard/src/preferences/Theme.tsx` selects default VU-1 or Matrix Green and persists local preferences. The dev gallery stays on VU-1.
  - `dashboard/src/ui/matrix-green/Dashboard.jsx` is the lazy Matrix Green overview. DashboardPage owns the shared session, period and data hooks. VU-1 uses its fixed client groups. Matrix Green receives the full breakdown and summary, selects available clients locally and reuses `sourceSlice`. Trend buckets cover all clients. Charts.jsx draws the signal, trends and activity. Breakdown.jsx renders all model groups in a scrollable list. Choice.jsx selects a client and ModelMark.jsx maps model IDs to bundled SVGs in brands/. green.css also styles the shared landing, leaderboard, resources and states.
  - Matrix Green's `ui/matrix-green/Public.jsx` renders the landing with `Artwork.jsx` and the public navigation. Both themes use the same sign-up and sign-in URLs. `LeaderboardPage.jsx` owns paging with the all-token metric. `Ranking.jsx` uses ranks 1–3 from the loaded first page, including ties. The public dashboard omits the private token channel breakdown.
  - `dashboard/src/pages/` holds the routed pages. A page arranges blocks on the 12-column grid and passes data. `DashboardPage.jsx`, `LeaderboardPage.jsx` and `LandingPage.jsx` are each one VU-1 device; `AgentResourcePage.jsx` uses the Landing type. The source filter narrows the model breakdown on the client (`sourceSlice` in `ui/vu1/derive.ts`); the data hooks take no source. `/leaderboard/u/:id` public profiles are gone and redirect to `/leaderboard`.
  - `dashboard/src/ui/vu1/` holds the VU-1 blocks built from the hardware kit (TopBar, UsageScreen, SourceSegment with its generic Segment, StatMinis, ModelList, RankScreen, MyRankLcd, Pager, InstallCommand, Keys, IdentityStrip, UpgradeToast, StateScreen, ClientList, GlobalMeter), their styles in `blocks.css` and `landing.css`, and the data helpers `types.ts`, `format.ts`, `derive.ts`, `rank.ts`, `grouping.ts`. Blocks format and derive; they never fetch.
  - `dashboard/src/ui/hardware/` holds the SPEC-01 hardware kit (MIT, `LICENSE` beside it), installed with `npx shadcn add` from local copies of the spec-01.vercel.app registry JSON (`@ui-sdk/react` and `@ui-sdk/core` pinned to `0.1.0-beta.5`). `lib/` holds its page-wide behaviors. The local edits are marked `vibeusage patch` and listed in `dashboard/DESIGN.md`.
  - `dashboard/src/ui/gallery/` is the dev-only SPEC-01 gallery at `/__vu1`, registered in `dashboard/src/main.jsx`.
  - `dashboard/src/styles/vu1.css` holds the VU-1 layout tokens: the 4px spacing scale `--spacing-s1..s8`, the page and device gutters, `--container-shell`, the 12-column `grid-page` and `grid-device` utilities, and the self-hosted IBM Plex Mono faces. `dashboard/src/styles.css` imports Tailwind and it.
  - `dashboard/scripts/check-design-ssot.mjs` (`npm --prefix dashboard run guardrail:design`) blocks literal colors and radii outside `dashboard/src/styles/tokens.css`, and spacing off the scale and `text-[Npx]` outside the kit.
- Auth/session integration first-read path:
  - `dashboard/src/main.jsx`
  - `dashboard/src/App.jsx`
  - `dashboard/src/lib/insforge-auth-client.ts`
  - `dashboard/src/lib/insforge-client.ts`
  - `dashboard/src/lib/vibeusage-api.ts`
- Dashboard InsForge session contract:
  - Hosted-auth restore is repository-owned and runs directly on `@insforge/sdk`; the dashboard does not use `@insforge/react` / `@insforge/react-router` as a runtime restore layer.
  - SDK session persistence and runtime session store are repository-owned and wrap the SDK token manager; `App.jsx` subscribes to that store instead of caching its own session truth.
  - Official refresh/state primitives currently used by local code are `auth.refreshSession()`, `auth.getCurrentUser()`, and `auth.signOut()`.
  - The auth client's base URL is the page origin. `dashboard/vercel.json` (prod) and the Vite dev proxy forward `/api/auth/*` to InsForge, so the httpOnly `insforge_refresh_token` cookie is first-party. Data calls (`createInsforgeClient`) still go straight to InsForge.
  - OAuth redirect entrypoints stay repository-owned, while PKCE callback exchange continues to run inside the SDK client.
- Copy and content source of truth:
  - `dashboard/src/content/copy.csv` holds English `text` and Simplified Chinese `text_zh_CN`. `src/shared/copy-registry.cjs` feeds the Vite defaults and `dashboard/src/lib/copy.ts`. `dashboard/src/preferences/locale.ts` resolves browser and saved preferences. App subscribes to language changes without recreating its session. When pulling an English-only sheet, `scripts/copy-sync.cjs` preserves translations by key and the local theme and language rows. Both dry-run and apply list new keys and changed English text for translation review. Run `npm run validate:copy` for placeholders, commands, links and dynamic resource keys.
- Public web assets:
  - `dashboard/public/`
  - Agent-readiness discovery assets live in `dashboard/public/openapi.json`, `dashboard/public/.well-known/`, `dashboard/public/llms.txt`, `dashboard/public/*/llms.txt`, `dashboard/public/*.md`, and `dashboard/public/sitemap.xml`.
  - Public developer-resource routes start at `dashboard/src/pages/AgentResourcePage.jsx`.
- Model display rule:
  - Usage dashboards should prefer backend-provided `display_model` for presentation.
  - `model_id` remains the only canonical key for filtering, pricing, and aggregation.
- Model display debug path:
  - Start at `dashboard/src/hooks/use-usage-model-breakdown.ts` for live fetch, cache fallback, and live snapshot reuse.
  - Then read `dashboard/src/lib/model-breakdown.ts` for final fleet/top-model label derivation.
  - Then read `dashboard/src/pages/DashboardPage.jsx` for summary-level fallback selection.
  - Then read `dashboard/src/ui/vu1/ModelList.tsx` and `dashboard/src/ui/vu1/grouping.ts` for the rendered model labels.
  - Browser-local cache helpers live in `dashboard/src/lib/dashboard-cache.ts` and `dashboard/src/lib/dashboard-live-snapshot.ts`.
- Dashboard provenance contract:
  - `edge` means successful backend truth, including immediate reuse of the last successful live snapshot while a refresh is in flight.
  - `cache` means browser-local fallback only after the current backend refresh fails.
  - `mock` means mock mode only; continuity helpers must not relabel cached or snapshot-backed data as mock.

### Edge Functions

- Author source path:
  - `insforge-src/functions-esm/`
- Shared helpers consumed by ESM functions:
  - `insforge-src/functions-esm/shared/`
  - `insforge-src/shared/*.mjs`
- Retired path:
  - `insforge-src/functions/`
- Usage response contract hotspots:
  - `insforge-src/shared/usage-pricing-core.js`
  - `insforge-src/shared/usage-pricing-core.mjs`
  - `insforge-src/shared/usage-metrics-core.js`
  - `insforge-src/shared/usage-metrics-core.mjs`
- Leaderboard data-source contract:
  - `insforge-src/functions-esm/vibeusage-leaderboard.js` and `insforge-src/functions-esm/vibeusage-leaderboard-profile.js` read only `vibeusage_leaderboard_snapshots`.
  - Do not reintroduce `_current` fallback views or request-time synthetic `generated_at` values for leaderboard responses.
- Usage summary and breakdown responses may expose both:
  - `model_id` as the canonical pricing and aggregation key
  - `display_model` as a response-only display field derived from `model_id` or `model`
- `vibeusage-pricing-sync` canonical identity sync rule:
  - deterministic raw-to-canonical aliases are backfilled to the earliest observed usage date in the scan window
  - pricing alias generation still consumes canonical models only; the backfill only affects `raw -> canonical`
- Generated deploy output:
  - `insforge-functions/`
- Build/load contract is ESM-only:
  - `scripts/build-insforge-functions.cjs`
  - `scripts/lib/load-edge-function.cjs`
- Runtime contract:
  - Generated artifacts inject `npm:@insforge/sdk` and bind `globalThis.createClient` inside the artifact.
  - The live runtime does not provide `globalThis.createClient` automatically.
- Use generated artifacts only for deployment validation and deployment, not as authoring sources.

### Scripts And Validation

- Build and deploy helpers:
  - `scripts/build-insforge-functions.cjs`
  - `scripts/lib/load-edge-function.cjs`
- Acceptance and smoke:
  - `scripts/acceptance/`
  - `scripts/smoke/`
- Policy and validation:
  - `scripts/ops/pr-risk-layer-gate.cjs`
  - `scripts/validate-architecture-guardrails.cjs`
  - `scripts/validate-copy-registry.cjs`
  - `scripts/validate-retros.cjs`

### Tests

- Primary test roots:
  - `test/*.test.js`
- Read the test file nearest to the module you are changing before widening scope.

## Documentation Map

- Product and backend overview:
  - `README.md`
  - `BACKEND_API.md`
- Workflow and runbooks:
  - `docs/ops/`
  - `docs/ops/pr-review-preflight.md`
  - `docs/tdd/README.md`
- Coordination:
  - `docs/coordination/index.yaml`
  - `docs/coordination/tasks/`
- Architecture/navigation source of truth:
  - `docs/repo-sitemap.md`

## Update Triggers

Update this sitemap when any of the following changes:

- the preferred source path for a module
- cross-module data flow or ownership boundaries
- active build/deploy entrypoints
- the first-read files for a major workflow
