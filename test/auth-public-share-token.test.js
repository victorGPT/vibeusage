const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const { getAccessContext } = require("../insforge-src/functions-esm/shared/auth.js");

if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

const BASE_URL = "http://insforge:7130";
const JWT_SECRET = "jwt_secret_test";
const ANON_KEY = "anon_test_123";
const SERVICE_ROLE_KEY = "srk_test_123";
const SHARE_USER_ID = "11111111-2222-3333-4444-555555555555";

function setDenoEnv() {
  const env = {
    INSFORGE_JWT_SECRET: JWT_SECRET,
    INSFORGE_ANON_KEY: ANON_KEY,
    INSFORGE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
  };
  globalThis.Deno = {
    env: {
      get(key) {
        return Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
      },
    },
  };
}

test("getAccessContext skips public view lookup for invalid share token", async () => {
  setDenoEnv();
  const authCore = globalThis.__vibeusageAuthCore;
  const createUserEdgeClient = () => ({
    auth: {
      getCurrentUser: async () => ({ data: { user: null }, error: { message: "User missing" } }),
    },
  });

  let publicCalls = 0;
  const request = (isPublicShareToken) =>
    authCore.getAccessContext({
      baseUrl: BASE_URL,
      bearer: "not-a-token",
      allowPublic: true,
      jwtSecret: JWT_SECRET,
      createUserEdgeClient,
      isPublicShareToken,
      resolvePublicView: async () => {
        publicCalls += 1;
        return { ok: true, edgeClient: {}, userId: "user" };
      },
    });

  const res = await request(() => false);
  assert.equal(res.ok, false);
  assert.equal(publicCalls, 0);

  // The same request does reach the lookup once the token check passes.
  assert.equal((await request(() => true)).ok, true);
  assert.equal(publicCalls, 1);
});

test("shipped getAccessContext queries public views only for well-formed share tokens", async () => {
  setDenoEnv();
  const tables = [];
  const original = globalThis.createClient;
  globalThis.createClient = () => ({
    auth: {
      getCurrentUser: async () => ({ data: { user: null }, error: { message: "User missing" } }),
    },
    database: {
      from: (table) => {
        tables.push(table);
        const query = {
          select: () => query,
          eq: () => query,
          is: () => query,
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return query;
      },
    },
  });

  try {
    const invalid = await getAccessContext({
      baseUrl: BASE_URL,
      bearer: "not-a-token",
      allowPublic: true,
    });
    assert.equal(invalid.ok, false);
    assert.deepEqual(tables, []);

    const unknown = await getAccessContext({
      baseUrl: BASE_URL,
      bearer: `pv1-${SHARE_USER_ID}`,
      allowPublic: true,
    });
    assert.equal(unknown.ok, false);
    assert.ok(tables.includes("vibeusage_public_views"));
  } finally {
    globalThis.createClient = original;
  }
});
