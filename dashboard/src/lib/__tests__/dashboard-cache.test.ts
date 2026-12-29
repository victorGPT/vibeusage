import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildDashboardCacheKey,
  clearDashboardCaches,
  readDashboardCache,
  writeDashboardCache,
} from "../dashboard-cache";

const keyFor = (cacheKey: unknown, scope: any = "usage") =>
  buildDashboardCacheKey({ scope, cacheKey, baseUrl: "https://example.test", segments: ["2026-03-01"] });

// Saves for an account while it is the one signed in.
const saveAs = (cacheKey: unknown, payload: any, scope: any = "usage") => {
  clearDashboardCaches({ keep: cacheKey });
  writeDashboardCache(keyFor(cacheKey, scope), payload);
};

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
    const entries = names.map((name) => {
      saveAs(name, { summary: name });
      return [keyFor(name), localStorage.getItem(keyFor(name) as string)] as [string, string];
    });
    for (const [key, value] of entries) localStorage.setItem(key, value);
    expect(names.map((name) => readDashboardCache(keyFor(name))?.summary)).toEqual(names);
    clearDashboardCaches({ keep: "a" });
    expect(names.map((name) => readDashboardCache(keyFor(name))?.summary)).toEqual(["a", undefined, undefined, undefined]);
  });

  it("saves only for the account that is signed in, whatever an older tab still has open", () => {
    writeDashboardCache(keyFor("a"), { summary: "before any sign-in" });
    expect(localStorage).toHaveLength(0);
    saveAs("a", { summary: "a" });
    expect(readDashboardCache(keyFor("a"))?.summary).toBe("a");
    clearDashboardCaches();
    writeDashboardCache(keyFor("a"), { summary: "late" });
    expect(localStorage).toHaveLength(0);
    saveAs("b", { summary: "b" });
    writeDashboardCache(keyFor("a"), { summary: "late" });
    expect(readDashboardCache(keyFor("a"))).toBeNull();
    expect(readDashboardCache(keyFor("b"))?.summary).toBe("b");
  });

  it("clears every panel and nothing else", () => {
    clearDashboardCaches({ keep: "a" });
    localStorage.setItem("vibeusage.insforge.session.v1.token", "session");
    localStorage.setItem("other", "kept");
    for (const scope of ["usage", "trend", "modelBreakdown", "recentUsage", "heatmap"]) {
      writeDashboardCache(keyFor("a", scope), { data: 1 });
    }
    expect(localStorage).toHaveLength(8);
    clearDashboardCaches();
    expect(Object.keys({ ...localStorage }).sort()).toEqual(["other", "vibeusage.insforge.session.v1.token"]);
  });

  it("makes room by dropping old entries when the storage is full", () => {
    saveAs("a", { rows: [] }, "trend");
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (this.length > 1) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    writeDashboardCache(keyFor("a"), { summary: "new" });
    expect(readDashboardCache(keyFor("a"))?.summary).toBe("new");
    expect(readDashboardCache(keyFor("a", "trend"))).toBeNull();
    expect(localStorage).toHaveLength(2);
  });

  it("ignores an entry that is broken or cannot say how old it is", () => {
    const key = keyFor("a") as string;
    for (const raw of ["{", "null", "1", '{"summary":{}}', '{"summary":{},"fetchedAt":"soon"}']) {
      localStorage.setItem(key, raw);
      expect(readDashboardCache(key)).toBeNull();
    }
  });
});
