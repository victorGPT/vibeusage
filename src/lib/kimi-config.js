const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");

const { scanTopLevel } = require("./toml-config");
const { writeUserConfig } = require("./user-config");

const DEFAULT_EVENTS = ["SessionEnd", "Stop"];
const DEFAULT_TIMEOUT = 30;
const MANAGED_START = "# --- vibeusage Kimi hooks START (managed, do not edit) ---";
const MANAGED_END = "# --- vibeusage Kimi hooks END ---";
const TABLE_HEADER = "[[hooks]]";

function resolveKimiConfigDir({ home = os.homedir(), env = process.env } = {}) {
  const explicit = typeof env.KIMI_HOME === "string" ? env.KIMI_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  return path.join(home, ".kimi");
}

// Kimi Code CLI (successor of kimi-cli) reads hooks from ${KIMI_CODE_HOME:-~/.kimi-code}/config.toml.
function resolveKimiCodeConfigDir({ home = os.homedir(), env = process.env } = {}) {
  const explicit = typeof env.KIMI_CODE_HOME === "string" ? env.KIMI_CODE_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  return path.join(home, ".kimi-code");
}

function resolveKimiConfigPath({ configDir }) {
  return path.join(configDir, "config.toml");
}

function buildKimiHookCommand(notifyPath) {
  const cmd = typeof notifyPath === "string" ? notifyPath : "";
  return `/usr/bin/env node ${quoteArg(cmd)} --source=kimi`;
}

async function upsertKimiHook({
  configPath,
  hookCommand,
  events = DEFAULT_EVENTS,
  timeout = DEFAULT_TIMEOUT,
}) {
  const existing = await readFileOrEmpty(configPath);
  const normalizedEvents = normalizeEvents(events);
  const content = applyManagedBlock(existing, {
    hookCommand,
    events: normalizedEvents,
    timeout: normalizeTimeout(timeout),
  });
  if (content === null) {
    return { changed: false, skippedReason: "config-unreadable", backupPath: null };
  }
  if (content === existing) return { changed: false, backupPath: null };
  const backupPath = await writeUserConfig(configPath, content);
  return { changed: true, backupPath };
}

async function removeKimiHook({ configPath }) {
  const existing = await readFileOrEmpty(configPath);
  if (!existing) return { removed: false, skippedReason: "config-missing", backupPath: null };
  const { content, changed } = stripManagedBlock(existing);
  if (!changed) return { removed: false, skippedReason: "hook-missing", backupPath: null };
  const backupPath = await writeUserConfig(configPath, content);
  return { removed: true, skippedReason: null, backupPath };
}

async function isKimiHookConfigured({
  configPath,
  hookCommand,
  events = DEFAULT_EVENTS,
  timeout = DEFAULT_TIMEOUT,
}) {
  const probe = await probeKimiHook({ configPath, hookCommand, events, timeout });
  return probe.configured;
}

async function probeKimiHook({
  configPath,
  hookCommand,
  events = DEFAULT_EVENTS,
  timeout = DEFAULT_TIMEOUT,
}) {
  const existing = await readFileOrEmpty(configPath);
  if (!existing) {
    return { configured: false, anyPresent: false, drifted: false };
  }
  const block = extractManagedBlock(existing);
  if (!block) {
    return { configured: false, anyPresent: false, drifted: false };
  }
  const expected = buildManagedBlock({
    hookCommand,
    events: normalizeEvents(events),
    timeout: normalizeTimeout(timeout),
    inline: Boolean(findInlineHooks(existing)),
  });
  return {
    configured: block === expected,
    anyPresent: true,
    drifted: block !== expected,
  };
}

function buildManagedBlock({ hookCommand, events, timeout, inline = false }) {
  const lines = [MANAGED_START];
  for (const event of events) {
    const fields = [
      `event = ${tomlString(event)}`,
      `command = ${tomlString(hookCommand)}`,
      `timeout = ${timeout}`,
    ];
    if (inline) lines.push(`{ ${fields.join(", ")} },`);
    else lines.push(TABLE_HEADER, ...fields, "");
  }
  lines.push(MANAGED_END);
  return lines.join("\n");
}

