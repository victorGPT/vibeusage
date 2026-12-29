// Property tests for everything init and uninstall do to files the user owns.
//
// A case is a flat list of features (config fragments, JSON values, file states) rendered into a
// temporary HOME. The real cmdInit/cmdUninstall run on it; only the runtime copy and the external CLIs
// are faked. A failure prints its seed and the smallest feature list that still fails.
// Replay one case with VIBEUSAGE_PROPERTY_SEED=<seed>.

const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test, before, after } = require("node:test");
const YAML = require("yaml");

const { cmdInit } = require("../src/commands/init");
const { cmdUninstall } = require("../src/commands/uninstall");
const { DEFAULT_MATCHER } = require("../src/lib/gemini-config");
const { MANAGED_START, MANAGED_END } = require("../src/lib/kimi-config");
const {
  createIntegrationContext,
  probeIntegrations,
  installIntegrations,
  summarizeProbeForInitPreview,
} = require("../src/lib/integrations");

const PACKAGE_ROOT = path.resolve(__dirname, "..");
const INIT_ARGS = ["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"];
const PLUGIN_REF = "vibeusage-claude-sync@vibeusage-local";
const OPENCLAW_ID = "openclaw-session-sync";

// ---------------------------------------------------------------- generator

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const r = {
    int: (n) => Math.floor(next() * n),
    chance: (p) => next() < p,
    pick: (list) => list[Math.floor(next() * list.length)],
    some: (list, max) => Array.from({ length: Math.floor(next() * (max + 1)) }, () => r.pick(list)),
  };
  return r;
}

const TOML_TOP = [
  (n) => `# note ${n}: notify = ["not", "this"]`,
  (n) => `model_${n} = "m" # why "quoted" ]`,
  (n) => `prompt_${n} = """\n[fake.table]\nnotify = ["inside", "string"]\nends in quotes"""""`,
  (n) => `literal_${n} = '''\nhooks = []\n[x]\n'''`,
  (n) => `matrix_${n} = [\n  [1, 2], # ]\n  ["]", '[ "'],\n]`,
  (n) => `inline_${n} = { notify = ["nested"], n = ${n} }`,
  (n) => `"quoted key ${n}" = 'C:\\dir\\'`,
  () => "",
];
const TOML_TABLES = [
  (n) => `[tui_${n}]\nnotify = ["table", "own"] # keep\nnotifications = true`,
  (n) => `[[item]]\nhooks = []\nid = ${n}`,
  (n) => `  [indented."a.b_${n}"]\n  # inner\n  x = 1`,
];
const NOTIFY = [
  'notify = ["/opt/a", "b"]',
  'notify = ["/opt/a"] # my notifier, keep "this"',
  "notify = [\n  \"/opt/bun\", # runtime ]\n  '/opt/hook.js',\n]",
  'notify = ["sh", "-c", "echo \\"hi\\" \\\\ \\u00e9"]',
  "notify=['literal \\ back', \"x\"]",
  '"notify" = ["/opt/quoted-key"]',
  "notify = []",
  'notify = [ """multi\nline""", "z" ]',
];
const KIMI_HOOKS = [
  "hooks = []",
  "hooks = [ # mine\n]",
  'hooks = [{ event = "Stop", command = "echo ]", timeout = 5 }]',
  'hooks = [\n  { event = "Stop", command = "a" },\n]',
];
const KIMI_HOOK_TABLE = '[[hooks]]\nevent = "Stop"\ncommand = "echo mine"\ntimeout = 5';

function genToml(r, tool) {
  const out = [];
  let n = 0;
  const add = (part, text) => out.push({ tool, part, text });
  for (const make of r.some(TOML_TOP, 4)) add("top", make((n += 1)));
  if (tool === "kimi" || tool === "kimiCode") {
    if (r.chance(0.5)) add("top", r.pick(KIMI_HOOKS));
    else if (r.chance(0.5)) add("table", KIMI_HOOK_TABLE);
  } else if (r.chance(0.7)) {
    add("top", r.pick(NOTIFY));
  }
  for (const make of r.some(TOML_TOP, 2)) add("top", make((n += 1)));
  for (const make of r.some(TOML_TABLES, 3)) add("table", make((n += 1)));
  if (r.chance(0.3)) out.push({ tool, crlf: true });
  if (r.chance(0.3)) out.push({ tool, noFinalNewline: true });
  return out;
}

const JSON_VALUES = [
  ["theme", "dark"],
  ["note", "// not a comment"],
  ["empty", {}],
  ["list", [1, [], { a: null }]],
  ["mcpServers", { x: { command: "y", env: { TOKEN: "t" } } }],
];
const HOOK_GROUP = { matcher: "exit", hooks: [{ name: "mine", type: "command", command: "echo mine" }] };

