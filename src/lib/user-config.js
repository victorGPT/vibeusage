const fs = require("node:fs/promises");
const path = require("node:path");

const { ensureDir } = require("./fs");

// Replaces a file the user owns: backs it up, then swaps it in one rename so a crash never leaves it
// half-written. Follows symlinks (dotfile repos) and keeps the file mode (settings may hold API keys).
async function writeUserConfig(filePath, content) {
  const target = await fs.realpath(filePath).catch((err) => {
    if (err?.code === "ENOENT") return null;
    throw err;
  });

  let backupPath = null;
  let mode = null;
  if (target) {
    mode = (await fs.stat(target)).mode & 0o777;
    backupPath = `${filePath}.bak.${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await fs.copyFile(target, backupPath);
  } else {
    await ensureDir(path.dirname(filePath));
  }

  const dest = target || filePath;
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmp, content, mode === null ? "utf8" : { encoding: "utf8", mode });
    if (mode !== null) await fs.chmod(tmp, mode);
    await fs.rename(tmp, dest);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return backupPath;
}

// "unreadable" covers anything we cannot rewrite without losing content, e.g. JSON with comments.
async function readUserJson(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    return { status: err?.code === "ENOENT" ? "missing" : "unreadable", value: null };
  }
  if (raw.trim() === "") return { status: "ok", value: {} };
  try {
    const value = JSON.parse(raw);
    return isPlainObject(value) ? { status: "ok", value } : { status: "unreadable", value: null };
  } catch (_err) {
    return { status: "unreadable", value: null };
  }
}

async function writeUserJson(filePath, value) {
  return writeUserConfig(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

module.exports = { writeUserConfig, readUserJson, writeUserJson, isPlainObject };
