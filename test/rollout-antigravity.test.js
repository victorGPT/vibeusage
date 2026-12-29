const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");

const {
  listAntigravityTranscriptFiles,
  parseAntigravityIncremental,
  normalizeAntigravityModel,
  enqueueRetractedBuckets,
} = require("../src/lib/rollout");

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-agy-rollout-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const T0 = "2026-12-11T09:10:00Z";
const T1 = "2026-12-11T09:20:00Z";

function userStep(stepIndex, createdAt = T0) {
  return JSON.stringify({
    step_index: stepIndex,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: createdAt,
    content: "hello",
  });
}

function modelStep({
  stepIndex,
  createdAt = T0,
  model = "gemini-4-carbon-medium",
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  status = "DONE",
}) {
  return JSON.stringify({
    step_index: stepIndex,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status,
    created_at: createdAt,
    model,
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    output_tokens: outputTokens,
  });
}

function checkpointStep({
  stepIndex,
  createdAt = T1,
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
}) {
  return JSON.stringify({
    step_index: stepIndex,
    source: "SYSTEM",
    type: "CHECKPOINT",
    status: "DONE",
    created_at: createdAt,
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    output_tokens: outputTokens,
  });
}

async function writeTranscript(brainDir, convId, lines) {
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript.jsonl");
  await fs.writeFile(filePath, lines.map((l) => `${l}\n`).join(""), "utf8");
  return filePath;
}

async function readJsonLines(filePath) {
  const text = await fs.readFile(filePath, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function lastRow(rows) {
  return rows[rows.length - 1];
}

test("listAntigravityTranscriptFiles discovers transcripts across CLI, App, and IDE brain dirs", async () => {
  await withTempDir(async (dir) => {
    const cliBrain = path.join(dir, "antigravity-cli", "brain");
    const appBrain = path.join(dir, "antigravity", "brain");
    const missingBrain = path.join(dir, "antigravity-ide", "brain");

    const f1 = await writeTranscript(cliBrain, "conv-a", []);
    const f2 = await writeTranscript(appBrain, "conv-b", []);
    // transcript_full.jsonl alongside transcript.jsonl must not be picked up separately
    await fs.writeFile(path.join(path.dirname(f1), "transcript_full.jsonl"), "{}\n", "utf8");

    const found = await listAntigravityTranscriptFiles([cliBrain, appBrain, missingBrain, cliBrain]);
    assert.deepEqual(found, [f1, f2].sort());
  });
});

test("antigravity single-message channels and total are hand-checkable; non-token steps ignored", async () => {
  await withTempDir(async (dir) => {
    const brainDir = path.join(dir, "antigravity-cli", "brain");
    await writeTranscript(brainDir, "conv-1", [
      userStep(0),
      modelStep({
        stepIndex: 1,
        inputTokens: 100,
        cacheReadTokens: 50,
        outputTokens: 20,
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: T0,
        content: "tool result",
      }),
    ]);

    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1, files: {} };
    const res = await parseAntigravityIncremental({
      sessionFiles: await listAntigravityTranscriptFiles(brainDir),
      cursors,
      queuePath,
      source: "antigravity",
    });

    assert.equal(res.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    const row = lastRow(queued);
    assert.equal(row.source, "antigravity");
    assert.equal(row.model, "gemini-4-carbon");
    assert.equal(row.hour_start, "2026-12-11T09:00:00.000Z");
    assert.equal(row.input_tokens, 100);
    assert.equal(row.cached_input_tokens, 50);
    assert.equal(row.output_tokens, 20);
    assert.equal(row.reasoning_output_tokens, 0);
    assert.equal(row.total_tokens, 170);
  });
});

test("antigravity large cache_read_tokens with small input/output keeps cache in total_tokens", async () => {
  await withTempDir(async (dir) => {
    const brainDir = path.join(dir, "antigravity-cli", "brain");
    await writeTranscript(brainDir, "conv-cache", [
      modelStep({
        stepIndex: 1,
        model: "gemini-4-neon-xhigh",
        inputTokens: 3,
        cacheReadTokens: 90000,
        outputTokens: 7,
      }),
    ]);

    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1, files: {} };
    await parseAntigravityIncremental({
      sessionFiles: await listAntigravityTranscriptFiles(brainDir),
      cursors,
      queuePath,
      source: "antigravity",
    });

    const row = lastRow(await readJsonLines(queuePath));
    assert.equal(row.input_tokens, 3);
    assert.equal(row.cached_input_tokens, 90000);
    assert.equal(row.output_tokens, 7);
    assert.equal(row.total_tokens, 90010);
  });
});

test("antigravity dedupe key prevents double counting on duplicate step_index and atomic file rewrite", async () => {
  await withTempDir(async (dir) => {
    const brainDir = path.join(dir, "antigravity-cli", "brain");
    const step1 = modelStep({
      stepIndex: 1,
      inputTokens: 40,
      cacheReadTokens: 10,
      outputTokens: 5,
    });
    const transcriptPath = await writeTranscript(brainDir, "conv-dedupe", [
      step1,
      step1, // duplicate step_index in same sync
    ]);

    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1, files: {} };
    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      source: "antigravity",
    });
    assert.equal(first.eventsAggregated, 1);
    let row = lastRow(await readJsonLines(queuePath));
    assert.equal(row.total_tokens, 55);

    // Simulate atomic rewrite (new inode, offset resets to 0) with old step1 + new step2
    const step2 = modelStep({
      stepIndex: 3,
      inputTokens: 20,
      cacheReadTokens: 50,
      outputTokens: 10,
    });
    const tmpRewrite = `${transcriptPath}.tmp`;
    await fs.writeFile(tmpRewrite, `${step1}\n${step2}\n`, "utf8");
    await fs.rename(tmpRewrite, transcriptPath);

    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      source: "antigravity",
    });
    assert.equal(second.eventsAggregated, 1, "only new step 3 should be counted after inode change");
    row = lastRow(await readJsonLines(queuePath));
    assert.equal(row.input_tokens, 60);
    assert.equal(row.cached_input_tokens, 60);
    assert.equal(row.output_tokens, 15);
    assert.equal(row.total_tokens, 135);
  });
});

