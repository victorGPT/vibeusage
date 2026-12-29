const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { test } = require("node:test");

const { cmdInit } = require("../src/commands/init");
const { cmdUninstall } = require("../src/commands/uninstall");
const { buildClaudeHookCommand } = require("../src/lib/claude-config");
const { buildGeminiHookCommand } = require("../src/lib/gemini-config");
const { buildKimiHookCommand, MANAGED_START } = require("../src/lib/kimi-config");
const {
  buildOpencodePlugin,
  DEFAULT_EVENT,
  DEFAULT_PLUGIN_NAME,
  PLUGIN_MARKER,
} = require("../src/lib/opencode-config");

async function waitForFile(filePath, { timeoutMs = 1500, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      return await fs.readFile(filePath, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

function flattenHookEntries(entries) {
  return entries.flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : [entry]));
}

async function writeFakeClaudeCli(binDir) {
  const cliPath = path.join(binDir, "claude");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");

const home = process.env.HOME;
const claudeDir = path.join(home, ".claude");
const settingsPath = path.join(claudeDir, "settings.json");
const pluginsDir = path.join(claudeDir, "plugins");
const installedPluginsPath = path.join(pluginsDir, "installed_plugins.json");
const knownMarketplacesPath = path.join(pluginsDir, "known_marketplaces.json");
const args = process.argv.slice(2);

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_err) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\\n", "utf8");
}

function ensureSettings() {
  return readJson(settingsPath, {});
}

function ensureInstalled() {
  return readJson(installedPluginsPath, { version: 2, plugins: {} });
}

function ensureMarketplaces() {
  return readJson(knownMarketplacesPath, {});
}

if (args[0] !== "plugin") process.exit(0);

if (args[1] === "marketplace" && args[2] === "add") {
  const source = args[3];
  const manifest = readJson(path.join(source, ".claude-plugin", "marketplace.json"), null);
  const marketplaces = ensureMarketplaces();
  marketplaces[manifest.name] = {
    source: { source: "path", path: source },
    installLocation: path.join(pluginsDir, "marketplaces", manifest.name),
    lastUpdated: "2026-04-06T00:00:00.000Z",
  };
  writeJson(knownMarketplacesPath, marketplaces);
  process.exit(0);
}

if (args[1] === "marketplace" && args[2] === "update") {
  process.exit(0);
}

if (args[1] === "marketplace" && args[2] === "remove") {
  const name = args[3];
  const marketplaces = ensureMarketplaces();
  delete marketplaces[name];
  writeJson(knownMarketplacesPath, marketplaces);
  process.exit(0);
}

const ref = args[2];
const [pluginName, marketplaceName] = String(ref || "").split("@");

if (args[1] === "install" || args[1] === "update" || args[1] === "enable") {
  const settings = ensureSettings();
  settings.enabledPlugins = settings.enabledPlugins || {};
  settings.enabledPlugins[ref] = true;
  writeJson(settingsPath, settings);

  const installed = ensureInstalled();
  installed.plugins[ref] = [
    {
      scope: "user",
      installPath: path.join(pluginsDir, "cache", marketplaceName || "unknown", pluginName || "unknown", "1.0.0"),
      version: "1.0.0",
      installedAt: "2026-04-06T00:00:00.000Z",
      lastUpdated: "2026-04-06T00:00:00.000Z"
    }
  ];
  writeJson(installedPluginsPath, installed);
  process.exit(0);
}

if (args[1] === "uninstall" || args[1] === "remove") {
  const settings = ensureSettings();
  if (settings.enabledPlugins) {
    delete settings.enabledPlugins[ref];
    if (Object.keys(settings.enabledPlugins).length === 0) delete settings.enabledPlugins;
  }
  writeJson(settingsPath, settings);

  const installed = ensureInstalled();
  delete installed.plugins[ref];
  writeJson(installedPluginsPath, installed);
  process.exit(0);
}