function genJson(r, tool, extra) {
  if (tool !== "openclaw" && r.chance(0.1)) return [{ tool, raw: "" }];
  if (r.chance(0.15)) return [{ tool, raw: '{\n  // why\n  "theme": "dark", /* x */\n}\n' }];
  return [...r.some(JSON_VALUES, 3), ...r.some(extra, 3)].map(([key, value]) => ({ tool, key, value }));
}

const HERMES = [
  "# note",
  "chat_id: 1234567890123456789",
  "umask: 0022",
  "ratio: 1.10",
  "flag: yes",
  "nothing:",
  "wide: " + "word ".repeat(30).trim(),
  "anchored: &a [1, 2]\nused: *a",
  "text: |\n  notify\n    indented",
];
const HERMES_PLUGINS = [
  "plugins:\n  # mine\n  enabled: # list\n    - foo # c\n  other: 0x1F",
  "plugins:\n  # none by default\n  enabled: []",
  "plugins:\n  enabled: [] # none yet",
  "plugins:\n  other: 1\n  # none by default\n  enabled: []",
  "plugins:\n  enabled: [foo, bar]",
  "plugins:\n  disabled:\n    - baz",
  "plugins: {}",
];

function genCase(seed) {
  const r = rng(seed);
  const out = [];
  const maybe = (tool, make) => {
    if (!r.chance(0.6)) return;
    out.push({ tool, present: true });
    if (r.chance(0.85)) out.push({ tool, file: true }, ...make());
    if (r.chance(0.2)) out.push({ tool, symlink: true });
    if (r.chance(0.3)) out.push({ tool, mode: 0o600 });
  };
  for (const tool of ["codex", "everyCode", "kimi", "kimiCode"]) maybe(tool, () => genToml(r, tool));
  maybe("gemini", () =>
    genJson(r, "gemini", [
      ["tools", {}],
      ["tools", { enableHooks: false, sandbox: true }],
      ["tools", { enableHooks: false }],
      ["tools", { enableHooks: true }],
      ["tools", { sandbox: "docker" }],
      ["hooks", { disabled: ["x"], SessionEnd: [HOOK_GROUP] }],
      ["hooks", { SessionEnd: [{ name: "vibeusage-tracker", command: "echo mine" }] }],
      ["hooks", { BeforeTool: [HOOK_GROUP] }],
    ]),
  );
  maybe("claude", () =>
    genJson(r, "claude", [
      ["enabledPlugins", { "other@market": true }],
      ["hooks", { Stop: [HOOK_GROUP], PreToolUse: [HOOK_GROUP] }],
      ["hooks", { SessionEnd: [HOOK_GROUP] }],
    ]),
  );
  maybe("antigravity", () =>
    genJson(r, "antigravity", [["other-hook", { enabled: false, Stop: [{ command: "echo mine" }] }]]),
  );
  maybe("openclaw", () =>
    genJson(r, "openclaw", [
      ["plugins", { entries: { other: { enabled: true } }, load: { paths: ["/opt/p"] } }],
      ["plugins", { allow: ["other"], installs: { other: { sourcePath: "/opt/p" } } }],
    ]),
  );
  maybe("hermes", () => {
    const lines = [...new Set(r.some(HERMES, 5))];
    if (r.chance(0.7)) lines.splice(r.int(lines.length + 1), 0, r.pick(HERMES_PLUGINS));
    return lines.map((text) => ({ tool: "hermes", text }));
  });
  maybe("opencode", () => [{ tool: "opencode", text: "// user plugin" }]);
  if (r.chance(0.3)) out.push({ customHomes: true });
  return out;
}

// ---------------------------------------------------------------- temporary HOME