test("antigravity cursor resume: incremental append, partial trailing line, and model-less CHECKPOINT inheriting lastModel", async () => {
  await withTempDir(async (dir) => {
    const brainDir = path.join(dir, "antigravity-cli", "brain");
    const transcriptPath = await writeTranscript(brainDir, "conv-resume", [
      modelStep({
        stepIndex: 1,
        model: "gemini-4-neon-medium",
        inputTokens: 30,
        cacheReadTokens: 0,
        outputTokens: 10,
      }),
    ]);

    // Append half a line; parser must leave it for next sync
    const partialCheckpoint = checkpointStep({
      stepIndex: 2,
      inputTokens: 5,
      cacheReadTokens: 40,
      outputTokens: 15,
    });
    await fs.appendFile(transcriptPath, partialCheckpoint.slice(0, 40), "utf8");

    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1, files: {} };
    const sync1 = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      source: "antigravity",
    });
    assert.equal(sync1.eventsAggregated, 1);
    let row = lastRow(await readJsonLines(queuePath));
    assert.equal(row.total_tokens, 40);

    // Finish flushing the line so the checkpoint is counted on sync 2
    await fs.appendFile(transcriptPath, `${partialCheckpoint.slice(40)}\n`, "utf8");
    const sync2 = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      source: "antigravity",
    });
    assert.equal(sync2.eventsAggregated, 1);
    row = lastRow(await readJsonLines(queuePath));
    assert.equal(row.model, "gemini-4-neon", "CHECKPOINT inherits stripped session lastModel across syncs");
    assert.equal(row.input_tokens, 35);
    assert.equal(row.cached_input_tokens, 40);
    assert.equal(row.output_tokens, 25);
    assert.equal(row.total_tokens, 100);
  });
});

