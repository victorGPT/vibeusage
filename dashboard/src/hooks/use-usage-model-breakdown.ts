import { useMemo } from "react";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { readDashboardCache as readCache } from "../lib/dashboard-cache";
import { isMockEnabled } from "../lib/mock-data";
import { hydrateModelBreakdownDisplayModels } from "../lib/model-breakdown";
import { getTimeZoneCacheKey } from "../lib/timezone";
import { getUsageModelBreakdown } from "../lib/vibeusage-api";
import { useDashboardResource } from "./use-dashboard-resource";

export function useUsageModelBreakdown({
  baseUrl,
  accessToken,
  guestAllowed = false,
  from,
  to,
  cacheKey,
  timeZone,
  tzOffsetMinutes,
}: any = {}) {
  const mockEnabled = isMockEnabled();
  const cacheAllowed = !guestAllowed;

  const { data, ...status } = useDashboardResource<{ breakdown: any }>({
    scope: "modelBreakdown",
    segments: [from, to, getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes })],
    baseUrl,
    cacheKey,
    accessToken,
    cacheAllowed,
    enabled: isAccessTokenReady(accessToken) || guestAllowed || mockEnabled,
    readSaved: (storageKey) => {
      if (cacheAllowed) return readCache(storageKey, (saved) => Boolean(saved?.breakdown));
      return null;
    },
    load: async (signal) => {
      const resolvedToken = await resolveAuthAccessToken(accessToken);
      if (!resolvedToken && !mockEnabled) return;
      const breakdown = await getUsageModelBreakdown({
        baseUrl,
        accessToken: resolvedToken,
        from,
        to,
        timeZone,
        tzOffsetMinutes,
        signal,
      });
      return { breakdown: breakdown || null };
    },
  });

  const saved = data?.breakdown ?? null;
  const breakdown = useMemo(() => hydrateModelBreakdownDisplayModels(saved), [saved]);
  return { breakdown, ...status };
}
