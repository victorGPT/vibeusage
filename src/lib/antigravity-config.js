const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");

const { ensureDir, readJsonStrict, writeJson } = require("./fs");
const { resolveGeminiConfigDir } = require("./gemini-config");

const DEFAULT_EVENT = "Stop";
const DEFAULT_HOOK_NAME = "vibeusage-tracker";
const DEFAULT_TIMEOUT_SECONDS = 5;

function resolveAntigravityAppDirs({ home = os.homedir(), env = process.env } = {}) {
  const geminiDir = resolveGeminiConfigDir({ home, env });
  const cliExplicit = firstNonEmpty([env.ANTIGRAVITY_CLI_HOME, env.AGY_HOME]);
  const appExplicit = firstNonEmpty([env.ANTIGRAVITY_HOME]);
  const ideExplicit = firstNonEmpty([env.ANTIGRAVITY_IDE_HOME]);

  const candidates = [
    cliExplicit ? expandHome(cliExplicit, home) : path.join(geminiDir, "antigravity-cli"),
    appExplicit ? expandHome(appExplicit, home) : path.join(geminiDir, "antigravity"),
    ideExplicit ? expandHome(ideExplicit, home) : path.join(geminiDir, "antigravity-ide"),
  ];

  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function resolveAntigravityBrainDirs({ home = os.homedir(), env = process.env } = {}) {
  return resolveAntigravityAppDirs({ home, env }).map((appDir) => path.join(appDir, "brain"));
}

function resolveAntigravityConfigDir({ home = os.homedir(), env = process.env } = {}) {
  const explicit = firstNonEmpty([env.ANTIGRAVITY_CONFIG_DIR]);
  if (explicit) return path.resolve(expandHome(explicit, home));
  const geminiDir = resolveGeminiConfigDir({ home, env });
  return path.join(geminiDir, "config");
}

function resolveAntigravityHooksPath({ configDir }) {
  return path.join(configDir, "hooks.json");
}

function buildAntigravityHookCommand(notifyPath) {
  const cmd = typeof notifyPath === "string" ? notifyPath : "";
  return `/usr/bin/env node ${quoteArg(cmd)} --source=antigravity`;
}

async function probeAntigravityHook({
  hooksPath,
  hookCommand,
  hookName = DEFAULT_HOOK_NAME,
  event = DEFAULT_EVENT,
}) {
  const res = await readJsonStrict(hooksPath);
  if (res.status === "missing") {
    return { status: "missing", configured: false };
  }
  if (res.status === "invalid" || !isPlainObject(res.value)) {
    return { status: "unreadable", configured: false };
  }

  const root = res.value;
  const block = root[hookName];
  if (!isPlainObject(block)) {
    return { status: "missing-hook", configured: false };
  }
  if (block.enabled === false) {
    return { status: "disabled", configured: false };
  }
  const handlers = Array.isArray(block[event]) ? block[event] : [];
  const configured = handlers.some((handler) => handlerMatches(handler, { hookCommand }));
  return {
    status: configured ? "configured" : "drifted",
    configured,
  };
}

async function isAntigravityHookConfigured(opts) {
  const res = await probeAntigravityHook(opts);
  return Boolean(res.configured);
}

async function upsertAntigravityHook({
  hooksPath,
  hookCommand,
  hookName = DEFAULT_HOOK_NAME,
  event = DEFAULT_EVENT,
  timeout = DEFAULT_TIMEOUT_SECONDS,
}) {
  const res = await readJsonStrict(hooksPath);
  if (res.status !== "missing" && (res.status !== "ok" || !isPlainObject(res.value))) {
    return { changed: false, skippedReason: "hooks-unreadable", backupPath: null };
  }

  const root = res.status === "ok" ? res.value : {};
  const prevBlock = isPlainObject(root[hookName]) ? root[hookName] : {};
  const prevHandlers = Array.isArray(prevBlock[event]) ? prevBlock[event] : [];

  let handlersChanged = false;
  let matched = false;
  const nextHandlers = prevHandlers.map((handler) => {
    if (!isVibeusageAntigravityHandler(handler, { hookCommand })) return handler;
    matched = true;
    const normalized = normalizeHandler(handler, { hookCommand, timeout });
    if (normalized !== handler) handlersChanged = true;
    return normalized;
  });

  if (!matched) {
    nextHandlers.push({
      type: "command",
      command: hookCommand,
      timeout,
    });
    handlersChanged = true;
  }

  const enabledChanged = prevBlock.enabled === false;
  const blockMissing = !isPlainObject(root[hookName]);
  const changed = blockMissing || enabledChanged || handlersChanged;
  if (!changed) return { changed: false, skippedReason: null, backupPath: null };

  const nextBlock = {
    ...prevBlock,
    enabled: prevBlock.enabled === undefined ? true : true,
    [event]: nextHandlers,
  };
  const nextRoot = { ...root, [hookName]: nextBlock };
  const backupPath = await writeAntigravityHooks({ hooksPath, hooks: nextRoot });
  return { changed: true, skippedReason: null, backupPath };
}

async function removeAntigravityHook({
  hooksPath,
  hookCommand,
  hookName = DEFAULT_HOOK_NAME,
  event = DEFAULT_EVENT,
}) {
  const res = await readJsonStrict(hooksPath);
  if (res.status === "missing") {
    return { removed: false, skippedReason: "hooks-missing", backupPath: null };
  }
  if (res.status === "invalid" || !isPlainObject(res.value)) {
    return { removed: false, skippedReason: "hooks-unreadable", backupPath: null };
  }

  const root = res.value;
  if (!isPlainObject(root[hookName])) {
    return { removed: false, skippedReason: "hook-missing", backupPath: null };
  }

  const prevBlock = root[hookName];
  const prevHandlers = Array.isArray(prevBlock[event]) ? prevBlock[event] : [];
  const remainingHandlers = prevHandlers.filter(
    (handler) => !isVibeusageAntigravityHandler(handler, { hookCommand }),
  );

  let removed = remainingHandlers.length !== prevHandlers.length;
  const nextBlock = { ...prevBlock };
  if (remainingHandlers.length > 0) {
    nextBlock[event] = remainingHandlers;
  } else {
    delete nextBlock[event];
  }

  const otherEventKeys = Object.keys(nextBlock).filter((k) => k !== "enabled");
  const nextRoot = { ...root };
  if (otherEventKeys.length === 0) {
    delete nextRoot[hookName];
    removed = true;
  } else if (removed) {
    nextRoot[hookName] = nextBlock;
  }

  if (!removed) {
    return { removed: false, skippedReason: "hook-missing", backupPath: null };
  }

  const backupPath = await writeAntigravityHooks({ hooksPath, hooks: nextRoot });
  return { removed: true, skippedReason: null, backupPath };
}

function handlerMatches(handler, { hookCommand }) {
  if (!isPlainObject(handler)) return false;
  if (handler.type !== undefined && handler.type !== "command") return false;
  const cmd = typeof handler.command === "string" ? handler.command.trim() : "";
  const target = typeof hookCommand === "string" ? hookCommand.trim() : "";
  return Boolean(cmd && target && cmd === target);
}

function isVibeusageAntigravityHandler(handler, { hookCommand }) {
  if (handlerMatches(handler, { hookCommand })) return true;
  if (!isPlainObject(handler)) return false;
  const cmd = typeof handler.command === "string" ? handler.command : "";
  return cmd.includes("notify.cjs") && cmd.includes("--source=antigravity");
}

function normalizeHandler(handler, { hookCommand, timeout }) {
  const next = { ...handler };
  let changed = false;
  if (next.type !== "command") {
    next.type = "command";
    changed = true;
  }
  if (next.command !== hookCommand) {
    next.command = hookCommand;
    changed = true;
  }
  if (!Number.isInteger(next.timeout) || next.timeout <= 0) {
    next.timeout = timeout;
    changed = true;
  }
  return changed ? next : handler;
}

async function writeAntigravityHooks({ hooksPath, hooks }) {
  await ensureDir(path.dirname(hooksPath));
  let backupPath = null;
  try {
    const st = await fs.stat(hooksPath);
    if (st && st.isFile()) {
      const candidate = `${hooksPath}.bak.${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await fs.copyFile(hooksPath, candidate);
      backupPath = candidate;
    }
  } catch (_e) {
    // Ignore missing or unreadable backup source.
  }
  await writeJson(hooksPath, hooks);
  return backupPath;
}

function firstNonEmpty(values) {
  for (const val of values) {
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return "";
}

function expandHome(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function quoteArg(value) {
  const v = typeof value === "string" ? value : "";
  if (!v) return '""';
  if (/^[A-Za-z0-9_\-./:@]+$/.test(v)) return v;
  return `"${v.replace(/"/g, '\\"')}"`;
}

module.exports = {
  DEFAULT_EVENT,
  DEFAULT_HOOK_NAME,
  DEFAULT_TIMEOUT_SECONDS,
  resolveAntigravityAppDirs,
  resolveAntigravityBrainDirs,
  resolveAntigravityConfigDir,
  resolveAntigravityHooksPath,
  buildAntigravityHookCommand,
  probeAntigravityHook,
  isAntigravityHookConfigured,
  upsertAntigravityHook,
  removeAntigravityHook,
};
