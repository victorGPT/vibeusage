import { useMemo } from "react";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { readDashboardCache as readCache } from "../lib/dashboard-cache";
import { formatDateUTC } from "../lib/date-range";
import { isMockEnabled } from "../lib/mock-data";
import { getLocalDayKey, getTimeZoneCacheKey } from "../lib/timezone";
import { getUsageDaily, getUsageHourly, getUsageMonthly } from "../lib/vibeusage-api";
import { useDashboardResource } from "./use-dashboard-resource";

// Periods drawn by month, and how many months end at `to`.
const MONTHS: Record<string, number> = { year: 12, total: 24 };
type AnyRecord = Record<string, any>;

export function useTrendData({
  baseUrl,
  accessToken,
  guestAllowed = false,
  period,
  from,
  to,
  cacheKey,
  timeZone,
  tzOffsetMinutes,
  now,
}: any = {}) {
  const mockEnabled = isMockEnabled();
  const cacheAllowed = !guestAllowed;
  const months = MONTHS[period];
  const mode = period === "day" ? "hourly" : months ? "monthly" : "daily";
  const zone = getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes });

  const { data, ...status } = useDashboardResource<{ rows: any[]; from: any; to: any }>({
    scope: "trend",
    segments:
      mode === "hourly"
        ? ["hourly", to || from || "day", zone]
        : mode === "monthly"
          ? ["monthly", months, to || "today", zone]
          : ["daily", from, to, zone],
    baseUrl,
    cacheKey,
    accessToken,
    cacheAllowed,
    enabled: isAccessTokenReady(accessToken) || guestAllowed || mockEnabled,
    readSaved: (storageKey) => {
      if (cacheAllowed) return readCache(storageKey, (saved) => Array.isArray(saved?.rows));
      return null;
    },
    load: async (signal) => {
      const resolvedToken = await resolveAuthAccessToken(accessToken);
      if (!resolvedToken && !mockEnabled) return;
      const request = { baseUrl, accessToken: resolvedToken, timeZone, tzOffsetMinutes, signal };
      const response: any =
        mode === "hourly"
          ? await getUsageHourly({ ...request, day: to || from })
          : mode === "monthly"
            ? await getUsageMonthly({ ...request, months, to })
            : await getUsageDaily({ ...request, from, to });
      return {
        rows: Array.isArray(response?.data) ? response.data : [],
        from: response?.from || from || response?.day || null,
        to: response?.to || to || response?.day || null,
      };
    },
  });

  // Which slots are still in the future depends on the clock, so saved rows are marked again.
  const rows = useMemo(() => {
    if (!data) return [];
    const clock = { timeZone, offsetMinutes: tzOffsetMinutes, now };
    if (mode === "hourly") return markHourlyFuture(data.rows, clock);
    if (mode === "monthly") return markMonthlyFuture(data.rows, clock);
    return fillDailyGaps(data.rows, data.from || from, data.to || to, clock);
  }, [data, from, mode, now, timeZone, to, tzOffsetMinutes]);

  return { rows, from: data?.from || from, to: data?.to || to, ...status };
}

function parseUtcDate(yyyyMmDd: any) {
  if (!yyyyMmDd) return null;
  const raw = String(yyyyMmDd).trim();
  const parts = raw.split("-");
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]) - 1;
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return null;
  }
  const dt = new Date(Date.UTC(y, m, d));
  if (!Number.isFinite(dt.getTime())) return null;
  return formatDateUTC(dt) === raw ? dt : null;
}

function addUtcDays(date: Date, days: number) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days));
}

function fillDailyGaps(
  rows: any[],
  from: any,
  to: any,
  { timeZone, offsetMinutes, now }: any = {},
) {
  const start = parseUtcDate(from);
  const end = parseUtcDate(to);
  if (!start || !end || end < start) return Array.isArray(rows) ? rows : [];

  const baseDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const todayKey = getLocalDayKey({ timeZone, offsetMinutes, date: baseDate });
  const today = parseUtcDate(todayKey);
  const todayTime = today ? today.getTime() : baseDate.getTime();

  const byDay = new Map();
  for (const row of rows || []) {
    if (row?.day) byDay.set(row.day, row);
  }

  const filled = [];
  for (let cursor = start; cursor <= end; cursor = addUtcDays(cursor, 1)) {
    const day = formatDateUTC(cursor);
    const existing = byDay.get(day);
    const isFuture = cursor.getTime() > todayTime;
    if (existing) {
      filled.push({ ...existing, missing: false, future: isFuture });
      continue;
    }
    filled.push({
      day,
      total_tokens: null,
      billable_total_tokens: null,
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_output_tokens: null,
      missing: !isFuture,
      future: isFuture,
    });
  }

  return filled;
}

