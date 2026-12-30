<div align="center">

<img src="dashboard/public/icon-192.png" width="72" alt="" />

# VibeUsage

**See how many tokens your AI coding tools use, and roughly what they cost, in one place.**

Works with Claude Code, Codex, Gemini CLI, OpenCode and five more.

English · [简体中文](README.zh-CN.md)

</div>

```bash
npx --yes vibeusage init
```

<div align="center">

<img src="docs/screenshots/dashboard.png" width="760" alt="The VibeUsage dashboard: tokens, estimated cost and rank for the month, a daily bar chart, and a list of models" />

<sub>The dashboard, shown with sample data.</sub>

</div>

## Why use it

- **One total for all your tools.** No more checking each tool separately.
- **Know where the money goes.** See tokens and estimated cost for every model you use.
- **Spot your habits.** Look at a day, week, month, year or all time, plus a map of your active days.
- **Nothing to remember.** Set it up once and keep working. Your usage updates in the background.
- **Your conversations stay on your computer.** VibeUsage uploads counts, not content. [See what is sent](#privacy).

## Get started

You need a Mac, [Node.js 20](https://nodejs.org/) and a GitHub account to sign in with.

Check your version with `node --version`. It should start with `v20`; with any other version, `npx` may install an old VibeUsage without telling you.

1. **Run the installer** in your terminal:

   ```bash
   npx --yes vibeusage init
   ```

   It lists the AI tools it finds and connects them. To preview the changes first, run `npx --yes vibeusage init --dry-run`.

2. **Sign in.** Your browser opens; sign in with GitHub. If it doesn't open, use the link printed in the terminal.

3. **See your usage** at [www.vibeusage.cc](https://www.vibeusage.cc). The first upload starts right after you sign in and includes past sessions still saved on your computer. Hermes and OpenClaw are counted from installation onward.

After that, use your AI tools as usual. New usage normally appears within about 30 minutes. To send it now:

```bash
npx --yes vibeusage sync
```

### Or let your AI agent do it

Paste this into Claude Code, Codex, or any agent that can run commands on your computer:

```text
Install VibeUsage on this computer by following this guide:
https://github.com/victorGPT/vibeusage/blob/main/docs/AI_AGENT_INSTALL.md

Tell me before my browser opens, because I need to sign in with GitHub myself.
When you finish, tell me which of my AI tools are connected and whether the first upload worked.
```

## Supported tools

Claude Code · Codex CLI · Every Code · Gemini CLI · Antigravity · Kimi Code · OpenCode · Hermes · OpenClaw

- **Kimi Code:** the older kimi-cli works too.
- **OpenCode:** needs `sqlite3`, which macOS already includes.
- **Hermes and OpenClaw:** counted from installation onward. Restart the OpenClaw gateway after setup.

Added a new tool later? Run `npx --yes vibeusage init` again to connect it.

## What you'll see

<img src="docs/screenshots/activity.png" width="760" alt="The Activity view: a grid of the last 52 weeks, brighter on days with more usage" />

- **Usage:** tokens, estimated cost and a chart for the period you pick.
- **Activity:** your last 52 weeks at a glance.
- **Models:** which models you use most, and what each one costs.
- **Leaderboard:** how your total compares with other users this week, this month or overall.
- **Share:** copy a picture of your dashboard, or turn on a public profile and send the link.

Costs are estimates based on model prices. If you pay a flat subscription, they won't match your bill.

## Privacy

VibeUsage reads your tools' local usage records on your computer and uploads only what the dashboard needs.

| Uploaded | Never uploaded |
| --- | --- |
| Token counts per half hour, with the tool and model name | Your prompts and the AI's replies |
| Names and links of **public** GitHub repositories you work in, with their token counts | Your code and files |
| Your computer's name and operating system | Names of private repositories |
| Your ChatGPT plan and its dates, if Codex or OpenCode is signed in with one | Passwords and API keys |

- **Checking repositories:** to find out whether a repository is public, VibeUsage asks GitHub about it by name. A private repository's name goes to GitHub for that check, but not to VibeUsage.
- **Leaderboard:** once you upload usage, your total is ranked there as "Anonymous". Your name and picture appear only if you turn on **Public profile**, which is off by default.

## Not seeing your usage?

Start with these two commands:

```bash
npx --yes vibeusage status
npx --yes vibeusage doctor
```

| What you see | What to do |
| --- | --- |
| Your tool isn't listed at all, or you get `Unknown option` | Check that `node --version` starts with `v20`. If not, switch to Node.js 20 and run `npx --yes vibeusage init` again. |
| `Device token: unset` | You aren't signed in yet. Run `npx --yes vibeusage init`. |
| Your tool says `unset` or `drifted` | Run `npx --yes vibeusage init` again. |
| `Last upload: never`, or an upload error | Check your connection, then run `npx --yes vibeusage sync`. |
| OpenCode says `missing-sqlite3` | Install `sqlite3`, then run `npx --yes vibeusage sync`. |
| Kimi Code isn't listed | `status` doesn't show it. Run `npx --yes vibeusage init --dry-run` instead. |
| OpenClaw is missing | Follow any steps `init` prints, restart the OpenClaw gateway, use it once, then run `npx --yes vibeusage sync --from-openclaw`. |

Still stuck? [Open an issue](https://github.com/victorGPT/vibeusage/issues) and include the output of `doctor`.

## Common questions

**Does it work on Linux or Windows?** It is built for macOS first. Other systems aren't fully supported yet.

**How do I update?** Run `npx --yes vibeusage init` again.

**How do I uninstall it?**

```bash
npx --yes vibeusage uninstall
```

This disconnects your tools. Add `--purge` to also delete VibeUsage's files from your computer. Usage you already uploaded stays in your account; the dashboard has no delete button yet.

## Learn more

- [Commands, settings and where the data comes from](docs/reference.md)
- [Install guide for AI agents](docs/AI_AGENT_INSTALL.md)
- [How the OpenClaw connection works](docs/openclaw-integration.md)
- [Backend API](BACKEND_API.md)

Want to contribute? Start with the [development guide](docs/development.md).

[MIT License](LICENSE)
