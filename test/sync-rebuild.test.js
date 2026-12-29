// sync --rebuild 的端到端测试：真实 bin 入口、独立 HOME、上传端替身。
// 规则见 src/lib/cursor-scrub.js「Rebuild without losing history」与 docs/invariants.md。
const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const BIN = path.join(__dirname, "..", "bin", "tracker.js");
const PRELOAD = path.join(__dirname, "helpers", "sync-sandbox-preload.js");
const HOURS = ["09:00", "09:30", "14:00"].map((t) => `2026-01-05T${t}:00.000Z`);

class Sandbox {
  constructor() {
    this.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-rebuild-")));
    this.tracker = path.join(this.home, ".vibeusage", "tracker");
    this.cursorsPath = path.join(this.tracker, "cursors.json");
    this.cloudPath = path.join(this.home, "cloud.json");
    this.opencodeDb = path.join(this.home, "opencode", "opencode.db");
    this.write(path.join(this.tracker, "config.json"), {
      baseUrl: "https://example.invalid",
      deviceToken: "token",
    });
    this.write(this.cloudPath, { hourly: {}, project: {} });
    for (const name of ["alpha", "beta"]) {
      this.write(
        path.join(this.home, "repos", name, ".git", "config"),
        `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`,
      );
    }
  }

  write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  }

  read(file) {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  }

  codexFile(name) {
    return path.join(this.home, ".codex", "sessions", "2026", "01", "05", `rollout-${name}.jsonl`);
  }

  claudeFile(name) {
    return path.join(this.home, ".claude", "projects", "p", `${name}.jsonl`);
  }

  sync(args = [], { crash = "", env = {} } = {}) {
    // 崩溃的进程不会释放锁；真实环境里 60 秒后过期。
    fs.rmSync(path.join(this.tracker, "sync.lock"), { recursive: true, force: true });
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        ["--require", PRELOAD, BIN, "sync", ...args],
        {
          env: {
            PATH: process.env.PATH,
            HOME: this.home,
            OPENCODE_HOME: path.dirname(this.opencodeDb),
            TEST_CLOUD_FILE: this.cloudPath,
            TEST_CRASH: crash,
            ...env,
          },
        },
        (err, stdout, stderr) => {
          const code = err ? err.code : 0;
          if (code !== (crash ? 99 : 0)) reject(new Error(`exit ${code}: ${stdout}${stderr}`));
          else resolve(stdout);
        },
      );
    });
  }

  // 非零行，数值用五个字段拼成的字符串表示。
  rows(kind = "hourly") {
    const out = {};
    for (const [key, row] of Object.entries(this.read(this.cloudPath)[kind])) {
      if (row.total_tokens > 0) out[key] = totalsOf(row).join("/");
    }
    return out;
  }

  // 每个 source + 小时（项目维度为 项目 + source + 小时）的五字段合计。
  hours(kind = "hourly") {
    const out = {};
    for (const [key, row] of Object.entries(this.read(this.cloudPath)[kind])) {
      if (row.total_tokens === 0) continue;
      const group = kind === "project" ? key : `${row.source}|${row.hour_start}`;
      out[group] = (out[group] || [0, 0, 0, 0, 0]).map((n, i) => n + totalsOf(row)[i]);
    }
    return out;
  }

  state() {
    return { hourly: this.rows(), project: this.rows("project") };
  }

  copy() {
    const twin = new Sandbox();
    fs.rmSync(twin.home, { recursive: true });
    // 保留 inode 才能让游标继续有效，所以改用移动后的目录不可行：复制后修正 inode 与路径。
    fs.cpSync(this.home, twin.home, { recursive: true, preserveTimestamps: true });
    const cursors = twin.read(twin.cursorsPath);
    cursors.files = Object.fromEntries(
      Object.entries(cursors.files).map(([file, entry]) => {
        const moved = file.replace(this.home, twin.home);
        const st = fs.statSync(moved, { throwIfNoEntry: false });
        const lastCwd = entry.lastCwd?.replace(this.home, twin.home);
        return [moved, { ...entry, inode: st ? st.ino : entry.inode, ...(lastCwd && { lastCwd }) }];
      }),
    );
    twin.write(twin.cursorsPath, cursors);
    return twin;
  }

  remove() {
    fs.rmSync(this.home, { recursive: true, force: true });
  }
}

