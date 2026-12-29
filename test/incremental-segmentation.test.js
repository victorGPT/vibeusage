const assert = require("node:assert/strict");
const fssync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const rollout = require("../src/lib/rollout");
const { cmdSync } = require("../src/commands/sync");
const { resolveOpenclawUsageLedgerPaths } = require("../src/lib/openclaw-usage-ledger");
const { resolveHermesUsageLedgerPaths } = require("../src/lib/hermes-usage-ledger");

/**
 * Segmentation property: a log appended in arbitrary byte segments, with one
 * incremental parse after each (some segments land while the parser is already
 * reading), ends in exactly the buckets a single read of the whole log gives,
 * and one more parse changes nothing.
 */

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const int = (rand, max) => Math.floor(rand() * max);
const pick = (rand, list) => list[int(rand, list.length)];

const HOURS = ["2026-01-01T00:01:00.000Z", "2026-01-01T00:31:00.000Z", "2026-01-02T05:10:00.000Z"];
// Multi-byte text, a raw U+2028 (legal in JSON, a line break to node:readline),
// and braces/newlines that must not be mistaken for structure.
const NOISE = ["", "用量统计", "émoji 🧮🧮", "a\u2028b", 'x{"y":1}\nz', "\\"];

// Each generator returns { lines, total }: total is computed here, not by the parser.
function genCodex(rand, count) {
  const lines = [];
  let total = 0;
  let cum = 0;
  for (let i = 0; i < count; i += 1) {
    const kind = int(rand, 6);
    if (kind === 0) {
      const payload = { model: pick(rand, ["m-a", "m-b"]), note: pick(rand, NOISE) };
      if (rand() < 0.6) payload.cwd = pick(rand, ["/repo-a", "/repo-b"]);
      lines.push(JSON.stringify({ type: "turn_context", payload }));
      continue;
    }
    const n = 1 + int(rand, 50);
    cum += n;
    const usage = (v) => ({ input_tokens: v, output_tokens: 0, total_tokens: v });
    const line = JSON.stringify({
      type: "event_msg",
      timestamp: pick(rand, HOURS),
      note: pick(rand, NOISE),
      payload: {
        type: "token_count",
        info: { last_token_usage: usage(n), total_token_usage: usage(cum) },
      },
    });
    total += n;
    lines.push(line);
    if (kind === 1) lines.push(line);
  }
  return { lines, total };
}

function genClaude(rand, count) {
  const lines = [];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const usage = {
      input_tokens: int(rand, 9),
      cache_read_input_tokens: int(rand, 99),
      output_tokens: 1 + int(rand, 9),
    };
    total += usage.input_tokens + usage.cache_read_input_tokens + usage.output_tokens;
    const message = { id: `msg_${i}`, model: pick(rand, ["c-a", "c-b"]), usage };
    const timestamp = pick(rand, HOURS);
    for (let k = 0; k <= int(rand, 3); k += 1) {
      lines.push(JSON.stringify({ uuid: `${i}-${k}`, note: pick(rand, NOISE), timestamp, message }));
    }
  }
  return { lines, total };
}

function genKimi(rand, count) {
  const lines = [];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (int(rand, 8) === 0) {
      lines.push(JSON.stringify({ type: "forked", note: pick(rand, NOISE) }));
      total = 0;
      continue;
    }
    const usage = { inputOther: 1 + int(rand, 9), inputCacheRead: int(rand, 99), output: int(rand, 9) };
    total += usage.inputOther + usage.inputCacheRead + usage.output;
    lines.push(
      JSON.stringify({
        type: "usage.record",
        note: pick(rand, NOISE),
        model: pick(rand, ["k-a", "k-b"]),
        time: Date.parse(pick(rand, HOURS)),
        usage,
      }),
    );
  }
  return { lines, total };
}

function genPi(rand, count) {
  const lines = [JSON.stringify({ type: "session", cwd: "/repo-a" })];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (int(rand, 5) === 0) {
      lines.push(JSON.stringify({ type: "model_change", modelId: pick(rand, ["p-a", "p-b"]) }));
      continue;
    }
    const usage = { input: 1 + int(rand, 9), cacheRead: int(rand, 99), output: int(rand, 9) };
    total += usage.input + usage.cacheRead + usage.output;
    lines.push(
      JSON.stringify({
        type: "compaction",
        id: `e${i}`,
        note: pick(rand, NOISE),
        timestamp: pick(rand, HOURS),
        usage,
      }),
    );
  }
  return { lines, total };
}

