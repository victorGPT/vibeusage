import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildDashboardCacheKey,
  clearDashboardCaches,
  readDashboardCache,
  writeDashboardCache,
} from "../dashboard-cache";

const keyFor = (cacheKey: unknown, scope: any = "usage") =>
  buildDashboardCacheKey({ scope, cacheKey, baseUrl: "https://example.test", segments: ["2026-03-01"] });

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("dashboard cache", () => {
  it("has no key without an account, so a share link saves and reads nothing", () => {
    expect(keyFor(null)).toBeNull();
    expect(keyFor("  ")).toBeNull();
    writeDashboardCache(null, { summary: {} });
    expect(localStorage).toHaveLength(0);
    expect(readDashboardCache(null)).toBeNull();
  });

  it("keeps the entries of accounts apart, even when one name starts with the other", () => {
    const names = ["a", "a.b", "a.b@example.test", "a%2Eb"];
    for (const name of names) writeDashboardCache(keyFor(name), { summary: name });
    expect(names.map((name) => readDashboardCache(keyFor(name))?.summary)).toEqual(names);
    clearDashboardCaches({ keep: "a" });
    expect(names.map((name) => readDashboardCache(keyFor(name))?.summary)).toEqual(["a", undefined, undefined, undefined]);
  });

  it("clears every panel and nothing else", () => {
    localStorage.setItem("vibeusage.insforge.session.v1.token", "session");
    localStorage.setItem("other", "kept");
    for (const scope of ["usage", "trend", "modelBreakdown", "recentUsage", "heatmap"]) {
      writeDashboardCache(keyFor("a", scope), { data: 1 });
    }
    expect(localStorage).toHaveLength(7);
    clearDashboardCaches();
    expect(Object.keys({ ...localStorage }).sort()).toEqual(["other", "vibeusage.insforge.session.v1.token"]);
  });

  it("makes room by dropping old entries when the storage is full", () => {
    writeDashboardCache(keyFor("a", "trend"), { rows: [] });
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (this.length > 0) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    writeDashboardCache(keyFor("a"), { summary: "new" });
    expect(readDashboardCache(keyFor("a"))?.summary).toBe("new");
    expect(localStorage).toHaveLength(1);
  });

  it("ignores an entry that is broken or cannot say how old it is", () => {
    const key = keyFor("a") as string;
    for (const raw of ["{", "null", "1", '{"summary":{}}', '{"summary":{},"fetchedAt":"soon"}']) {
      localStorage.setItem(key, raw);
      expect(readDashboardCache(key)).toBeNull();
    }
  });
});