function totalsOf(row) {
  return [
    row.input_tokens,
    row.cached_input_tokens,
    row.output_tokens,
    row.reasoning_output_tokens,
    row.total_tokens,
  ];
}

async function withSandbox(run) {
  const box = new Sandbox();
  try {
    await run(box);
  } finally {
    box.remove();
  }
}

// 事件：{ hour, model, project, n }
function codexLines(box, events) {
  return events
    .flatMap(({ hour, model, project, n }) => [
      {
        type: "turn_context",
        payload: { model, cwd: project ? path.join(box.home, "repos", project) : box.home },
      },
      {
        type: "event_msg",
        timestamp: hour,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: n, output_tokens: 1, total_tokens: n + 1 },
          },
        },
      },
    ])
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
}

function truthOf(events, keyOf) {
  const out = {};
  for (const e of events) {
    const key = keyOf(e);
    if (!key) continue;
    out[key] = (out[key] || [0, 0, 0, 0, 0]).map((v, i) => v + [e.n, 0, 1, 0, e.n + 1][i]);
  }
  return out;
}
const hourTruth = (events) => truthOf(events, (e) => `codex|${e.hour}`);
const projectTruth = (events) =>
  truthOf(events, (e) => e.project && `acme/${e.project}|codex|${e.hour}`);

function claudeLine(id, n, hour = HOURS[0], model = "claude-x") {
  return `${JSON.stringify({
    timestamp: hour,
    message: { id, model, usage: { input_tokens: n, output_tokens: 0 } },
  })}\n`;
}

const REBUILD = ["--rebuild", "codex"];
const DISCARD = [...REBUILD, "--allow-data-loss"];
const EVENTS = [
  { hour: HOURS[0], model: "m1", project: "alpha", n: 10 },
  { hour: HOURS[1], model: "m2", project: "beta", n: 20 },
];

test("日志全删：默认保留并提示，--allow-data-loss 清零", () =>
  withSandbox(async (box) => {
    const file = box.codexFile("a");
    box.write(file, codexLines(box, EVENTS));
    await box.sync();
    const before = box.state();
    fs.rmSync(file);

    const out = await box.sync(REBUILD);
    assert.deepEqual(box.state(), before);
    assert.match(out, /usage of 2 hour buckets \(and 2 project hour buckets\)/);
    assert.match(out, /vibeusage sync --rebuild codex --allow-data-loss/);
    await box.sync(REBUILD);
    assert.deepEqual(box.state(), before, "重复 rebuild 不变");

    assert.doesNotMatch(await box.sync(DISCARD), /Kept/);
    assert.deepEqual(box.state(), { hourly: {}, project: {} });
    await box.sync(REBUILD);
    assert.deepEqual(box.state(), { hourly: {}, project: {} });
  }));

test("没有任何读取记录的旧桶也不会被清零", () =>
  withSandbox(async (box) => {
    box.write(box.codexFile("a"), codexLines(box, EVENTS));
    await box.sync();
    fs.rmSync(box.codexFile("a"));
    const cursors = box.read(box.cursorsPath);
    box.write(box.cursorsPath, { ...cursors, files: {} });
    const before = box.state();
    box.write(box.codexFile("b"), codexLines(box, [{ ...EVENTS[0], n: 3 }]));
    for (let i = 0; i < 2; i++) {
      await box.sync(REBUILD);
      assert.deepEqual(box.state(), before);
    }
  }));

test("CODEX_HOME 换了位置：旧目录的用量保留", () =>
  withSandbox(async (box) => {
    box.write(box.codexFile("a"), codexLines(box, EVENTS));
    await box.sync();
    const before = box.state();
    await box.sync(REBUILD, { env: { CODEX_HOME: path.join(box.home, "elsewhere") } });
    assert.deepEqual(box.state(), before);
  }));

