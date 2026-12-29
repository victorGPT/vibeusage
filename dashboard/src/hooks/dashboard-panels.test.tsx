import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearDashboardCaches } from "../lib/dashboard-cache";
import { useActivityHeatmap } from "./use-activity-heatmap";
import { useRecentUsageData } from "./use-recent-usage-data";
import { useTrendData } from "./use-trend-data";
import { useUsageData } from "./use-usage-data";
import { useUsageModelBreakdown } from "./use-usage-model-breakdown";

type Request = { slug: string; args: any; resolve: (value: any) => void; reject: (error: any) => void };

const backend = vi.hoisted(() => ({ requests: [] as any[] }));

vi.mock("../lib/vibeusage-api", () => {
  const hold = (slug: string) => (args: any) =>
    new Promise((resolve, reject) => backend.requests.push({ slug, args, resolve, reject }));
  return {
    getUsageSummary: hold("summary"),
    getUsageDaily: hold("daily"),
    getUsageHourly: hold("hourly"),
    getUsageMonthly: hold("monthly"),
    getUsageHeatmap: hold("heatmap"),
    getUsageModelBreakdown: hold("models"),
  };
});

const PERIODS = [
  { from: "2026-03-01", to: "2026-03-07" },
  { from: "2026-02-01", to: "2026-02-07" },
];
const COMMON = {
  baseUrl: "https://example.test",
  period: "week",
  timeZone: "UTC",
  tzOffsetMinutes: 0,
  now: new Date("2026-03-07T00:00:00Z"),
};

// Each panel carries one marker value from the backend's answer to what the hook returns.
const PANELS = {
  usage: {
    hook: useUsageData,
    byPeriod: true,
    answer: (value: string) => ({ totals: { total_tokens: value } }),
    read: (panel: any) => panel.summary?.total_tokens ?? null,
  },
  recentUsage: {
    hook: useRecentUsageData,
    byPeriod: false,
    answer: (value: string) => ({ rolling: { last_7d: value } }),
    read: (panel: any) => panel.rolling?.last_7d ?? null,
  },
  modelBreakdown: {
    hook: useUsageModelBreakdown,
    byPeriod: true,
    answer: (value: string) => ({ sources: [{ source: "codex", totals: value, models: [] }] }),
    read: (panel: any) => panel.breakdown?.sources[0].totals ?? null,
  },
  trend: {
    hook: useTrendData,
    byPeriod: true,
    answer: (value: string, args: any) => ({ data: [{ day: args.from, total_tokens: value }] }),
    read: (panel: any) => panel.rows.find((row: any) => row.total_tokens)?.total_tokens ?? null,
  },
  heatmap: {
    hook: useActivityHeatmap,
    byPeriod: false,
    answer: (value: string) => ({ weeks: [[{ value }]] }),
    read: (panel: any) => panel.heatmap?.weeks[0][0].value ?? null,
  },
};
type PanelName = keyof typeof PANELS;

