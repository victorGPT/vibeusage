const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const YAML = require("yaml");

const { AREAS, detectAreas, matches } = require("../scripts/ops/release-changed-areas.cjs");

const ROOT = path.resolve(__dirname, "..");
const SCRIPT = "scripts/ops/release-changed-areas.cjs";
const WORKFLOW = YAML.parse(
  fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8"),
);
const STEP = WORKFLOW.jobs.changes.steps.find((step) => step.id === "changes");
const TRACKED = execFileSync("git", ["ls-files", "-z"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);

function cleanEnv(home) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...env,
    HOME: home,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
}

function makeRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibeusage-release-areas-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, "repo");
  const env = cleanEnv(tmp);
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  write(SCRIPT, fs.readFileSync(path.join(ROOT, SCRIPT), "utf8"));
  commit();

  // Runs the step exactly as release.yml defines it, resolving only its expressions.
  const runStep = (before, after) => {
    const expressions = {
      "${{ github.event.before }}": before,
      "${{ github.sha }}": after,
    };
    const stepEnv = Object.fromEntries(
      Object.entries(STEP.env).map(([key, value]) => {
        assert.ok(value in expressions, `unexpected workflow expression: ${value}`);
        return [key, expressions[value]];
      }),
    );
    assert.doesNotMatch(STEP.run, /\$\{\{/, "expressions belong in the step env");
    const output = path.join(tmp, "github-output");
    fs.writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", STEP.run], {
      cwd,
      env: { ...env, ...stepEnv, GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    return { status: result.status, stderr: result.stderr, output: fs.readFileSync(output, "utf8") };
  };
  return { cwd, git, write, commit, runStep };
}

const CHANGE_SETS = [
  ["insforge-src/functions-esm/vibeusage-example.js", true, false],
  ["insforge-src/functions-esm/shared/example.js", true, false],
  ["insforge-src/shared/example.mjs", true, false],
  ["insforge-src/shared/示例.mjs", true, false],
  ["insforge-functions/vibeusage-example.js", true, false],
  ["docs/example.md", false, false],
  ["dashboard/src/example.jsx", false, true],
];

for (const [file, functions, dashboard] of CHANGE_SETS) {
  test(`release step: changing only ${file} gives functions=${functions}`, (t) => {
    const repo = makeRepo(t);
    const before = repo.git("rev-parse", "HEAD");
    repo.write(file, "changed\n");
    const after = repo.commit();
    const expected = `functions=${functions}\ndashboard=${dashboard}\n`;
    // Empty and all-zero "before" are what manual runs and new branches send.
    for (const base of [before, "", "0".repeat(40)]) {
      const result = repo.runStep(base, after);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.output, expected);
    }
    t.diagnostic(`${file} -> ${expected.trim().replace("\n", " ")}`);
  });
}

test("release step: moving a source file out of insforge-src still triggers", (t) => {
  const repo = makeRepo(t);
  repo.write("insforge-src/shared/example.mjs", "export const example = 1;\n");
  const before = repo.commit();
  fs.mkdirSync(path.join(repo.cwd, "docs"));
  repo.git("mv", "insforge-src/shared/example.mjs", "docs/example.mjs");
  const result = repo.runStep(before, repo.commit());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "functions=true\ndashboard=false\n");
});

test("release step: an unreadable range fails instead of skipping the gate", (t) => {
  const repo = makeRepo(t);
  const result = repo.runStep("1".repeat(40), repo.git("rev-parse", "HEAD"));
  assert.notEqual(result.status, 0);
  assert.equal(result.output, "");
});

test("every path the gate references is tracked in this repository", () => {
  for (const [area, entries] of Object.entries(AREAS)) {
    assert.ok(entries.length > 0, `${area} has no paths`);
    for (const entry of entries) {
      assert.ok(
        TRACKED.some((file) => matches(file, entry) && fs.existsSync(path.join(ROOT, file))),
        `${SCRIPT} references ${entry} for "${area}", but no such path is in the repository`,
      );
    }
  }
  const scripts = STEP.run.match(/[\w./-]+\.cjs/g);
  assert.deepEqual(scripts, [SCRIPT]);
  assert.ok(fs.existsSync(path.join(ROOT, SCRIPT)));
});

test("the step result reaches the human approval job, and publishing waits for it", () => {
  const { changes, "mcp-confirmation": confirm, "mcp-skip": skip, "npm-publish": publish } =
    WORKFLOW.jobs;
  assert.deepEqual(
    changes.outputs,
    Object.fromEntries(
      Object.keys(AREAS).map((area) => [area, `\${{ steps.${STEP.id}.outputs.${area} }}`]),
    ),
  );
  assert.equal(confirm.if, "needs.changes.outputs.functions == 'true'");
  assert.equal(confirm.environment.name, "insforge-mcp");
  assert.equal(skip.if, "needs.changes.outputs.functions == 'false'");
  for (const job of [confirm, skip, publish]) assert.ok(job.needs.includes("changes"));
  for (const [value, job] of [["true", "mcp-confirmation"], ["false", "mcp-skip"]]) {
    assert.ok(publish.needs.includes(job));
    assert.ok(
      publish.if.includes(
        `(needs.changes.outputs.functions == '${value}' && needs.${job}.result == 'success')`,
      ),
      `npm-publish must wait for ${job} when functions=${value}`,
    );
  }
});

test("each tracked backend source triggers alone; docs and dashboard files never do", () => {
  const count = { "insforge-src/": 0, "docs/": 0, "dashboard/": 0 };
  for (const file of TRACKED) {
    const prefix = Object.keys(count).find((candidate) => file.startsWith(candidate));
    if (!prefix) continue;
    count[prefix] += 1;
    assert.equal(detectAreas([file]).functions, prefix === "insforge-src/", file);
  }
  for (const [prefix, n] of Object.entries(count)) assert.ok(n > 0, `no tracked files in ${prefix}`);
});

test("property: functions triggers exactly when a change set contains a backend path", () => {
  const backend = [
    "insforge-src/functions-esm/a.js",
    "insforge-src/shared/b.mjs",
    "insforge-functions/a.js",
    "scripts/build-insforge-functions.cjs",
  ];
  const other = [
    "docs/insforge-src/a.md",
    "dashboard/insforge-functions/a.js",
    "insforge-src-old/a.js",
    "scripts/build-insforge-functions.cjs.md",
    "src/lib/rollout.js",
    "README.md",
  ];
  const pool = [...backend, ...other];
  const holds = (files) =>
    detectAreas(files).functions === files.some((file) => backend.includes(file));

  const seed = 0xdeb109;
  let state = seed;
  const next = (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
  for (let i = 0; i < 500; i += 1) {
    let files = Array.from({ length: next(8) }, () => pool[next(pool.length)]);
    if (holds(files)) continue;
    for (let at = 0; at < files.length; ) {
      const smaller = files.filter((_, index) => index !== at);
      if (holds(smaller)) at += 1;
      else files = smaller;
    }
    assert.fail(`seed=${seed} iteration=${i} minimal input=${JSON.stringify(files)}`);
  }
});
