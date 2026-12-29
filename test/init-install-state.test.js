"use strict";

// Runs bin/tracker.js in its own HOME against stand-ins that copy the on-disk format, messages and
// exit codes of Claude Code 2.1.358 and OpenClaw 2026.9.5.

const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const TRACKER = path.join(__dirname, "..", "bin", "tracker.js");
const MARKETPLACE = "vibeusage-local";
const CLAUDE_REF = "vibeusage-claude-sync@vibeusage-local";
const OPENCLAW_ID = "openclaw-session-sync";

const PRELUDE = `
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.HOME;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(home, "calls.log"), JSON.stringify([path.basename(__filename), ...args]) + "\\n");
const read = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : d);
const edit = (f, d, fn) => {
  const v = read(f, d);
  fn(v);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v, null, 2));
};
const fail = (msg) => { console.error(msg); process.exit(1); };
`;

const CLAUDE = `
const dir = path.join(home, ".claude", "plugins");
const known = path.join(dir, "known_marketplaces.json");
const installed = path.join(dir, "installed_plugins.json");
const settings = path.join(home, ".claude", "settings.json");
const verb = args[1] === "marketplace" ? "marketplace " + args[2] : args[1];
if (verb === "marketplace add") {
  const source = { source: "directory", path: args[3] };
  const { name } = read(path.join(args[3], ".claude-plugin", "marketplace.json"));
  edit(known, {}, (v) => { v[name] = { source, installLocation: args[3], lastUpdated: "2026-12-29T00:00:00.000Z" }; });
  edit(settings, {}, (v) => { (v.extraKnownMarketplaces ??= {})[name] = { source }; });
} else if (verb === "marketplace update") {
  if (!read(known, {})[args[3]]) fail("Marketplace '" + args[3] + "' not found");
} else if (verb === "marketplace remove") {
  if (process.env.FAKE_CLAUDE_REMOVE_FAILS) fail("Failed to remove marketplace");
  edit(known, {}, (v) => { delete v[args[3]]; });
  edit(settings, {}, (v) => { delete v.extraKnownMarketplaces?.[args[3]]; });
} else if (verb === "install") {
  edit(installed, { version: 2, plugins: {} }, (v) => { v.plugins[args[2]] = [{ scope: "user", version: "0.0.0" }]; });
  edit(settings, {}, (v) => { (v.enabledPlugins ??= {})[args[2]] = true; });
} else if (verb === "update") {
  if (!read(installed, { plugins: {} }).plugins[args[2]]) fail("Plugin not found");
} else if (verb === "uninstall") {
  edit(installed, { version: 2, plugins: {} }, (v) => { delete v.plugins[args[2]]; });
  edit(settings, {}, (v) => { delete v.enabledPlugins?.[args[2]]; });
} else fail("unexpected: " + args.join(" "));
`;

const OPENCLAW = `
const config = path.join(home, ".openclaw", "openclaw.json");
const id = ${JSON.stringify(OPENCLAW_ID)};
const [group, verb] = args;
if (group === "plugins" && verb === "install") {
  if (process.env.FAKE_OPENCLAW_BROKEN) fail("WARNING - first line\\nsecond line\\nthe real reason");
  const dir = args.slice(2).find((a) => !a.startsWith("--"));
  const warning = "WARNING - Installing plugin from local path: " + dir +
    "\\nThis source is outside ClawHub review and trust metadata. Only continue if you trust the publisher, package contents, and install source.";
  if (!args.includes("--force")) fail(warning + "\\nInstall cancelled; rerun with --force after reviewing the source.");
  if (!fs.existsSync(path.join(dir, "openclaw.plugin.json"))) fail("plugin manifest not found");
  edit(config, {}, (v) => {
    const plugins = (v.plugins ??= {});
    const paths = ((plugins.load ??= {}).paths ??= []);
    if (!paths.includes(dir)) paths.push(dir);
    ((plugins.entries ??= {})[id] ??= {}).enabled = true;
  });
  console.log(warning + "\\nLinked plugin path: " + dir);
} else if (group === "plugins" && verb === "enable") {
  if (process.env.FAKE_OPENCLAW_CONSENT) {
    fail('Plugin "' + id + '" requires capability consent. Rerun the command with --accept-capabilities after reviewing the plugin.');
  }
  edit(config, {}, (v) => { v.plugins.entries[id].enabled = true; });
} else if (group === "config" && verb === "set") {
  edit(config, {}, (v) => { v.plugins.entries[id].hooks = { allowConversationAccess: true }; });
} else fail("unexpected: " + args.join(" "));
`;

