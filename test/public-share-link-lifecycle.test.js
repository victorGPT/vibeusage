// Lifecycle of public share links, driven through the shipped edge functions against an in-memory
// table that enforces the production constraints (user_id primary key, token_hash unique + not null).
// Replay one generated sequence with VIBEUSAGE_PROPERTY_SEED=<seed>.

const assert = require("node:assert/strict");
const { createHash, createHmac, webcrypto } = require("node:crypto");
const { test, before, beforeEach, afterEach } = require("node:test");
const { loadEdgeFunction } = require("../scripts/lib/load-edge-function.cjs");

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const JWT_SECRET = "jwt_secret_test";
const SERVICE_ROLE_KEY = "srk_test_123";
const TABLE = "vibeusage_public_views";
const USERS = [
  "11111111-2222-4333-8444-555555555555",
  "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  "99999999-8888-4777-8666-555555555555",
];

let visibility;
let profile;
let status;
let usage;
let db;
let env;
let logs;
let saved;

before(async () => {
  visibility = await loadEdgeFunction("vibeusage-public-visibility");
  profile = await loadEdgeFunction("vibeusage-public-view-profile");
  status = await loadEdgeFunction("vibeusage-public-view-status");
  usage = await loadEdgeFunction("vibeusage-usage-daily");
});

beforeEach(() => {
  saved = { Deno: globalThis.Deno, createClient: globalThis.createClient, log: console.log };
  env = {
    INSFORGE_JWT_SECRET: JWT_SECRET,
    INSFORGE_ANON_KEY: "anon_test_123",
    INSFORGE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
  };
  globalThis.Deno = { env: { get: (key) => env[key] } };
  logs = [];
  console.log = (...args) => logs.push(args.join(" "));
  db = createDb();
  globalThis.createClient = ({ edgeFunctionToken }) => ({
    database: { from: (table) => db.from(table, edgeFunctionToken) },
  });
});

afterEach(() => {
  globalThis.Deno = saved.Deno;
  globalThis.createClient = saved.createClient;
  console.log = saved.log;
});

// ---------------------------------------------------------------- in-memory database

function createDb() {
  const views = new Map();
  const queries = [];
  const state = { views, queries, failReads: false };

  function write(row) {
    if (typeof row.token_hash !== "string") return { message: "token_hash must not be null" };
    for (const other of views.values()) {
      if (other.user_id !== row.user_id && other.token_hash === row.token_hash) {
        return { message: "duplicate token_hash" };
      }
    }
    views.set(row.user_id, { ...row });
    return null;
  }

  state.from = (table, bearer) => {
    const caller = bearer === env.INSFORGE_SERVICE_ROLE_KEY ? null : jwtSubject(bearer);
    const filters = [];
    let run = () => ({ data: rows(), error: null });

    function rows() {
      let all = [];
      if (table === TABLE) all = [...views.values()].filter((row) => !caller || row.user_id === caller);
      if (table === "vibeusage_user_settings") {
        all = USERS.map((user_id) => ({ user_id, leaderboard_public: true }));
      }
      if (table === "users") all = USERS.map((id) => ({ id, nickname: `nick-${id}` }));
      return all.filter((row) => filters.every((matches) => matches(row)));
    }

    const methods = {
      eq(column, value) {
        queries.push(`${table}?${column}=eq.${value}`);
        filters.push((row) => row[column] === value);
        return query;
      },
      is(column, value) {
        filters.push((row) => (row[column] ?? null) === value);
        return query;
      },
      not(column, operator, value) {
        assert.equal(operator, "is");
        filters.push((row) => (row[column] ?? null) !== value);
        return query;
      },
      update(values) {
        run = () => {
          for (const row of rows()) {
            const error = write({ ...row, ...values });
            if (error) return { data: null, error };
          }
          return { data: null, error: null };
        };
        return query;
      },
      upsert(list, options) {
        assert.equal(options.onConflict, "user_id");
        run = () => {
          for (const row of list) {
            assert.equal(row.user_id, caller, "row level security");
            if (options.ignoreDuplicates && views.has(row.user_id)) continue;
            const error = write({ ...views.get(row.user_id), ...row });
            if (error) return { data: null, error };
          }
          return { data: null, error: null };
        };
        return query;
      },
      async maybeSingle() {
        if (state.failReads && table === TABLE) {
          return { data: null, error: { message: "read failed" } };
        }
        return { data: rows()[0] ?? null, error: null };
      },
      then(resolve, reject) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    // Filters only the usage endpoint adds (gte, order, range, ...) do not matter here.
    const query = new Proxy(methods, { get: (target, key) => target[key] ?? (() => query) });
    return query;
  };
  return state;
}

function seedLegacy(userId, { active }) {
  db.views.set(userId, {
    user_id: userId,
    token_hash: createHash("sha256").update(legacyToken(userId)).digest("hex"),
    revoked_at: active ? null : "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });
}

function legacyToken(userId) {
  return `pv1-${userId}`;
}

// ---------------------------------------------------------------- requests

function jwt(userId) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: userId, exp: 4102444800 })}`;
  return `${body}.${createHmac("sha256", JWT_SECRET).update(body).digest("base64url")}`;
}

function jwtSubject(bearer) {
  return JSON.parse(Buffer.from(bearer.split(".")[1], "base64url")).sub;
}

async function call(fn, bearer, { method = "GET", body, search = "" } = {}) {
  const res = await fn(
    new Request(`http://localhost/functions/test${search}`, {
      method,
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