const DIRS = {
  codex: ".codex",
  everyCode: ".code",
  kimi: ".kimi",
  kimiCode: ".kimi-code",
  gemini: ".gemini",
  claude: ".claude",
  antigravity: ".gemini/config",
  openclaw: ".openclaw",
  hermes: ".hermes",
  opencode: ".config/opencode",
};
const HOME_ENV = {
  codex: "CODEX_HOME",
  everyCode: "CODE_HOME",
  kimi: "KIMI_HOME",
  kimiCode: "KIMI_CODE_HOME",
  hermes: "HERMES_HOME",
  opencode: "OPENCODE_CONFIG_DIR",
};
const OTHER_ENV = [
  "GEMINI_HOME", "ANTIGRAVITY_CLI_HOME", "AGY_HOME", "ANTIGRAVITY_HOME", "ANTIGRAVITY_IDE_HOME",
  "ANTIGRAVITY_CONFIG_DIR", "XDG_CONFIG_HOME", "OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR",
  "VIBEUSAGE_OPENCLAW_HOME", "VIBEUSAGE_DEVICE_TOKEN",
];
const FILES = {
  codex: "config.toml",
  everyCode: "config.toml",
  kimi: "config.toml",
  kimiCode: "config.toml",
  gemini: "settings.json",
  claude: "settings.json",
  antigravity: "hooks.json",
  openclaw: "openclaw.json",
  hermes: "config.yaml",
  opencode: "plugin/mine.js",
};
const TOOLS = Object.keys(FILES);
const JSON_TOOLS = ["gemini", "claude", "antigravity", "openclaw"];

let root;
let home;
let mode = "real"; // fake CLIs and crash injection are only active while a property runs
let custom = false;
let budget = Infinity; // file operations left before the simulated crash

const dirOf = (tool) =>
  path.join(home, custom && HOME_ENV[tool] ? path.join("custom homes", tool) : DIRS[tool]);
const fileOf = (tool) => path.join(dirOf(tool), FILES[tool]);
const notifyPath = () => path.join(home, ".vibeusage", "bin", "notify.cjs");
const has = (features, tool, flag) => features.some((f) => f.tool === tool && f[flag] !== undefined);

function renderFile(features, tool) {
  const mine = features.filter((f) => f.tool === tool);
  if (JSON_TOOLS.includes(tool)) {
    const raw = mine.find((f) => f.raw !== undefined);
    if (raw) return raw.raw;
    const value = {};
    for (const f of mine) if (f.key) value[f.key] = f.value;
    return JSON.stringify(value, null, 4);
  }
  const parts = [
    ...mine.filter((f) => f.text !== undefined && f.part !== "table"),
    ...mine.filter((f) => f.part === "table"),
  ];
  let text = parts.map((f) => `${f.text}\n`).join("");
  if (mine.some((f) => f.noFinalNewline)) text = text.replace(/\n$/, "");
  return mine.some((f) => f.crlf) ? text.replace(/\n/g, "\r\n") : text;
}

function buildHome(features) {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  custom = features.some((f) => f.customHomes);
  for (const [tool, name] of Object.entries(HOME_ENV)) {
    if (custom) process.env[name] = dirOf(tool);
    else delete process.env[name];
  }
  for (const tool of TOOLS) {
    if (!has(features, tool, "present")) continue;
    fs.mkdirSync(dirOf(tool), { recursive: true });
    if (tool === "antigravity") {
      fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    }
    if (!has(features, tool, "file")) continue;
    const file = fileOf(tool);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let real = file;
    if (has(features, tool, "symlink")) {
      real = path.join(home, "dotfiles", tool);
      fs.mkdirSync(path.dirname(real), { recursive: true });
      fs.symlinkSync(real, file);
    }
    fs.writeFileSync(real, renderFile(features, tool));
    fs.chmodSync(real, has(features, tool, "mode") ? 0o600 : 0o644);
  }
}

// Every user file: its text, permissions, and whether it is a symlink.
function snapshot() {
  const out = {};
  for (const tool of TOOLS) {
    const file = fileOf(tool);
    if (!fs.existsSync(file)) {
      out[tool] = null;
      continue;
    }
    out[tool] = {
      text: fs.readFileSync(file, "utf8"),
      mode: fs.statSync(file).mode & 0o777,
      symlink: fs.lstatSync(file).isSymbolicLink(),
    };
  }
  return out;
}