test("antigravity project attribution resolves URL-encoded workspace_uris from conversation_summaries.db", async (t) => {
  const checkSqlite = spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
  if (checkSqlite.status !== 0) {
    t.skip("sqlite3 not available on PATH");
    return;
  }

  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, "商务中心", "vibeusage-demo");
    await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/victorGPT/vibeusage.git\n',
      "utf8",
    );

    const appDir = path.join(dir, "antigravity-cli");
    const brainDir = path.join(appDir, "brain");
    const convId = "52abc8e3-5640-4daf-9b6c-e266e260f258";
    const transcriptPath = await writeTranscript(brainDir, convId, [
      modelStep({
        stepIndex: 1,
        inputTokens: 12,
        cacheReadTokens: 8,
        outputTokens: 5,
      }),
    ]);

    const dbPath = path.join(appDir, "conversation_summaries.db");
    const workspaceUrisJson = JSON.stringify([pathToFileURL(repoDir).href]);
    const initSql =
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL);" +
      `INSERT INTO conversation_summaries VALUES ('${convId}', '${workspaceUrisJson.replace(/'/g, "''")}');`;
    const dbInit = spawnSync("sqlite3", [dbPath, initSql], { encoding: "utf8" });
    assert.equal(dbInit.status, 0, dbInit.stderr);

    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = { version: 1, files: {} };

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
      source: "antigravity",
      publicRepoResolver: async ({ projectRef }) => ({
        status: "public_verified",
        projectRef,
        projectKey: "victorgpt/vibeusage",
      }),
    });

    const projectRows = await readJsonLines(projectQueuePath);
    assert.equal(projectRows.length, 1);
    assert.equal(projectRows[0].source, "antigravity");
    assert.equal(projectRows[0].project_key, "victorgpt/vibeusage");
    assert.equal(projectRows[0].total_tokens, 25);
  });
});

test("antigravity ignores unexpected step types carrying token fields and bounds antigravitySeen window", async () => {
  await withTempDir(async (dir) => {
    const brainDir = path.join(dir, "antigravity-cli", "brain");
    const transcriptPath = await writeTranscript(brainDir, "conv-filter", [
      modelStep({ stepIndex: 1, inputTokens: 10, cacheReadTokens: 0, outputTokens: 5 }),
      // Unexpected synthetic summary event carrying *_tokens must not be counted
      JSON.stringify({
        step_index: 2,
        source: "SYSTEM",
        type: "SESSION_SUMMARY_ECHO",
        status: "DONE",
        created_at: T0,
        input_tokens: 999,
        cache_read_tokens: 999,
        output_tokens: 999,
      }),
      modelStep({ stepIndex: 3, inputTokens: 20, cacheReadTokens: 0, outputTokens: 5 }),
      modelStep({ stepIndex: 4, inputTokens: 30, cacheReadTokens: 0, outputTokens: 5 }),
    ]);

    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1, files: {} };
    const res = await parseAntigravityIncremental(
      {
        sessionFiles: [transcriptPath],
        cursors,
        queuePath,
        source: "antigravity",
      },
      { seenLimit: 2 },
    );

    assert.equal(res.eventsAggregated, 3);
    const row = lastRow(await readJsonLines(queuePath));
    assert.equal(row.total_tokens, 75);
    assert.deepEqual(cursors.antigravitySeen, ["conv-filter:3", "conv-filter:4"]);
  });
});

