import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { readDashboardCache as readCache } from "../lib/dashboard-cache";
import { isMockEnabled } from "../lib/mock-data";
import { getTimeZoneCacheKey } from "../lib/timezone";
import { getUsageSummary } from "../lib/vibeusage-api";
import { useDashboardResource } from "./use-dashboard-resource";

// Totals for the selected period. The day-by-day rows belong to useTrendData.
export function useUsageData({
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

  const { data, ...status } = useDashboardResource<{ summary: any }>({
    scope: "usage",
    segments: [from, to, "summary", getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes })],
    baseUrl,
    cacheKey,
    accessToken,
    cacheAllowed,
    enabled: isAccessTokenReady(accessToken) || guestAllowed || mockEnabled,
    readSaved: (storageKey) => {
      if (cacheAllowed) return readCache(storageKey, (saved) => Boolean(saved?.summary));
      return null;
    },
    load: async (signal) => {
      const resolvedToken = await resolveAuthAccessToken(accessToken);
      if (!resolvedToken && !mockEnabled) return;
      const response = await getUsageSummary({
        baseUrl,
        accessToken: resolvedToken,
        from,
        to,
        timeZone,
        tzOffsetMinutes,
        signal,
      });
      return { summary: response?.totals || null };
    },
  });

  return { summary: data?.summary ?? null, ...status };
}
