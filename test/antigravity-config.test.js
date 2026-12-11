const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const {
  DEFAULT_HOOK_NAME,
  buildAntigravityHookCommand,
  probeAntigravityHook,
  upsertAntigravityHook,
  removeAntigravityHook,
} = require("../src/lib/antigravity-config");
const { cmdInit } = require("../src/commands/init");
const { cmdUninstall } = require("../src/commands/uninstall");

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-agy-cfg-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test("upsertAntigravityHook installs Stop hook, preserves sibling hooks, and uninstall removes cleanly", async () => {
  await withTempDir(async (dir) => {
    const hooksPath = path.join(dir, "config", "hooks.json");
    const hookCommand = buildAntigravityHookCommand("/tmp/vibeusage/bin/notify.cjs");

    await fs.mkdir(path.dirname(hooksPath), { recursive: true });
    await fs.writeFile(
      hooksPath,
      JSON.stringify(
        {
          "moshi-hook": {
            Stop: [{ type: "command", command: "moshi-hook Stop", timeout: 5 }],
            enabled: true,
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const installed = await upsertAntigravityHook({ hooksPath, hookCommand });
    assert.equal(installed.changed, true);

    const probed = await probeAntigravityHook({ hooksPath, hookCommand });
    assert.equal(probed.configured, true);

    const idempotent = await upsertAntigravityHook({ hooksPath, hookCommand });
    assert.equal(idempotent.changed, false);

    const parsed = JSON.parse(await fs.readFile(hooksPath, "utf8"));
    assert.ok(parsed["moshi-hook"], "sibling hook preserved");
    assert.deepEqual(parsed[DEFAULT_HOOK_NAME], {
      enabled: true,
      Stop: [
        {
          type: "command",
          command: hookCommand,
          timeout: 5,
        },
      ],
    });

    const removed = await removeAntigravityHook({ hooksPath, hookCommand });
    assert.equal(removed.removed, true);

    const afterRemove = JSON.parse(await fs.readFile(hooksPath, "utf8"));
    assert.equal(afterRemove[DEFAULT_HOOK_NAME], undefined);
    assert.ok(afterRemove["moshi-hook"], "sibling hook still intact after uninstall");
  });
});

test("upsertAntigravityHook refuses to overwrite malformed or unreadable hooks.json", async () => {
  await withTempDir(async (dir) => {
    const hooksPath = path.join(dir, "hooks.json");
    await fs.writeFile(hooksPath, "{ broken json\n", "utf8");
    const hookCommand = buildAntigravityHookCommand("/tmp/notify.cjs");

    const probe = await probeAntigravityHook({ hooksPath, hookCommand });
    assert.equal(probe.status, "unreadable");
    assert.equal(probe.configured, false);

    const upsert = await upsertAntigravityHook({ hooksPath, hookCommand });
    assert.equal(upsert.changed, false);
    assert.equal(upsert.skippedReason, "hooks-unreadable");
    assert.equal(await fs.readFile(hooksPath, "utf8"), "{ broken json\n");

    // I/O error path (e.g. EISDIR or permission error where readJsonStrict returns status === "error")
    const dirCollisionPath = path.join(dir, "dir-hooks.json");
    await fs.mkdir(dirCollisionPath, { recursive: true });
    const markerFile = path.join(dirCollisionPath, "keep.txt");
    await fs.writeFile(markerFile, "intact", "utf8");

    const errUpsert = await upsertAntigravityHook({ hooksPath: dirCollisionPath, hookCommand });
    assert.equal(errUpsert.changed, false);
    assert.equal(errUpsert.skippedReason, "hooks-unreadable");
    assert.equal(await fs.readFile(markerFile, "utf8"), "intact");
  });
});

test("cmdInit wires Antigravity hook and notify.cjs emits valid StopHookResult JSON on stdout", async () => {
  await withTempDir(async (tmp) => {
    const prevHome = process.env.HOME;
    const prevGeminiHome = process.env.GEMINI_HOME;
    const prevCodexHome = process.env.CODEX_HOME;
    const prevWrite = process.stdout.write;

    try {
      process.env.HOME = tmp;
      process.env.GEMINI_HOME = path.join(tmp, ".gemini");
      process.env.CODEX_HOME = path.join(tmp, ".codex");
      await fs.mkdir(path.join(process.env.GEMINI_HOME, "antigravity-cli"), { recursive: true });

      process.stdout.write = () => true;
      await cmdInit(["--yes", "--no-auth", "--no-open", "--base-url", "https://example.invalid"]);

      const hooksPath = path.join(process.env.GEMINI_HOME, "config", "hooks.json");
      const hooks = JSON.parse(await fs.readFile(hooksPath, "utf8"));
      assert.equal(hooks[DEFAULT_HOOK_NAME]?.enabled, true);
      assert.equal(hooks[DEFAULT_HOOK_NAME]?.Stop?.length, 1);

      const notifyPath = path.join(tmp, ".vibeusage", "bin", "notify.cjs");
      const run = spawnSync(process.execPath, [notifyPath, "--source=antigravity"], {
        encoding: "utf8",
        input: JSON.stringify({ conversationId: "test", hookEventName: "Stop" }),
        env: { ...process.env, HOME: tmp },
      });
      assert.equal(run.status, 0);
      assert.deepEqual(JSON.parse(run.stdout), { decision: "" });

      await cmdUninstall([]);
      const hooksAfter = JSON.parse(await fs.readFile(hooksPath, "utf8"));
      assert.equal(hooksAfter[DEFAULT_HOOK_NAME], undefined);
    } finally {
      process.stdout.write = prevWrite;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });
});