test("CLI sync --rebuild agy normalizes alias before argument validation and retracts obsolete effort-suffixed model buckets", async () => {
  await withTempDir(async (tmp) => {
    const geminiHome = path.join(tmp, ".gemini");
    const brainDir = path.join(geminiHome, "antigravity-cli", "brain");
    await writeTranscript(brainDir, "conv-rebuild", [
      modelStep({
        stepIndex: 1,
        model: "gemini-4-neon-xhigh",
        inputTokens: 100,
        cacheReadTokens: 0,
        outputTokens: 20,
      }),
      modelStep({
        stepIndex: 2,
        model: "gemini-4-neon-medium",
        inputTokens: 50,
        cacheReadTokens: 0,
        outputTokens: 10,
      }),
    ]);

    // Pre-seed legacy effort-suffixed buckets in cursors.json (simulating 0.8.0 state)
    const trackerDir = path.join(tmp, ".vibeusage", "tracker");
    await fs.mkdir(trackerDir, { recursive: true });
    await fs.writeFile(
      path.join(trackerDir, "cursors.json"),
      JSON.stringify({
        version: 1,
        files: {},
        hourly: {
          version: 1,
          buckets: {
            "antigravity|gemini-4-neon-xhigh|2026-12-11T09:00:00.000Z": {
              totals: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 20,
                reasoning_output_tokens: 0,
                total_tokens: 120,
              },
            },
            "antigravity|gemini-4-neon-medium|2026-12-11T09:00:00.000Z": {
              totals: {
                input_tokens: 50,
                cached_input_tokens: 0,
                output_tokens: 10,
                reasoning_output_tokens: 0,
                total_tokens: 60,
              },
            },
          },
          groupQueued: {},
        },
      }),
      "utf8",
    );

    const bin = path.join(__dirname, "..", "bin", "tracker.js");
    const run = spawnSync(process.execPath, [bin, "sync", "--rebuild", "agy"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: tmp,
        GEMINI_HOME: geminiHome,
        CODEX_HOME: path.join(tmp, ".codex"),
        CODE_HOME: path.join(tmp, ".code"),
        KIMI_HOME: path.join(tmp, ".kimi"),
        KIMI_CODE_HOME: path.join(tmp, ".kimi-code"),
        PI_CODING_AGENT_DIR: path.join(tmp, ".pi", "agent"),
        OPENCODE_HOME: path.join(tmp, ".opencode"),
        VIBEUSAGE_DEVICE_TOKEN: "",
      },
    });
    assert.equal(run.status, 0, `expected exit 0, got ${run.status}: ${run.stderr}`);
    assert.match(run.stdout, /Rebuilding source=antigravity:/);

    const queued = await readJsonLines(path.join(trackerDir, "queue.jsonl"));
    const byModel = Object.fromEntries(queued.map((r) => [r.model, r.total_tokens]));
    assert.equal(byModel["gemini-4-neon"], 180, "merged stripped model bucket queued");
    assert.equal(byModel["gemini-4-neon-xhigh"], 0, "legacy -xhigh bucket zero-retracted");
    assert.equal(byModel["gemini-4-neon-medium"], 0, "legacy -medium bucket zero-retracted");
  });
});

test("normalizeAntigravityModel strips trailing session effort tokens without touching non-effort names", () => {
  assert.equal(normalizeAntigravityModel("gemini-4-neon-xhigh"), "gemini-4-neon");
  assert.equal(normalizeAntigravityModel("gemini-4-neon-high"), "gemini-4-neon");
  assert.equal(normalizeAntigravityModel("gemini-4-neon-medium"), "gemini-4-neon");
  assert.equal(normalizeAntigravityModel("gemini-4-neon-low"), "gemini-4-neon");
  assert.equal(normalizeAntigravityModel("gemini-4-neon-none"), "gemini-4-neon");
  assert.equal(normalizeAntigravityModel("gemini-4-neon-max"), "gemini-4-neon");
  assert.equal(normalizeAntigravityModel("claude-opus-5-5-high"), "claude-opus-5-5");
  assert.equal(normalizeAntigravityModel("gemini-pro-orchestrator-neon"), "gemini-pro-orchestrator-neon");
  assert.equal(normalizeAntigravityModel("MODEL_PLACEHOLDER_M533"), "MODEL_PLACEHOLDER_M533");
});

