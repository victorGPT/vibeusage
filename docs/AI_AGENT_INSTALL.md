# Install VibeUsage with an AI agent

English · [简体中文](AI_AGENT_INSTALL.zh-CN.md)

**If you are a person:** send your agent the link to this page and ask it to install VibeUsage. You only need to sign in with GitHub when your browser opens.

**If you are the agent:** follow the steps below. VibeUsage shows the user how many tokens their AI coding tools use. Use the `npx` commands exactly as written; there is usually no global `vibeusage` command.

## 1. Check the computer

```bash
node --version
```

- Node.js 20.x is required. On any other version, `npx` may silently install an old VibeUsage that supports fewer tools. If it is missing or a different version, tell the user and ask before installing or switching.
- macOS is the main supported system. On anything else, tell the user that support is incomplete.
- If the user has OpenCode, check that `sqlite3 --version` works.

## 2. Preview the changes

```bash
npx --yes vibeusage init --dry-run
```

This changes no settings. Tell the user which tools were found and what will be connected.

## 3. Install and sign in

Tell the user that a browser window will open and that they must sign in with GitHub themselves. Then run:

```bash
npx --yes vibeusage init --yes
```

- The command waits up to 10 minutes for the sign-in. Allow for that in your timeout, or run it in the background.
- If no browser opens, give the user the link printed after `Visit:`. It must be opened on this same computer.
- If the user gave you an install command with a code from the dashboard, run that command instead. It skips the browser.
- Never ask for the user's password or token.

Success looks like `You are all set!` and `Account linked.`

If `init` says OpenClaw needs confirmation, show the user the printed command and let them decide whether to run it. Afterwards, run `init` again and ask them to restart the OpenClaw gateway.

## 4. Check that it works

```bash
npx --yes vibeusage sync
npx --yes vibeusage status
npx --yes vibeusage doctor
```

Run them one at a time. Look for:

- `Device token: set`
- a time next to `Last upload`; `never` is normal if the user has no usage yet
- `set` next to each tool the user has. Codex and Every Code show a command instead of `set`. Kimi Code is not listed in `status`; check it with `npx --yes vibeusage init --dry-run`.

`status` and `doctor` don't change anything. `sync` uploads new usage and saves its progress locally, but doesn't change the settings of any AI tool. Only `init` connects tools or repairs their connection, and only `uninstall` removes it.

## 5. Report back

Tell the user which tools are connected, whether the upload worked, anything they still need to do, and that their usage is at <https://www.vibeusage.cc>.

## If something goes wrong

| Problem | What to do |
| --- | --- |
| Sign-in timed out | Run step 3 again. |
| A tool is `unset` or `drifted` | Run `npx --yes vibeusage init --yes` again. |
| Upload failed | Check the connection, then run `npx --yes vibeusage --debug sync` and show the user the error. |
| OpenCode reader says `missing-sqlite3` | Ask the user before installing `sqlite3`, then sync again. |
| No OpenClaw usage | Restart its gateway, have the user send one message, then run `npx --yes vibeusage sync --from-openclaw`. |

To undo the installation, run `npx --yes vibeusage uninstall`. Add `--purge` only if the user also wants VibeUsage's local files deleted.

## Limits

- Don't change settings unrelated to VibeUsage.
- Prompts, replies and code are not uploaded. See [what is uploaded](../README.md#privacy) if the user asks.
