# Development guide

[Back to README](../README.md) · [返回中文 README](../README.zh-CN.md)

You need Node.js 20.x.

```bash
git clone https://github.com/victorGPT/vibeusage.git
cd vibeusage
npm install
npm --prefix dashboard install
npm run dashboard:dev
```

To see the dashboard with sample data and no account, open the address Vite prints and add `?mock=1`.

## Useful commands

| Command | What it does |
| --- | --- |
| `node bin/tracker.js --help` | Run the CLI from source |
| `npm test` | Run the tests |
| `npm run ci:local` | Run the full local CI check |
| `npm run build:insforge` | Build the backend functions |
| `npm run build:insforge:check` | Check that the built functions are current |
| `npm run validate:copy` | Check the interface text registry |
| `npm run validate:ui-hardcode` | Find interface text outside the registry |
| `npm run validate:guardrails` | Check architecture rules |
| `npm run smoke` | Run backend smoke checks (needs a configured backend) |

## Before a larger change

- Read [`AGENTS.md`](../AGENTS.md) and the [repository map](repo-sitemap.md).
- Keep interface text in `dashboard/src/content/copy.csv`.
- For API work, see the [backend API](../BACKEND_API.md) and [dashboard API notes](dashboard/api.md).
