const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test, before, after } = require("node:test");

// The uploader binds ingestHourly at load time, so stub it first.
const api = require("../src/lib/vibeusage-api");
const realIngest = api.ingestHourly;
let onIngest = null;
api.ingestHourly = async (args) => onIngest(args);
const { drainQueueToCloud } = require("../src/lib/uploader");
api.ingestHourly = realIngest;

const { appendJsonlLines } = require("../src/lib/jsonl");
const {
  normalizeHourlyState,
  getHourlyBucket,
  addTotals,
  bucketKey,
  enqueueTouchedBuckets,
} = require("../src/lib/rollout");
const { purgeProjectUsage } = require("../src/lib/project-usage-purge");
const { cmdSync } = require("../src/commands/sync");
const { resolveHermesUsageLedgerPaths } = require("../src/lib/hermes-usage-ledger");

const HOUR = "2026-01-01T00:00:00.000Z";
let server;
let dir;
before(async () => {
  // The real server-side validator, so the test cannot drift from the contract.
  await import("../insforge-src/shared/runtime-primitives-core.mjs");
  await import("../insforge-src/shared/usage-model-core.mjs");
  await import("../insforge-src/shared/env-core.mjs");
  server = await import("../insforge-src/shared/core/ingest.mjs");
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "vu-queue-"));
});
after(() => fs.rm(dir, { recursive: true, force: true }));

let counter = 0;
function newQueue() {
  const base = path.join(dir, `q${(counter += 1)}`);
  return {
    queuePath: `${base}.jsonl`,
    queueStatePath: `${base}.state.json`,
    projectQueuePath: `${base}.project.jsonl`,
    projectQueueStatePath: `${base}.project.state.json`,
  };
}

// Drains like production: the server refuses the whole batch on one bad row.
async function drain(queue, batchSize = 200) {
  const sent = { hourly: [], project: [] };
  onIngest = async ({ hourly, project_hourly: project }) => {
    const tokenRow = { user_id: "u", device_id: "d", id: "t" };
    for (const result of [
      server.buildRows({ hourly, tokenRow, nowIso: HOUR }),
      server.buildProjectRows({ hourly: project, tokenRow, nowIso: HOUR }),
    ]) {
      if (result.error) throw new Error(`HTTP 400: ${result.error}`);
      for (const row of result.data) {
        assert.ok(BigInt(row.total_tokens) < 2n ** 63n, "must fit a Postgres bigint");
      }
    }
    sent.hourly.push(...hourly);
    sent.project.push(...project);
    return { inserted: hourly.length + project.length, skipped: 0 };
  };
  await drainQueueToCloud({ ...queue, maxBatches: 100, batchSize });
  return sent;
}

const totals = (n) => ({
  input_tokens: n,
  cached_input_tokens: 0,
  output_tokens: 0,
  reasoning_output_tokens: 0,
  total_tokens: n,
});
const row = (model, n = 1) =>
  JSON.stringify({ source: "codex", model, hour_start: HOUR, ...totals(n) });
const projectRow = (key, n = 1) =>
  JSON.stringify({
    project_ref: `https://github.com/acme/${key}`,
    project_key: key,
    source: "codex",
    hour_start: HOUR,
    ...totals(n),
  });
const models = (sent) => sent.hourly.map((r) => r.model);

test("a truncated row never takes a complete row down with it, wherever it was cut", async () => {
  const stub = row("a🧮");
  const bytes = Buffer.from(stub);
  for (let cut = 1; cut < bytes.length; cut += 1) {
    for (const drainStubFirst of [false, true]) {
      // Rows glued to the stub: what queues written by <= 0.8.1 look like.
      const glued = newQueue();
      await fs.writeFile(glued.queuePath, bytes.subarray(0, cut));
      if (drainStubFirst) assert.deepEqual(models(await drain(glued)), []);
      await fs.appendFile(glued.queuePath, `${row("b")}\n${row("c")}\n`);
      assert.deepEqual(models(await drain(glued)), ["b", "c"], `glued, cut=${cut}`);

      // Rows appended by the current writer.
      const sealed = newQueue();
      await fs.writeFile(sealed.queuePath, bytes.subarray(0, cut));
      if (drainStubFirst) await drain(sealed);
      await appendJsonlLines(sealed.queuePath, [row("b"), row("c")]);
      assert.deepEqual(models(await drain(sealed)), ["b", "c"], `sealed, cut=${cut}`);
      assert.deepEqual(models(await drain(sealed)), [], "a drained queue stays drained");
    }
  }
});

test("project rows glued to a truncated row are uploaded too", async () => {
  const queue = newQueue();
  await fs.writeFile(
    queue.projectQueuePath,
    `${projectRow("a").slice(0, 30)}${projectRow("b")}\n${projectRow("c")}\n`,
  );
  const sent = await drain(queue);
  assert.deepEqual(sent.project.map((r) => r.project_key), ["b", "c"]);
});

