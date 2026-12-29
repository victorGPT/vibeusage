// 有界穷举 + 随机：Codex 累计计数 → 增量。只经由 parseRolloutIncremental 与队列文件观察。
// 结论与论证见 docs/invariants.md 的 D1。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { parseRolloutIncremental } = require("../src/lib/rollout");

const FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];
const TIMESTAMP = "2026-01-01T00:01:00.000Z";

// Codex 口径：cached ⊂ input，reasoning ⊂ output，total = input + output。
function usage(input, cached, output, reasoning) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  };
}

const ZERO = usage(0, 0, 0, 0);
const SMALL = usage(1, 0, 0, 0);
const LARGE = usage(2, 1, 1, 1);

function add(a, b) {
  return Object.fromEntries(FIELDS.map((key) => [key, a[key] + b[key]]));
}

// 一步：{ kind: "use" | "repeat" | "reset", delta?, last }。last 表示是否带 last_token_usage。
const STEPS = [true, false].flatMap((last) => [
  { kind: "use", delta: SMALL, last },
  { kind: "use", delta: LARGE, last },
  { kind: "repeat", last },
  { kind: "reset", delta: SMALL, last },
]);

// 把步骤翻译成日志行与真实消耗；不满足 D1 前提的序列返回 null。
function interpret(steps) {
  let cumulative = null;
  let previousDelta = null;
  let truth = ZERO;
  const lines = [];
  for (const step of steps) {
    if (step.kind === "use") {
      cumulative = add(cumulative || ZERO, step.delta);
      previousDelta = step.delta;
      truth = add(truth, step.delta);
    } else if (!cumulative) {
      return null;
    } else if (step.kind === "reset") {
      // 前提：重置后首个累计 total 严格小于重置前，否则无法与续写区分。
      if (step.delta.total_tokens >= cumulative.total_tokens) return null;
      cumulative = step.delta;
      previousDelta = step.delta;
      truth = add(truth, step.delta);
    }
    const info = { total_token_usage: cumulative };
    if (step.last) info.last_token_usage = previousDelta;
    lines.push(
      `${JSON.stringify({
        type: "event_msg",
        timestamp: TIMESTAMP,
        payload: { type: "token_count", info },
      })}\n`,
    );
  }
  return { steps, lines, truth };
}

function readFinalRows(queuePath) {
  const rows = new Map();
  if (!fs.existsSync(queuePath)) return rows;
  for (const line of fs.readFileSync(queuePath, "utf8").split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    rows.set(row.source, row);
  }
  return rows;
}

// 每个序列独占一个文件和一个 source，一次 sync 即可并排检查整批序列。
async function findViolation(cases, { syncEveryLine }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-model-codex-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const files = cases.map((_, i) => ({
      path: path.join(dir, `${i}.jsonl`),
      source: `case-${i}`,
    }));
    const longest = Math.max(...cases.map((entry) => entry.lines.length));
    const rounds = syncEveryLine ? longest : 1;
    for (let round = 0; round < rounds; round += 1) {
      const touched = [];
      cases.forEach((entry, i) => {
        const chunk = syncEveryLine ? entry.lines[round] : entry.lines.join("");
        if (!chunk) return;
        fs.appendFileSync(files[i].path, chunk);
        touched.push(files[i]);
      });
      await parseRolloutIncremental({ rolloutFiles: touched, cursors, queuePath });
    }
    const rows = readFinalRows(queuePath);
    for (let i = 0; i < cases.length; i += 1) {
      const row = rows.get(`case-${i}`) || ZERO;
      if (FIELDS.some((key) => row[key] !== cases[i].truth[key])) {
        return { steps: cases[i].steps, truth: cases[i].truth, row };
      }
    }
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function describe(violation) {
  return JSON.stringify(violation, null, 1);
}

// 按长度递增生成，因此第一个失败序列就是最短反例。
function enumerateCases(maxLength) {
  const out = [];
  let frontier = [[]];
  for (let length = 1; length <= maxLength; length += 1) {
    const next = [];
    for (const prefix of frontier) {
      for (const step of STEPS) {
        const entry = interpret([...prefix, step]);
        if (!entry) continue;
        next.push(entry.steps);
        out.push(entry);
      }
    }
    frontier = next;
  }
  return out;
}

for (const { mode, syncEveryLine, maxLength, size } of [
  { mode: "一次读完", syncEveryLine: false, maxLength: 4, size: 1792 },
  { mode: "逐行续读", syncEveryLine: true, maxLength: 3, size: 240 },
]) {
  test(`D1 穷举：长度 ≤ ${maxLength} 的累计序列，入队量等于真实消耗（${mode}）`, async () => {
    const cases = enumerateCases(maxLength);
    assert.equal(cases.length, size, "穷举空间大小变了，请同步更新 docs/invariants.md");
    const violation = await findViolation(cases, { syncEveryLine });
    assert.equal(violation, null, `D1 最短反例 ${describe(violation)}`);
  });
}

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

function randomSteps(seed) {
  const rand = rng(seed);
  const steps = [];
  const length = 5 + rand(30);
  while (steps.length < length) {
    const input = 1 + rand(1_000_000);
    const output = rand(100_000);
    const step = {
      kind: ["use", "use", "repeat", "reset"][rand(4)],
      delta: usage(input, rand(input + 1), output, rand(output + 1)),
      last: rand(2) === 0,
    };
    if (interpret([...steps, step])) steps.push(step);
  }
  return steps;
}

// 逐步删除，直到删任何一步都不再失败。
async function shrink(steps, options) {
  let current = steps;
  for (let i = 0; i < current.length; ) {
    const entry = interpret(current.filter((_, index) => index !== i));
    if (entry && entry.lines.length > 0 && (await findViolation([entry], options))) {
      current = entry.steps;
      i = 0;
    } else {
      i += 1;
    }
  }
  return findViolation([interpret(current)], options);
}

test("D1 随机：长序列与大数值（固定种子）", async () => {
  const options = { syncEveryLine: true };
  const seeds = Array.from({ length: 40 }, (_, i) => 0xd1000 + i);
  const cases = seeds.map((seed) => interpret(randomSteps(seed)));
  const violation = await findViolation(cases, options);
  if (!violation) return;
  const seed = seeds[cases.findIndex((entry) => entry.steps === violation.steps)];
  assert.fail(`D1 反例 seed=${seed} 最小输入=${describe(await shrink(violation.steps, options))}`);
});
