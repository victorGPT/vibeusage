const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");

if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

const BASE_URL = "http://insforge:7130";
const SERVICE_ROLE_KEY = "srk_test_123";
const ANON_KEY = "anon_test_123";
const USER_ID = "11111111-2222-3333-4444-555555555555";

function setDenoEnv(env = {}) {
  const merged = {
    INSFORGE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
    INSFORGE_ANON_KEY: ANON_KEY,
    ...env,
  };
  globalThis.Deno = {
    env: {
      get(key) {
        return Object.prototype.hasOwnProperty.call(merged, key) ? merged[key] : undefined;
      },
    },
  };
}

function makeClient({ leaderboardPublic }) {
  return ({ edgeFunctionToken }) => {
    assert.equal(edgeFunctionToken, SERVICE_ROLE_KEY);

    return {
      database: {
        from: (table) => {
          if (table === "vibeusage_public_views") {
            return {
              select: () => ({
                eq: () => ({
                  is: () => ({
                    maybeSingle: async () => ({
                      data: { user_id: USER_ID, token_hash: "a".repeat(64) },
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }

          if (table === "vibeusage_user_settings") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data:
                      leaderboardPublic == null
                        ? null
                        : { leaderboard_public: Boolean(leaderboardPublic) },
                    error: null,
                  }),
                }),
              }),
            };
          }

          throw new Error(`Unexpected table: ${String(table)}`);
        },
      },
    };
  };
}

test("resolvePublicView requires leaderboard_public enabled", async () => {
  setDenoEnv();

  const original = globalThis.createClient;
  globalThis.createClient = makeClient({ leaderboardPublic: false });
  try {
    const { resolvePublicView } = require("../insforge-src/functions-esm/shared/public-view.js");
    const res = await resolvePublicView({
      baseUrl: BASE_URL,
      shareToken: `pv1-${USER_ID}`,
    });
    assert.equal(res.ok, false);
  } finally {
    globalThis.createClient = original;
  }
});

test("resolvePublicView succeeds when leaderboard_public is true", async () => {
  setDenoEnv();

  const original = globalThis.createClient;
  globalThis.createClient = makeClient({ leaderboardPublic: true });
  try {
    const { resolvePublicView } = require("../insforge-src/functions-esm/shared/public-view.js");
    const res = await resolvePublicView({
      baseUrl: BASE_URL,
      shareToken: `pv1-${USER_ID}`,
    });
    assert.equal(res.ok, true);
    assert.equal(res.userId, USER_ID);
  } finally {
    globalThis.createClient = original;
  }
});