process.exit(0);
`;
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(cliPath, script, "utf8");
  await fs.chmod(cliPath, 0o755);
}

test("init then uninstall restores original Codex notify (when pre-existing notify exists)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex-alt");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    const originalNotify = 'notify = ["echo", "hello"]\n';
    await fs.writeFile(codexConfigPath, originalNotify, "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const installed = await fs.readFile(codexConfigPath, "utf8");
    assert.match(installed, /^notify\s*=\s*\[.+\]\s*$/m);
    assert.ok(!installed.includes('["echo", "hello"]'), "expected init to override notify");

    const cursorsPath = path.join(tmp, ".vibeusage", "tracker", "cursors.json");
    const cursorsRaw = await waitForFile(cursorsPath);
    assert.ok(cursorsRaw, "expected init to trigger sync and write cursors");
    const cursors = JSON.parse(cursorsRaw);
    assert.ok(typeof cursors.updatedAt === "string" && cursors.updatedAt.length > 0);

    await cmdUninstall([]);

    const restored = await fs.readFile(codexConfigPath, "utf8");
    assert.ok(
      restored.includes('notify = ["echo", "hello"]'),
      "expected uninstall to restore original notify",
    );

    const notifyHandlerPath = path.join(tmp, ".vibeusage", "bin", "notify.cjs");
    await assert.rejects(fs.stat(notifyHandlerPath), /ENOENT/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("opencode plugin uses session.updated event", () => {
  const plugin = buildOpencodePlugin({ notifyPath: "/tmp/notify.cjs" });
  assert.match(plugin, /session\.updated/);
});

test("opencode config exports plugin constants", () => {
  assert.equal(typeof PLUGIN_MARKER, "string");
  assert.ok(PLUGIN_MARKER.length > 0);
  assert.equal(DEFAULT_EVENT, "session.updated");
  assert.equal(DEFAULT_PLUGIN_NAME, "vibeusage-tracker.js");
});

test("init then uninstall removes notify when none existed", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const installed = await fs.readFile(codexConfigPath, "utf8");
    assert.match(installed, /^notify\s*=\s*\[.+\]\s*$/m);

    await cmdUninstall([]);

    const restored = await fs.readFile(codexConfigPath, "utf8");
    assert.ok(
      !/^notify\s*=.*$/m.test(restored),
      "expected uninstall to remove notify when none existed",
    );
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init skips Codex notify when config is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevGeminiHome = process.env.GEMINI_HOME;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.GEMINI_HOME = path.join(tmp, ".gemini");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await assert.rejects(fs.stat(codexConfigPath), /ENOENT/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init dry-run does not mention OpenClaw legacy integration", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-openclaw-single-path-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevWrite = process.stdout.write;
  let output = "";

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    process.stdout.write = (chunk) => {
      output += String(chunk);
      return true;
    };

    await cmdInit([
      "--dry-run",
      "--yes",
      "--no-auth",
      "--no-open",
      "--base-url",
      "https://example.invalid",
    ]);

    assert.match(output, /OpenClaw Session Plugin/i);
    assert.doesNotMatch(output, /OpenClaw Hook \(legacy\)/i);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("uninstall does not mention OpenClaw legacy integration", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-uninstall-openclaw-single-path-"));
  const prevHome = process.env.HOME;
  const prevWrite = process.stdout.write;
  let output = "";

  try {
    process.env.HOME = tmp;

    process.stdout.write = (chunk) => {
      output += String(chunk);
      return true;
    };

    await cmdUninstall([]);

    assert.match(output, /OpenClaw session plugin/i);
    assert.doesNotMatch(output, /OpenClaw hook \(legacy\)/i);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init then uninstall restores original Every Code notify (when config exists)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevCodeHome = process.env.CODE_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.CODE_HOME = path.join(tmp, ".code");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });
    await fs.mkdir(process.env.CODE_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const codeConfigPath = path.join(process.env.CODE_HOME, "config.toml");
    const originalNotify = 'notify = ["echo", "hello-code"]\n';
    await fs.writeFile(codeConfigPath, originalNotify, "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const installed = await fs.readFile(codeConfigPath, "utf8");
    assert.match(installed, /notify\s*=\s*\[[^\n]*notify\.cjs[^\n]*--source=every-code[^\n]*\]/);
    assert.ok(
      !installed.includes('["echo", "hello-code"]'),
      "expected init to override Every Code notify",
    );

    await cmdUninstall([]);

    const restored = await fs.readFile(codeConfigPath, "utf8");
    assert.ok(
      restored.includes('notify = ["echo", "hello-code"]'),
      "expected uninstall to restore Every Code notify",
    );
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodeHome === undefined) delete process.env.CODE_HOME;
    else process.env.CODE_HOME = prevCodeHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init skips Every Code notify when config is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevCodeHome = process.env.CODE_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.CODE_HOME = path.join(tmp, ".code");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });
    await fs.mkdir(process.env.CODE_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const codeConfigPath = path.join(process.env.CODE_HOME, "config.toml");
    await assert.rejects(fs.stat(codeConfigPath), /ENOENT/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodeHome === undefined) delete process.env.CODE_HOME;
    else process.env.CODE_HOME = prevCodeHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("uninstall skips notify restore when no backup and notify not installed", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevCodeHome = process.env.CODE_HOME;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;
  let output = "";

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.CODE_HOME = path.join(tmp, ".code");
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });
    await fs.mkdir(process.env.CODE_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    const codeConfigPath = path.join(process.env.CODE_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, 'notify = ["echo", "custom-codex"]\n', "utf8");
    await fs.writeFile(codeConfigPath, 'notify = ["echo", "custom-code"]\n', "utf8");

    process.stdout.write = (chunk) => {
      output += String(chunk);
      return true;
    };
    await cmdUninstall([]);

    const codexAfter = await fs.readFile(codexConfigPath, "utf8");
    const codeAfter = await fs.readFile(codeConfigPath, "utf8");
    assert.ok(codexAfter.includes('notify = ["echo", "custom-codex"]'));
    assert.ok(codeAfter.includes('notify = ["echo", "custom-code"]'));
    assert.match(output, /- Codex notify: skipped \(no backup; not installed\)/);
    assert.match(output, /- Every Code notify: skipped \(no backup; not installed\)/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodeHome === undefined) delete process.env.CODE_HOME;
    else process.env.CODE_HOME = prevCodeHome;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init migrates Claude legacy hooks to plugin and uninstall removes plugin without touching other hooks", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevPath = process.env.PATH;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const claudeDir = path.join(tmp, ".claude");
    const fakeBinDir = path.join(tmp, "bin");
    await fs.mkdir(claudeDir, { recursive: true });
    await writeFakeClaudeCli(fakeBinDir);
    process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath || ""}`;

    const settingsPath = path.join(claudeDir, "settings.json");
    const existingCommand = "echo existing-claude";
    const hookCommand = buildClaudeHookCommand(path.join(tmp, ".vibeusage", "bin", "notify.cjs"));
    const settings = {
      env: { SAMPLE: "1" },
      hooks: {
        SessionEnd: [
          {
            hooks: [{ command: existingCommand }],
          },
          {
            hooks: [{ type: "command", command: hookCommand }],
          },
        ],
        Stop: [
          {
            hooks: [{ type: "command", command: hookCommand }],
          },
        ],
      },
    };
    await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const installedRaw = await fs.readFile(settingsPath, "utf8");
    const installed = JSON.parse(installedRaw);
    const sessionEnd = installed?.hooks?.SessionEnd || [];
    const stop = installed?.hooks?.Stop || [];
    const sessionEndCommands = sessionEnd
      .flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : [entry]))
      .map((h) => h?.command);
    const stopCommands = stop
      .flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : [entry]))
      .map((h) => h?.command);
    assert.ok(
      sessionEndCommands.includes(existingCommand),
      "expected existing Claude hook to remain",
    );
    assert.ok(
      !sessionEndCommands.includes(hookCommand),
      "expected legacy VibeUsage Claude SessionEnd hook to be removed after migration",
    );
    assert.ok(
      !stopCommands.includes(hookCommand),
      "expected legacy VibeUsage Claude Stop hook to be removed after migration",
    );
    assert.equal(installed?.enabledPlugins?.["vibeusage-claude-sync@vibeusage-local"], true);

    await cmdUninstall([]);

    const restoredRaw = await fs.readFile(settingsPath, "utf8");
    const restored = JSON.parse(restoredRaw);
    const restoredSessionEnd = restored?.hooks?.SessionEnd || [];
    const restoredStop = restored?.hooks?.Stop || [];
    const restoredCommands = restoredSessionEnd
      .flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : [entry]))
      .map((h) => h?.command);
    const restoredStopCommands = restoredStop
      .flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : [entry]))
      .map((h) => h?.command);
    assert.ok(
      restoredCommands.includes(existingCommand),
      "expected existing Claude hook to remain",
    );
    assert.ok(
      !restoredCommands.includes(hookCommand),
      "expected tracker Claude SessionEnd hook to be removed",
    );
    assert.ok(
      !restoredStopCommands.includes(hookCommand),
      "expected migrated Claude Stop hook to stay removed",
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        restored?.enabledPlugins || {},
        "vibeusage-claude-sync@vibeusage-local",
      ),
      false,
    );
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("uninstall keeps Claude marketplace when another vibeusage-local plugin remains installed", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevPath = process.env.PATH;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const claudeDir = path.join(tmp, ".claude");
    const pluginsDir = path.join(claudeDir, "plugins");
    const fakeBinDir = path.join(tmp, "bin");
    await fs.mkdir(claudeDir, { recursive: true });
    await writeFakeClaudeCli(fakeBinDir);
    process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath || ""}`;

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const installedPluginsPath = path.join(pluginsDir, "installed_plugins.json");
    const knownMarketplacesPath = path.join(pluginsDir, "known_marketplaces.json");
    const settingsPath = path.join(claudeDir, "settings.json");

    const installed = JSON.parse(await fs.readFile(installedPluginsPath, "utf8"));
    installed.plugins["other-plugin@vibeusage-local"] = [
      {
        scope: "user",
        installPath: path.join(pluginsDir, "cache", "vibeusage-local", "other-plugin", "1.0.0"),
        version: "1.0.0",
        installedAt: "2026-04-06T00:00:00.000Z",
        lastUpdated: "2026-04-06T00:00:00.000Z",
      },
    ];
    await fs.writeFile(installedPluginsPath, JSON.stringify(installed, null, 2) + "\n", "utf8");

    const settings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    settings.enabledPlugins = settings.enabledPlugins || {};
    settings.enabledPlugins["other-plugin@vibeusage-local"] = true;
    await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");

    await cmdUninstall([]);

    const marketplaces = JSON.parse(await fs.readFile(knownMarketplacesPath, "utf8"));
    assert.ok(
      marketplaces["vibeusage-local"],
      "expected Claude marketplace to remain when another vibeusage-local plugin is installed",
    );
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init then uninstall manages Gemini hooks without removing existing hooks", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevGeminiHome = process.env.GEMINI_HOME;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.GEMINI_HOME = path.join(tmp, ".gemini");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });
    await fs.mkdir(process.env.GEMINI_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const settingsPath = path.join(process.env.GEMINI_HOME, "settings.json");
    const existingCommand = "echo existing-gemini";
    const settings = {
      tools: { enableHooks: false },
      hooks: {
        disabled: ["existing-disabled"],
        SessionEnd: [
          {
            matcher: "exit",
            hooks: [{ name: "existing-gemini", type: "command", command: existingCommand }],
          },
        ],
      },
    };
    await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const installedRaw = await fs.readFile(settingsPath, "utf8");
    const installed = JSON.parse(installedRaw);
    assert.equal(installed?.tools?.enableHooks, true);
    assert.deepEqual(installed?.hooks?.disabled, ["existing-disabled"]);
    const hookCommand = buildGeminiHookCommand(path.join(tmp, ".vibeusage", "bin", "notify.cjs"));
    const sessionEnd = installed?.hooks?.SessionEnd || [];
    const hooks = flattenHookEntries(sessionEnd);
    const allCommands = hooks.map((h) => h?.command);
    const trackerEntry = sessionEnd.find(
      (entry) =>
        Array.isArray(entry?.hooks) && entry.hooks.some((hook) => hook?.command === hookCommand),
    );
    assert.ok(allCommands.includes(existingCommand), "expected existing Gemini hook to remain");
    assert.ok(allCommands.includes(hookCommand), "expected tracker Gemini hook to be added");
    assert.equal(trackerEntry?.matcher, "exit|clear|logout|prompt_input_exit|other");

    await cmdUninstall([]);

    const restoredRaw = await fs.readFile(settingsPath, "utf8");
    const restored = JSON.parse(restoredRaw);
    assert.equal(restored?.tools?.enableHooks, false);
    assert.deepEqual(restored?.hooks?.disabled, ["existing-disabled"]);
    const restoredSessionEnd = restored?.hooks?.SessionEnd || [];
    const restoredHooks = flattenHookEntries(restoredSessionEnd);
    const restoredCommands = restoredHooks.map((h) => h?.command);
    assert.ok(
      restoredCommands.includes(existingCommand),
      "expected existing Gemini hook to remain",
    );
    assert.ok(
      !restoredCommands.includes(hookCommand),
      "expected tracker Gemini hook to be removed",
    );
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init skips Gemini hooks when config directory is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevGeminiHome = process.env.GEMINI_HOME;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.GEMINI_HOME = path.join(tmp, ".gemini-missing");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    await assert.rejects(fs.stat(process.env.GEMINI_HOME), /ENOENT/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init creates Gemini settings when directory exists but file is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevGeminiHome = process.env.GEMINI_HOME;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.GEMINI_HOME = path.join(tmp, ".gemini");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });
    await fs.mkdir(process.env.GEMINI_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const settingsPath = path.join(process.env.GEMINI_HOME, "settings.json");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const createdRaw = await fs.readFile(settingsPath, "utf8");
    const created = JSON.parse(createdRaw);
    assert.equal(created?.tools?.enableHooks, true);
    const sessionEnd = created?.hooks?.SessionEnd || [];
    const hooks = flattenHookEntries(sessionEnd);
    const hookCommand = buildGeminiHookCommand(path.join(tmp, ".vibeusage", "bin", "notify.cjs"));
    const hasTracker = hooks.some((hook) => hook?.command === hookCommand);
    assert.ok(hasTracker, "expected tracker Gemini hook to be created in settings.json");
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init then uninstall manages Opencode plugin without removing other plugins", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const opencodeDir = path.join(tmp, ".config", "opencode");
    const pluginDir = path.join(opencodeDir, "plugin");
    await fs.mkdir(pluginDir, { recursive: true });
    const existingPluginPath = path.join(pluginDir, "existing.js");
    await fs.writeFile(existingPluginPath, "// existing\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const pluginPath = path.join(pluginDir, "vibeusage-tracker.js");
    const installed = await fs.readFile(pluginPath, "utf8");
    assert.match(installed, /VIBEUSAGE_TRACKER_PLUGIN/);

    await cmdUninstall([]);

    await assert.rejects(fs.stat(pluginPath), /ENOENT/);
    const existing = await fs.readFile(existingPluginPath, "utf8");
    assert.ok(existing.includes("existing"));
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("uninstall skips Opencode plugin removal when file content is unexpected", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;
  let output = "";

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    const pluginDir = path.join(process.env.OPENCODE_CONFIG_DIR, "plugin");
    await fs.mkdir(pluginDir, { recursive: true });
    const pluginPath = path.join(pluginDir, "vibeusage-tracker.js");
    await fs.writeFile(pluginPath, "// custom plugin without tracker marker\n", "utf8");

    process.stdout.write = (chunk) => {
      output += String(chunk);
      return true;
    };
    await cmdUninstall([]);

    const pluginAfter = await fs.readFile(pluginPath, "utf8");
    assert.equal(pluginAfter, "// custom plugin without tracker marker\n");
    assert.match(output, /- Opencode plugin: skipped \(unexpected content\)/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init installs Opencode plugin when config dir is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const prevHome = process.env.HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevToken = process.env.VIBEUSAGE_DEVICE_TOKEN;
  const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });

    const codexConfigPath = path.join(process.env.CODEX_HOME, "config.toml");
    await fs.writeFile(codexConfigPath, "# empty\n", "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const pluginPath = path.join(process.env.OPENCODE_CONFIG_DIR, "plugin", "vibeusage-tracker.js");
    const installed = await fs.readFile(pluginPath, "utf8");
    assert.match(installed, /VIBEUSAGE_TRACKER_PLUGIN/);
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevToken === undefined) delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    else process.env.VIBEUSAGE_DEVICE_TOKEN = prevToken;
    if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("init then uninstall manages Kimi Code hooks in ~/.kimi-code/config.toml", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vibeusage-init-uninstall-"));
  const saved = {};
  for (const k of ["HOME", "CODEX_HOME", "VIBEUSAGE_DEVICE_TOKEN", "OPENCODE_CONFIG_DIR", "KIMI_HOME", "KIMI_CODE_HOME"]) {
    saved[k] = process.env[k];
  }
  const prevWrite = process.stdout.write;

  try {
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    delete process.env.VIBEUSAGE_DEVICE_TOKEN;
    delete process.env.KIMI_HOME;
    delete process.env.KIMI_CODE_HOME;
    process.env.OPENCODE_CONFIG_DIR = path.join(tmp, ".config", "opencode");
    await fs.mkdir(process.env.CODEX_HOME, { recursive: true });
    await fs.writeFile(path.join(process.env.CODEX_HOME, "config.toml"), "# empty\n", "utf8");

    const kimiCodeDir = path.join(tmp, ".kimi-code");
    await fs.mkdir(kimiCodeDir, { recursive: true });
    const configPath = path.join(kimiCodeDir, "config.toml");
    const foreign = '[[hooks]]\nevent = "Stop"\ncommand = "echo other-tool"\ntimeout = 30\n';
    await fs.writeFile(configPath, foreign, "utf8");

    process.stdout.write = () => true;
    await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

    const hookCommand = buildKimiHookCommand(path.join(tmp, ".vibeusage", "bin", "notify.cjs"));
    const installed = await fs.readFile(configPath, "utf8");
    assert.ok(installed.startsWith(foreign), "expected existing hook to remain untouched");
    assert.ok(installed.includes(MANAGED_START));
    assert.ok(installed.includes(`command = ${JSON.stringify(hookCommand)}`));
    assert.ok(installed.includes('event = "SessionEnd"'));
    assert.ok(installed.includes('event = "Stop"'));
    await assert.rejects(fs.stat(path.join(tmp, ".kimi")), /ENOENT/);

    await cmdUninstall([]);
    assert.equal(await fs.readFile(configPath, "utf8"), foreign);
  } finally {
    process.stdout.write = prevWrite;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
