const fs = require("node:fs/promises");

const { readJson, writeJson } = require("./fs");
const { scanTopLevel, parseStringArray, formatStringArray } = require("./toml-config");
const { writeUserConfig } = require("./user-config");

async function upsertNotify({ configPath, notifyCmd, notifyOriginalPath, configLabel }) {
  const text = await fs.readFile(configPath, "utf8").catch(() => null);
  if (text == null) {
    const label =
      typeof configLabel === "string" && configLabel.length > 0 ? configLabel : "Config";
    throw new Error(`${label} not found: ${configPath}`);
  }

  const found = findNotify(text);
  if (!found) return { changed: false, backupPath: null, skippedReason: "config-unreadable" };
  if (arraysEqual(found.argv, notifyCmd) || mentionsScript(found.argv, notifyCmd)) {
    return { changed: false, backupPath: null };
  }

  // Record what this install replaces (for uninstall + chaining). A record left by an earlier
  // install describes a notify the user has since changed, so it is never kept.
  if (found.entry) {
    await writeJson(notifyOriginalPath, {
      notify: found.argv,
      raw: found.raw,
      capturedAt: new Date().toISOString(),
    });
  } else {
    await fs.rm(notifyOriginalPath, { force: true });
  }

  const backupPath = await writeUserConfig(configPath, setNotify(text, found, notifyCmd));
  return { changed: true, backupPath };
}

async function restoreNotify({ configPath, notifyOriginalPath, expectedNotify }) {
  const text = await fs.readFile(configPath, "utf8").catch(() => null);
  if (text == null) return { restored: false, skippedReason: "config-missing" };
  const found = findNotify(text);
  if (!found) return { restored: false, skippedReason: "config-unreadable" };

  const original = await readJson(notifyOriginalPath);
  const updated = arraysEqual(found.argv, expectedNotify)
    ? withoutOurNotify(text, found.entry, original)
    : unwrapOurNotify(text, found, expectedNotify, original);

  if (updated !== text) await writeUserConfig(configPath, updated);
  await fs.rm(notifyOriginalPath, { force: true });
  if (updated !== text) return { restored: true, skippedReason: null };
  return {
    restored: false,
    skippedReason: original ? "not-installed" : "no-backup-not-installed",
  };
}

async function readNotify(configPath) {
  const text = await fs.readFile(configPath, "utf8").catch(() => null);
  if (text == null) return null;
  return findNotify(text)?.argv ?? null;
}

async function upsertCodexNotify({ codexConfigPath, notifyCmd, notifyOriginalPath }) {
  return upsertNotify({
    configPath: codexConfigPath,
    notifyCmd,
    notifyOriginalPath,
    configLabel: "Codex config",
  });
}

async function restoreCodexNotify({ codexConfigPath, notifyOriginalPath, notifyCmd }) {
  return restoreNotify({
    configPath: codexConfigPath,
    notifyOriginalPath,
    expectedNotify: notifyCmd,
  });
}

async function readCodexNotify(codexConfigPath) {
  return readNotify(codexConfigPath);
}

async function upsertEveryCodeNotify({ codeConfigPath, notifyCmd, notifyOriginalPath }) {
  return upsertNotify({
    configPath: codeConfigPath,
    notifyCmd,
    notifyOriginalPath,
    configLabel: "Every Code config",
  });
}

async function restoreEveryCodeNotify({ codeConfigPath, notifyOriginalPath, notifyCmd }) {
  return restoreNotify({
    configPath: codeConfigPath,
    notifyOriginalPath,
    expectedNotify: notifyCmd,
  });
}

async function readEveryCodeNotify(codeConfigPath) {
  return readNotify(codeConfigPath);
}

// { entry, raw, argv } of the top-level notify (all null when unset); null when the file is not valid
// enough to edit. Tables may have their own unrelated `notify` key, so only the top level counts.
function findNotify(text) {
  const scan = scanTopLevel(text);
  if (!scan) return null;
  const entry = scan.entries.find((item) => item.key === "notify") || null;
  const raw = entry ? text.slice(entry.valueStart, entry.valueEnd) : null;
  return { entry, raw, argv: entry ? parseStringArray(raw) : null, tableStart: scan.tableStart };
}

// Wrappers (e.g. Codex Computer Use) embed our argv JSON-encoded inside one of theirs:
// `... "--previous-notify", "[\"\\/usr\\/bin\\/env\", ...notify.cjs\"]"`, so ignore backslashes.
function mentionsScript(argv, notifyCmd) {
  const script = notifyCmd.find((p) => String(p).endsWith("notify.cjs"));
  if (!script || !argv) return false;
  // Whole-path match only: bounded by a quote, whitespace, comma or bracket on both sides.
  const escaped = script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|["'\\s,[])${escaped}(?=["'\\s,\\]]|$)`);
  return argv.some((arg) => re.test(arg.replace(/\\/g, "")));
}

function setNotify(text, { entry, tableStart }, notifyCmd) {
  const value = formatStringArray(notifyCmd);
  if (entry) return splice(text, entry.valueStart, entry.valueEnd, value);

  // Insert at top-level, before the first table header.
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const at = tableStart ?? text.length;
  const line = `notify = ${value}`;
  const continuesLine = at > 0 && at === text.length && !text.endsWith("\n");
  return splice(text, at, at, continuesLine ? eol + line : line + eol);
}

function withoutOurNotify(text, entry, original) {
  if (typeof original?.raw === "string") {
    return splice(text, entry.valueStart, entry.valueEnd, original.raw);
  }
  // Records written before `raw` existed.
  if (Array.isArray(original?.notify)) {
    return splice(text, entry.valueStart, entry.valueEnd, formatStringArray(original.notify));
  }
  const endsLine = text[entry.end - 1] === "\n";
  const before = text.slice(0, entry.start);
  return (endsLine ? before : before.replace(/\r?\n$/, "")) + text.slice(entry.end);
}

// A third-party wrapper took over notify after we were installed. Keep it, and hand it back the
// command we had replaced instead of our script, which uninstall deletes.
function unwrapOurNotify(text, { entry, argv }, notifyCmd, original) {
  if (!argv || !Array.isArray(original?.notify)) return text;
  const next = argv.map((arg) =>
    arraysEqual(parseJson(arg), notifyCmd) ? JSON.stringify(original.notify) : arg,
  );
  if (arraysEqual(next, argv)) return text;
  return splice(text, entry.valueStart, entry.valueEnd, formatStringArray(next));
}

function splice(text, start, end, replacement) {
  return text.slice(0, start) + replacement + text.slice(end);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_err) {
    return null;
  }
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

module.exports = {
  upsertNotify,
  restoreNotify,
  readNotify,
  upsertCodexNotify,
  restoreCodexNotify,
  readCodexNotify,
  upsertEveryCodeNotify,
  restoreEveryCodeNotify,
  readEveryCodeNotify,
};
