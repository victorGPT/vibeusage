// 有界穷举：UTC 半小时分桶。结论与论证见 docs/invariants.md 的 T1、T2。
const assert = require("node:assert/strict");
const { test } = require("node:test");

const { toUtcHalfHourStart } = require("../src/lib/rollout");

const HALF_HOUR_MS = 30 * 60 * 1000;

// 规格：向下取整到 30 分钟。UTC 纪元对齐到整日，因此就是对毫秒数做 floor。
function specStart(ms) {
  return Math.floor(ms / HALF_HOUR_MS) * HALF_HOUR_MS;
}

function checkInstant(ms) {
  const actual = toUtcHalfHourStart(new Date(ms).toISOString());
  const expected = new Date(specStart(ms)).toISOString();
  if (actual !== expected) {
    assert.fail(`T1 反例 ts=${new Date(ms).toISOString()} 实际=${actual} 期望=${expected}`);
  }
}

test("T1 穷举：2024-2027 每个半小时桶的首末毫秒都落在本桶", () => {
  const end = Date.UTC(2028, 0, 1);
  let checked = 0;
  for (let start = Date.UTC(2024, 0, 1); start < end; start += HALF_HOUR_MS) {
    checkInstant(start);
    checkInstant(start + HALF_HOUR_MS - 1);
    checked += 1;
  }
  assert.equal(checked, 1461 * 48);
});

test("T1 穷举：闰日 2024-02-29 每一秒的首末毫秒", () => {
  const day = Date.UTC(2024, 1, 29);
  for (let second = 0; second < 86400; second += 1) {
    checkInstant(day + second * 1000);
    checkInstant(day + second * 1000 + 999);
  }
});

test("T1 边界：Date 可表示范围两端、纪元与公元 100 年", () => {
  const limit = 8.64e15;
  const year100 = Date.parse("0100-01-01T00:00:00.000Z");
  for (const ms of [-limit, -limit + 1, -1, 0, 1, limit - 1, limit, year100, year100 + 1]) {
    checkInstant(ms);
  }
  for (const invalid of ["", "not-a-date", undefined, NaN, "2026-13-01T00:00:00Z"]) {
    assert.equal(toUtcHalfHourStart(invalid), null);
  }
});

test("T2 穷举：CLI 产出的 2024-2027 每个桶起点都被 ingest 原样接受", async () => {
  // core 模块靠 globalThis 互相取用，必须按依赖顺序加载。
  for (const name of ["runtime-primitives", "usage-model", "env", "date"]) {
    await import(`../insforge-src/shared/${name}-core.mjs`);
  }
  const { parseUtcHalfHourStart } = await import("../insforge-src/shared/core/ingest.mjs");
  const end = Date.UTC(2028, 0, 1);
  for (let start = Date.UTC(2024, 0, 1); start < end; start += HALF_HOUR_MS) {
    const bucket = toUtcHalfHourStart(new Date(start + 1).toISOString());
    const accepted = parseUtcHalfHourStart(bucket);
    if (accepted !== bucket) assert.fail(`T2 反例 bucket=${bucket} ingest=${accepted}`);
  }
});
