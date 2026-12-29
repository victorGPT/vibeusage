// 有界穷举 + 随机：服务端计费口径与成本。结论与论证见 docs/invariants.md 的 B1-B5。
const assert = require("node:assert/strict");
const { before, test } = require("node:test");

const TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];
const MICROS = 1_000_000n;

let metrics;
let pricing;
before(async () => {
  // core 模块靠 globalThis 互相取用，必须按依赖顺序加载。
  for (const name of ["runtime-primitives", "usage-model", "env", "date"]) {
    await import(`../insforge-src/shared/${name}-core.mjs`);
  }
  await import("../insforge-src/shared/usage-pricing-core.mjs");
  metrics = globalThis.__vibeusageUsageMetricsCore;
  pricing = globalThis.__vibeusagePricingCore;
});

function row(input, cached, output, reasoning, total) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  };
}

// 两种上游口径。disjoint：四通道互斥；overlap：cached ⊂ input、reasoning ⊂ output。
const CONVENTIONS = {
  disjoint: {
    accepts: () => true,
    make: (i, c, o, r) => row(i, c, o, r, i + c + o + r),
    terms: ([i, c, o, r], p) => [i * p.input, c * p.cached_input, o * p.output, r * p.reasoning_output],
  },
  overlap: {
    accepts: (i, c, o, r) => c <= i && r <= o,
    make: (i, c, o, r) => row(i, c, o, r, i + o),
    terms: ([i, c, o], p) => [(i - c) * p.input, c * p.cached_input, o * p.output],
  },
};

function specCost(convention, tuple, rates) {
  return convention
    .terms(tuple, rates)
    .reduce((sum, product) => sum + product / MICROS, 0n);
}

function profileOf(rates) {
  return {
    rates_micro_per_million: Object.fromEntries(
      Object.entries(rates).map(([key, value]) => [key, Number(value)]),
    ),
  };
}

const RATE_CARDS = [
  // 整除：每个 token 恰好整数 micro，口径混淆会直接改变金额。
  { input: 7_000_000n, cached_input: 1_000_000n, output: 11_000_000n, reasoning_output: 13_000_000n },
  // 不整除：暴露向下取整的误差。
  { input: 333_333n, cached_input: 123_457n, output: 777_777n, reasoning_output: 999_999n },
];

function* tuples(max) {
  for (let i = 0n; i <= max; i += 1n)
    for (let c = 0n; c <= max; c += 1n)
      for (let o = 0n; o <= max; o += 1n) for (let r = 0n; r <= max; r += 1n) yield [i, c, o, r];
}

function show(value) {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));
}

test("B1 穷举：符合口径的行（各通道 0..6）按自身口径计价", () => {
  for (const [name, convention] of Object.entries(CONVENTIONS)) {
    for (const rates of RATE_CARDS) {
      const profile = profileOf(rates);
      for (const tuple of tuples(6n)) {
        if (!convention.accepts(...tuple)) continue;
        const actual = pricing.computeUsageCost(convention.make(...tuple), profile).cost_micros;
        const expected = specCost(convention, tuple, rates);
        if (actual !== expected) {
          assert.fail(`B1 反例 ${name} i,c,o,r=${show(tuple)} 实际=${actual} 期望=${expected}`);
        }
      }
    }
  }
});

// 返回违反说明或 null。合并计价比逐行计价多出的只能是取整误差：每个计价项 0 或 1 micro。
function mergeProblem(convention, a, b, rates) {
  const profile = profileOf(rates);
  const cost = (tuple) => pricing.computeUsageCost(convention.make(...tuple), profile).cost_micros;
  const merged = a.map((value, index) => value + b[index]);
  const gap = cost(merged) - cost(a) - cost(b);
  const limit = BigInt(convention.terms(merged, rates).length);
  return gap >= 0n && gap <= limit ? null : `合并误差=${gap} micro，允许 0..${limit}`;
}

test("B2 穷举：同口径两行（各通道 0..2）合并计价只差取整误差", () => {
  for (const [name, convention] of Object.entries(CONVENTIONS)) {
    const rows = [...tuples(2n)].filter((tuple) => convention.accepts(...tuple));
    for (const a of rows) {
      for (const b of rows) {
        const problem = mergeProblem(convention, a, b, RATE_CARDS[1]);
        if (problem) assert.fail(`B2 反例 ${name} a=${show(a)} b=${show(b)} ${problem}`);
      }
    }
  }
});

const SOURCES = [
  "codex",
  "every-code",
  "claude",
  "opencode",
  "gemini",
  "kimi",
  "pi",
  "antigravity",
  "hermes",
  "unknown",
];

