# VibeUsage 参考手册

[English](reference.md) · 简体中文 · [返回 README](../README.zh-CN.md)

## 命令

所有命令都通过 `npx` 运行，不需要全局安装。

| 命令 | 作用 |
| --- | --- |
| `npx --yes vibeusage init` | 接入 AI 工具、登录并开始第一次上传。更新或修复时再运行一次即可。 |
| `npx --yes vibeusage sync` | 立即读取并上传新用量。 |
| `npx --yes vibeusage status` | 查看登录、上传和各工具的连接状态。 |
| `npx --yes vibeusage doctor` | 检查常见问题。 |
| `npx --yes vibeusage diagnostics` | 以 JSON 格式输出详细状态。 |
| `npx --yes vibeusage uninstall` | 断开和 AI 工具的连接。 |
| `npx --yes vibeusage --help` | 列出命令和选项。 |

常用选项：

| 选项 | 作用 |
| --- | --- |
| `init --dry-run` | 只预览，不做任何改动。 |
| `init --yes` | 跳过确认提问。 |
| `init --no-open` | 不打开浏览器，只显示登录链接。 |
| `init --link-code <code>` | 用网页上 **Install** 按钮给出的安装码登录。 |
| `sync --drain` | 一直上传，直到没有待传数据。 |
| `sync --from-openclaw` | 同时统计 OpenClaw 的用量。 |
| `sync --rebuild <source>` | 根据本地日志重新统计某个工具。日志缺失或不完整的时段会保留原来的数字。 |
| `sync --rebuild <source> --allow-data-loss` | 重新统计，并丢弃现有日志覆盖不到的时段。历史用量可能因此永久减少。 |
| `diagnostics --out diagnostics.json` | 同时把结果保存到文件。 |
| `doctor --json` | 以 JSON 格式输出检查结果。 |
| `uninstall --purge` | 同时删除 `~/.vibeusage`。 |
| `--debug` | 显示后端返回的原始错误，例如 `npx --yes vibeusage --debug sync`。 |

`<source>` 是工具的代号，例如 `claude`、`codex`、`gemini`。填错时会列出全部可用代号。

## 用量从哪里来

| 工具 | 本地来源 | 什么时候更新 |
| --- | --- | --- |
| Codex CLI | `~/.codex/sessions/**/rollout-*.jsonl` | `notify` 命令 |
| Every Code | `~/.code/sessions/**/rollout-*.jsonl` | `notify` 命令 |
| Claude Code | `~/.claude/projects/**/*.jsonl` | 插件：`Stop` 和 `SessionEnd` |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*`（`.json` 或 `.jsonl`） | `SessionEnd` hook |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/*/.system_generated/logs/transcript.jsonl` | `Stop` hook |
| Kimi Code | `~/.kimi-code/sessions/*/*/agents/*/wire.jsonl` | `SessionEnd` 和 `Stop` hook |
| kimi-cli（旧版） | `~/.kimi/sessions/*/*/wire.jsonl` | `SessionEnd` 和 `Stop` hook |
| OpenCode | `~/.local/share/opencode/opencode.db`，通过 `sqlite3` 读取 | 插件 |
| Hermes | `~/.vibeusage/tracker/hermes.usage.jsonl`，由 VibeUsage 插件写入 | 插件 |
| OpenClaw | `~/.vibeusage/tracker/openclaw-usage-ledger.jsonl`，由 VibeUsage 插件写入 | 插件 |

如果存在 `~/.pi/agent/sessions`，`sync` 也会统计其中的 pi 用量，不过 `init` 不会配置 pi。

VibeUsage 不读取 Hermes 和 OpenClaw 的对话或数据库，它们的插件只记录 token 数和模型等少量信息。具体字段见 [OpenClaw 接入说明（英文）](openclaw-integration.md)。

## 工作方式

1. `init` 给找到的每个工具加一个小的 hook 或插件。只有 `init` 会接入工具或修复连接。
2. 工具完成一轮对话或结束会话时，hook 会在后台启动同步。
3. 同步会读取新记录，在你的电脑上按半小时（UTC 时间）汇总。
4. 自动上传最多约每 30 分钟一次。自己运行 `sync` 会立即上传。

上传内容见 [README](../README.zh-CN.md#隐私)。如果你使用 OpenClaw，VibeUsage 还会记录这台电脑启用了它的插件。

本地文件放在 `~/.vibeusage/`，这台电脑的登录凭证保存在 `~/.vibeusage/tracker/config.json`。

## 设置

大多数人用不到。需要时可以设置环境变量：

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `VIBEUSAGE_DASHBOARD_URL` | 网页地址 | `https://www.vibeusage.cc` |
| `VIBEUSAGE_INSFORGE_BASE_URL` | 后端地址 | 官方服务 |
| `VIBEUSAGE_DEVICE_TOKEN` | 这台电脑的登录凭证 | 无 |
| `VIBEUSAGE_HTTP_TIMEOUT_MS` | 请求超时时间（毫秒） | `20000` |
| `VIBEUSAGE_DEBUG` | 设为 `1` 时显示更多错误信息 | 关闭 |

如果 `config.json` 里已经保存了后端地址或登录凭证，会优先使用保存的值，而不是环境变量。

如果某个工具的文件放在别处：

| 变量 | 默认值 |
| --- | --- |
| `CODEX_HOME` | `~/.codex` |
| `CODE_HOME` | `~/.code` |
| `GEMINI_HOME` | `~/.gemini` |
| `KIMI_CODE_HOME` | `~/.kimi-code` |
| `KIMI_HOME` | `~/.kimi` |
| `OPENCODE_HOME` | `~/.local/share/opencode` |
| `HERMES_HOME` | `~/.hermes` |
