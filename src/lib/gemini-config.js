const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");

const { readJson, writeJson } = require("./fs");
const { isPlainObject, readUserJson, writeUserJson } = require("./user-config");

const DEFAULT_EVENT = "SessionEnd";
const DEFAULT_HOOK_NAME = "vibeusage-tracker";
const DEFAULT_MATCHER = "exit|clear|logout|prompt_input_exit|other";

function resolveGeminiConfigDir({ home = os.homedir(), env = process.env } = {}) {
  const explicit = typeof env.GEMINI_HOME === "string" ? env.GEMINI_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  return path.join(home, ".gemini");
}

function resolveGeminiSettingsPath({ configDir }) {
  return path.join(configDir, "settings.json");
}

async function upsertGeminiHook({
  settingsPath,
  originalPath,
  hookCommand,
  hookName = DEFAULT_HOOK_NAME,
  matcher = DEFAULT_MATCHER,
  event = DEFAULT_EVENT,
}) {
  const settings = await readGeminiSettings(settingsPath, event);
  if (!settings) return { changed: false, skippedReason: "settings-unreadable", backupPath: null };
  const hooks = settings.hooks || {};
  const entries = hooks[event] || [];

  const normalized = normalizeEntriesForHook(entries, { hookCommand, hookName });
  const installed = hasHook(normalized.entries, { hookCommand, hookName });
  const enabled = settings.tools?.enableHooks === true;
  if (enabled && installed && !normalized.changed) return { changed: false, backupPath: null };

  // Our hook only fires with tools.enableHooks on. Record what the user had so uninstall can put it
  // back; a record from an earlier install must not outlive a user who has since turned it on.
  if (!enabled) await writeJson(originalPath, { tools: settings.tools ?? null });
  else if (!installed) await fs.rm(originalPath, { force: true });

  const nextEntries = installed
    ? normalized.entries
    : entries.concat([buildHookEntry({ hookCommand, hookName, matcher })]);
  const backupPath = await writeUserJson(settingsPath, {
    ...settings,
    tools: { ...settings.tools, enableHooks: true },
    hooks: { ...hooks, [event]: nextEntries },
  });
  return { changed: true, backupPath };
}

async function removeGeminiHook({
  settingsPath,
  originalPath,
  hookCommand,
  hookName = DEFAULT_HOOK_NAME,
  event = DEFAULT_EVENT,
}) {
  const settings = await readGeminiSettings(settingsPath, event);
  if (!settings) return { removed: false, skippedReason: "settings-unreadable" };

  const hooks = settings.hooks || {};
  let removed = false;
  const nextEntries = [];
  for (const entry of hooks[event] || []) {
    const res = stripHookFromEntry(entry, { hookCommand, hookName });
    if (res.removed) removed = true;
    if (res.entry) nextEntries.push(res.entry);
  }

  const nextSettings = { ...settings };
  if (removed) {
    nextSettings.hooks = { ...hooks, [event]: nextEntries };
    if (nextEntries.length === 0) delete nextSettings.hooks[event];
    if (Object.keys(nextSettings.hooks).length === 0) delete nextSettings.hooks;
  }

  const original = await readJson(originalPath);
  const restoreTools = Boolean(original) && settings.tools?.enableHooks === true;
  if (restoreTools) {
    nextSettings.tools = { ...settings.tools, enableHooks: original.tools?.enableHooks };
    if (nextSettings.tools.enableHooks === undefined) delete nextSettings.tools.enableHooks;
    if (!original.tools && Object.keys(nextSettings.tools).length === 0) delete nextSettings.tools;
  }

  const changed = removed || restoreTools;
  const backupPath = changed ? await writeUserJson(settingsPath, nextSettings) : null;
  await fs.rm(originalPath, { force: true });
  if (!changed) return { removed: false, skippedReason: "hook-missing" };
  return { removed: true, skippedReason: null, backupPath };
}

// Returns { readable, configured }.
async function probeGeminiHook({
  settingsPath,
  hookCommand,
  hookName = DEFAULT_HOOK_NAME,
  event = DEFAULT_EVENT,
}) {
  const settings = await readGeminiSettings(settingsPath, event);
  if (!settings) return { readable: false, configured: false };
  return {
    readable: true,
    configured: hasHook(settings.hooks?.[event] || [], { hookCommand, hookName }),
  };
}

// {} when missing. Null when rewriting the file would lose user content: Gemini accepts comments in
// settings.json, which JSON.parse rejects, and a value of the wrong type would have to be replaced.
async function readGeminiSettings(settingsPath, event) {
  const { status, value } = await readUserJson(settingsPath);
  if (status === "missing") return {};
  if (status !== "ok") return null;
  const { tools, hooks } = value;
  if (tools !== undefined && !isPlainObject(tools)) return null;
  if (hooks !== undefined && !isPlainObject(hooks)) return null;
  if (hooks?.[event] !== undefined && !Array.isArray(hooks[event])) return null;
  return value;
}

