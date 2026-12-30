const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const RUNTIME_DIRS = ["bin", "src", "dashboard", "insforge-src", "insforge-functions", "scripts"];

// Leftovers outside the CLI, pinned line by line. Only remove entries, never add.
const KNOWN_LEFTOVERS = [
  'dashboard/scripts/capture-dashboard-screenshot.mjs: readArg("--url", process.env.VIBESCORE_SCREENSHOT_URL) || "http://localhost:5173/?screenshot=1";',
  'insforge-functions/vibeusage-link-code-exchange.js: var DEVICE_NAME_FALLBACK = "VibeScore CLI";',
  'insforge-src/functions-esm/vibeusage-link-code-exchange.js: const DEVICE_NAME_FALLBACK = "VibeScore CLI";',
  "scripts/acceptance/model-identity-alias-table.cjs: process.env.VIBESCORE_INSFORGE_BASE_URL ||",
  'scripts/acceptance/usage-daily-rollup-empty-fallback.cjs: process.env.VIBESCORE_ROLLUP_ENABLED = "1";',
  'scripts/acceptance/usage-daily-rollup-fallback.cjs: process.env.VIBESCORE_ROLLUP_ENABLED = "1";',
  'scripts/acceptance/usage-summary-rollup-empty-fallback.cjs: process.env.VIBESCORE_ROLLUP_ENABLED = "1";',
  'scripts/acceptance/usage-summary-rollup-fallback.cjs: process.env.VIBESCORE_ROLLUP_ENABLED = "1";',
];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const next = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(next, out);
    else out.push(next);
  }
  return out;
}

test("runtime code contains no vibescore references in any letter case", () => {
  const offenders = [];
  for (const rel of RUNTIME_DIRS) {
    const dir = path.join(ROOT, rel);
    if (!fs.existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const text = fs.readFileSync(file, "utf8");
      if (!/vibescore/i.test(text)) continue;
      const name = path.relative(ROOT, file).split(path.sep).join("/");
      for (const line of text.split("\n")) {
        if (/vibescore/i.test(line)) offenders.push(`${name}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders.sort(), KNOWN_LEFTOVERS);
});
