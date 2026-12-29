import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildDashboardCacheKey,
  resolveDashboardCacheHost,
  writeDashboardCache,
  type DashboardCacheScope,
} from "../lib/dashboard-cache";
import { isMockEnabled } from "../lib/mock-data";

type ResourceState<T> = {
  key: string | null;
  data: T | null;
  // "cache" is a saved answer, or one the last refresh failed to replace; "edge" is this load's own.
  source: "edge" | "cache";
  fetchedAt: string | null;
  busy: boolean;
  error: string | null;
};

type ResourceOptions<T> = {
  scope: DashboardCacheScope;
  // Everything the request depends on besides the account and the backend.
  segments: unknown[];
  baseUrl?: unknown;
  // The signed-in account. Without one (a public link) nothing is saved.
  cacheKey?: unknown;
  accessToken?: unknown;
  cacheAllowed: boolean;
  enabled: boolean;
  readSaved: (storageKey: string | null) => (T & { fetchedAt?: string }) | null;
  // Resolves to nothing when there is no token to ask with.
  load: (signal: AbortSignal) => Promise<T | undefined | void>;
};

const providerIds = new WeakMap<object, number>();
let providerCount = 0;

// Who the data belongs to. A refreshed token for the same account is still the same account.
function accountOf(cacheKey: unknown, accessToken: any) {
  if (cacheKey) return ["account", String(cacheKey)];
  const token = typeof accessToken === "string" ? accessToken : accessToken?.accessToken;
  if (typeof token === "string") return ["token", token];
  if (!accessToken) return ["none"];
  if (!providerIds.has(accessToken)) providerIds.set(accessToken, (providerCount += 1));
  return ["provider", providerIds.get(accessToken)];
}

const IDLE = { key: null, data: null, source: "edge", fetchedAt: null, busy: false, error: null } as const;

/**
 * One panel's data: the saved answer on the first frame, then the backend's.
 *
 * State is only ever read under the key it was stored with (account, backend, request), so a new
 * account or period starts from its own saved answer or from nothing. One request runs at a time and
 * only the newest may store its result: a new key, a manual refresh and unmounting all abort it.
 */
export function useDashboardResource<T extends object>({
  scope,
  segments,
  baseUrl,
  cacheKey,
  accessToken,
  cacheAllowed,
  enabled,
  readSaved,
  load,
}: ResourceOptions<T>) {
  const mockEnabled = isMockEnabled();
  const mayStore = cacheAllowed && !mockEnabled;
  const storageKey = mayStore ? buildDashboardCacheKey({ scope, cacheKey, baseUrl, segments }) : null;
  const key = enabled
    ? JSON.stringify([
        ...accountOf(cacheKey, accessToken),
        cacheAllowed,
        mockEnabled,
        resolveDashboardCacheHost(baseUrl),
        ...segments,
      ])
    : null;

  // The key covers everything these read, except a token that changed for the same account.
  const latest = useRef({ readSaved, load, storageKey });
  latest.current = { readSaved, load, storageKey };

  const initial = useMemo<ResourceState<T>>(() => {
    if (key === null) return IDLE;
    const saved = latest.current.storageKey ? latest.current.readSaved(latest.current.storageKey) : null;
    return {
      key,
      data: saved,
      source: saved ? "cache" : "edge",
      fetchedAt: saved?.fetchedAt ?? null,
      busy: true,
      error: null,
    };
  }, [key]);
  const [stored, setStored] = useState<ResourceState<T>>(initial);
  const state = stored.key === key ? stored : initial;

  const activeKey = useRef<string | null>(null);
  const running = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (key === null || activeKey.current !== key) return;
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    const update = (change: (current: ResourceState<T>) => Partial<ResourceState<T>>) =>
      setStored((previous) => {
        const current = previous.key === key ? previous : initial;
        return { ...current, ...change(current) };
      });

    update(() => ({ busy: true, error: null }));
    try {
      const data = await latest.current.load(controller.signal);
      if (controller.signal.aborted) return;
      if (!data) {
        update(() => ({ busy: false }));
        return;
      }
      const fetchedAt = new Date().toISOString();
      update(() => ({ data, source: "edge", fetchedAt, busy: false }));
      writeDashboardCache(latest.current.storageKey, { ...data, fetchedAt });
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = (error as any)?.message || String(error);
      // Keep what is on screen and mark it old; only an empty panel reports the error.
      update((current) => ({
        busy: false,
        source: current.data ? "cache" : "edge",
        error: current.data ? null : message,
      }));
    }
  }, [initial, key]);

  useEffect(() => {
    activeKey.current = key;
    setStored(initial);
    refresh();
    return () => {
      activeKey.current = null;
      running.current?.abort();
    };
  }, [initial, key, refresh]);

  return {
    data: state.data,
    source: mockEnabled ? "mock" : state.source,
    fetchedAt: state.fetchedAt,
    loading: state.busy && !state.data,
    refreshing: state.busy && Boolean(state.data),
    error: state.error,
    refresh,
  };
}