function listFiles(dir = home, skip = ".vibeusage") {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== skip)
    .flatMap((e) => (e.isDirectory() ? listFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    .sort();
}

// ---------------------------------------------------------------- fakes

const originals = {};

function step() {
  if (budget <= 0) throw Object.assign(new Error("simulated crash"), { code: "ECRASH" });
  budget -= 1;
  return budget === 0;
}

function patch(object, name, replacement) {
  const real = object[name];
  originals[name] = () => (object[name] = real);
  object[name] = (...args) => (mode === "real" ? real(...args) : replacement(real, ...args));
}

function editJson(file, edit) {
  const value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8") || "{}") : {};
  edit(value);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function fakeClaude(args) {
  const plugins = path.join(home, ".claude", "plugins");
  const known = path.join(plugins, "known_marketplaces.json");
  const installed = path.join(plugins, "installed_plugins.json");
  const settings = path.join(home, ".claude", "settings.json");
  const verb = args[1] === "marketplace" ? `marketplace ${args[2]}` : args[1];
  if (verb === "marketplace add") {
    editJson(known, (v) => (v["vibeusage-local"] = { source: { source: "path", path: args[3] } }));
  } else if (verb === "marketplace remove") {
    editJson(known, (v) => delete v[args[3]]);
  } else if (verb === "install" || verb === "enable") {
    editJson(installed, (v) => ((v.plugins ??= {})[args[2]] = [{ scope: "user" }]));
    editJson(settings, (v) => ((v.enabledPlugins ??= {})[args[2]] = true));
  } else if (verb === "uninstall") {
    editJson(installed, (v) => delete v.plugins?.[args[2]]);
    editJson(settings, (v) => delete v.enabledPlugins?.[args[2]]);
  }
}

function fakeOpenclaw(args) {
  editJson(path.join(home, ".openclaw", "openclaw.json"), (v) => {
    const plugins = (v.plugins ??= {});
    if (args[1] === "install") {
      const paths = ((plugins.load ??= {}).paths ??= []);
      if (!paths.includes(args[3])) paths.push(args[3]);
      (plugins.installs ??= {})[OPENCLAW_ID] = { sourcePath: args[3] };
    } else {
      const entry = ((plugins.entries ??= {})[OPENCLAW_ID] ??= {});
      if (args[1] === "enable") entry.enabled = true;
      else entry.hooks = { allowConversationAccess: true };
    }
  });
}

function fakeCli(_real, command, args) {
  step();
  const dir = { claude: ".claude", openclaw: ".openclaw" }[command];
  if (!dir || !fs.existsSync(path.join(home, dir))) {
    return { status: null, error: Object.assign(new Error("not found"), { code: "ENOENT" }) };
  }
  try {
    if (command === "claude") fakeClaude(args);
    else fakeOpenclaw(args);
  } catch (err) {
    return { status: 1, stdout: "", stderr: err.message };
  }
  return { status: 0, stdout: "", stderr: "" };
}

const savedEnv = { ...process.env };
const stdoutWrite = process.stdout.write;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-config-props-"));
  home = path.join(root, "my home"); // a space forces every hook command through quoting
  process.env.HOME = home;
  process.env.PATH = path.join(root, "no-bin");
  for (const name of [...Object.values(HOME_ENV), ...OTHER_ENV]) delete process.env[name];

  patch(cp, "spawn", () => ({ on() {}, unref() {} }));
  patch(cp, "spawnSync", fakeCli);
  patch(fsp, "cp", async (_real, _from, to) => void (await fsp.mkdir(to, { recursive: true })));
  // The last write before a crash is torn in half; every later operation fails, like a dead process.
  patch(fsp, "writeFile", async (real, file, data, options) => {
    if (step()) {
      // Known gap: openclaw-session-plugin.js rewrites openclaw.json in place, so there the crash is
      // placed before the write. Everything else must survive a torn write.
      if (path.basename(file) !== "openclaw.json") await real(file, String(data).slice(0, String(data).length / 2), options);
      throw Object.assign(new Error("simulated crash"), { code: "ECRASH" });
    }
    return real(file, data, options);
  });
  for (const name of ["rename", "copyFile", "unlink", "rm", "chmod"]) {
    patch(fsp, name, async (real, ...args) => {
      step();
      return real(...args);
    });
  }
});

after(() => {
  for (const restore of Object.values(originals)) restore();
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  fs.rmSync(root, { recursive: true, force: true });
});

// Runs a real command; `crashAfter` kills it at that file operation. Returns how many it used.
async function run(command, args, crashAfter = Infinity) {
  const start = Number.isFinite(crashAfter) ? crashAfter : 1e9;
  mode = "fake";
  budget = start;
  // Mute the CLI's text but let the test runner's binary reports through.
  process.stdout.write = (chunk, ...rest) =>
    typeof chunk === "string" || stdoutWrite.call(process.stdout, chunk, ...rest);
  try {
    await command(args);
  } catch (err) {
    if (err.code !== "ECRASH") throw err;
  } finally {
    process.stdout.write = stdoutWrite;
    mode = "real";
  }
  const used = start - budget;
  budget = Infinity;
  return used;
}
const init = (crashAfter) => run(cmdInit, INIT_ARGS, crashAfter);
const uninstall = (crashAfter) => run(cmdUninstall, [], crashAfter);

async function integrations(action) {
  mode = "fake";
  budget = 1e9;
  try {
    return await action(await createIntegrationContext());
  } finally {
    mode = "real";
    budget = Infinity;
  }
}