test("B3 穷举：同 source 两行（五字段各 0..1）的 billable 可加", () => {
  const rows = [...tuples(1n)].flatMap((tuple) => [row(...tuple, 0n), row(...tuple, 1n)]);
  for (const source of SOURCES) {
    const billable = (totals) => metrics.computeBillableTotalTokens({ source, totals });
    for (const a of rows) {
      for (const b of rows) {
        const merged = Object.fromEntries(TOKEN_FIELDS.map((key) => [key, a[key] + b[key]]));
        if (billable(merged) !== billable(a) + billable(b)) {
          assert.fail(`B3 反例 source=${source} a=${show(a)} b=${show(b)}`);
        }
      }
    }
  }
});

test("B4 穷举：每行 billable 恰好累计一次，无论已存储、为 null 或缺失", () => {
  const variants = [
    { stored: undefined },
    { stored: null },
    { stored: 0 },
    { stored: "5" },
    { stored: 7n },
  ];
  for (const source of SOURCES) {
    for (const tuple of tuples(1n)) {
      for (const first of variants) {
        for (const second of variants) {
          const totals = metrics.createTotals();
          let expected = 0n;
          for (const { stored } of [first, second]) {
            const input = row(...tuple, 3n);
            if (stored !== undefined) input.billable_total_tokens = stored;
            const resolved = metrics.resolveBillableTotals({ row: input, source });
            metrics.applyTotalsAndBillable({ totals, row: input, ...resolved });
            expected +=
              stored == null
                ? metrics.computeBillableTotalTokens({ source, totals: input })
                : BigInt(stored);
          }
          if (totals.billable_total_tokens !== expected) {
            assert.fail(
              `B4 反例 source=${source} tuple=${show(tuple)} stored=${show([first, second])} ` +
                `实际=${totals.billable_total_tokens} 期望=${expected}`,
            );
          }
        }
      }
    }
  }
});

test("B5 穷举：0..200000 micro 与整美元边界的格式化可无损还原", () => {
  const check = (micros) => {
    const text = pricing.formatUsdFromMicros(micros);
    const match = /^(\d+)\.(\d{6})$/.exec(text);
    if (!match || BigInt(match[1]) * MICROS + BigInt(match[2]) !== micros) {
      assert.fail(`B5 反例 micros=${micros} 输出=${text}`);
    }
  };
  for (let micros = 0n; micros <= 200_000n; micros += 1n) check(micros);
  for (const dollars of [1n, 2n, 10n, 999_999n, 10n ** 20n]) {
    for (const offset of [-1n, 0n, 1n]) check(dollars * MICROS + offset);
  }
});

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

function randomTuple(next, conventionName) {
  // 位宽随机，覆盖到超过 Number.MAX_SAFE_INTEGER 的计数。
  const big = () => ((BigInt(next()) << 32n) | BigInt(next())) >> BigInt(next() % 64);
  const [i, c, o, r] = [big(), big(), big(), big()];
  return conventionName === "overlap" ? [i, c % (i + 1n), o, r % (o + 1n)] : [i, c, o, r];
}

// 贪心缩小：逐分量尝试减半或减一，直到都不再失败。
function shrinkPair(convention, a, b, rates) {
  let current = [...a, ...b];
  const fails = (values) => {
    const [x, y] = [values.slice(0, 4), values.slice(4)];
    return (
      convention.accepts(...x) && convention.accepts(...y) && mergeProblem(convention, x, y, rates)
    );
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (let index = 0; index < current.length; index += 1) {
      const value = current[index];
      if (value === 0n) continue;
      for (const smaller of [0n, value / 2n, value - 1n]) {
        const candidate = current.with(index, smaller);
        if (!fails(candidate)) continue;
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return [current.slice(0, 4), current.slice(4)];
}

test("B1/B2 随机：大数值下计价与合并误差界不变（固定种子）", () => {
  for (const [name, convention] of Object.entries(CONVENTIONS)) {
    for (let seed = 0xb1000; seed < 0xb1000 + 2000; seed += 1) {
      const next = rng(seed);
      const a = randomTuple(next, name);
      const b = randomTuple(next, name);
      const rates = RATE_CARDS[seed % RATE_CARDS.length];
      const actual = pricing.computeUsageCost(convention.make(...a), profileOf(rates)).cost_micros;
      assert.equal(actual, specCost(convention, a, rates), `B1 seed=${seed} ${name} ${show(a)}`);
      if (mergeProblem(convention, a, b, rates)) {
        const minimal = shrinkPair(convention, a, b, rates);
        const problem = mergeProblem(convention, ...minimal, rates);
        assert.fail(`B2 反例 seed=${seed} ${name} 最小输入=${show(minimal)} ${problem}`);
      }
    }
  }
});