test("a complete last row without newline is uploaded, also when more rows follow", async () => {
  const queue = newQueue();
  await fs.writeFile(queue.queuePath, row("a"));
  assert.deepEqual(models(await drain(queue)), ["a"]);
  await appendJsonlLines(queue.queuePath, [row("b")]);
  assert.deepEqual(models(await drain(queue)), ["b"]);
});

test("an offset saved by <= 0.8.1 one byte past an unterminated row loses nothing", async () => {
  const queue = newQueue();
  const stub = row("a").slice(0, 20);
  await fs.writeFile(queue.queuePath, `${stub}${row("b")}\n${row("c")}\n`);
  await fs.writeFile(queue.queueStatePath, JSON.stringify({ offset: stub.length + 1 }));
  assert.deepEqual(models(await drain(queue)), ["b", "c"]);
});

test("a queue holding only garbage does not stay pending", async () => {
  const queue = newQueue();
  await fs.writeFile(queue.queuePath, `{"source":"co\nnull\n[1]\n{"model":"x"}\n{"sou`);
  assert.deepEqual(models(await drain(queue)), []);
  const { offset } = JSON.parse(await fs.readFile(queue.queueStatePath, "utf8"));
  assert.equal(offset, (await fs.stat(queue.queuePath)).size);
});

test("no single bad row blocks the rows around it", async () => {
  const bad = [
    { total_tokens: 2.5 },
    { input_tokens: null },
    { input_tokens: -3 },
    { input_tokens: "abc" },
    { total_tokens: 1e300 },
    { output_tokens: undefined },
    { hour_start: "2026-01-01T00:07:00.000Z" },
    { hour_start: "nonsense" },
    { hour_start: "+010000-01-01T00:00:00.000Z" },
    { model: "x\u0000y" },
  ].map((patch) => JSON.stringify({ ...JSON.parse(row("bad")), ...patch }));
  for (const batchSize of [1, 2, 200]) {
    for (const line of bad) {
      const queue = newQueue();
      await fs.writeFile(queue.queuePath, `${row("a")}\n${line}\n${row("z")}\n`);
      const sent = models(await drain(queue, batchSize)).filter((m) => m === "a" || m === "z");
      assert.deepEqual(sent, ["a", "z"], line);
    }
  }
});

test("everything the writer queues is accepted by the server", async () => {
  for (const value of [2.5, NaN, Infinity, -1, 1e300, "7", null, undefined, 0.4]) {
    const queue = newQueue();
    const hourlyState = normalizeHourlyState();
    const bucket = getHourlyBucket(hourlyState, "hermes", "m", HOUR);
    addTotals(bucket.totals, { ...totals(1), total_tokens: value });
    await enqueueTouchedBuckets({
      queuePath: queue.queuePath,
      hourlyState,
      touchedBuckets: new Set([bucketKey("hermes", "m", HOUR)]),
    });
    const lines = (await fs.readFile(queue.queuePath, "utf8")).split("\n").filter(Boolean);
    for (const line of lines) {
      assert.equal(server.parseHourlyBucket(JSON.parse(line)).ok, true, `${value}: ${line}`);
    }
  }
});

test("hermes: fractional and malformed token counts are queued as integers", async () => {
  const home = await fs.mkdtemp(path.join(dir, "home-"));
  const trackerDir = path.join(home, ".vibeusage", "tracker");
  await fs.mkdir(trackerDir, { recursive: true });
  const event = (patch) =>
    JSON.stringify({ type: "usage", source: "hermes", model: "m", emitted_at: HOUR, ...patch });
  await fs.writeFile(
    resolveHermesUsageLedgerPaths({ trackerDir }).ledgerPath,
    `${event({ input_tokens: 1.5, output_tokens: 1, total_tokens: 2.5 })}\n` +
      `${event({ input_tokens: "abc", output_tokens: 3, total_tokens: 3 })}\n`,
  );
  const { HOME, VIBEUSAGE_DEVICE_TOKEN: token } = process.env;
  process.env.HOME = home;
  delete process.env.VIBEUSAGE_DEVICE_TOKEN;
  try {
    await cmdSync(["--auto"]);
  } finally {
    process.env.HOME = HOME;
    if (token !== undefined) process.env.VIBEUSAGE_DEVICE_TOKEN = token;
  }
  const queued = JSON.parse(await fs.readFile(path.join(trackerDir, "queue.jsonl"), "utf8"));
  assert.deepEqual(
    [queued.input_tokens, queued.output_tokens, queued.total_tokens],
    [1, 4, 5],
  );
});

test("purging a project also removes its rows glued to a truncated row", async () => {
  const queue = newQueue();
  await fs.writeFile(
    queue.projectQueuePath,
    `${projectRow("x").slice(0, 30)}${projectRow("private")}\n${projectRow("open")}\n`,
  );
  const result = await purgeProjectUsage({
    projectKey: "private",
    projectQueuePath: queue.projectQueuePath,
    projectQueueStatePath: queue.projectQueueStatePath,
    projectState: { buckets: {} },
  });
  assert.equal(result.removed, 1);
  const sent = await drain(queue);
  assert.deepEqual(sent.project.map((r) => r.project_key), ["open"]);
});
