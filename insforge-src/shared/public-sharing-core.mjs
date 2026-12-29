"use strict";

import "./crypto-core.mjs";

const CORE_KEY = "__vibeusagePublicSharingCore";
const cryptoCore = globalThis.__vibeusageCryptoCore;
if (!cryptoCore) throw new Error("crypto core not initialized");

// A share link is `pv2-<nonce><mac>`. Every off -> on transition stores a fresh random nonce in
// vibeusage_public_views.token_hash as `pv2:<nonce>`; mac = HMAC(service role key, user id + nonce).
// The owner's current link can therefore be rebuilt on every read, while neither the database row
// nor a logged lookup (`token_hash=eq.pv2:<nonce>`) is enough to open the page.
//
// Rows whose token_hash has no `pv2:` prefix were switched on before this scheme. Their
// `pv1-<user id>` link works until sharing is switched off; switching on again replaces it.
const NONCE_PREFIX = "pv2:";
const NONCE_BYTES = 16;
const SHARE_TOKEN_RE = /^pv2-([0-9a-f]{32})([0-9a-f]{32})$/;
const LEGACY_TOKEN_RE =
  /^pv1-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function createStoredNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  return NONCE_PREFIX + cryptoCore.toHex(bytes);
}

function requireSigningKey(signingKey) {
  if (typeof signingKey !== "string" || signingKey.length === 0) {
    throw new Error("Share link signing key is not configured");
  }
  return signingKey;
}

async function buildShareToken({ row, signingKey }) {
  const key = requireSigningKey(signingKey);
  const stored = String(row.token_hash ?? "");
  if (!stored.startsWith(NONCE_PREFIX)) return `pv1-${row.user_id}`;
  const nonce = stored.slice(NONCE_PREFIX.length);
  const mac = await cryptoCore.hmacSha256Hex(key, `vibeusage-share-link:v2:${row.user_id}:${nonce}`);
  return `pv2-${nonce}${mac.slice(0, 32)}`;
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function normalizeUpdatedAt(value) {
  return typeof value === "string" ? value : null;
}

// Returns the row lookup for a well-formed token, or null.
function parseShareToken(value) {
  if (typeof value !== "string") return null;
  const current = value.match(SHARE_TOKEN_RE);
  if (current) return { column: "token_hash", value: NONCE_PREFIX + current[1] };
  const legacy = value.match(LEGACY_TOKEN_RE);
  if (legacy) return { column: "user_id", value: legacy[1] };
  return null;
}

function isPublicShareToken(value) {
  return Boolean(parseShareToken(value));
}

async function resolvePublicUserId({ dbClient, shareToken, signingKey }) {
  const lookup = parseShareToken(shareToken);
  if (!lookup) return null;

  const { data, error } = await dbClient.database
    .from("vibeusage_public_views")
    .select("user_id,token_hash")
    .eq(lookup.column, lookup.value)
    .is("revoked_at", null)
    .maybeSingle();

  if (error || !data?.user_id) return null;
  const currentToken = await buildShareToken({ row: data, signingKey });
  return constantTimeEqual(currentToken, shareToken) ? data.user_id : null;
}

async function resolvePublicView({
  baseUrl,
  shareToken,
  serviceRoleKey,
  anonKey,
  createServiceClient,
} = {}) {
  if (!isPublicShareToken(shareToken)) {
    return { ok: false, edgeClient: null, userId: null };
  }
  if (typeof serviceRoleKey !== "string" || serviceRoleKey.length === 0) {
    return { ok: false, edgeClient: null, userId: null };
  }
  if (typeof createServiceClient !== "function") {
    return { ok: false, edgeClient: null, userId: null };
  }

  const dbClient = await createServiceClient({
    baseUrl,
    anonKey: anonKey || serviceRoleKey,
    edgeFunctionToken: serviceRoleKey,
  });
  const resolvedUserId = await resolvePublicUserId({
    dbClient,
    shareToken,
    signingKey: serviceRoleKey,
  });
  if (!resolvedUserId) {
    return { ok: false, edgeClient: null, userId: null };
  }

  const { data: settings, error: settingsErr } = await dbClient.database
    .from("vibeusage_user_settings")
    .select("leaderboard_public")
    .eq("user_id", resolvedUserId)
    .maybeSingle();

  if (settingsErr || settings?.leaderboard_public !== true) {
    return { ok: false, edgeClient: null, userId: null };
  }

  return { ok: true, edgeClient: dbClient, userId: resolvedUserId };
}

async function getPublicVisibilityState({ edgeClient, userId, signingKey }) {
  const { data, error } = await edgeClient.database
    .from("vibeusage_public_views")
    .select("user_id,token_hash,revoked_at,updated_at")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error(error.message || "Failed to read public visibility row");

  const enabled = Boolean(data && !data.revoked_at);
  return {
    enabled,
    updated_at: normalizeUpdatedAt(data?.updated_at),
    share_token: enabled ? await buildShareToken({ row: data, signingKey }) : null,
  };
}

async function setPublicVisibilityState({ edgeClient, userId, enabled, nowIso, signingKey } = {}) {
  if (!edgeClient) throw new TypeError("edgeClient is required");
  if (typeof userId !== "string" || userId.trim().length === 0) {
    throw new TypeError("userId is required");
  }
  if (typeof enabled !== "boolean") {
    throw new TypeError("enabled must be boolean");
  }

  if (enabled) {
    requireSigningKey(signingKey);
    await enablePublicVisibility({ edgeClient, userId, nowIso });
  } else {
    await disablePublicVisibility({ edgeClient, userId, nowIso });
  }

  return getPublicVisibilityState({ edgeClient, userId, signingKey });
}

// Both statements leave an active row untouched, so repeated or concurrent "on" requests all end up
// with the one link that is live.
async function enablePublicVisibility({ edgeClient, userId, nowIso }) {
  const activeRow = {
    token_hash: createStoredNonce(),
    revoked_at: null,
    updated_at: typeof nowIso === "string" && nowIso ? nowIso : new Date().toISOString(),
  };

  const { error: updateErr } = await edgeClient.database
    .from("vibeusage_public_views")
    .update(activeRow)
    .eq("user_id", userId)
    .not("revoked_at", "is", null);
  if (updateErr) throw new Error(updateErr.message || "Failed to update public visibility row");

  const { error: insertErr } = await edgeClient.database
    .from("vibeusage_public_views")
    .upsert([{ user_id: userId, ...activeRow }], { onConflict: "user_id", ignoreDuplicates: true });
  if (insertErr) throw new Error(insertErr.message || "Failed to insert public visibility row");
}

async function disablePublicVisibility({ edgeClient, userId, nowIso }) {
  const updatedAt = typeof nowIso === "string" && nowIso ? nowIso : new Date().toISOString();

  const { error } = await edgeClient.database
    .from("vibeusage_public_views")
    .update({ revoked_at: updatedAt, updated_at: updatedAt })
    .eq("user_id", userId);

  if (error) throw new Error(error.message || "Failed to revoke public visibility row");
}

if (!globalThis[CORE_KEY]) {
  Object.defineProperty(globalThis, CORE_KEY, {
    value: {
      isPublicShareToken,
      resolvePublicView,
      getPublicVisibilityState,
      setPublicVisibilityState,
    },
    configurable: true,
    enumerable: false,
    writable: false,
  });
}
