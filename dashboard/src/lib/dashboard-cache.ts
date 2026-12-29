type AnyRecord = Record<string, any>;

// Every panel that saves its last answer in the browser. A scope has to be listed here to get a key,
// so clearDashboardCaches cannot miss one.
const SCOPES = ["usage", "trend", "modelBreakdown", "recentUsage", "heatmap"] as const;
export type DashboardCacheScope = (typeof SCOPES)[number];

// The one account that may save: the last to sign in, until a sign-out. It is shared by all tabs, so a
// tab still open for an account that signed out or was replaced elsewhere cannot put its figures back.
const OWNER_KEY = "vibeusage.dashboard.cache_owner.v1";

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch (_error) {
    return null;
  }
}

function normalizeSegment(value: unknown) {
  if (value == null) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

export function resolveDashboardCacheHost(baseUrl: any) {
  try {
    const url = new URL(String(baseUrl || ""));
    return url.host || "default";
  } catch (_error) {
    return "default";
  }
}

// The account is one dot-free part of the key, so no account's prefix can match another's entries.
function accountPart(cacheKey: unknown) {
  const account = normalizeSegment(cacheKey);
  return account ? encodeURIComponent(account).replace(/\./g, "%2E") : null;
}

export function buildDashboardCacheKey({
  scope,
  cacheKey,
  baseUrl,
  segments = [],
}: {
  scope: DashboardCacheScope;
  cacheKey?: unknown;
  baseUrl?: unknown;
  segments?: unknown[];
}) {
  const account = accountPart(cacheKey);
  if (!account || !SCOPES.includes(scope)) return null;

  const parts = ["vibeusage", scope, account, resolveDashboardCacheHost(baseUrl)];
  for (const segment of segments) {
    const normalized = normalizeSegment(segment);
    if (normalized) parts.push(normalized);
  }
  return parts.join(".");
}

export function readDashboardCache(storageKey: string | null, validate?: (value: any) => boolean) {
  const storage = getStorage();
  if (!storage || !storageKey) return null;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // A saved answer is always shown with its age, so one without an age is no use.
    if (Number.isNaN(Date.parse(parsed?.fetchedAt))) return null;
    if (typeof validate === "function" && !validate(parsed)) return null;
    return parsed;
  } catch (_error) {
    return null;
  }
}

export function writeDashboardCache(
  storageKey: string | null,
  payload: AnyRecord,
  { source }: AnyRecord = {},
) {
  const storage = getStorage();
  if (!storage || !storageKey) return;
  const cachedAt = new Date().toISOString();
  const nextPayload = JSON.stringify({
    ...payload,
    fetchedAt: typeof payload?.fetchedAt === "string" ? payload.fetchedAt : cachedAt,
    provenance: {
      kind: "cache",
      source: typeof source === "string" && source ? source : "edge",
      cachedAt,
    },
  });
  try {
    if (storage.getItem(OWNER_KEY) !== storageKey.split(".")[2]) return;
    setOrMakeRoom(storage, storageKey, nextPayload);
  } catch (_error) {
    // Storage is unavailable; the panels work without it.
  }
}

function setOrMakeRoom(storage: Storage, key: string, value: string) {
  try {
    storage.setItem(key, value);
  } catch (_error) {
    // Full: entries for past days pile up and are never read again, so drop them all and start over.
    dropEntries(storage);
    storage.setItem(key, value);
  }
}

function dropEntries(storage: Storage, kept: string | null = null) {
  for (const key of Object.keys(storage)) {
    const [app, scope, account] = key.split(".");
    if (app !== "vibeusage" || !SCOPES.includes(scope as DashboardCacheScope)) continue;
    if (!kept || account !== kept) storage.removeItem(key);
  }
}

// On sign-in, `keep` is the account: every other one loses its saved panels and only this one may save.
// Without it, on sign-out, every saved panel goes and nobody may save.
export function clearDashboardCaches({ keep }: { keep?: unknown } = {}) {
  const storage = getStorage();
  if (!storage) return;
  const kept = accountPart(keep);
  try {
    storage.removeItem(OWNER_KEY);
    dropEntries(storage, kept);
    if (kept) setOrMakeRoom(storage, OWNER_KEY, kept);
  } catch (_error) {
    // Storage is unavailable; the panels work without it.
  }
}