// A user's `hooks = [...]` key. TOML forbids extending it with [[hooks]] tables (the whole file stops
// parsing), so our entries then have to go inside that array.
function findInlineHooks(text) {
  const entry = scanTopLevel(text)?.entries.find((item) => item.key === "hooks");
  return entry && text[entry.valueStart] === "[" ? entry : null;
}

// The config with our block in place and up to date; null when it is not valid enough to edit.
function applyManagedBlock(existing, options) {
  if (!scanTopLevel(existing)) return null;
  const inline = Boolean(findInlineHooks(existing));
  const nextBlock = buildManagedBlock({ ...options, inline });
  const current = extractManagedBlock(existing);
  if (current !== null && isInlineBlock(current) === inline) {
    return existing.replace(current, () => nextBlock);
  }

  const base = current === null ? existing : stripManagedBlock(existing).content;
  if (inline) {
    const at = findInlineHooks(base).valueStart + 1;
    return `${base.slice(0, at)}\n${nextBlock}\n${base.slice(at)}`;
  }
  const trimmed = base.replace(/\n+$/, "");
  return `${trimmed.length > 0 ? `${trimmed}\n\n` : ""}${nextBlock}\n`;
}

function isInlineBlock(block) {
  return !block.includes(TABLE_HEADER);
}

function stripManagedBlock(existing) {
  const startIdx = existing.indexOf(MANAGED_START);
  const endIdx = existing.indexOf(MANAGED_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { content: existing, changed: false };
  }
  const blockEnd = endIdx + MANAGED_END.length;
  if (isInlineBlock(existing.slice(startIdx, blockEnd))) {
    const head = existing.slice(0, startIdx).replace(/\n$/, "");
    return { content: head + existing.slice(blockEnd).replace(/^\n/, ""), changed: true };
  }
  const before = existing.slice(0, startIdx).replace(/\n+$/, "");
  let after = existing.slice(blockEnd);
  after = after.replace(/^\n+/, "");
  if (before.length === 0 && after.length === 0) {
    return { content: "", changed: true };
  }
  if (before.length === 0) return { content: `${after.endsWith("\n") ? after : `${after}\n`}`, changed: true };
  if (after.length === 0) return { content: `${before}\n`, changed: true };
  return { content: `${before}\n\n${after.endsWith("\n") ? after : `${after}\n`}`, changed: true };
}

function extractManagedBlock(existing) {
  const startIdx = existing.indexOf(MANAGED_START);
  const endIdx = existing.indexOf(MANAGED_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  const blockEnd = endIdx + MANAGED_END.length;
  return existing.slice(startIdx, blockEnd);
}

function normalizeEvents(raw) {
  const values = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const normalized = value.trim();
    if (!normalized || out.includes(normalized)) continue;
    out.push(normalized);
  }
  return out.length > 0 ? out : DEFAULT_EVENTS.slice();
}

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT;
  return Math.floor(n);
}

function tomlString(value) {
  const v = typeof value === "string" ? value : String(value ?? "");
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function quoteArg(value) {
  const v = typeof value === "string" ? value : "";
  if (!v) return '""';
  if (/^[A-Za-z0-9_\-./:@]+$/.test(v)) return v;
  return `"${v.replace(/"/g, '\\"')}"`;
}

async function readFileOrEmpty(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return "";
    throw err;
  }
}

module.exports = {
  DEFAULT_EVENTS,
  DEFAULT_TIMEOUT,
  MANAGED_START,
  MANAGED_END,
  resolveKimiConfigDir,
  resolveKimiCodeConfigDir,
  resolveKimiConfigPath,
  buildKimiHookCommand,
  upsertKimiHook,
  removeKimiHook,
  isKimiHookConfigured,
  probeKimiHook,
};