// ---------------------------------------------------------------- runner

async function fails(check, features, seed) {
  try {
    await check(features, rng(seed ^ 0x5bd1e995));
    return null;
  } catch (err) {
    return err;
  }
}

async function forAll(count, firstSeed, generate, check) {
  const replay = process.env.VIBEUSAGE_PROPERTY_SEED;
  const seeds = replay ? [Number(replay)] : Array.from({ length: count }, (_, i) => firstSeed + i);
  for (const seed of seeds) {
    let features = generate(seed);
    let error = await fails(check, features, seed);
    if (!error) continue;
    for (let i = features.length - 1; i >= 0; i -= 1) {
      const smaller = features.filter((_, index) => index !== i);
      const smallerError = await fails(check, smaller, seed);
      if (smallerError) [features, error] = [smaller, smallerError];
    }
    assert.fail(`seed ${seed}\nsmallest input: ${JSON.stringify(features, null, 2)}\n${error.stack}`);
  }
}

// ---------------------------------------------------------------- meaning of a config

// An empty container that only ever holds hooks or plugins means the same as no container.
function prune(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out = { ...value };
  for (const key of keys) {
    if (!out[key] || typeof out[key] !== "object") continue;
    if (!Array.isArray(out[key])) out[key] = prune(out[key], Object.keys(out[key]));
    if (Object.keys(out[key]).length === 0) delete out[key];
  }
  return out;
}

function parseJsonOrText(text) {
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch (_err) {
    return text;
  }
}