function genAntigravity(rand, count) {
  const lines = [];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const step = {
      ...(rand() < 0.5
        ? { source: "MODEL", type: "PLANNER_RESPONSE", model: pick(rand, ["g-a", "g-b"]) }
        : { source: "SYSTEM", type: "CHECKPOINT" }),
      note: pick(rand, NOISE),
      created_at: pick(rand, HOURS),
      input_tokens: 1 + int(rand, 9),
      cache_read_tokens: int(rand, 99),
      output_tokens: int(rand, 9),
    };
    if (rand() < 0.7) step.step_index = i;
    total += step.input_tokens + step.cache_read_tokens + step.output_tokens;
    lines.push(JSON.stringify(step));
  }
  return { lines, total };
}

function genGemini(rand, count) {
  const lines = [JSON.stringify({ sessionId: "s1" })];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const tokens = { input: 1 + int(rand, 9), output: int(rand, 9) };
    tokens.total = tokens.input + tokens.output;
    total += tokens.total;
    lines.push(
      JSON.stringify({
        id: `g${i}`,
        type: "gemini",
        note: pick(rand, NOISE),
        model: pick(rand, ["g-a", "g-b"]),
        timestamp: pick(rand, HOURS),
        tokens,
      }),
    );
  }
  return { lines, total };
}

function genHermes(rand, count) {
  const lines = [];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const input = 1 + int(rand, 9);
    const output = int(rand, 9);
    total += input + output;
    lines.push(
      JSON.stringify({
        type: "usage",
        source: "hermes",
        session_id: pick(rand, NOISE),
        model: pick(rand, ["h-a", "h-b"]),
        emitted_at: pick(rand, HOURS),
        input_tokens: input,
        output_tokens: output,
        total_tokens: input + output,
      }),
    );
  }
  return { lines, total };
}

function genOpenclaw(rand, count) {
  const lines = [];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const inputTokens = 1 + int(rand, 9);
    const outputTokens = int(rand, 9);
    total += inputTokens + outputTokens;
    lines.push(
      JSON.stringify({
        eventId: `o${i}`,
        source: "openclaw",
        channel: pick(rand, NOISE),
        model: pick(rand, ["o-a", "o-b"]),
        emittedAt: pick(rand, HOURS),
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      }),
    );
  }
  return { lines, total };
}

const publicRepoResolver = async ({ projectRef }) => ({
  status: "public_verified",
  projectKey: String(projectRef).split("/").pop(),
  projectRef,
});

