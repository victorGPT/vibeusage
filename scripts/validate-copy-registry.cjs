const fs = require("fs");
const path = require("path");
const { buildCopyRegistry, REQUIRED_COPY_COLUMNS } = require("../src/shared/copy-registry.cjs");

const ROOT = path.resolve(__dirname, "..");
const COPY_PATH = path.join(ROOT, "dashboard", "src", "content", "copy.csv");
const SRC_ROOT = path.join(ROOT, "dashboard", "src");

function readRegistry() {
  const raw = fs.readFileSync(COPY_PATH, "utf8");
  const registry = buildCopyRegistry(raw || "");
  if (!registry.header.length) {
    throw new Error(`Copy registry is empty: ${COPY_PATH}`);
  }
  if (registry.missingColumns.length) {
    throw new Error(`Copy registry missing columns: ${registry.missingColumns.join(", ")}`);
  }
  return registry;
}

function walkFiles(dir, results = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      walkFiles(fullPath, results);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/[.](js|jsx|ts|tsx)$/.test(entry.name)) continue;
    results.push(fullPath);
  }
  return results;
}

function extractKeys(source) {
  const keys = [];
  const regex = /\bcopy\(\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = regex.exec(source))) {
    keys.push(match[1]);
  }
  return keys;
}

function validateTranslation({ key, text, text_zh_CN: translated }) {
  if (!translated) return "missing text_zh_CN";
  const params = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort().join("|");
  if (params(text) !== params(translated)) return "translation placeholder mismatch";
  if ((/^(?:https?:\/\/|\/|npx )/.test(text) || /\.meta\.(?:og_|twitter_)/.test(key)) && translated !== text) {
    return "translation changed a command or URL";
  }
  return "";
}

async function main() {
  const errors = [];
  const warnings = [];

  let registry = null;
  try {
    registry = readRegistry();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const registryMap = new Map();

  for (const record of registry.rows) {
    registryMap.set(record.key, record);
    const problem = validateTranslation(record);
    if (problem) errors.push(record.key + ": " + problem);

    for (const col of REQUIRED_COPY_COLUMNS) {
      const value = record[col];
      if (!value || String(value).trim() === "") {
        errors.push(`Row ${record.row}: missing ${col} for key '${record.key || "<empty>"}'`);
        break;
      }
    }
  }

  for (const [key, rows] of registry.duplicates.entries()) {
    errors.push(`Duplicate key '${key}' found on rows: ${rows.join(", ")}`);
  }

  const files = walkFiles(SRC_ROOT);
  const usedKeys = new Set();
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    extractKeys(content).forEach((key) => usedKeys.add(key));
  }

  const { AGENT_RESOURCE_ROUTES } = await import("../dashboard/src/pages/agent-resource-routes.js");
  for (const { key, links } of Object.values(AGENT_RESOURCE_ROUTES)) {
    for (const slot of ["meta_title","meta_description","kicker","title","summary","item1","item2","item3","item4"]) {
      usedKeys.add("agent." + key + "." + slot);
    }
    for (const link of links) {
      usedKeys.add("agent.link." + link + ".label");
      usedKeys.add("agent.link." + link + ".url");
    }
  }

  for (const key of usedKeys) {
    if (!registryMap.has(key)) {
      errors.push(`Missing copy key '${key}' in copy.csv`);
    }
  }

  for (const key of registryMap.keys()) {
    if (!usedKeys.has(key)) {
      warnings.push(`Unused copy key '${key}'`);
    }
  }

  if (warnings.length) {
    console.warn("Copy registry warnings:");
    warnings.forEach((line) => console.warn(`- ${line}`));
  }

  if (errors.length) {
    console.error("Copy registry errors:");
    errors.forEach((line) => console.error(`- ${line}`));
    process.exit(1);
  }

  console.log(`Copy registry ok: ${registry.rows.length} entries, ${usedKeys.size} keys used.`);
}

module.exports = { validateTranslation };
if (require.main === module) main();