const comments = (text) => (text.match(/(?:^|\s)#.*$/gm) || []).map((c) => c.trim()).sort();

function meaning(tool, state) {
  const text = state?.text ?? "";
  if (tool === "codex" || tool === "everyCode" || tool === "opencode") return text;
  if (tool === "kimi" || tool === "kimiCode") return text.replace(/[\r\n]+$/, "");
  if (tool === "hermes") {
    // failsafe keeps scalars as written, so a reformatted number counts as a change
    const value = YAML.parse(text, { schema: "failsafe" }) || {};
    return { value: prune(value, ["plugins"]), comments: comments(text) };
  }
  return prune(parseJsonOrText(text), ["hooks", "plugins", "enabledPlugins"]);
}

function assertUserConfigIntact(original, current) {
  for (const tool of TOOLS) {
    assert.deepEqual(meaning(tool, current[tool]), meaning(tool, original[tool]), `${tool} config`);
    if (!original[tool]) continue;
    assert.equal(current[tool].symlink, original[tool].symlink, `${tool} symlink`);
    assert.equal(current[tool].mode, original[tool].mode, `${tool} file mode`);
  }
}

// Everything in `part` is somewhere in `whole`.
function assertContains(whole, part, where) {
  if (Array.isArray(part)) {
    for (const item of part) {
      assert.ok(whole?.some((w) => JSON.stringify(w) === JSON.stringify(item)), `${where}: lost item`);
    }
  } else if (part && typeof part === "object") {
    for (const key of Object.keys(part)) assertContains(whole?.[key], part[key], `${where}.${key}`);
  } else if (where !== "gemini.tools.enableHooks") {
    assert.deepEqual(whole, part, where);
  }
}

function assertInstalled(features, original, installed) {
  for (const tool of ["codex", "everyCode"]) {
    if (!original[tool]) {
      assert.equal(installed[tool], null, `${tool} config must not be created`);
      continue;
    }
    // Take our value back out: what is left must be the user's file, minus their own notify value.
    const extra = tool === "everyCode" ? ', "--source=every-code"' : "";
    const ours = `["/usr/bin/env", "node", ${JSON.stringify(notifyPath())}${extra}]`;
    const [head, tail, ...more] = installed[tool].text.split(ours);
    assert.ok(tail !== undefined && more.length === 0, `${tool}: exactly one tracker notify`);
    assert.ok(!/^\s*\[/m.test(renderedTables(head)), `${tool}: notify must be above every table`);
    const own = features.find((f) => f.tool === tool && /^"?notify"?\s*=/.test(f.text || ""));
    if (own) {
      const eol = installed[tool].text.includes("\r\n") ? "\r\n" : "\n";
      const before = original[tool].text;
      const statement = own.text.replace(/\n/g, eol);
      const at = before.lastIndexOf(statement);
      assert.equal(head, before.slice(0, at) + own.text.match(/^"?notify"?\s*=\s*/)[0], `${tool} head`);
      assert.ok(before.endsWith(tail), `${tool} tail`);
    } else {
      const without = (head.replace(/notify = $/, "") + tail).replace(/[\r\n]+/g, "\n");
      assert.equal(without.trim(), original[tool].text.replace(/[\r\n]+/g, "\n").trim(), `${tool} rest`);
    }
  }

  for (const tool of ["kimi", "kimiCode"]) {
    if (!original[tool]) {
      assert.equal(installed[tool], null, `${tool} config must not be created`);
      continue;
    }
    const { text } = installed[tool];
    assert.equal(text.split(MANAGED_START).length, 2, `${tool}: one managed block`);
    const block = text.slice(text.indexOf(MANAGED_START), text.indexOf(MANAGED_END));
    const inline = features.some((f) => f.tool === tool && f.part === "top" && /^hooks/.test(f.text));
    assert.equal(block.includes("[[hooks]]"), !inline, `${tool}: hooks defined both inline and as tables`);
  }

  for (const tool of JSON_TOOLS) {
    if (!original[tool]) continue;
    const was = parseJsonOrText(original[tool].text);
    if (typeof was === "string") assert.equal(installed[tool].text, was, `${tool}: unreadable file edited`);
    else assertContains(parseJsonOrText(installed[tool].text), was, tool);
  }
  if (has(features, "gemini", "present")) {
    const now = parseJsonOrText(installed.gemini.text);
    if (typeof now === "object") {
      const ours = now.hooks.SessionEnd.filter((e) => e.hooks?.[0].command.includes(notifyPath()));
      assert.equal(ours.length, 1, "gemini: one tracker hook");
      assert.equal(ours[0].matcher, DEFAULT_MATCHER);
      assert.equal(now.tools.enableHooks, true);
    }
  }
  if (has(features, "hermes", "present")) {
    const doc = YAML.parse(installed.hermes.text, { schema: "failsafe" });
    assert.ok(doc.plugins.enabled.includes("vibeusage"), "hermes: plugin enabled");
  }
  const plugin = fs.readFileSync(path.join(dirOf("opencode"), "plugin", "vibeusage-tracker.js"), "utf8");
  assert.ok(plugin.includes(JSON.stringify(notifyPath())), "opencode plugin is installed even without a config dir");
}

// Text before our notify with multi-line values removed, so only real table headers can match.
function renderedTables(head) {
  return head
    .replace(/("""|''')[\s\S]*?\1"*/g, "")
    .replace(/= \[\r?\n[\s\S]*?^\]/gm, "")
    .replace(/#.*$/gm, "");
}

// ---------------------------------------------------------------- properties

test("init installs once, keeps user content, and uninstall gives the user's config back", async () => {
  await forAll(120, 1000, genCase, async (features) => {
    buildHome(features);
    const original = snapshot();
    const untouched = listFiles();

    await init();
    const installed = snapshot();
    const files = listFiles();
    assertInstalled(features, original, installed);

    await init();
    assert.deepEqual(snapshot(), installed, "second init changed a config");
    assert.deepEqual(listFiles(), files, "second init left new files behind");

    await uninstall();
    const restored = snapshot();
    assertUserConfigIntact(original, restored);
    await uninstall();
    assert.deepEqual(snapshot(), restored, "second uninstall changed a config");

    const left = listFiles();
    for (const file of untouched) assert.ok(left.includes(file), `${file} disappeared`);
    assert.deepEqual(left.filter((file) => file.includes(".tmp.")), []);
    for (const file of left.filter((name) => !name.includes(".bak."))) {
      assert.ok(!fs.readFileSync(file, "utf8").includes(notifyPath()), `${file} still points at us`);
    }

    // The first install must leave nothing behind that changes a second round.
    await init();
    assert.deepEqual(meaning("codex", snapshot().codex), meaning("codex", installed.codex));
    await uninstall();
    assertUserConfigIntact(original, snapshot());
  });
});

test("a crash at any point of init or uninstall converges on the next run", async () => {
  await forAll(100, 5000, genCase, async (features, r) => {
    buildHome(features);
    const original = snapshot();
    const initSteps = await init();
    const installed = snapshot();
    const uninstallSteps = await uninstall();

    const assertHermesPluginGone = () =>
      assert.ok(!fs.existsSync(path.join(dirOf("hermes"), "plugins", "vibeusage")), "hermes plugin left");
    buildHome(features);
    await init(1 + r.int(initSteps));
    if (r.chance(0.5)) {
      await uninstall();
      assertHermesPluginGone();
      assertUserConfigIntact(original, snapshot());
    }
    await init();
    const recovered = snapshot();
    for (const tool of TOOLS) {
      assert.deepEqual(meaning(tool, recovered[tool]), meaning(tool, installed[tool]), `${tool} after a crashed init`);
    }

    await uninstall(1 + r.int(uninstallSteps));
    await uninstall();
    assertUserConfigIntact(original, snapshot());
    assertHermesPluginGone();
  });
});

test("dry run changes nothing and predicts which integrations init will touch", async () => {
  await forAll(80, 9000, genCase, async (features) => {
    buildHome(features);
    const original = snapshot();
    const files = listFiles(home, null);
    await run(cmdInit, ["--dry-run", "--no-auth"]);
    assert.deepEqual(snapshot(), original);
    assert.deepEqual(listFiles(home, null), files);

    const preview = (await integrations(probeIntegrations)).map(summarizeProbeForInitPreview);
    const results = await integrations(installIntegrations);
    for (const [i, result] of results.entries()) {
      // init creates a missing openclaw.json through the CLI, which a probe cannot foresee.
      if (result.name === "openclaw-session" && !original.openclaw) continue;
      assert.equal(preview[i].status === "skipped", result.status === "skipped", `${result.name} preview`);
    }
  });
});

test("a config that cannot be parsed is reported and left byte for byte", async () => {
  const broken = {
    codex: ['a = "open\n[t]\n', "notify = [\n", 'x = """\n'],
    everyCode: ["x = [1,\n"],
    kimi: ["hooks = [\n", "a = '''\n"],
    kimiCode: ['a = "open\n'],
    gemini: ['{ "a": 1, }', "[]", '{ "hooks": [] }', '{ "hooks": { "SessionEnd": {} } }', '{ "tools": 1 }'],
    claude: ["{ // c\n}"],
    antigravity: ["{", "[]"],
    openclaw: ["{ a: 1 }"],
    hermes: ["a: [\n", "a: 1\na: 2\n", "plugins: text\n", "plugins:\n  enabled: text\n"],
  };
  const generate = (seed) => {
    const r = rng(seed);
    return Object.keys(broken)
      .filter(() => r.chance(0.6))
      .flatMap((tool) => [{ tool, present: true }, { tool, file: true }, { tool, broken: r.pick(broken[tool]) }]);
  };
  await forAll(80, 13000, generate, async (features) => {
    buildHome(features);
    for (const f of features) if (f.broken && has(features, f.tool, "file")) fs.writeFileSync(fileOf(f.tool), f.broken);
    const original = snapshot();
    const names = { everyCode: "every-code", kimiCode: "kimi-code", openclaw: "openclaw-session" };
    const results = await integrations(installIntegrations);
    for (const f of features) {
      if (!f.broken || !original[f.tool] || f.tool === "hermes") continue;
      const result = results.find((item) => item.name === (names[f.tool] || f.tool));
      assert.equal(result.status, "skipped", `${f.tool} must say it was skipped`);
    }
    const assertUntouched = () => {
      const now = snapshot();
      for (const f of features) if (f.broken) assert.deepEqual(now[f.tool], original[f.tool], f.tool);
    };
    await init();
    assertUntouched();
    await uninstall();
    assertUntouched();
  });
});

test("uninstall returns the notify the user had last, not one from an earlier install", async () => {
  const generate = (seed) => {
    const r = rng(seed);
    return Array.from({ length: 1 + r.int(4) }, () => ({
      notify: r.chance(0.2) ? null : r.pick(NOTIFY),
      afterInit: r.chance(0.3),
      enableHooks: r.pick([true, false, undefined]),
    }));
  };
  await forAll(120, 17000, generate, async (rounds) => {
    buildHome(["codex", "gemini"].flatMap((tool) => [{ tool, present: true }, { tool, file: true }]));
    for (const { notify, afterInit, enableHooks } of rounds) {
      const text = `# top\n${notify === null ? "" : `${notify}\n`}[t]\nx = 1\n`;
      const settings = { tools: { enableHooks, other: 1 } };
      fs.writeFileSync(fileOf("gemini"), JSON.stringify(settings));
      if (!afterInit) fs.writeFileSync(fileOf("codex"), text);
      await init();
      if (afterInit) fs.writeFileSync(fileOf("codex"), text);
      await uninstall();
      assert.equal(fs.readFileSync(fileOf("codex"), "utf8"), text);
      const after = JSON.parse(fs.readFileSync(fileOf("gemini"), "utf8"));
      assert.deepEqual(after, JSON.parse(JSON.stringify(settings)));
    }
  });
});

test("a third-party wrapper around our notify survives init and uninstall", async () => {
  const slashes = (text) => text.replace(/\//g, "\\/");
  const generate = (seed) => {
    const r = rng(seed);
    return [
      { original: r.pick([null, '["/opt/a", "b c"]', "['x']"]) },
      ...r.some(["turn-ended", "--flag", 'quote " and \\ slash'], 3).map((arg) => ({ arg })),
      ...(r.chance(0.5) ? [{ escapeSlashes: true }] : []),
      ...(r.chance(0.5) ? [{ multiline: true }] : []),
    ];
  };
  await forAll(80, 21000, generate, async (features) => {
    const original = features.find((f) => f.original)?.original ?? null;
    const flag = (name) => features.some((f) => f[name]);
    buildHome([{ tool: "codex", present: true }, { tool: "codex", file: true }]);
    const file = fileOf("codex");
    const wrap = (inner) => {
      const args = ["/opt/wrapper", ...features.filter((f) => f.arg).map((f) => f.arg), "--previous-notify"];
      const items = [...args, inner].map((item) => JSON.stringify(item));
      return `notify = [${items.join(flag("multiline") ? ",\n  " : ", ")}]\n[t]\n`;
    };
    fs.writeFileSync(file, original ? `notify = ${original}\n[t]\n` : "[t]\n");
    await init();
    const ours = JSON.stringify(["/usr/bin/env", "node", notifyPath()]);
    const wrapped = wrap(flag("escapeSlashes") ? slashes(ours) : ours);
    fs.writeFileSync(file, wrapped);

    await init();
    assert.equal(fs.readFileSync(file, "utf8"), wrapped, "init must not drop the wrapper");
    await uninstall();
    const now = fs.readFileSync(file, "utf8");
    if (!original) return assert.equal(now, wrapped);
    const inner = JSON.stringify(original.startsWith("['") ? ["x"] : JSON.parse(original));
    assert.equal(now.replace(/\s+/g, ""), wrap(inner).replace(/\s+/g, ""), "wrapper gets the original back");
  });
});

test("init removes legacy Claude hooks from every event and the plugin covers Stop and SessionEnd", async () => {
  const generate = (seed) => {
    const r = rng(seed);
    return Array.from({ length: 1 + r.int(5) }, () => ({
      event: r.pick(["Stop", "SessionEnd"]),
      ours: r.chance(0.6),
      flat: r.chance(0.3),
      quote: r.pick(['"', "'"]),
    }));
  };
  await forAll(80, 25000, generate, async (entries) => {
    buildHome([{ tool: "claude", present: true }]);
    const settings = (list) => {
      const hooks = {};
      for (const { event, ours, flat, quote } of list) {
        const command = ours
          ? `/usr/bin/env node ${quote}${notifyPath()}${quote} --source=claude`
          : "echo 'mine'";
        const hook = { type: "command", command };
        (hooks[event] ??= []).push(flat ? hook : { matcher: "m", hooks: [hook] });
      }
      return prune({ hooks, theme: "dark" }, ["hooks"]);
    };
    fs.writeFileSync(fileOf("claude"), JSON.stringify(settings(entries)));
    const mine = settings(entries.filter((entry) => !entry.ours));
    await init();
    const { enabledPlugins, ...rest } = JSON.parse(fs.readFileSync(fileOf("claude"), "utf8"));
    assert.deepEqual(rest, mine);
    assert.deepEqual(enabledPlugins, { [PLUGIN_REF]: true });
    const hooksFile = path.join(
      home, ".vibeusage/tracker/claude-marketplace/plugins/vibeusage-claude-sync/hooks/hooks.json",
    );
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(hooksFile, "utf8")).hooks).sort(), ["SessionEnd", "Stop"]);
    await uninstall();
    assert.deepEqual(prune(JSON.parse(fs.readFileSync(fileOf("claude"), "utf8")), ["enabledPlugins"]), mine);
  });
});

test("init never deletes the runtime it is running from, however it is linked", async () => {
  const generate = (seed) => Array.from({ length: 1 + rng(seed).int(4) }, (_, i) => ({ link: i }));
  await forAll(10, 29000, generate, async (links) => {
    buildHome([]);
    const appDir = path.join(home, ".vibeusage", "tracker", "app");
    fs.mkdirSync(path.dirname(appDir), { recursive: true });
    let target = PACKAGE_ROOT;
    for (const { link } of links) {
      const next = path.join(home, `link-${link}`);
      fs.symlinkSync(target, next);
      target = next;
    }
    fs.symlinkSync(target, appDir);
    await init();
    assert.equal(fs.realpathSync(appDir), fs.realpathSync(PACKAGE_ROOT));
  });
});