const settle = (change: () => void = () => {}) =>
  act(async () => {
    change();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

// "soft" is A with a session the backend stopped accepting; "public" is a visitor on a share link.
type Viewer = "A" | "B" | "none" | "soft" | "public";
let tokens = 0;
function propsFor(viewer: Viewer, period: number) {
  const account = viewer === "soft" ? "A" : viewer;
  const signedIn = viewer === "A" || viewer === "B";
  const token = `${account}.${(tokens += 1)}`;
  return {
    ...COMMON,
    ...PERIODS[period],
    cacheKey: viewer === "none" || viewer === "public" ? null : account,
    guestAllowed: viewer === "soft",
    accessToken: signedIn ? { getAccessToken: async () => token } : viewer === "public" ? "public.token" : null,
  };
}

// What every single render showed, including frames replaced before anything settles.
const shownFrames: unknown[] = [];
const open = (name: PanelName, props: any) =>
  renderHook(
    (current: any) => {
      const panel: any = PANELS[name].hook(current);
      shownFrames.push(PANELS[name].read(panel));
      return panel;
    },
    { initialProps: props },
  );

beforeEach(() => {
  localStorage.clear();
  clearDashboardCaches({ keep: "A" });
  backend.requests.length = 0;
});

describe.each(Object.keys(PANELS) as PanelName[])("%s panel", (name) => {
  const { answer, read } = PANELS[name];
  const reply = (value: string, request: Request = backend.requests.at(-1)) =>
    settle(() => request.resolve(answer(value, request.args)));

  it("shows the last figures on the first frame of a reopen, then the new ones", async () => {
    const first = open(name, propsFor("A", 0));
    expect(first.result.current).toMatchObject({ loading: true, refreshing: false });
    await settle();
    await reply("old");
    const { fetchedAt } = first.result.current;
    expect(first.result.current).toMatchObject({ source: "edge", loading: false, refreshing: false });
    first.unmount();

    const frames: any[] = [];
    const second = renderHook(() => {
      const panel = PANELS[name].hook(second_props);
      frames.push(panel);
      return panel;
    });
    expect(read(frames[0])).toBe("old");
    expect(frames[0]).toMatchObject({ source: "cache", fetchedAt, loading: false, refreshing: true });
    await settle();
    await reply("new");
    expect(read(second.result.current)).toBe("new");
    expect(second.result.current).toMatchObject({ source: "edge", loading: false, refreshing: false });
  });
  const second_props = propsFor("A", 0);

  it("keeps the last figures, marked old, when the refresh fails", async () => {
    const first = open(name, propsFor("A", 0));
    await settle();
    await reply("old");
    const { fetchedAt } = first.result.current;
    await settle(() => void first.result.current.refresh());
    await settle(() => backend.requests.at(-1).reject(new Error("down")));
    expect(read(first.result.current)).toBe("old");
    expect(first.result.current).toMatchObject({ source: "cache", fetchedAt, refreshing: false, error: null });
  });

  it("reports the error when there is nothing to show", async () => {
    const { result } = open(name, propsFor("A", 0));
    await settle();
    await settle(() => backend.requests.at(-1).reject(new Error("down")));
    expect(read(result.current)).toBeNull();
    expect(result.current).toMatchObject({ error: "down", loading: false });
  });

  // Any order of sign-ins, period switches, reopens and answers must show exactly what a one-line
  // model shows: this key's own latest answer, or its saved one, or nothing.
  it("only ever shows the current account's and period's latest figures", async () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const events = randomEvents(seed);
      const failure = await failureOf(name, events);
      if (!failure) continue;
      const shortest = await shrink(name, events);
      throw new Error(
        `seed ${seed}, shortest events ${JSON.stringify(shortest)}\n${await failureOf(name, shortest)}`,
      );
    }
  }, 60_000);
});

// "elsewhere" is a sign-out in another tab, which this one does not notice.
type Event = {
  do: "view" | "period" | "reopen" | "refresh" | "rotate" | "elsewhere" | "answer" | "fail";
  pick: number;
};

function randomEvents(seed: number): Event[] {
  let state = seed;
  const next = (below: number) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const kinds: Event["do"][] = [
    "view", "period", "reopen", "refresh", "rotate", "elsewhere", "answer", "answer", "answer", "answer", "fail",
  ];
  return Array.from({ length: 25 }, () => ({ do: kinds[next(kinds.length)], pick: next(1000) }));
}

async function shrink(name: PanelName, events: Event[]) {
  let shortest = events;
  for (let at = 0; at < shortest.length; ) {
    const without = shortest.filter((_, i) => i !== at);
    if (await failureOf(name, without)) shortest = without;
    else at += 1;
  }
  return shortest;
}

