import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App.jsx";
import { buildDashboardCacheKey, clearDashboardCaches, readDashboardCache, writeDashboardCache } from "./lib/dashboard-cache";

const store = vi.hoisted(() => ({
  session: null,
  listeners: new Set(),
  refresh: null,
  set(session) {
    store.session = session;
    for (const listener of store.listeners) listener();
  },
}));
const page = vi.hoisted(() => ({ auths: [] }));

vi.mock("./lib/npm-version", () => ({ fetchLatestTrackerVersion: async () => null }));
vi.mock("./lib/current-identity", () => ({ resolveCurrentIdentity: vi.fn(async () => null) }));
vi.mock("./lib/insforge-auth-client", () => ({
  getInsforgeSessionSnapshot: () => store.session,
  subscribeInsforgeSession: (listener) => {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  },
  getCurrentInsforgeSession: () => store.refresh(),
  refreshInsforgeSession: () => store.refresh(),
  insforgeAuthClient: { auth: { signOut: async () => store.set(null) } },
}));
vi.mock("./pages/DashboardPage.jsx", () => ({
  DashboardPage: ({ auth, signOut }) => {
    page.auths.push(auth);
    return <button onClick={signOut}>{`dashboard of ${auth?.userId}`}</button>;
  },
}));

const encode = (value) => btoa(JSON.stringify(value));
function session(userId, expiresInS = 3600) {
  const exp = Math.floor(Date.now() / 1000) + expiresInS;
  return { accessToken: `${encode({ alg: "none" })}.${encode({ sub: userId, exp })}.sig`, user: { id: userId } };
}
const keyOf = (userId) => buildDashboardCacheKey({ scope: "usage", cacheKey: userId, baseUrl: "https://example.test" });
const savedFor = (userId) => readDashboardCache(keyOf(userId))?.summary ?? null;

function openApp() {
  window.history.replaceState({}, "", "/");
  return render(
    <MemoryRouter>
      <App />
    </MemoryRouter>,
  );
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    disconnect() {}
  };
  globalThis.CSS ??= {};
  CSS.supports ??= () => false;
});

beforeEach(() => {
  localStorage.clear();
  page.auths.length = 0;
  store.session = null;
  store.refresh = async () => store.session;
  for (const userId of ["ann", "bob"]) {
    localStorage.setItem(keyOf(userId), JSON.stringify({ summary: userId, fetchedAt: new Date().toISOString() }));
  }
});

describe("App session", () => {
  it("opens the known account's dashboard while its expired token is still being refreshed", async () => {
    store.session = session("ann", -60);
    let finish;
    const refreshed = new Promise((resolve) => (finish = resolve));
    store.refresh = () => refreshed;
    openApp();
    expect(await screen.findByText("dashboard of ann")).toBeTruthy();
    expect(savedFor("ann")).toBe("ann");

    const [auth] = page.auths;
    const token = auth.getAccessToken();
    const fresh = session("ann");
    await act(async () => {
      store.set(fresh);
      finish(fresh);
    });
    expect(await token).toBe(fresh.accessToken);
    // Same account, same auth: the panels have no reason to load again.
    expect(new Set(page.auths).size).toBe(1);
  });

  it("goes to the landing page and forgets the panels when the session is refused", async () => {
    store.session = session("ann", -60);
    store.refresh = async () => null;
    openApp();
    await waitFor(() => expect(document.querySelector('[data-vu1="landing"]')).toBeTruthy());
    expect(savedFor("ann")).toBeNull();
  });

  it("drops another account's panels on sign-in and all of them on sign-out", async () => {
    store.session = session("ann");
    openApp();
    const dashboard = await screen.findByText("dashboard of ann");
    expect(savedFor("ann")).toBe("ann");
    expect(savedFor("bob")).toBeNull();
    await act(async () => dashboard.click());
    await waitFor(() => expect(document.querySelector('[data-vu1="landing"]')).toBeTruthy());
    expect(savedFor("ann")).toBeNull();
  });

  it("lets an open dashboard save for its account until a sign-out in another tab", async () => {
    store.session = session("ann");
    openApp();
    await screen.findByText("dashboard of ann");
    writeDashboardCache(keyOf("ann"), { summary: "newer" });
    expect(savedFor("ann")).toBe("newer");
    clearDashboardCaches();
    writeDashboardCache(keyOf("ann"), { summary: "late" });
    expect(savedFor("ann")).toBeNull();
  });

  it("never hands one account's requests the token of the next account", async () => {
    store.session = session("ann");
    openApp();
    await screen.findByText("dashboard of ann");
    const annAuth = page.auths.at(-1);
    const bob = session("bob");
    await act(async () => store.set(bob));
    await screen.findByText("dashboard of bob");
    expect(await annAuth.getAccessToken()).toBeNull();
    expect(await page.auths.at(-1).getAccessToken()).toBe(bob.accessToken);
  });
});
