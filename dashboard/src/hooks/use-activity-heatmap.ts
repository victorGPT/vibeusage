import { useMemo } from "react";
import { getHeatmapRangeLocal } from "../lib/activity-heatmap";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { readDashboardCache as readCache } from "../lib/dashboard-cache";
import { isMockEnabled } from "../lib/mock-data";
import { getTimeZoneCacheKey } from "../lib/timezone";
import { getUsageHeatmap } from "../lib/vibeusage-api";
import { useDashboardResource } from "./use-dashboard-resource";

const NO_ROWS: any[] = [];

export function useActivityHeatmap({
  baseUrl,
  accessToken,
  guestAllowed = false,
  weeks = 52,
  weekStartsOn = "sun",
  cacheKey,
  timeZone,
  tzOffsetMinutes,
  now,
}: any = {}) {
  const mockEnabled = isMockEnabled();
  const cacheAllowed = !guestAllowed;
  const range = useMemo(
    () => getHeatmapRangeLocal({ weeks, weekStartsOn, now }),
    [now, weeks, weekStartsOn],
  );

  const { data, ...status } = useDashboardResource<{ heatmap: any }>({
    scope: "heatmap",
    // The end day is left out: yesterday's map is still the right one to show until today's arrives.
    segments: [weeks, weekStartsOn, getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes })],
    baseUrl,
    cacheKey,
    accessToken,
    cacheAllowed,
    enabled: isAccessTokenReady(accessToken) || guestAllowed || mockEnabled,
    readSaved: (storageKey) => {
      if (cacheAllowed) return readCache(storageKey, (saved) => Boolean(saved?.heatmap));
      return null;
    },
    load: async (signal) => {
      const resolvedToken = await resolveAuthAccessToken(accessToken);
      if (!resolvedToken && !mockEnabled) return;
      const heatmap = await getUsageHeatmap({
        baseUrl,
        accessToken: resolvedToken,
        weeks,
        to: range.to,
        weekStartsOn,
        timeZone,
        tzOffsetMinutes,
        signal,
      });
      return { heatmap: heatmap || null };
    },
  });

  return { range, daily: NO_ROWS, heatmap: data?.heatmap ?? null, ...status };
}
