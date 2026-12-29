type AnyRecord = Record<string, any>;

// Every panel that saves its last answer in the browser. A scope has to be listed here to get a key,
// so clearDashboardCaches cannot miss one.
const SCOPES = ["usage", "trend", "modelBreakdown", "recentUsage", "heatmap"] as const;
export type DashboardCacheScope = (typeof SCOPES)[number];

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
    storage.setItem(storageKey, nextPayload);
  } catch (_error) {
    // Full: entries for past days pile up and are never read again, so drop them all and start over.
    clearDashboardCaches();
    try {
      storage.setItem(storageKey, nextPayload);
    } catch (_retryError) {
      // Storage is unavailable; the panels work without it.
    }
  }
}

// Drops every saved panel, or every one that belongs to an account other than `keep`.
export function clearDashboardCaches({ keep }: { keep?: unknown } = {}) {
  const storage = getStorage();
  if (!storage) return;
  const kept = accountPart(keep);
  try {
    for (const key of Object.keys(storage)) {
      const [app, scope, account] = key.split(".");
      if (app !== "vibeusage" || !SCOPES.includes(scope as DashboardCacheScope)) continue;
      if (!kept || account !== kept) storage.removeItem(key);
    }
  } catch (_error) {
    // ignore remove errors
  }
}