test("日志被截短后先普通同步，再 rebuild 也不会丢", () =>
  withSandbox(async (box) => {
    const [first, second] = [claudeLine("a", 10), claudeLine("b", 20)];
    box.write(box.claudeFile("s"), first + second);
    await box.sync();
    box.write(box.claudeFile("s"), first);
    await box.sync();
    for (let i = 0; i < 2; i++) {
      await box.sync(["--rebuild", "claude"]);
      assert.ok(box.hours()[`claude|${HOURS[0]}`][4] >= 30);
    }
    await box.sync(["--rebuild", "claude", "--allow-data-loss"]);
    assert.equal(box.hours()[`claude|${HOURS[0]}`][4], 10);
  }));

test("只有旧日志缺失时，之后的小时仍能纠正多算", () =>
  withSandbox(async (box) => {
    const recent = new Date(Math.floor(Date.now() / 1.8e6) * 1.8e6).toISOString();
    box.write(box.claudeFile("old"), claudeLine("a", 10));
    box.write(box.claudeFile("new"), claudeLine("b", 20, recent));
    await box.sync();
    const cursors = box.read(box.cursorsPath);
    cursors.files[box.claudeFile("old")].updatedAt = "2026-01-06T00:00:00.000Z";
    cursors.hourly.buckets[`claude|claude-x|${recent}`].totals.total_tokens += 100;
    box.write(box.cursorsPath, cursors);
    fs.rmSync(box.claudeFile("old"));
    await box.sync(["--rebuild", "claude"]);
    assert.equal(box.hours()[`claude|${recent}`][4], 20);
    assert.equal(box.hours()[`claude|${HOURS[0]}`][4], 10);
  }));

test("日志齐全但仓库已删：项目用量保留", () =>
  withSandbox(async (box) => {
    box.write(box.codexFile("a"), codexLines(box, EVENTS));
    await box.sync();
    const before = box.state();
    fs.rmSync(path.join(box.home, "repos", "alpha"), { recursive: true });
    assert.match(await box.sync(REBUILD), /and 1 project hour buckets/);
    assert.deepEqual(box.state(), before);
    await box.sync(DISCARD);
    assert.deepEqual(Object.keys(box.rows("project")), [`acme/beta|codex|${HOURS[1]}`]);
  }));

test("unknown 改为具名模型时，旧的 unknown 行被清零", () =>
  withSandbox(async (box) => {
    box.write(box.codexFile("a"), codexLines(box, [EVENTS[0], { ...EVENTS[0], model: "unknown" }]));
    await box.sync();
    const expected = box.state();
    const row = { source: "codex", model: "unknown", hour_start: HOURS[0], total_tokens: 22 };
    row.input_tokens = 20;
    row.output_tokens = 2;
    row.cached_input_tokens = row.reasoning_output_tokens = 0;
    const key = `codex|unknown|${HOURS[0]}`;
    const cursors = box.read(box.cursorsPath);
    const { source: _s, model: _m, hour_start: _h, ...totals } = row;
    cursors.hourly.buckets = { [key]: { totals, queuedKey: "20|0|2|0|22" } };
    box.write(box.cursorsPath, cursors);
    box.write(box.cloudPath, { ...box.read(box.cloudPath), hourly: { [key]: row } });
    await box.sync(REBUILD);
    assert.deepEqual(box.state(), expected);
  }));

function sql(box, statement) {
  fs.mkdirSync(path.dirname(box.opencodeDb), { recursive: true });
  execFileSync("sqlite3", [box.opencodeDb, statement]);
}

