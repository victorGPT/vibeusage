// 有界穷举：各 source 的 token 归一化。结论与论证见 docs/invariants.md 的 N1-N3。
const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  normalizeUsage,
  normalizeClaudeUsage,
  normalizeGeminiTokens,
  normalizeKimiUsage,
  normalizePiUsage,
  normalizeAntigravityUsage,
  normalizeOpencodeTokens,
} = require("../src/lib/rollout");

const CHANNELS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
];
const FIELDS = [...CHANNELS, "total_tokens"];

const MISSING = Symbol("missing");
// [上游原始值, 规格要求计入的 token 数]
const RAW_VALUES = [
  [MISSING, 0],
  [null, 0],
  [0, 0],
  [1, 1],
  [2, 2],
  [-1, 0],
  [1.5, 1],
  ["3", 3],
  ["x", 0],
];

// disjoint：互不重叠、必须全部计入 total 的上游字段；subset：已含在 output 内、不得再加的字段。
const COMPOSED = [
  {
    name: "normalizeKimiUsage (snake_case)",
    fn: normalizeKimiUsage,
    disjoint: ["input_other", "input_cache_creation", "input_cache_read", "output"],
  },
  {
    name: "normalizeKimiUsage (camelCase)",
    fn: normalizeKimiUsage,
    disjoint: ["inputOther", "inputCacheCreation", "inputCacheRead", "output"],
  },
  {
    name: "normalizeAntigravityUsage",
    fn: normalizeAntigravityUsage,
    disjoint: ["input_tokens", "cache_creation_tokens", "cache_read_tokens", "output_tokens"],
  },
  {
    name: "normalizePiUsage",
    fn: normalizePiUsage,
    disjoint: ["input", "cacheRead", "cacheWrite", "output"],
    subset: ["reasoning"],
  },
  {
    name: "normalizeOpencodeTokens",
    fn: normalizeOpencodeTokens,
    disjoint: ["input", "output", "reasoning", "cache.read", "cache.write"],
  },
  {
    name: "normalizeClaudeUsage (无上游 total)",
    fn: normalizeClaudeUsage,
    disjoint: [
      "input_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "output_tokens",
    ],
    subset: ["output_tokens_details.thinking_tokens"],
  },
];

function setPath(target, path, value) {
  if (value === MISSING) return;
  const [head, tail] = path.split(".");
  if (!tail) target[head] = value;
  else (target[head] ||= {})[tail] = value;
}

function channelSum(usage) {
  return CHANNELS.reduce((sum, key) => sum + usage[key], 0);
}

function assertCounts(usage, context) {
  for (const key of FIELDS) {
    if (!Number.isInteger(usage[key]) || usage[key] < 0) {
      assert.fail(`${context()} ${key}=${usage[key]} 不是非负整数`);
    }
  }
}

for (const { name, fn, disjoint, subset = [] } of COMPOSED) {
  test(`N1 穷举：${name} 的 total = 四通道之和 = 上游互斥字段之和`, () => {
    const paths = [...disjoint, ...subset];
    const cases = RAW_VALUES.length ** paths.length;
    for (let code = 0; code < cases; code += 1) {
      const raw = {};
      let rest = code;
      let expected = 0;
      for (let i = 0; i < paths.length; i += 1) {
        const [value, count] = RAW_VALUES[rest % RAW_VALUES.length];
        rest = Math.floor(rest / RAW_VALUES.length);
        setPath(raw, paths[i], value);
        if (i < disjoint.length) expected += count;
      }
      const usage = fn(raw);
      const context = () => `N1 反例 ${name} 输入=${JSON.stringify(raw)}`;
      assertCounts(usage, context);
      if (usage.total_tokens !== expected || channelSum(usage) !== expected) {
        assert.fail(
          `${context()} total=${usage.total_tokens} 通道和=${channelSum(usage)} 期望=${expected}`,
        );
      }
    }
  });
}

test("N2 穷举：Gemini 上游 total 自洽时，拆出 cached 后通道和仍等于 total", () => {
  const max = 6;
  for (let input = 0; input <= max; input += 1) {
    for (let cached = 0; cached <= input; cached += 1) {
      for (let output = 0; output <= max; output += 1) {
        for (let tool = 0; tool <= max; tool += 1) {
          for (let thoughts = 0; thoughts <= max; thoughts += 1) {
            const total = input + output + tool + thoughts;
            const raw = { input, cached, output, tool, thoughts, total };
            const usage = normalizeGeminiTokens(raw);
            const context = () => `N2 反例 输入=${JSON.stringify(raw)}`;
            assertCounts(usage, context);
            if (usage.total_tokens !== total || channelSum(usage) !== total) {
              assert.fail(`${context()} 输出=${JSON.stringify(usage)}`);
            }
          }
        }
      }
    }
  }
});

test("N3 穷举：Codex 归一化逐字段独立、幂等且只产出非负整数", () => {
  const cases = RAW_VALUES.length ** FIELDS.length;
  for (let code = 0; code < cases; code += 1) {
    const raw = {};
    let rest = code;
    const expected = {};
    for (const key of FIELDS) {
      const [value, count] = RAW_VALUES[rest % RAW_VALUES.length];
      rest = Math.floor(rest / RAW_VALUES.length);
      setPath(raw, key, value);
      expected[key] = count;
    }
    const usage = normalizeUsage(raw);
    const again = normalizeUsage(usage);
    const context = () => `N3 反例 输入=${JSON.stringify(raw)}`;
    assertCounts(usage, context);
    for (const key of FIELDS) {
      if (usage[key] !== expected[key] || again[key] !== expected[key]) {
        assert.fail(`${context()} 字段=${key} 输出=${JSON.stringify(usage)}`);
      }
    }
  }
});