const setSharing = (userId, enabled) =>
  call(visibility, jwt(userId), { method: "POST", body: { enabled } });
const readSharing = (userId) => call(visibility, jwt(userId));
const open = (token) => call(profile, token);

async function assertOpens(token, userId) {
  const page = await open(token);
  assert.equal(page.status, 200);
  assert.equal(page.body.display_name, `nick-${userId}`);
}

async function assertRejected(token) {
  assert.equal((await open(token)).status, 401, `must not open: ${token}`);
}

// ---------------------------------------------------------------- properties

function rng(seed) {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}

async function runSequence(seed) {
  const int = rng(seed);
  db.views.clear();
  const live = new Map(); // user -> the one link that must work
  const issued = new Map(); // every link that ever existed -> its owner

  for (const userId of USERS) {
    issued.set(legacyToken(userId), userId);
    const start = int(3);
    if (start > 0) seedLegacy(userId, { active: start === 1 });
    if (start === 1) live.set(userId, legacyToken(userId));
  }

  const trace = [];
  try {
    for (let step = 0; step < 14; step += 1) {
      const userId = USERS[int(USERS.length)];
      const op = ["on", "off", "read"][int(3)];
      trace.push(`${op}:${USERS.indexOf(userId)}`);
      const res = op === "read" ? await readSharing(userId) : await setSharing(userId, op === "on");
      assert.equal(res.status, 200);

      if (op === "off") live.delete(userId);
      if (op === "on" && !live.has(userId)) {
        const token = res.body.share_token;
        assert.equal(typeof token, "string");
        assert.equal(issued.has(token), false, "switching on must create a never-seen link");
        for (const id of USERS) assert.equal(token.includes(id), false);
        issued.set(token, userId);
        live.set(userId, token);
      }
      assert.equal(res.body.enabled, live.has(userId));
      assert.equal(res.body.share_token, live.get(userId) ?? null);
      assert.equal((await call(status, jwt(userId))).body.enabled, live.has(userId));

      for (const [token, owner] of issued) {
        if (live.get(owner) === token) await assertOpens(token, owner);
        else await assertRejected(token);
      }
    }
  } catch (error) {
    error.message = `seed ${seed} [${trace.join(" ")}]: ${error.message}`;
    throw error;
  }
}

test("any on/off/read sequence: each off->on is a new link and only the live link opens", async () => {
  const replay = process.env.VIBEUSAGE_PROPERTY_SEED;
  const seeds = replay ? [Number(replay)] : Array.from({ length: 150 }, (_, i) => 20260000 + i);
  for (const seed of seeds) await runSequence(seed);
});

