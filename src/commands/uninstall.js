const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");

const { resolveTrackerPaths } = require("../lib/tracker-paths");
const { createIntegrationContext, uninstallIntegrations } = require("../lib/integrations");

async function cmdUninstall(argv) {
  const opts = parseArgs(argv);
  const home = os.homedir();
  const { trackerDir, binDir } = await resolveTrackerPaths({ home });
  const notifyPath = path.join(binDir, "notify.cjs");
  const integrationContext = await createIntegrationContext({
    home,
    env: process.env,
    trackerPaths: { trackerDir, binDir, rootDir: path.dirname(trackerDir) },
    notifyPath,
  });
  const codexConfigExists = await isFile(integrationContext.codex.configPath);
  const codeConfigExists = await isFile(integrationContext.everyCode.configPath);
  const claudeConfigExists = await isDir(integrationContext.claude.configDir);
  const geminiConfigExists = await isDir(integrationContext.gemini.configDir);
  const antigravityExists =
    (await isFile(integrationContext.antigravity.hooksPath)) ||
    (await hasAnyDir(integrationContext.antigravity.appDirs));
  const opencodeConfigExists = await isDir(integrationContext.opencode.configDir);
  const hermesConfigExists = await isDir(integrationContext.hermes.hermesHome);
  const integrationResults = await uninstallIntegrations(integrationContext);
  const resultByName = new Map(integrationResults.map((result) => [result.name, result]));

  // Remove installed notify handler.
  await fs.unlink(notifyPath).catch(() => {});

  // Remove local app runtime (installed by init for notify-driven sync).
  await fs.rm(path.join(trackerDir, "app"), { recursive: true, force: true }).catch(() => {});

  if (opts.purge) {
    await fs.rm(path.join(home, ".vibeusage"), { recursive: true, force: true }).catch(() => {});
  }

  process.stdout.write(
    [
      "Uninstalled:",
      renderRestoreLine({
        exists: codexConfigExists,
        result: resultByName.get("codex"),
        missingText: "- Codex notify: skipped (config.toml not found)",
        restoredText: (result) =>
          `- Codex notify restored: ${result.detail || integrationContext.codex.configPath}`,
        noChangeText: "- Codex notify: no change",
        skippedText: "- Codex notify: skipped (no backup; not installed)",
      }),
      renderRestoreLine({
        exists: codeConfigExists,
        result: resultByName.get("every-code"),
        missingText: "- Every Code notify: skipped (config.toml not found)",
        restoredText: (result) =>
          `- Every Code notify restored: ${result.detail || integrationContext.everyCode.configPath}`,
        noChangeText: "- Every Code notify: no change",
        skippedText: "- Every Code notify: skipped (no backup; not installed)",
      }),
      renderHookLine({
        exists: claudeConfigExists,
        result: resultByName.get("claude"),
        missingText: `- Claude plugin: skipped (${integrationContext.claude.configDir} not found)`,
        removedText: (result) =>
          `- Claude plugin removed: ${result.detail || integrationContext.claude.settingsPath}`,
        noChangeText: "- Claude plugin: no change",
        skippedText: "- Claude plugin: skipped",
      }),
      renderHookLine({
        exists: geminiConfigExists,
        result: resultByName.get("gemini"),
        missingText: `- Gemini hooks: skipped (${integrationContext.gemini.configDir} not found)`,
        removedText: (result) =>
          `- Gemini hooks removed: ${result.detail || integrationContext.gemini.settingsPath}`,
        noChangeText: "- Gemini hooks: no change",
        skippedText: "- Gemini hooks: skipped",
      }),
      renderHookLine({
        exists: antigravityExists,
        result: resultByName.get("antigravity"),
        missingText: "- Antigravity hooks: skipped (Antigravity not found)",
        removedText: (result) =>
          `- Antigravity hooks removed: ${result.detail || integrationContext.antigravity.hooksPath}`,
        noChangeText: "- Antigravity hooks: no change",
        skippedText: "- Antigravity hooks: skipped (unexpected content)",
      }),
      renderHookLine({
        exists: opencodeConfigExists,
        result: resultByName.get("opencode"),
        missingText: `- Opencode plugin: skipped (${integrationContext.opencode.configDir} not found)`,
        removedText: (result) =>
          `- Opencode plugin removed: ${result.detail || integrationContext.opencode.configDir}`,
        noChangeText: "- Opencode plugin: no change",
        skippedText: "- Opencode plugin: skipped (unexpected content)",
      }),
      renderHookLine({
        exists: hermesConfigExists,
        result: resultByName.get("hermes"),
        missingText: `- Hermes plugin: skipped (${integrationContext.hermes.hermesHome} not found)`,
        removedText: (result) =>
          `- Hermes plugin removed: ${result.detail || integrationContext.hermes.pluginDir}`,
        noChangeText: "- Hermes plugin: no change",
        skippedText: "- Hermes plugin: skipped (unexpected content)",
      }),
      renderHookLine({
        exists: true,
        result: resultByName.get("openclaw-session"),
        missingText: "- OpenClaw session plugin: skipped (openclaw config not found)",
        removedText: (result) =>
          `- OpenClaw session plugin removed: ${result.detail || result.openclawConfigPath || "unknown"}`,
        noChangeText: "- OpenClaw session plugin: no change",
        skippedText: "- OpenClaw session plugin: no change",
        unreadableText: (result) =>
          `- OpenClaw session plugin: skipped (${result.detail || "openclaw config unreadable"})`,
      }),
      opts.purge ? `- Purged: ${path.join(home, ".vibeusage")}` : "- Purge: skipped (use --purge)",
      "",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const out = { purge: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--purge") out.purge = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return out;
}

module.exports = { cmdUninstall };

async function isFile(p) {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch (_e) {
    return false;
  }
}

async function isDir(p) {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch (_e) {
    return false;
  }
}

async function hasAnyDir(dirs) {
  if (!Array.isArray(dirs)) return false;
  for (const dir of dirs) {
    if (await isDir(dir)) return true;
  }
  return false;
}

function renderRestoreLine({ exists, result, missingText, restoredText, noChangeText, skippedText }) {
  if (!exists) return missingText;
  if (!result) return noChangeText;
  if (result.status === "restored" || result.status === "removed") {
    return restoredText(result);
  }
  if (result.skippedReason === "no-backup-not-installed") {
    return skippedText;
  }
  return noChangeText;
}

function renderHookLine({
  exists,
  result,
  missingText,
  removedText,
  noChangeText,
  skippedText,
  unreadableText = null,
}) {
  if (!exists) return missingText;
  if (!result) return noChangeText;
  if (result.status === "removed" || result.status === "updated") {
    return removedText(result);
  }
  if (result.skippedReason === "hook-missing") {
    return noChangeText;
  }
  if (result.skippedReason === "unexpected-content") {
    return skippedText;
  }
  if (result.skippedReason === "openclaw-config-missing") {
    return missingText;
  }
  if (result.skippedReason === "openclaw-config-unreadable") {
    return typeof unreadableText === "function"
      ? unreadableText(result)
      : unreadableText || skippedText;
  }
  return noChangeText;
}

async function isDir(p) {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch (_e) {
    return false;
  }
}
