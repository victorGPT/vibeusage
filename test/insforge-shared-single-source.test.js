const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const ROOT = path.join(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "insforge-src", "shared");
const ENTRY_DIR = path.join(ROOT, "insforge-src", "functions-esm");
const MODULE_EXT = /\.(?:[cm]?js|[cm]?ts)$/;

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

function findTwins(dir) {
  const byStem = new Map();
  for (const file of listFiles(dir).filter((name) => MODULE_EXT.test(name))) {
    const stem = path.relative(dir, file).replace(MODULE_EXT, "");
    byStem.set(stem, [...(byStem.get(stem) || []), path.relative(dir, file)]);
  }
  return [...byStem.values()].filter((files) => files.length > 1).map((files) => files.sort());
}

function findMissingSharedRefs(content) {
  const refs = content.match(/insforge-src\/shared\/[\w/-]*\w(?:\.\w+)?/g) || [];
  return refs.filter((ref) => !fs.existsSync(path.join(ROOT, ref)));
}

test("twin detector flags same-name .js/.mjs implementations", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-twins-"));
  try {
    fs.mkdirSync(path.join(dir, "core"));
    for (const name of ["a.mjs", "b.js", "core/a.mjs", "core/c.js", "core/c.mjs"]) {
      fs.writeFileSync(path.join(dir, name), "");
    }
    assert.deepEqual(findTwins(dir), [["core/c.js", "core/c.mjs"]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("insforge-src has no twin implementations", () => {
  assert.deepEqual(findTwins(path.join(ROOT, "insforge-src")), []);
});

test("insforge-src/shared holds only .mjs modules, and every one is in the build", async () => {
  const files = listFiles(SHARED_DIR).map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
  assert.deepEqual(files.filter((file) => !file.endsWith(".mjs")), []);

  const { metafile } = await require("esbuild").build({
    absWorkingDir: ROOT,
    entryPoints: fs
      .readdirSync(ENTRY_DIR)
      .filter((name) => name.endsWith(".js"))
      .map((name) => path.join(ENTRY_DIR, name)),
    outdir: path.join(ROOT, "insforge-functions"),
    bundle: true,
    external: ["npm:@insforge/sdk"],
    format: "esm",
    platform: "neutral",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  assert.deepEqual(files.filter((file) => !metafile.inputs[file]), []);
});

// test/ is not scanned: a test that loads a missing module already fails when it
// runs, while a path a test only uses as sample data is not a reference.
test("backend source, scripts and sitemap reference only shared modules that exist", () => {
  const files = ["insforge-src", "scripts"]
    .flatMap((dir) => listFiles(path.join(ROOT, dir)))
    .filter((file) => MODULE_EXT.test(file));
  files.push(path.join(ROOT, "docs", "repo-sitemap.md"));

  const missing = files.flatMap((file) =>
    findMissingSharedRefs(fs.readFileSync(file, "utf8")).map(
      (ref) => `${path.relative(ROOT, file)} -> ${ref}`,
    ),
  );
  assert.deepEqual(missing, []);
});

test("acceptance scripts that load shared modules still run", async (t) => {
  const dir = path.join(ROOT, "scripts", "acceptance");
  const scripts = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".cjs"))
    .filter((name) => fs.readFileSync(path.join(dir, name), "utf8").includes("insforge-src/shared/"));
  assert.ok(scripts.length > 0);

  await Promise.all(
    scripts.map((name) =>
      t.test(name, async () => {
        // Rejects with the script's stderr on a non-zero exit.
        await execFileAsync(process.execPath, [path.join(dir, name)], { cwd: ROOT, timeout: 30_000 });
      }),
    ),
  );
});
