const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { test } = require("node:test");

const { runSourceAudit, getStrategy } = require("../src/lib/ops/audit-source");

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-audit-agy-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test("antigravity audit strategy sums disjoint channels, dedupes by conversationId:step_index, and aliases agy", async () => {
  assert.equal(getStrategy("agy"), getStrategy("antigravity"));

  await withTempDir(async (dir) => {
    const brainDir = path.join(dir, "brain");
    const logsDir = path.join(brainDir, "conv-uuid-1", ".system_generated", "logs");
    await fs.mkdir(logsDir, { recursive: true });

    const today = new Date().toISOString().slice(0, 10);
    const ts = `${today}T10:15:00Z`;
    const step1 = JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: ts,
      model: "gemini-4-neon-xhigh",
      input_tokens: 100,
      cache_read_tokens: 400,
      output_tokens: 50,
    });
    const checkpoint = JSON.stringify({
      step_index: 2,
      source: "SYSTEM",
      type: "CHECKPOINT",
      status: "DONE",
      created_at: ts,
      input_tokens: 20,
      cache_read_tokens: 500,
      output_tokens: 30,
    });
    const ignoredEcho = JSON.stringify({
      step_index: 3,
      source: "SYSTEM",
      type: "SUMMARY_ECHO",
      status: "DONE",
      created_at: ts,
      input_tokens: 999,
      cache_read_tokens: 999,
      output_tokens: 999,
    });
    await fs.writeFile(
      path.join(logsDir, "transcript.jsonl"),
      [step1, step1, checkpoint, ignoredEcho].join("\n") + "\n",
      "utf8",
    );

    const res = runSourceAudit({
      strategy: getStrategy("agy"),
      days: 3,
      sessionRootOverride: brainDir,
      dbJson: [{ day: today, tokens: 1100 }],
    });

    assert.equal(res.ok, true);
    assert.equal(res.source, "antigravity");
    assert.equal(res.duplicatesSkipped, 1);
    assert.equal(res.maxDriftPct, 0);
    assert.equal(res.exceedsThreshold, false);
  });
});