test("enqueueRetractedBuckets preserves regenerated alignedModel effective keys (every-code)", async () => {
  await withTempDir(async (dir) => {
    const queuePath = path.join(dir, "queue.jsonl");
    const hourlyState = {
      version: 1,
      buckets: {
        "every-code|unknown|2026-12-11T09:00:00.000Z": {
          alignedModel: "gpt-4o",
          totals: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 20,
            reasoning_output_tokens: 0,
            total_tokens: 120,
          },
        },
      },
    };
    const count = await enqueueRetractedBuckets({
      queuePath,
      hourlyState,
      retractedBucketKeys: [
        "every-code|unknown|2026-12-11T09:00:00.000Z",
        "every-code|gpt-4o|2026-12-11T09:00:00.000Z",
        "every-code|gpt-4o-old|2026-12-11T09:00:00.000Z",
      ],
    });
    assert.equal(count, 1, "only truly obsolete key should be retracted");
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "gpt-4o-old");
    assert.equal(queued[0].total_tokens, 0);
  });
});

test("CLI sync --rebuild opencode keeps previous totals and stays pending when SQLite read fails", async () => {
  await withTempDir(async (tmp) => {
    const opencodeHome = path.join(tmp, ".opencode");
    await fs.mkdir(opencodeHome, { recursive: true });
    // Corrupt sqlite db so parseOpencodeIncremental reports sqliteStatus: "query-failed"
    await fs.writeFile(path.join(opencodeHome, "opencode.db"), "not-a-valid-sqlite-db", "utf8");

    const trackerDir = path.join(tmp, ".vibeusage", "tracker");
    await fs.mkdir(trackerDir, { recursive: true });
    const cursorsPath = path.join(trackerDir, "cursors.json");
    await fs.writeFile(
      cursorsPath,
      JSON.stringify({
        version: 1,
        files: {},
        hourly: {
          version: 1,
          buckets: {
            "opencode|claude-sonnet-4.6|2026-12-11T09:00:00.000Z": {
              totals: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 20,
                reasoning_output_tokens: 0,
                total_tokens: 120,
              },
            },
          },
          groupQueued: {},
        },
      }),
      "utf8",
    );

    const bin = path.join(__dirname, "..", "bin", "tracker.js");
    const run = spawnSync(process.execPath, [bin, "sync", "--rebuild", "opencode"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: tmp,
        GEMINI_HOME: path.join(tmp, ".gemini"),
        CODEX_HOME: path.join(tmp, ".codex"),
        CODE_HOME: path.join(tmp, ".code"),
        KIMI_HOME: path.join(tmp, ".kimi"),
        KIMI_CODE_HOME: path.join(tmp, ".kimi-code"),
        PI_CODING_AGENT_DIR: path.join(tmp, ".pi", "agent"),
        OPENCODE_HOME: opencodeHome,
        VIBEUSAGE_DEVICE_TOKEN: "",
      },
    });
    assert.equal(run.status, 0);

    const queued = await readJsonLines(path.join(trackerDir, "queue.jsonl"));
    assert.equal(queued.length, 0, "failed SQLite read must not emit zero-token retractions");
    const savedCursors = JSON.parse(await fs.readFile(cursorsPath, "utf8"));
    assert.equal(
      savedCursors.hourly.buckets["opencode|claude-sonnet-4.6|2026-12-11T09:00:00.000Z"].totals
        .total_tokens,
      120,
    );
    assert.deepEqual(savedCursors.pendingRebuild, { opencode: { allowDataLoss: false } });
    assert.match(run.stdout, /1 hour buckets.*could not be read/);
    assert.match(run.stdout, /--rebuild opencode --allow-data-loss/);
  });
});