async function makeRepos(dir) {
  for (const name of ["repo-a", "repo-b"]) {
    await fs.mkdir(path.join(dir, name, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(dir, name, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`,
    );
  }
}

function fileSource(gen, parse, { filesKey = "sessionFiles", source, name = "log.jsonl" } = {}) {
  return {
    gen,
    async open(dir) {
      await makeRepos(dir);
      const logPath = path.join(dir, "repo-a", name);
      const queuePath = path.join(dir, "queue.jsonl");
      const projectQueuePath = path.join(dir, "project.queue.jsonl");
      let cursors = { files: {} };
      return {
        logPath,
        queuePath,
        projectQueuePath,
        async sync() {
          await parse({
            [filesKey]: [logPath],
            cursors,
            queuePath,
            projectQueuePath,
            publicRepoResolver,
            source,
          });
          // Cursors live on disk between syncs.
          cursors = JSON.parse(JSON.stringify(cursors));
          return cursors;
        },
      };
    },
  };
}

function ledgerSource(gen, resolvePaths) {
  return {
    gen,
    runs: 12,
    async open(dir) {
      const trackerDir = path.join(dir, ".vibeusage", "tracker");
      await fs.mkdir(trackerDir, { recursive: true });
      return {
        logPath: resolvePaths({ trackerDir }).ledgerPath,
        queuePath: path.join(trackerDir, "queue.jsonl"),
        projectQueuePath: path.join(trackerDir, "project.queue.jsonl"),
        async sync() {
          await syncInHome(dir);
          return JSON.parse(await fs.readFile(path.join(trackerDir, "cursors.json"), "utf8"));
        },
      };
    },
  };
}

const SCRUBBED_ENV = [
  "CODEX_HOME",
  "CODE_HOME",
  "GEMINI_HOME",
  "KIMI_HOME",
  "KIMI_CODE_HOME",
  "OPENCODE_HOME",
  "XDG_DATA_HOME",
  "PI_CODING_AGENT_DIR",
  "VIBEUSAGE_DEVICE_TOKEN",
];
async function syncInHome(home) {
  const saved = { ...process.env };
  for (const key of SCRUBBED_ENV) delete process.env[key];
  process.env.HOME = home;
  try {
    await cmdSync(["--auto", "--from-openclaw"]);
  } finally {
    for (const key of ["HOME", ...SCRUBBED_ENV]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const SOURCES = {
  codex: fileSource(genCodex, rollout.parseRolloutIncremental, { filesKey: "rolloutFiles" }),
  "every-code": fileSource(genCodex, rollout.parseRolloutIncremental, {
    filesKey: "rolloutFiles",
    source: "every-code",
  }),
  claude: fileSource(genClaude, rollout.parseClaudeIncremental, { filesKey: "projectFiles" }),
  kimi: fileSource(genKimi, rollout.parseKimiIncremental),
  pi: fileSource(genPi, rollout.parsePiIncremental),
  antigravity: fileSource(genAntigravity, rollout.parseAntigravityIncremental),
  gemini: fileSource(genGemini, rollout.parseGeminiIncremental),
  hermes: ledgerSource(genHermes, resolveHermesUsageLedgerPaths),
  openclaw: ledgerSource(genOpenclaw, resolveOpenclawUsageLedgerPaths),
};

// What the server would end up with: the last row queued per key wins.
async function queueView(queuePath) {
  const text = await fs.readFile(queuePath, "utf8").catch(() => "");
  const view = {};
  for (const line of text.split("\n").filter(Boolean)) {
    const { source, model, project_key, hour_start, ...rest } = JSON.parse(line);
    const totals = Object.fromEntries(Object.entries(rest).filter(([k]) => k.endsWith("_tokens")));
    view[[source, model, project_key, hour_start].join("|")] = totals;
  }
  return nonZero(view);
}

function nonZero(view) {
  return Object.fromEntries(
    Object.entries(view)
      .filter(([, totals]) => Object.values(totals).some((n) => n !== 0))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

function bucketView(state) {
  const buckets = state?.buckets || {};
  return nonZero(Object.fromEntries(Object.entries(buckets).map(([k, b]) => [k, b.totals])));
}

async function snapshot(session, cursors) {
  return {
    hourly: bucketView(cursors.hourly),
    project: bucketView(cursors.projectHourly),
    queue: await queueView(session.queuePath),
    projectQueue: await queueView(session.projectQueuePath),
  };
}

function buildLog(input, dir) {
  // Repo paths only exist per temp dir; both runs use same-length dirs' own paths.
  const text = input.lines
    .map((line) => line.replace(/"\/repo-/g, `${JSON.stringify(dir).slice(0, -1)}/repo-`))
    .join(input.eol);
  return Buffer.from(input.lines.length > 0 && input.finalNewline ? text + input.eol : text);
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vu-seg-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const readOnce = (source, input) =>
  withTempDir(async (dir) => {
    const session = await source.open(dir);
    await fs.writeFile(session.logPath, buildLog(input, dir));
    return snapshot(session, await session.sync());
  });

const readSegmented = (source, input) =>
  withTempDir(async (dir) => {
    const session = await source.open(dir);
    const log = buildLog(input, dir);
    const offsets = input.cuts.map((c) => ({ at: Math.floor(c.at * log.length), racing: c.racing }));
    offsets.sort((a, b) => a.at - b.at);
    offsets.push({ at: log.length, racing: false });
    let written = 0;
    const append = (to) => {
      fssync.appendFileSync(session.logPath, log.subarray(written, to));
      written = to;
    };
    append(0);
    const realCreateReadStream = fssync.createReadStream;
    for (let i = 0; i < offsets.length; i += 1) {
      append(Math.max(written, offsets[i].at));
      const next = offsets[i + 1];
      if (offsets[i].racing && next) {
        // The next segment lands after the parser measured the file, before it reads.
        fssync.createReadStream = (...args) => {
          fssync.createReadStream = realCreateReadStream;
          append(Math.max(written, next.at));
          return realCreateReadStream(...args);
        };
      }
      try {
        await session.sync();
      } finally {
        fssync.createReadStream = realCreateReadStream;
      }
    }
    const settled = await snapshot(session, await session.sync());
    const queueBytes = fssync.existsSync(session.queuePath) ? fssync.statSync(session.queuePath).size : 0;
    const again = await snapshot(session, await session.sync());
    assert.deepEqual(again, settled, "one more parse must change nothing");
    const queueBytesAfter = fssync.existsSync(session.queuePath)
      ? fssync.statSync(session.queuePath).size
      : 0;
    assert.equal(queueBytesAfter, queueBytes, "one more parse must queue nothing");
    return settled;
  });

async function failureOf(source, input) {
  try {
    assert.deepEqual(await readSegmented(source, input), await readOnce(source, input));
    return null;
  } catch (err) {
    return err;
  }
}

async function shrink(source, input) {
  let smallest = input;
  for (let progress = true; progress; ) {
    progress = false;
    for (const field of ["cuts", "lines"]) {
      for (let i = smallest[field].length - 1; i >= 0; i -= 1) {
        const candidate = { ...smallest, [field]: smallest[field].filter((_, k) => k !== i) };
        if (await failureOf(source, candidate)) {
          smallest = candidate;
          progress = true;
        }
      }
    }
  }
  return smallest;
}

for (const [name, source] of Object.entries(SOURCES)) {
  test(`${name}: any segmentation of the log ends in the same buckets as one read`, async () => {
    for (let run = 0; run < (source.runs || 40); run += 1) {
      const seed = 0x7a11 + run * 7919;
      const rand = rng(seed);
      const { lines, total } = source.gen(rand, 1 + int(rand, 12));
      const input = {
        lines,
        eol: rand() < 0.2 ? "\r\n" : "\n",
        finalNewline: rand() < 0.5,
        cuts: Array.from({ length: int(rand, 8) }, () => ({ at: rand(), racing: rand() < 0.3 })),
      };

      const once = await readOnce(source, input);
      const counted = Object.values(once.hourly).reduce((sum, t) => sum + t.total_tokens, 0);
      assert.equal(counted, total, `[${name}] seed=${seed}: one read must count every line once`);

      const failure = await failureOf(source, input);
      if (failure) {
        const minimal = await shrink(source, input);
        assert.fail(
          `[${name}] seed=${seed}\nminimal input: ${JSON.stringify(minimal, null, 2)}\n` +
            `${(await failureOf(source, minimal))?.message}`,
        );
      }
    }
  });
}

test("every byte position is a safe cut, including inside multi-byte characters", async () => {
  for (const name of ["codex", "claude", "kimi"]) {
    const source = SOURCES[name];
    const { lines } = source.gen(rng(42), 2);
    const input = { lines: lines.map((l) => l.replace('"note":""', '"note":"🧮"')), eol: "\n", finalNewline: false };
    const once = await readOnce(source, input);
    const length = await withTempDir(async (dir) => buildLog(input, dir).length);
    for (let at = 0; at < length; at += 1) {
      const got = await readSegmented(source, { ...input, cuts: [{ at: (at + 0.5) / length }] });
      assert.deepEqual(got, once, `[${name}] cut at byte ${at}`);
    }
  }
});

// Cursors written by <= 0.8.1 sit at the file size, i.e. possibly mid-line.
async function resumeFromLegacyCursor({
  parse,
  filesKey,
  lines,
  cutInLastLine,
  extra,
  syncWhileHalf = false,
}) {
  return withTempDir(async (dir) => {
    const logPath = path.join(dir, "log.jsonl");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { files: {} };
    const run = () => parse({ [filesKey]: [logPath], cursors, queuePath });
    await fs.writeFile(logPath, `${lines.slice(0, -1).join("\n")}\n`);
    await run();
    const last = Buffer.from(`${lines.at(-1)}\n`);
    await fs.appendFile(logPath, last.subarray(0, cutInLastLine));
    const cursor = cursors.files[logPath];
    cursor.offset = (await fs.stat(logPath)).size;
    delete cursor.sinceFork;
    Object.assign(cursor, extra);
    if (syncWhileHalf) await run();
    await fs.appendFile(logPath, last.subarray(cutInLastLine));
    await run();
    await run();
    return Object.values(cursors.hourly.buckets).reduce((sum, b) => sum + b.totals.total_tokens, 0);
  });
}

const codexLine = (n, cum) =>
  JSON.stringify({
    type: "event_msg",
    timestamp: HOURS[0],
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: n, total_tokens: n },
        total_token_usage: { input_tokens: cum, total_tokens: cum },
      },
    },
  });
const claudeLine = (id, n) =>
  JSON.stringify({ timestamp: HOURS[0], message: { id, model: "c", usage: { input_tokens: n } } });

test("upgrade: a line an old cursor skipped is recovered, one it already counted is not repeated", async () => {
  const codex = { parse: rollout.parseRolloutIncremental, filesKey: "rolloutFiles" };
  const claude = { parse: rollout.parseClaudeIncremental, filesKey: "projectFiles" };
  const codexLines = [codexLine(10, 10), codexLine(20, 30)];
  const claudeLines = [claudeLine("m1", 10), claudeLine("m2", 20)];

  assert.equal(await resumeFromLegacyCursor({ ...codex, lines: codexLines, cutInLastLine: 40 }), 30);
  assert.equal(await resumeFromLegacyCursor({ ...claude, lines: claudeLines, cutInLastLine: 40 }), 30);

  // The old reader could run past the size it recorded: the line was counted
  // (cursor state proves it) although the offset points into it.
  const total = { input_tokens: 30, total_tokens: 30 };
  assert.equal(
    await resumeFromLegacyCursor({
      ...codex,
      lines: codexLines,
      cutInLastLine: 40,
      extra: { lastTotal: total },
    }),
    10,
  );
  assert.equal(
    await resumeFromLegacyCursor({
      ...claude,
      lines: claudeLines,
      cutInLastLine: 40,
      extra: { seenIds: ["m1", "m2"] },
    }),
    10,
  );
});

test("upgrade: a line still half-written at the first sync is counted once it is finished", async () => {
  const kimiLine = (n) =>
    JSON.stringify({
      type: "usage.record",
      model: "k",
      time: Date.parse(HOURS[0]),
      usage: { inputOther: n },
    });
  const cases = {
    codex: [rollout.parseRolloutIncremental, "rolloutFiles", [codexLine(10, 10), codexLine(20, 30)]],
    claude: [rollout.parseClaudeIncremental, "projectFiles", [claudeLine("m1", 10), claudeLine("m2", 20)]],
    kimi: [rollout.parseKimiIncremental, "sessionFiles", [kimiLine(10), kimiLine(20)]],
  };
  for (const [name, [parse, filesKey, lines]] of Object.entries(cases)) {
    for (let cutInLastLine = 1; cutInLastLine < lines[1].length; cutInLastLine += 1) {
      const total = await resumeFromLegacyCursor({
        parse,
        filesKey,
        lines,
        cutInLastLine,
        syncWhileHalf: true,
      });
      assert.equal(total, 30, `[${name}] cut=${cutInLastLine}`);
    }
  }
});

test("out-of-range timestamps are skipped instead of aborting the sync", async () => {
  await withTempDir(async (dir) => {
    const logPath = path.join(dir, "wire.jsonl");
    const row = (time) =>
      JSON.stringify({ type: "usage.record", model: "k", time, usage: { inputOther: 1 } });
    await fs.writeFile(logPath, `${row(1e300)}\n${row(253402300800000)}\n${row(Date.parse(HOURS[0]))}\n`);
    const cursors = {};
    await rollout.parseKimiIncremental({
      sessionFiles: [logPath],
      cursors,
      queuePath: path.join(dir, "queue.jsonl"),
    });
    assert.deepEqual(Object.keys(cursors.hourly.buckets), ["kimi|k|2026-01-01T00:00:00.000Z"]);
  });
});
