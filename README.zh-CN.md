<div align="center">

<img src="dashboard/public/icon-192.png" width="72" alt="" />

# VibeUsage

**你的 AI 编程工具用了多少 token、大概花了多少钱，一个页面全看到。**

支持 Claude Code、Codex、Gemini CLI、OpenCode 等 9 款工具。

[English](README.md) · 简体中文

</div>

```bash
npx --yes vibeusage init
```

<div align="center">

<img src="docs/screenshots/dashboard.png" width="760" alt="VibeUsage 用量页面：本月 token 数、估算费用、排名、每日柱状图和模型列表" />

<sub>用量页面，图中为示例数据。</sub>

</div>

## 为什么用它

- **所有工具合在一起算。** 不用再挨个工具去查用量。
- **知道钱花在哪。** 每个模型用了多少 token、估算多少钱，都列得清楚。
- **看清自己的使用习惯。** 可以按天、周、月、年或全部时间查看，还能看到哪些天用得多。
- **装好就不用管。** 照常写代码，用量会在后台自动更新。
- **对话留在你的电脑上。** VibeUsage 只上传数量，不上传内容。[看看会传什么](#隐私)

## 开始使用

你需要一台 Mac、[Node.js 20](https://nodejs.org/)，以及一个用来登录的 GitHub 账号。

先运行 `node --version` 看看版本，应该以 `v20` 开头。如果是其他版本，`npx` 可能会装上旧版 VibeUsage，而且不会提示。

1. **安装。** 在终端里运行：

   ```bash
   npx --yes vibeusage init
   ```

   它会列出找到的 AI 工具，并自动接好。想先看看会改什么，可以运行 `npx --yes vibeusage init --dry-run`。

2. **登录。** 浏览器会自动打开，用 GitHub 登录即可。如果没有打开，就点终端里显示的链接。

3. **查看用量。** 打开 [www.vibeusage.cc](https://www.vibeusage.cc)。登录后会马上开始第一次上传，电脑里还留着的历史记录也会算进来。Hermes 和 OpenClaw 从安装之后开始统计。

之后照常使用你的 AI 工具就行，新用量一般在 30 分钟左右出现。想马上更新，就运行：

```bash
npx --yes vibeusage sync
```

### 也可以让 AI 帮你装

把下面这段话发给 Claude Code、Codex，或任何能在你电脑上运行命令的 AI 助手：

```text
请按照这份说明，在这台电脑上安装 VibeUsage：
https://github.com/victorGPT/vibeusage/blob/main/docs/AI_AGENT_INSTALL.zh-CN.md

打开浏览器之前先告诉我，因为我要自己用 GitHub 登录。
装完后告诉我：哪些 AI 工具已经接好，第一次上传有没有成功。
```

## 支持的工具

Claude Code · Codex CLI · Every Code · Gemini CLI · Antigravity · Kimi Code · OpenCode · Hermes · OpenClaw

- **Kimi Code：** 旧版 kimi-cli 也支持。
- **OpenCode：** 需要 `sqlite3`，macOS 自带。
- **Hermes 和 OpenClaw：** 从安装之后开始统计。装好后需要重启 OpenClaw gateway。

以后装了新工具，再运行一次 `npx --yes vibeusage init` 就能接上。

## 你会看到什么

<img src="docs/screenshots/activity.png" width="760" alt="活跃度视图：最近 52 周的方格图，用量越多的日子越亮" />

- **用量（Usage）：** 所选时间段的 token 数、估算费用和走势图。
- **活跃度（Activity）：** 最近 52 周哪些天在用，一眼看清。
- **模型：** 哪些模型用得最多，各花了多少钱。
- **排行榜（Leaderboard）：** 看看自己本周、本月和累计排在第几。
- **分享：** 复制一张用量图片，或者打开公开主页，把链接发给别人。

费用按模型价格估算。如果你用的是包月订阅，这个数字和实际账单会不一样。

## 隐私

VibeUsage 在你的电脑上读取各个工具的本地用量记录，只上传页面需要的数据。

| 会上传 | 不会上传 |
| --- | --- |
| 每半小时的 token 数，以及对应的工具和模型名称 | 你的提问和 AI 的回答 |
| 你所用**公开** GitHub 仓库的名称、链接和 token 数 | 你的代码和文件 |
| 电脑名称和操作系统 | 私有仓库的名称 |
| ChatGPT 套餐类型和起止日期（仅当 Codex 或 OpenCode 用它登录时） | 密码和 API key |

- **怎么判断仓库是否公开：** VibeUsage 会拿仓库名去问 GitHub。私有仓库的名称也会因此发给 GitHub，但不会发给 VibeUsage。
- **排行榜：** 上传用量后，你的总量会以 “Anonymous”（匿名）参与排名。只有打开 **Public profile**（公开主页）才会显示你的名字和头像，默认是关闭的。

## 看不到用量？

先运行这两条命令：

```bash
npx --yes vibeusage status
npx --yes vibeusage doctor
```

| 看到什么 | 怎么办 |
| --- | --- |
| 完全没有列出你的工具，或提示 `Unknown option` | 确认 `node --version` 以 `v20` 开头。如果不是，换成 Node.js 20，再运行一次 `npx --yes vibeusage init`。 |
| `Device token: unset` | 还没登录。运行 `npx --yes vibeusage init`。 |
| 你的工具显示 `unset` 或 `drifted` | 再运行一次 `npx --yes vibeusage init`。 |
| `Last upload: never`，或有上传错误 | 检查网络，然后运行 `npx --yes vibeusage sync`。 |
| OpenCode 显示 `missing-sqlite3` | 安装 `sqlite3`，然后运行 `npx --yes vibeusage sync`。 |
| 没有列出 Kimi Code | `status` 不显示它，请改用 `npx --yes vibeusage init --dry-run` 查看。 |
| 没有 OpenClaw 的用量 | 先完成 `init` 提示的步骤，重启 OpenClaw gateway，用它对话一次，再运行 `npx --yes vibeusage sync --from-openclaw`。 |

还是不行？[提个 issue](https://github.com/victorGPT/vibeusage/issues)，附上 `doctor` 的输出。

## 常见问题

**Linux 或 Windows 能用吗？** 目前优先支持 macOS，其他系统还没有完整支持。

**怎么更新？** 再运行一次 `npx --yes vibeusage init`。

**怎么卸载？**

```bash
npx --yes vibeusage uninstall
```

这会断开和各个工具的连接。加上 `--purge` 会同时删除 VibeUsage 留在电脑上的文件。已经上传的用量仍会保留在你的账号里，页面上暂时没有删除按钮。

## 了解更多

- [命令、设置和数据来源](docs/reference.zh-CN.md)
- [给 AI 助手的安装说明](docs/AI_AGENT_INSTALL.zh-CN.md)
- [OpenClaw 是怎么接入的（英文）](docs/openclaw-integration.md)
- [后端 API（英文）](BACKEND_API.md)

想参与开发？请看[开发指南（英文）](docs/development.md)。

[MIT 许可证](LICENSE)