async function failureOf(name: PanelName, events: Event[]) {
  const { byPeriod, answer, read } = PANELS[name];
  const viewers: Viewer[] = ["A", "B", "none", "soft", "public"];
  localStorage.clear();
  clearDashboardCaches({ keep: "A" });
  backend.requests.length = 0;

  let viewer: Viewer = "A";
  let owner: Viewer | null = "A";
  let period = 0;
  let serial = 0;
  let expectedRequests = 0;
  let live: Request | null = null;
  const pending: Request[] = [];
  const saved = new Map<string, string>();
  const shown = { value: null as string | null, source: "edge", busy: false, error: null as string | null };

  const mayAsk = () => viewer === "A" || viewer === "B" || viewer === "public";
  const maySave = () => viewer === "A" || viewer === "B";
  const slot = () => `${viewer}/${byPeriod ? period : "any"}`;
  const ask = () => {
    if (mayAsk()) expectedRequests += 1;
    shown.busy = mayAsk();
    shown.error = null;
  };
  const start = () => {
    live = null;
    shown.value = (maySave() && saved.get(slot())) || null;
    shown.source = shown.value ? "cache" : "edge";
    ask();
  };

  let view = open(name, propsFor(viewer, period));
  start();
  try {
    await settle();
    for (const [step, event] of [null, ...events].entries()) {
      shownFrames.length = 0;
      const request = event && pending.length ? pending[event.pick % pending.length] : null;
      if (event?.do === "view") {
        const next = viewers[event.pick % viewers.length];
        const changed = next !== viewer;
        viewer = next;
        // What App does on a sign-in and on a sign-out.
        if (viewer === "none") {
          clearDashboardCaches();
          saved.clear();
          owner = null;
        } else if (maySave()) {
          clearDashboardCaches({ keep: viewer });
          owner = viewer;
          for (const key of [...saved.keys()]) if (!key.startsWith(`${viewer}/`)) saved.delete(key);
        }
        if (changed) start();
        await settle(() => view.rerender(propsFor(viewer, period)));
      } else if (event?.do === "period") {
        period = 1 - period;
        if (byPeriod) start();
        await settle(() => view.rerender(propsFor(viewer, period)));
      } else if (event?.do === "elsewhere") {
        clearDashboardCaches();
        saved.clear();
        owner = null;
      } else if (event?.do === "rotate") {
        await settle(() => view.rerender(propsFor(viewer, period)));
      } else if (event?.do === "reopen") {
        view.unmount();
        start();
        view = open(name, propsFor(viewer, period));
        await settle();
      } else if (event?.do === "refresh") {
        if (mayAsk()) live = null;
        ask();
        await settle(() => void view.result.current.refresh());
      } else if (request && event) {
        pending.splice(pending.indexOf(request), 1);
        const value = `${request.args.accessToken.split(".")[0]}#${(serial += 1)}`;
        const newest = request === live;
        if (newest) {
          live = null;
          shown.busy = false;
        }
        if (event.do === "answer") {
          if (newest) {
            Object.assign(shown, { value, source: "edge" });
            if (owner === viewer) saved.set(slot(), value);
          }
          await settle(() => request.resolve(answer(value, request.args)));
        } else {
          if (newest) Object.assign(shown, shown.value ? { source: "cache" } : { error: "down" });
          await settle(() => request.reject(new Error("down")));
        }
      }

      // Only an answer changes the figures midway; every other frame must already show the right ones.
      const stray = event?.do === "answer" ? undefined : shownFrames.find((value) => value !== shown.value);
      if (stray !== undefined) return `step ${step}: a frame showed ${stray}, expected ${shown.value}`;

      const known = expectedRequests - backend.requests.length;
      if (known !== 0) return `step ${step}: ${-known} request(s) too many`;
      const fresh = backend.requests.filter((item) => !seen.has(item));
      for (const item of fresh) {
        seen.add(item);
        pending.push(item);
        live = item;
      }

      const panel: any = view.result.current;
      const actual = {
        value: read(panel),
        source: panel.source,
        loading: panel.loading,
        refreshing: panel.refreshing,
        error: panel.error,
        stored: Object.keys({ ...localStorage }).filter((key) => key.startsWith(`vibeusage.${name}.`)).length,
      };
      const expected = {
        value: shown.value,
        source: shown.source,
        loading: shown.busy && !shown.value,
        refreshing: shown.busy && Boolean(shown.value),
        error: shown.error,
        stored: saved.size,
      };
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        return `step ${step}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
      }
    }
    return null;
  } finally {
    view.unmount();
  }
}
const seen = new WeakSet<object>();

describe("panel requests", () => {
  it("asks the endpoint that fits the period", async () => {
    const { rerender } = open("trend", { ...propsFor("A", 0), period: "day" });
    await settle();
    await settle(() => rerender({ ...propsFor("A", 0), period: "week" }));
    await settle(() => rerender({ ...propsFor("A", 0), period: "total" }));
    expect(backend.requests.map((request) => request.slug)).toEqual(["hourly", "daily", "monthly"]);
  });

  it("asks for the twelve months of the year and marks the ones still to come", async () => {
    const year = { ...propsFor("A", 0), period: "year", from: "2026-01-01", to: "2026-12-31" };
    const { result } = open("trend", year);
    await settle();
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]).toMatchObject({ slug: "monthly", args: { months: 12, to: "2026-12-31" } });
    const data = Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, total_tokens: i < 3 ? "5" : "0" }));
    await settle(() => backend.requests[0].resolve({ from: "2026-01-01", to: "2026-12-31", data }));
    expect(result.current.rows.map((row) => row.future)).toEqual(data.map((_, i) => i > 2));
  });

  it("never shows Total's saved figures as the year's, even on December 31", async () => {
    const december = { ...propsFor("A", 0), now: new Date("2026-12-31T12:00:00Z") };
    const total = { ...december, period: "total", from: "2025-01-01", to: "2026-12-31" };
    const year = { ...december, period: "year", from: "2026-01-01", to: "2026-12-31" };
    for (const name of ["usage", "modelBreakdown", "trend"] as const) {
      const answer = name === "trend" ? { data: [{ month: "2026-12", total_tokens: "total" }] } : PANELS[name].answer("total", total);
      const first = open(name, total);
      await settle();
      await settle(() => backend.requests.at(-1).resolve(answer));
      expect(PANELS[name].read(first.result.current)).toBe("total");
      first.unmount();
      const reopened = open(name, year);
      expect(PANELS[name].read(reopened.result.current)).toBeNull();
      reopened.unmount();
    }
  });

  it("marks which saved days are still to come by today's clock", async () => {
    const wednesday = { ...propsFor("A", 0), now: new Date("2026-03-04T12:00:00Z") };
    const first = open("trend", wednesday);
    await settle();
    await settle(() => backend.requests[0].resolve({ data: [] }));
    const future = (panel: any) => panel.rows.filter((row: any) => row.future).length;
    expect(future(first.result.current)).toBe(3);
    first.unmount();
    const friday = open("trend", { ...wednesday, now: new Date("2026-03-06T12:00:00Z") });
    expect(friday.result.current.source).toBe("cache");
    expect(future(friday.result.current)).toBe(1);
  });

  it("derives display_model for saved and fresh model rows alike", async () => {
    const models = { sources: [{ source: "claude", models: [{ model: "anthropic/claude-sonnet-4.6" }] }] };
    const name = (panel: any) => panel.breakdown.sources[0].models[0].display_model;
    const first = open("modelBreakdown", propsFor("A", 0));
    await settle();
    await settle(() => backend.requests[0].resolve(models));
    expect(name(first.result.current)).toBe("claude-sonnet-4.6");
    first.unmount();
    expect(name(open("modelBreakdown", propsFor("A", 0)).result.current)).toBe("claude-sonnet-4.6");
  });
});
