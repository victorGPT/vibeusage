# VibeUsage reference

English · [简体中文](reference.zh-CN.md) · [Back to README](../README.md)

## Commands

Every command runs through `npx`; no global install is needed.

| Command | What it does |
| --- | --- |
| `npx --yes vibeusage init` | Connect your AI tools, sign in and start the first upload. Run it again to update or repair. |
| `npx --yes vibeusage sync` | Read new usage and upload it now. |
| `npx --yes vibeusage status` | Show sign-in, upload and tool connection status. |
| `npx --yes vibeusage doctor` | Check for common problems. |
| `npx --yes vibeusage diagnostics` | Print detailed status as JSON. |
| `npx --yes vibeusage uninstall` | Disconnect your AI tools. |
| `npx --yes vibeusage --help` | List commands and options. |

Useful options:

| Option | What it does |
| --- | --- |
| `init --dry-run` | Preview without changing anything. |
| `init --yes` | Skip the confirmation question. |
| `init --no-open` | Print the sign-in link instead of opening a browser. |
| `init --link-code <code>` | Sign in with a code from the dashboard's **Install** button. |
| `sync --drain` | Keep uploading until nothing is waiting. |
| `sync --from-openclaw` | Include OpenClaw usage. |
| `sync --rebuild <source>` | Recount one tool from its local logs. Hours whose logs are missing or incomplete keep their old totals. |
| `sync --rebuild <source> --allow-data-loss` | Recount and discard hours that the remaining logs don't cover. This can permanently lower your history. |
| `diagnostics --out diagnostics.json` | Also save the output to a file. |
| `doctor --json` | Print the report as JSON. |
| `uninstall --purge` | Also delete `~/.vibeusage`. |
| `--debug` | Show the original backend errors, for example `npx --yes vibeusage --debug sync`. |

`<source>` is a tool's id, such as `claude`, `codex` or `gemini`. An unknown id prints the full list.

## Where usage comes from

| Tool | Local source | When it updates |
| --- | --- | --- |
| Codex CLI | `~/.codex/sessions/**/rollout-*.jsonl` | `notify` command |
| Every Code | `~/.code/sessions/**/rollout-*.jsonl` | `notify` command |
| Claude Code | `~/.claude/projects/**/*.jsonl` | Plugin: `Stop` and `SessionEnd` |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*` (`.json` or `.jsonl`) | `SessionEnd` hook |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/*/.system_generated/logs/transcript.jsonl` | `Stop` hook |
| Kimi Code | `~/.kimi-code/sessions/*/*/agents/*/wire.jsonl` | `SessionEnd` and `Stop` hooks |
| kimi-cli (older) | `~/.kimi/sessions/*/*/wire.jsonl` | `SessionEnd` and `Stop` hooks |
| OpenCode | `~/.local/share/opencode/opencode.db`, read with `sqlite3` | Plugin |
| Hermes | `~/.vibeusage/tracker/hermes.usage.jsonl`, written by the VibeUsage plugin | Plugin |
| OpenClaw | `~/.vibeusage/tracker/openclaw-usage-ledger.jsonl`, written by the VibeUsage plugin | Plugin |

`sync` also counts pi sessions in `~/.pi/agent/sessions` if that folder exists, although `init` doesn't set up pi.

Hermes and OpenClaw conversations and databases are never read. Their plugins record token counts and a few details such as the model. See [OpenClaw integration](openclaw-integration.md) for the exact fields.

## How it works

1. `init` adds a small hook or plugin to each tool it finds. Only `init` connects tools or repairs their connection.
2. When a tool finishes a turn or session, the hook starts a background sync.
3. The sync reads new records and adds them up in half-hour blocks (UTC) on your computer.
4. Totals are uploaded automatically about every 30 minutes at most. Running `sync` yourself uploads right away.

The [README](../README.md#privacy) lists what is uploaded. If you use OpenClaw, VibeUsage also records that its plugin is enabled on this computer.

Local files are in `~/.vibeusage/`. Your sign-in token for this computer is saved in `~/.vibeusage/tracker/config.json`.

## Settings

Most people don't need these. Set them as environment variables:

| Variable | What it changes | Default |
| --- | --- | --- |
| `VIBEUSAGE_DASHBOARD_URL` | Dashboard address | `https://www.vibeusage.cc` |
| `VIBEUSAGE_INSFORGE_BASE_URL` | Backend address | Hosted service |
| `VIBEUSAGE_DEVICE_TOKEN` | Sign-in token for this computer | None |
| `VIBEUSAGE_HTTP_TIMEOUT_MS` | Request timeout in milliseconds | `20000` |
| `VIBEUSAGE_DEBUG` | `1` shows more error detail | Off |

A backend address or token already saved in `config.json` takes priority over the environment variable.

If a tool keeps its files somewhere else:

| Variable | Default |
| --- | --- |
| `CODEX_HOME` | `~/.codex` |
| `CODE_HOME` | `~/.code` |
| `GEMINI_HOME` | `~/.gemini` |
| `KIMI_CODE_HOME` | `~/.kimi-code` |
| `KIMI_HOME` | `~/.kimi` |
| `OPENCODE_HOME` | `~/.local/share/opencode` |
| `HERMES_HOME` | `~/.hermes` |
