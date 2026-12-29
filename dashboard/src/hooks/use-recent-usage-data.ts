import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { readDashboardCache as readCache } from "../lib/dashboard-cache";
import { isMockEnabled } from "../lib/mock-data";
import { getLocalDayKey, getTimeZoneCacheKey } from "../lib/timezone";
import { getUsageSummary } from "../lib/vibeusage-api";
import { useDashboardResource } from "./use-dashboard-resource";

export function useRecentUsageData({
  baseUrl,
  accessToken,
  guestAllowed = false,
  cacheKey,
  timeZone,
  tzOffsetMinutes,
  now,
}: any = {}) {
  const mockEnabled = isMockEnabled();
  const cacheAllowed = !guestAllowed;
  const anchorDay = getLocalDayKey({
    timeZone,
    offsetMinutes: tzOffsetMinutes,
    date: now || new Date(),
  });

  const { data, ...status } = useDashboardResource<{ rolling: any }>({
    scope: "recentUsage",
    segments: [anchorDay, getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes })],
    baseUrl,
    cacheKey,
    accessToken,
    cacheAllowed,
    enabled: isAccessTokenReady(accessToken) || guestAllowed || mockEnabled,
    readSaved: (storageKey) => {
      if (cacheAllowed) return readCache(storageKey, (saved) => Boolean(saved?.rolling));
      return null;
    },
    load: async (signal) => {
      const resolvedToken = await resolveAuthAccessToken(accessToken);
      if (!resolvedToken && !mockEnabled) return;
      const response = await getUsageSummary({
        baseUrl,
        accessToken: resolvedToken,
        from: anchorDay,
        to: anchorDay,
        timeZone,
        tzOffsetMinutes,
        signal,
        rolling: true,
      });
      return { rolling: response?.rolling || null };
    },
  });

  return { rolling: data?.rolling ?? null, ...status };
}
