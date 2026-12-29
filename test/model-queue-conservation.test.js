// 有界穷举 + 随机：半小时桶 → 上传队列的守恒。结论与论证见 docs/invariants.md 的 Q1-Q3。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  addTotals,
  bucketKey,
  enqueueTouchedBuckets,
  getHourlyBucket,
  normalizeHourlyState,
} = require("../src/lib/rollout");

const FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];
const HOURS = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:30:00.000Z", "2026-01-01T09:00:00.000Z"];

function usage(input, cached, output, reasoning, total = input + cached + output + reasoning) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  };
}

function withQueue(run) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-model-queue-"));
    try {
      await run(path.join(dir, "queue.jsonl"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function emptyWorld() {
  return { state: normalizeHourlyState(), touched: [], cloud: {}, truth: {} };
}

// JSON 往返等价于 cursors.json 落盘再读回，也让兄弟分支互不影响。
function fork(world) {
  return JSON.parse(JSON.stringify(world));
}

function accumulate(table, group, totals) {
  const row = (table[group] ||= usage(0, 0, 0, 0));
  for (const key of FIELDS) row[key] += totals[key];
}

async function sync(world, queuePath) {
  const written = await enqueueTouchedBuckets({
    queuePath,
    hourlyState: world.state,
    touchedBuckets: new Set(world.touched),
  });
  if (written === 0) return 0;
  const lines = fs.readFileSync(queuePath, "utf8").split("\n").filter(Boolean);
  fs.rmSync(queuePath);
  // 云端按 (source, model, hour_start) 后写覆盖。
  for (const line of lines) {
    const row = JSON.parse(line);
    world.cloud[JSON.stringify([row.source, row.model, row.hour_start])] = row;
  }
  return lines.length;
}

function conservationProblem(world) {
  const uploaded = {};
  for (const row of Object.values(world.cloud)) {
    accumulate(uploaded, `${row.source} ${row.hour_start}`, row);
  }
  for (const group of new Set([...Object.keys(world.truth), ...Object.keys(uploaded)])) {
    for (const key of FIELDS) {
      const actual = uploaded[group]?.[key] || 0;
      const expected = world.truth[group]?.[key] || 0;
      if (actual !== expected) return `${group} ${key}: 云端=${actual} 本地=${expected}`;
    }
  }
  return null;
}

// 事件：{ source, model, hour, delta, sync }。sync=false 表示与后续事件并入同一次同步。
// 返回 null 表示守恒成立，否则返回违反说明。
async function apply(world, event, queuePath) {
  const { source, model, hour, delta } = event;
  addTotals(getHourlyBucket(world.state, source, model, hour).totals, delta);
  world.touched.push(bucketKey(source, model, hour));
  accumulate(world.truth, `${source} ${hour}`, delta);
  if (!event.sync) return null;

  await sync(world, queuePath);
  const problem = conservationProblem(world);
  if (problem) return problem;

  // 重复同步：普通 source 不得再写行；every-code 会多写一条全零行（docs/invariants.md 的 X1），
  // 因此涉及它时只要求云端合计不变。
  const repeated = await sync(world, queuePath);
  const plain = world.touched.every((key) => key.startsWith("claude|"));
  if (plain && repeated !== 0) return `无新数据的重复同步又写了 ${repeated} 行`;
  world.touched = [];
  return conservationProblem(world);
}

// 逐层（宽度优先）穷举，首个失败即最短反例；前缀状态共享，不重复回放。
async function exhaust(symbols, maxLength, queuePath) {
  let frontier = [{ world: emptyWorld(), history: [] }];
  let visited = 0;
  for (let length = 1; length <= maxLength; length += 1) {
    const next = [];
    for (const { world, history } of frontier) {
      for (const event of symbols) {
        const child = fork(world);
        const problem = await apply(child, event, queuePath);
        const path_ = [...history, event];
        if (problem) assert.fail(`最短反例 ${problem}\n输入=${JSON.stringify(path_, null, 1)}`);
        visited += 1;
        if (length < maxLength) next.push({ world: child, history: path_ });
      }
    }
    frontier = next;
  }
  return visited;
}

function product(...axes) {
  return axes.reduce((rows, axis) => rows.flatMap((row) => axis.map((v) => [...row, v])), [[]]);
}

function sequenceCount(symbols, maxLength) {
  let count = 0;
  for (let length = 1; length <= maxLength; length += 1) count += symbols ** length;
  return count;
}

test(
  "Q1 穷举：普通 source 单桶组，长度 ≤ 3 的事件序列守恒且重复同步不写行",
  withQueue(async (queuePath) => {
    // 第三种增量的 total 为 0，用来覆盖上游缺 total 的行。
    const deltas = [usage(1, 0, 0, 0), usage(0, 2, 1, 1), usage(1, 0, 0, 0, 0)];
    const symbols = product(["unknown", "m1", "m2"], deltas).map(([model, delta]) => ({
      source: "claude",
      model,
      hour: HOURS[0],
      delta,
      sync: true,
    }));
    assert.equal(await exhaust(symbols, 3, queuePath), sequenceCount(9, 3));
  }),
);

test(
  "Q2 穷举：codex × every-code 模型对齐，长度 ≤ 3、2 个半小时、任意同步分批",
  withQueue(async (queuePath) => {
    const symbols = product(
      ["codex", "every-code"],
      ["unknown", "m1", "m2"],
      HOURS.slice(0, 2),
      [true, false],
    ).map(([source, model, hour, syncNow]) => ({
      source,
      model,
      hour,
      delta: usage(1, 0, 0, 0),
      sync: syncNow,
    }));
    assert.equal(await exhaust(symbols, 3, queuePath), sequenceCount(24, 3));
  }),
);

function rng(seed) {
  let state = seed >>> 0;
  return (max) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
}

function randomEvents(seed) {
  const rand = rng(seed);
  const pick = (list) => list[rand(list.length)];
  return Array.from({ length: 5 + rand(30) }, () => ({
    source: pick(["codex", "every-code", "claude"]),
    model: pick(["unknown", "m1", "m2", "m3"]),
    hour: pick(HOURS),
    delta: usage(rand(4), rand(4), rand(4), rand(4)),
    sync: rand(3) > 0,
  }));
}

async function replay(events, queuePath) {
  const world = emptyWorld();
  for (const event of events) {
    const problem = await apply(world, event, queuePath);
    if (problem) return problem;
  }
  return null;
}

test(
  "Q3 随机：三个 source、三个半小时、长序列守恒（固定种子）",
  withQueue(async (queuePath) => {
    for (let seed = 0x93000; seed < 0x93000 + 60; seed += 1) {
      let events = randomEvents(seed);
      if (!(await replay(events, queuePath))) continue;
      for (let i = 0; i < events.length; ) {
        const shorter = events.filter((_, index) => index !== i);
        if (await replay(shorter, queuePath)) {
          events = shorter;
          i = 0;
        } else {
          i += 1;
        }
      }
      const problem = await replay(events, queuePath);
      assert.fail(`Q3 反例 seed=${seed} ${problem}\n最小输入=${JSON.stringify(events, null, 1)}`);
    }
  }),
);