function markHourlyFuture(rows: any[], { timeZone, offsetMinutes, now }: any = {}) {
  if (!Array.isArray(rows)) return [];
  const nowParts = getNowParts({ timeZone, offsetMinutes, now });
  if (!nowParts) return rows;

  return rows.map((row) => {
    const label = row?.hour || row?.label || "";
    const parsed = parseHourLabel(label);
    if (!parsed) {
      return { ...row, future: false };
    }
    const isFuture =
      parsed.dayNum > nowParts.dayNum ||
      (parsed.dayNum === nowParts.dayNum && parsed.slot > nowParts.slot);
    return { ...row, future: isFuture };
  });
}

function markMonthlyFuture(rows: any[], { timeZone, offsetMinutes, now }: any = {}) {
  if (!Array.isArray(rows)) return [];
  const nowParts = getNowParts({ timeZone, offsetMinutes, now });
  if (!nowParts) return rows;

  return rows.map((row) => {
    const label = row?.month || row?.label || "";
    const parsed = parseMonthLabel(label);
    if (!parsed) {
      return { ...row, future: false };
    }
    const isFuture =
      parsed.year > nowParts.year ||
      (parsed.year === nowParts.year && parsed.month > nowParts.month);
    return { ...row, future: isFuture };
  });
}

function getNowParts({ timeZone, offsetMinutes, now }: any = {}) {
  const baseDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  if (timeZone && typeof Intl !== "undefined" && Intl.DateTimeFormat) {
    try {
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      const parts = formatter.formatToParts(baseDate);
      const values = parts.reduce((acc: AnyRecord, part: any) => {
        if (part.type && part.value) acc[part.type] = part.value;
        return acc;
      }, {} as AnyRecord);
      const year = Number(values.year);
      const month = Number(values.month);
      const day = Number(values.day);
      const hour = Number(values.hour);
      const minute = Number(values.minute);
      if (
        Number.isFinite(year) &&
        Number.isFinite(month) &&
        Number.isFinite(day) &&
        Number.isFinite(hour) &&
        Number.isFinite(minute)
      ) {
        const slot = hour * 2 + (minute >= 30 ? 1 : 0);
        return {
          year,
          month,
          day,
          hour,
          minute,
          dayNum: year * 10000 + month * 100 + day,
          slot,
        };
      }
    } catch (_e) {
      // fallback below
    }
  }

  if (Number.isFinite(offsetMinutes)) {
    const shifted = new Date(baseDate.getTime() + offsetMinutes * 60 * 1000);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth() + 1;
    const day = shifted.getUTCDate();
    const hour = shifted.getUTCHours();
    const minute = shifted.getUTCMinutes();
    const slot = hour * 2 + (minute >= 30 ? 1 : 0);
    return {
      year,
      month,
      day,
      hour,
      minute,
      dayNum: year * 10000 + month * 100 + day,
      slot,
    };
  }

  const year = baseDate.getFullYear();
  const month = baseDate.getMonth() + 1;
  const day = baseDate.getDate();
  const hour = baseDate.getHours();
  const minute = baseDate.getMinutes();
  const slot = hour * 2 + (minute >= 30 ? 1 : 0);
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayNum: year * 10000 + month * 100 + day,
    slot,
  };
}

function parseHourLabel(label: any) {
  if (!label) return null;
  const raw = String(label).trim();
  const [datePart, timePart] = raw.split("T");
  if (!datePart || !timePart) return null;
  const dateParts = datePart.split("-");
  if (dateParts.length !== 3) return null;
  const year = Number(dateParts[0]);
  const month = Number(dateParts[1]);
  const day = Number(dateParts[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return null;
  }
  const timeParts = timePart.split(":");
  const hour = Number(timeParts[0]);
  const minute = Number(timeParts[1]);
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isFinite(minute) || minute < 0 || minute > 59) return null;
  const slot = hour * 2 + (minute >= 30 ? 1 : 0);
  return {
    dayNum: year * 10000 + month * 100 + day,
    slot,
  };
}

function parseMonthLabel(label: any) {
  if (!label) return null;
  const raw = String(label).trim();
  const parts = raw.split("-");
  if (parts.length !== 2) return null;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
  if (month < 1 || month > 12) return null;
  return { year, month };
}