function setup(t, { claude = false, openclaw = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-install-state-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(root, "my home"); // the printed command must survive a space
  const bin = path.join(root, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  const stub = (name, dir, body) => {
    fs.mkdirSync(path.join(home, dir));
    fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${PRELUDE}${body}`, { mode: 0o755 });
  };
  if (claude) stub("claude", ".claude", CLAUDE);
  if (openclaw) stub("openclaw", ".openclaw", OPENCLAW);

  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: os.tmpdir() };
  const run = (command, args, extraEnv) => {
    const res = cp.spawnSync(command, args, {
      cwd: home,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      input: "",
      timeout: 60_000,
    });
    assert.equal(res.status, 0, `${command} ${args.join(" ")}\n${res.stdout}${res.stderr}`);
    return res.stdout.replace(/\x1b\[\d+m/g, "");
  };
  return {
    home,
    json: (...parts) => JSON.parse(fs.readFileSync(path.join(home, ...parts), "utf8")),
    write(value, ...parts) {
      const file = path.join(home, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    },
    calls() {
      const file = path.join(home, "calls.log");
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).join(" "));
    },
    init: (extraEnv) =>
      run(process.execPath, [TRACKER, "init", "--yes", "--no-auth", "--no-open", "--base-url", "http://127.0.0.1:9"], extraEnv),
    uninstall: (extraEnv) => run(process.execPath, [TRACKER, "uninstall"], extraEnv),
    status: () => run(process.execPath, [TRACKER, "status"]),
    shell: (command) => run("/bin/sh", ["-c", command]),
  };
}

const USER_MARKETPLACES = {
  "my-local": { source: { source: "directory", path: "/somewhere/else" }, installLocation: "/somewhere/else" },
  "my-github": { source: { source: "github", repo: "me/plugins" }, installLocation: "/clone" },
};
const USER_PLUGINS = { "mine@my-local": [{ scope: "user", version: "1.0.0" }] };

function seedUserClaude(sandbox, marketplaces = USER_MARKETPLACES) {
  sandbox.write(marketplaces, ".claude", "plugins", "known_marketplaces.json");
  sandbox.write({ version: 2, plugins: USER_PLUGINS }, ".claude", "plugins", "installed_plugins.json");
  sandbox.write({ enabledPlugins: { "mine@my-local": true } }, ".claude", "settings.json");
}

test("init reports Claude Code configured, stays idempotent, and uninstall leaves only the user's entries", (t) => {
  const sandbox = setup(t, { claude: true });
  seedUserClaude(sandbox);

  assert.match(sandbox.init(), /\* Claude Code +\[Plugin installed\]/);
  assert.match(sandbox.init(), /\* Claude Code +\[Plugin already installed\]/);
  assert.match(sandbox.status(), /- Claude plugin: set/);
  const adds = sandbox.calls().filter((call) => call.includes("marketplace add"));
  assert.equal(adds.length, 1, "a repeated init must not add the marketplace again");

  assert.match(sandbox.uninstall(), /- Claude plugin removed/);
  assert.deepEqual(sandbox.json(".claude", "plugins", "known_marketplaces.json"), USER_MARKETPLACES);
  assert.deepEqual(sandbox.json(".claude", "plugins", "installed_plugins.json").plugins, USER_PLUGINS);
  const settings = sandbox.json(".claude", "settings.json");
  assert.deepEqual(settings.enabledPlugins, { "mine@my-local": true });
  assert.deepEqual(settings.extraKnownMarketplaces, {});
  assert.equal(fs.existsSync(path.join(sandbox.home, ".vibeusage", "tracker", "claude-marketplace")), false);
});

test("uninstall leaves a same-named marketplace that points at the user's own directory", (t) => {
  const sandbox = setup(t, { claude: true });
  const mine = { [MARKETPLACE]: { source: { source: "directory", path: "/my/own/vibeusage-local" } } };
  seedUserClaude(sandbox, mine);

  sandbox.uninstall();

  assert.deepEqual(sandbox.json(".claude", "plugins", "known_marketplaces.json"), mine);
  assert.deepEqual(sandbox.calls(), []);
});

test("uninstall keeps the marketplace directory while Claude still registers it", (t) => {
  const sandbox = setup(t, { claude: true });
  sandbox.init();

  sandbox.uninstall({ FAKE_CLAUDE_REMOVE_FAILS: "1" });
  const { path: registered } = sandbox.json(".claude", "plugins", "known_marketplaces.json")[MARKETPLACE].source;
  assert.equal(fs.existsSync(registered), true);

  sandbox.uninstall();
  assert.equal(sandbox.json(".claude", "plugins", "known_marketplaces.json")[MARKETPLACE], undefined);
  assert.equal(sandbox.json(".claude", "plugins", "installed_plugins.json").plugins[CLAUDE_REF], undefined);
  assert.equal(fs.existsSync(registered), false);
});

test("init leaves OpenClaw source confirmation to the user and finishes once they confirm", (t) => {
  const sandbox = setup(t, { claude: true, openclaw: true });

  const first = sandbox.init();
  assert.match(first, /\* Claude Code +\[Plugin installed\]/, "the rest of init must complete");
  assert.match(first, /OpenClaw Session Plugin \[Skipped - OpenClaw needs your confirmation/);
  assert.match(first, /Run vibeusage init again/);
  assert.doesNotMatch(first, /WARNING|ClawHub review|Install cancelled/);
  assert.equal(sandbox.calls().some((call) => call.includes("--force")), false, "init must not confirm");
  assert.equal(fs.existsSync(path.join(sandbox.home, ".openclaw", "openclaw.json")), false);

  const command = first.split("\n").find((line) => line.trim().startsWith("openclaw plugins install"));
  assert.ok(command, first);
  sandbox.shell(command);

  assert.match(sandbox.init(), /\* OpenClaw Session Plugin \[Session plugin linked/);
  assert.match(sandbox.init(), /\* OpenClaw Session Plugin \[Session plugin already linked\]/);
  assert.match(sandbox.status(), /- OpenClaw session plugin: set/);
  const forced = sandbox.calls().filter((call) => call.includes("--force"));
  assert.equal(forced.length, 1, "only the user's own command may confirm");
});

test("init hands capability consent back to the user when re-enabling the plugin", (t) => {
  const sandbox = setup(t, { openclaw: true });
  const command = sandbox.init().split("\n").find((line) => line.trim().startsWith("openclaw plugins install"));
  sandbox.shell(command);
  const config = sandbox.json(".openclaw", "openclaw.json");
  config.plugins.entries[OPENCLAW_ID].enabled = false;
  sandbox.write(config, ".openclaw", "openclaw.json");

  const output = sandbox.init({ FAKE_OPENCLAW_CONSENT: "1" });
  assert.match(output, /^ +openclaw plugins enable openclaw-session-sync$/m);
  assert.equal(sandbox.calls().some((call) => call.includes("--accept-capabilities")), false);
});

test("init shows only the final line of any other OpenClaw failure", (t) => {
  const sandbox = setup(t, { openclaw: true });
  const output = sandbox.init({ FAKE_OPENCLAW_BROKEN: "1" });
  assert.match(output, /\[Skipped - Install failed: the real reason\]/);
  assert.doesNotMatch(output, /first line|second line/);
});