function insertMessage(box, id, n) {
  const at = Date.parse(HOURS[0]);
  const data = JSON.stringify({
    role: "assistant",
    modelID: "oc",
    time: { created: at, completed: at },
    tokens: { input: n, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  sql(box, `INSERT INTO message VALUES ('${id}', 's', ${at}, '${data}');`);
}

test("OpenCode：读失败、删一部分、删库都保留；读恢复后自动完成", () =>
  withSandbox(async (box) => {
    const rebuild = ["--rebuild", "opencode"];
    const total = () => box.hours()[`opencode|${HOURS[0]}`]?.[4] || 0;
    sql(
      box,
      `CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
       CREATE TABLE session (id TEXT, project_id TEXT); CREATE TABLE project (id TEXT, worktree TEXT);`,
    );
    insertMessage(box, "a", 10);
    insertMessage(box, "b", 20);
    await box.sync();
    assert.equal(total(), 30);

    const good = fs.readFileSync(box.opencodeDb);
    fs.writeFileSync(box.opencodeDb, "broken");
    assert.match(await box.sync(rebuild), /of 1 hour buckets .*could not be read/);
    assert.equal(total(), 30);
    await box.sync([...rebuild, "--allow-data-loss"]);
    assert.equal(total(), 0, "明确放弃时，读不到的也清零");
    fs.writeFileSync(box.opencodeDb, good);
    await box.sync();
    assert.equal(total(), 30, "数据库恢复后重新计入");

    fs.writeFileSync(box.opencodeDb, "broken");
    await box.sync(rebuild);
    fs.writeFileSync(box.opencodeDb, good);
    await box.sync();
    assert.equal(total(), 30);
    assert.equal(box.read(box.cursorsPath).pendingRebuild, undefined);

    sql(box, "DELETE FROM message WHERE id = 'b';");
    await box.sync(rebuild);
    insertMessage(box, "c", 5);
    await box.sync();
    await box.sync(rebuild);
    assert.equal(total(), 35);
    fs.rmSync(box.opencodeDb);
    await box.sync(rebuild);
    await box.sync(rebuild);
    assert.equal(total(), 35);
  }));

test("Hermes 账本被删或截短：保留，之后的新记录照常累加", () =>
  withSandbox(async (box) => {
    const ledger = path.join(box.tracker, "hermes.usage.jsonl");
    const event = (n) =>
      `${JSON.stringify({ type: "usage", source: "hermes", model: "h", emitted_at: HOURS[0], input_tokens: n, total_tokens: n })}\n`;
    const total = () => box.hours()[`hermes|${HOURS[0]}`][4];
    box.write(ledger, event(10) + event(20));
    await box.sync();
    box.write(ledger, event(10));
    await box.sync(["--rebuild", "hermes"]);
    assert.equal(total(), 30);
    fs.appendFileSync(ledger, event(5));
    await box.sync();
    assert.equal(total(), 35);
    await box.sync(["--rebuild", "hermes"]);
    assert.equal(total(), 35);
    fs.rmSync(ledger);
    await box.sync();
    await box.sync(["--rebuild", "hermes"]);
    assert.equal(total(), 35);
  }));

test("--allow-data-loss 必须与 --rebuild 一起用", () =>
  withSandbox((box) => assert.rejects(box.sync(["--allow-data-loss"]), /only applies to --rebuild/)));

// ---------------------------------------------------------------------------
// 固定种子的性质测试

function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 模拟旧版本留下的状态：模型名带后缀；inflate 时每个桶还多算 7。本地与云端一致。
function corrupt(box, rng, inflate) {
  const cursors = box.read(box.cursorsPath);
  const cloud = box.read(box.cloudPath);
  const extra = inflate ? 7 : 0;
  for (const [kind, buckets] of [
    ["hourly", cursors.hourly.buckets],
    ["project", cursors.projectHourly.buckets],
  ]) {
    for (const [key, bucket] of Object.entries(buckets)) {
      const row = cloud[kind][key];
      if (!row) continue; // unknown 已并入同小时的具名模型
      for (const field of ["input_tokens", "total_tokens"]) {
        bucket.totals[field] += extra;
        row[field] += extra;
      }
      bucket.queuedKey = totalsOf(row).join("|");
      if (kind === "hourly" && rng() < 0.5) {
        const [source, model, hour] = key.split("|");
        const renamed = `${source}|${model}-high|${hour}`;
        buckets[renamed] = bucket;
        cloud.hourly[renamed] = { ...row, model: `${model}-high` };
        delete buckets[key];
        delete cloud.hourly[key];
      }
    }
  }
  box.write(box.cursorsPath, cursors);
  box.write(box.cloudPath, cloud);
}

async function scratchState(events) {
  const box = new Sandbox();
  try {
    if (events.length > 0) box.write(box.codexFile("all"), codexLines(box, events));
    await box.sync();
    return box.state();
  } finally {
    box.remove();
  }
}

const LOSSES = ["none", "some-files", "truncate", "all-files"];
const CRASHES = ["after:1", "before:2", "after:2", "before:3"];

async function checkSeed(seed) {
  const rng = mulberry32(seed);
  const pick = (list) => list[Math.floor(rng() * list.length)];
  const randomEvents = (count) =>
    Array.from({ length: count }, () => ({
      hour: pick(HOURS),
      model: pick(["m1", "m2", "unknown"]),
      project: pick(["alpha", "beta", null]),
      n: 1 + Math.floor(rng() * 50),
    }));
  const loss = LOSSES[seed % LOSSES.length];
  const inflate = loss === "none";
  const names = ["a", "b", "c"];
  const logs = Object.fromEntries(names.map((name) => [name, randomEvents(2 + Math.floor(rng() * 3))]));
  const box = new Sandbox();
  const boxes = [box];
  try {
    for (const name of names) box.write(box.codexFile(name), codexLines(box, logs[name]));
    await box.sync();
    corrupt(box, rng, inflate);

    // rebuild 之前就有尚未同步的新日志。
    const unsynced = randomEvents(1);
    fs.appendFileSync(box.codexFile("c"), codexLines(box, unsynced));
    let present = { ...logs, c: [...logs.c, ...unsynced] };
    const counted = Object.values(present).flat();
    if (loss === "some-files") {
      fs.rmSync(box.codexFile("a"));
      present = { b: present.b, c: present.c };
    } else if (loss === "truncate") {
      present = { ...present, a: logs.a.slice(0, 1) };
      box.write(box.codexFile("a"), codexLines(box, present.a));
    } else if (loss === "all-files") {
      // c 里未同步的部分从未计入，不能算作历史。
      for (const name of names) fs.rmSync(box.codexFile(name));
      present = {};
    }
    const expected = loss === "all-files" ? Object.values(logs).flat() : counted;

    const twin = box.copy();
    const discarded = box.copy();
    boxes.push(twin, discarded);

    const check = (target, events, step) => {
      const where = `seed=${seed} loss=${loss} ${step}`;
      assert.deepEqual(target.hours(), hourTruth(events), `${where}: 小时合计`);
      assert.deepEqual(target.hours("project"), projectTruth(events), `${where}: 项目合计`);
    };

    const out = await box.sync(REBUILD);
    check(box, expected, "rebuild");
    assert.equal(/Kept/.test(out), loss !== "none", `seed=${seed}: ${out}`);
    const settled = box.state();
    if (loss === "none") {
      assert.deepEqual(settled, await scratchState(expected), `seed=${seed}: 应等于从零解析`);
    }
    await box.sync(REBUILD);
    assert.deepEqual(box.state(), settled, `seed=${seed} loss=${loss}: 重复 rebuild`);

    const crash = CRASHES[Math.floor(seed / LOSSES.length) % CRASHES.length];
    await twin.sync(REBUILD, { crash });
    await twin.sync();
    assert.deepEqual(twin.state(), settled, `seed=${seed} loss=${loss}: 崩溃于 ${crash} 后再同步`);

    const later = randomEvents(2);
    fs.mkdirSync(path.dirname(box.codexFile("c")), { recursive: true });
    fs.appendFileSync(box.codexFile("c"), codexLines(box, later));
    await box.sync();
    check(box, [...expected, ...later], "追加后普通同步");
    await box.sync(REBUILD);
    check(box, [...expected, ...later], "追加后再 rebuild");

    await discarded.sync(DISCARD);
    assert.deepEqual(
      discarded.state(),
      await scratchState(Object.values(present).flat()),
      `seed=${seed} loss=${loss}: --allow-data-loss 应等于按现存日志从零解析`,
    );
  } finally {
    for (const each of boxes) each.remove();
  }
}

test("性质：rebuild 不丢、不重复、可重复、可从崩溃恢复（32 个固定种子）", async () => {
  const seeds = Array.from({ length: 32 }, (_, i) => i);
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (seeds.length > 0) await checkSeed(seeds.shift());
    }),
  );
});
