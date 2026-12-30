# 让 AI 助手安装 VibeUsage

[English](AI_AGENT_INSTALL.md) · 简体中文

**如果你是用户：** 把这个页面的链接发给你的 AI 助手，让它安装 VibeUsage。你只需要在浏览器打开时用 GitHub 登录。

**如果你是 AI 助手：** 请按下面的步骤操作。VibeUsage 用来查看各个 AI 编程工具用了多少 token。请原样使用文中的 `npx` 命令，电脑上通常没有全局的 `vibeusage` 命令。

## 1. 检查电脑环境

```bash
node --version
```

- 需要 Node.js 20.x。如果是其他版本，`npx` 可能会装上支持工具更少的旧版 VibeUsage，而且不会提示。如果没有安装或版本不对，先告诉用户，征得同意后再安装或切换。
- 主要支持 macOS。如果是其他系统，请告诉用户目前支持还不完整。
- 如果用户装了 OpenCode，确认 `sqlite3 --version` 能运行。

## 2. 预览会改什么

```bash
npx --yes vibeusage init --dry-run
```

这一步不会改任何设置。告诉用户找到了哪些工具，接下来会接入哪些。

## 3. 安装并登录

先告诉用户：浏览器会打开，需要用户自己用 GitHub 登录。然后运行：

```bash
npx --yes vibeusage init --yes
```

- 命令最多等待 10 分钟让用户登录。请留足超时时间，或放到后台运行。
- 如果浏览器没有打开，把 `Visit:` 后面的链接发给用户。必须在这台电脑上打开。
- 如果用户给了你一条从网页复制的、带安装码的命令，就改用那一条，它不需要打开浏览器。
- 不要向用户索要密码或 token。

看到 `You are all set!` 和 `Account linked.` 就表示成功。

如果 `init` 提示 OpenClaw 需要确认，把显示的命令交给用户，由用户决定是否运行。之后再运行一次 `init`，并提醒用户重启 OpenClaw gateway。

## 4. 确认能正常使用

```bash
npx --yes vibeusage sync
npx --yes vibeusage status
npx --yes vibeusage doctor
```

请逐条运行，并检查：

- `Device token: set`
- `Last upload` 后面有时间；如果用户还没有任何用量，显示 `never` 是正常的
- 用户已有的工具后面显示 `set`。Codex 和 Every Code 显示的是一条命令，而不是 `set`。`status` 不列出 Kimi Code，请用 `npx --yes vibeusage init --dry-run` 查看。

`status` 和 `doctor` 不会改动任何东西。`sync` 会上传新用量，并在本地记录进度，但不会改 AI 工具的设置。只有 `init` 会接入工具或修复连接，只有 `uninstall` 会断开连接。

## 5. 告诉用户结果

告诉用户：哪些工具已经接好、上传是否成功、还有什么需要用户自己做，以及可以在 <https://www.vibeusage.cc> 查看用量。

## 遇到问题时

| 问题 | 怎么办 |
| --- | --- |
| 登录超时 | 重新执行第 3 步。 |
| 某个工具显示 `unset` 或 `drifted` | 再运行一次 `npx --yes vibeusage init --yes`。 |
| 上传失败 | 检查网络，然后运行 `npx --yes vibeusage --debug sync`，把错误信息给用户看。 |
| OpenCode 显示 `missing-sqlite3` | 征得用户同意后安装 `sqlite3`，再同步一次。 |
| 没有 OpenClaw 的用量 | 重启它的 gateway，请用户发一条消息，再运行 `npx --yes vibeusage sync --from-openclaw`。 |

要撤销安装，运行 `npx --yes vibeusage uninstall`。只有用户也想删除 VibeUsage 的本地文件时，才加 `--purge`。

## 注意

- 不要改动和 VibeUsage 无关的设置。
- 提问、回答和代码都不会上传。用户问起时，可以参考[会上传哪些数据](../README.zh-CN.md#隐私)。