test("usage endpoints accept the live link and reject closed ones", async () => {
  const search = "?from=2026-01-01&to=2026-01-02";
  const first = (await setSharing(USERS[0], true)).body.share_token;
  assert.equal((await call(usage, first, { search })).status, 200);
  await setSharing(USERS[0], false);
  assert.equal((await call(usage, first, { search })).status, 401);
  const second = (await setSharing(USERS[0], true)).body.share_token;
  assert.equal((await call(usage, first, { search })).status, 401);
  assert.equal((await call(usage, legacyToken(USERS[0]), { search })).status, 401);
  assert.equal((await call(usage, second, { search })).status, 200);
});

test("changing any single character of a live link is rejected", async () => {
  const token = (await setSharing(USERS[0], true)).body.share_token;
  await assertOpens(token, USERS[0]);
  for (let i = 0; i < token.length; i += 1) {
    const replacement = token[i] === "0" ? "1" : "0";
    await assertRejected(token.slice(0, i) + replacement + token.slice(i + 1));
  }
});

test("malformed links are rejected", async () => {
  const token = (await setSharing(USERS[0], true)).body.share_token;
  for (const bad of [
    "pv2-",
    token.slice(0, -1),
    `${token}0`,
    token.toUpperCase(),
    token.replace("pv2-", "pv1-"),
    token.replace("pv2-", ""),
    db.views.get(USERS[0]).token_hash,
    `pv1-${USERS[0]}`,
    `pv2-${USERS[0]}`,
    "a".repeat(64),
  ]) {
    await assertRejected(bad);
  }
});

test("a link is bound to its user even if another row holds the same stored value", async () => {
  const token = (await setSharing(USERS[0], true)).body.share_token;
  const row = db.views.get(USERS[0]);
  db.views.clear();
  db.views.set(USERS[1], { ...row, user_id: USERS[1] });
  await assertRejected(token);
});

test("the stored row does not contain the link, and another signing key rejects it", async () => {
  const token = (await setSharing(USERS[0], true)).body.share_token;
  assert.equal(JSON.stringify(db.views.get(USERS[0])).includes(token.slice(-32)), false);
  env.INSFORGE_SERVICE_ROLE_KEY = "another_key";
  await assertRejected(token);
});

test("concurrent switch-on requests agree on one live link", async () => {
  for (const reopened of [false, true]) {
    if (reopened) await setSharing(USERS[0], false);
    const replies = await Promise.all(Array.from({ length: 4 }, () => setSharing(USERS[0], true)));
    const tokens = new Set(replies.map((reply) => reply.body.share_token));
    assert.equal(tokens.size, 1);
    await assertOpens([...tokens][0], USERS[0]);
  }
});

test("without the signing key nothing is issued or opened, but sharing can be switched off", async () => {
  const token = (await setSharing(USERS[0], true)).body.share_token;
  seedLegacy(USERS[2], { active: true });
  delete env.INSFORGE_SERVICE_ROLE_KEY;

  const on = await setSharing(USERS[1], true);
  assert.equal(on.status, 500);
  assert.equal("share_token" in on.body, false);
  assert.equal(db.views.has(USERS[1]), false);
  assert.equal((await readSharing(USERS[0])).status, 500);
  await assertRejected(token);
  await assertRejected(legacyToken(USERS[2]));

  const off = await setSharing(USERS[0], false);
  assert.equal(off.status, 200);
  assert.deepEqual([off.body.enabled, off.body.share_token], [false, null]);
});

test("a failed read is reported instead of claiming sharing is off", async () => {
  await setSharing(USERS[0], true);
  db.failReads = true;
  assert.equal((await readSharing(USERS[0])).status, 500);
  assert.equal((await setSharing(USERS[0], true)).status, 500);
});

test("usable links never reach logs or database query filters", async () => {
  const token = (await setSharing(USERS[0], true)).body.share_token;
  await readSharing(USERS[0]);
  await assertOpens(token, USERS[0]);
  await setSharing(USERS[0], false);
  await assertRejected(token);
  assert.ok(logs.length >= 5);
  assert.ok(db.queries.some((entry) => entry.includes("token_hash=eq.")));
  for (const entry of [...logs, ...db.queries]) assert.equal(entry.includes(token), false);
});