function buildGeminiHookCommand(notifyPath) {
  const cmd = typeof notifyPath === "string" ? notifyPath : "";
  return `/usr/bin/env node ${quoteArg(cmd)} --source=gemini`;
}

function buildHookEntry({ hookCommand, hookName, matcher }) {
  const hook = {
    name: hookName,
    type: "command",
    command: hookCommand,
  };
  const entry = { hooks: [hook] };
  if (typeof matcher === "string" && matcher.length > 0) entry.matcher = matcher;
  return entry;
}

function normalizeCommand(cmd) {
  if (Array.isArray(cmd)) return cmd.map((v) => String(v)).join("\u0000");
  if (typeof cmd === "string") return cmd.trim();
  return null;
}

function normalizeName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hookMatches(hook, { hookCommand, hookName, requireCommand = false }) {
  if (!hook || typeof hook !== "object") return false;
  const name = normalizeName(hook.name);
  const targetName = normalizeName(hookName);
  const cmd = normalizeCommand(hook.command);
  const targetCmd = normalizeCommand(hookCommand);
  const commandMatches = Boolean(cmd && targetCmd && cmd === targetCmd);
  if (requireCommand) return commandMatches;
  // Our name on a command that is not our script is the user's own hook, not an older install.
  const nameMatches = Boolean(name && name === targetName && cmd?.includes("notify.cjs"));
  return Boolean(commandMatches || nameMatches);
}

function entryMatches(entry, { hookCommand, hookName, requireCommand = false }) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.command || entry.name)
    return hookMatches(entry, { hookCommand, hookName, requireCommand });
  if (!Array.isArray(entry.hooks)) return false;
  return entry.hooks.some((hook) => hookMatches(hook, { hookCommand, hookName, requireCommand }));
}

function hasHook(entries, { hookCommand, hookName }) {
  return entries.some((entry) => entryMatches(entry, { hookCommand, hookName }));
}

function normalizeEntriesForHook(entries, { hookCommand, hookName }) {
  let changed = false;
  const nextEntries = entries.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;

    if (entry.command || entry.name) {
      if (hookMatches(entry, { hookCommand, hookName })) {
        const next = normalizeHookObject(entry, { hookCommand, hookName });
        if (next !== entry) changed = true;
        return next;
      }
      return entry;
    }

    const hooks = Array.isArray(entry.hooks) ? entry.hooks : null;
    if (!hooks) return entry;

    let hooksChanged = false;
    const nextHooks = hooks.map((hook) => {
      if (hookMatches(hook, { hookCommand, hookName })) {
        const next = normalizeHookObject(hook, { hookCommand, hookName });
        if (next !== hook) hooksChanged = true;
        return next;
      }
      return hook;
    });

    if (!hooksChanged) return entry;
    changed = true;
    return { ...entry, hooks: nextHooks };
  });

  return { entries: nextEntries, changed };
}

function normalizeHookObject(hook, { hookCommand, hookName }) {
  const next = { ...hook };
  let changed = false;

  if (next.type !== "command") {
    next.type = "command";
    changed = true;
  }

  if (hookCommand && next.command !== hookCommand) {
    next.command = hookCommand;
    changed = true;
  }

  if (hookName && next.name !== hookName) {
    next.name = hookName;
    changed = true;
  }

  return changed ? next : hook;
}

function stripHookFromEntry(entry, { hookCommand, hookName }) {
  if (!entry || typeof entry !== "object") return { entry, removed: false };

  if (entry.command || entry.name) {
    if (hookMatches(entry, { hookCommand, hookName, requireCommand: true }))
      return { entry: null, removed: true };
    return { entry, removed: false };
  }

  const hooks = Array.isArray(entry.hooks) ? entry.hooks : null;
  if (!hooks) return { entry, removed: false };

  const nextHooks = hooks.filter(
    (hook) => !hookMatches(hook, { hookCommand, hookName, requireCommand: true }),
  );
  if (nextHooks.length === hooks.length) return { entry, removed: false };
  if (nextHooks.length === 0) return { entry: null, removed: true };

  return { entry: { ...entry, hooks: nextHooks }, removed: true };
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
  DEFAULT_MATCHER,
  resolveGeminiConfigDir,
  resolveGeminiSettingsPath,
  buildGeminiHookCommand,
  upsertGeminiHook,
  removeGeminiHook,
  probeGeminiHook,
};
