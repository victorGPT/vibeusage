#!/usr/bin/env node
// Opens the built dashboard twice in Chromium with every API held back, and checks the second open:
// each usage panel shows the last figures before any API answers, then swaps to the new ones; no
// request goes out twice with the same parameters. Runs once with a live access token and once with
// an expired one (tokens are short-lived, so a reopen usually has to refresh first), and checks that
// a session the server refuses falls back to the landing page. Run after `npm run build`.
//   node scripts/audit-first-paint.mjs [distDir] [--delay=2000] [--report]
// --report prints the numbers without failing. Files and API answers are synthetic and served through
// request interception; nothing reaches the network.
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { chromium } from "playwright";

const flags = process.argv.slice(2).filter((arg) => arg.startsWith("--"));
const DIST = path.resolve(process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "dist");
const DELAY = Number(flags.find((flag) => flag.startsWith("--delay="))?.slice(8)) || 2000;
const REPORT_ONLY = flags.includes("--report");
const ORIGIN = "http://localhost:4173";
const USER = { id: "synthetic-user", email: "synthetic@example.test", profile: {}, metadata: {} };
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".woff": "font/woff" };
const PANELS = ["tokens", "chart", "rolling", "models"];

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (expiresInS) =>
  [base64url({ alg: "HS256", typ: "JWT" }), base64url({ sub: USER.id, exp: Math.floor(Date.now() / 1000) + expiresInS }), "c2ln"].join(".");

// Every figure of one open is the same number, so a panel's text says which open its data came from.
const figure = (open) => open * 1_100_000;
const label = (open) => `${(figure(open) / 1e6).toFixed(1)}M`;

function apiAnswer(slug, params, open) {
  const value = String(figure(open));
  const totals = { total_tokens: value, billable_total_tokens: value, total_cost_usd: "1.00" };
  const today = new Date().toISOString().slice(0, 10);
  const windowed = { totals: { billable_total_tokens: value }, avg_per_active_day: value };
  switch (slug) {
    case "vibeusage-usage-summary":
      return { from: params.get("from"), to: params.get("to"), totals, rolling: params.has("rolling") ? { last_7d: windowed, last_30d: windowed } : null };
    case "vibeusage-usage-daily":
      return { from: params.get("from"), to: params.get("to"), data: [{ day: params.get("from"), ...totals }], summary: { totals } };
    case "vibeusage-usage-heatmap":
      return { from: today, to: today, active_days: 1, weeks: [[{ day: today, value, level: 4 }]] };
    case "vibeusage-usage-model-breakdown":
      return { sources: [{ source: "codex", totals, models: [{ model: "gpt-synthetic", model_id: "gpt-synthetic", totals }] }] };
    case "vibeusage-leaderboard":
      return { me: { rank: open }, entries: [] };
    case "vibeusage-user-status":
      return { install: { has_active_device_token: true, latest_token_activity_at: new Date().toISOString() }, subscriptions: { items: [] } };
    case "vibeusage-viewer-identity":
      return { display_name: "synthetic", avatar_url: null };
    case "vibeusage-link-code-init":
      return { link_code: "synthetic", expires_at: new Date(Date.now() + 600_000).toISOString() };
    default:
      return {};
  }
}

// In the page: when each panel first shows a given text, and when the first API answer landed.
function probe() {
  const seen = (window.__firstPaint = { panels: {}, apiAt: null, landingAt: null });
  const fetchOnPage = window.fetch;
  window.fetch = async (...args) => {
    const url = String(args[0]?.url ?? args[0]);
    const response = await fetchOnPage(...args);
    if (/\/functions\/|\/api\/auth\//.test(url)) seen.apiAt ??= performance.now();
    return response;
  };
  const text = {
    tokens: () => document.querySelector('[data-vu1="read-value"]')?.textContent,
    chart: () => document.querySelector('[data-vu1="chart"] [aria-label]')?.getAttribute("aria-label"),
    rolling: () => document.querySelector('[data-vu1="mini"] dd')?.textContent,
    models: () => document.querySelector('[data-vu1="list"] tbody [data-num]')?.textContent,
  };
  const tick = () => {
    for (const [panel, read] of Object.entries(text)) {
      const figure = read()?.match(/\d+\.\dM/)?.[0];
      if (figure) (seen.panels[panel] ??= {})[figure] ??= performance.now();
    }
    if (document.querySelector('[data-vu1="hero"], [data-page="landing"]') || /\/sign-(in|up)/.test(document.querySelector("main a[href*='/sign-']")?.getAttribute("href") ?? "")) {
      seen.landingAt ??= performance.now();
    }
    seen.freshness = document.querySelector('[data-vu1="freshness"]')?.textContent || null;
    (seen.notices ??= []).at(-1) === seen.freshness || seen.notices.push(seen.freshness);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function openOnce(context, { open, refuse = false }) {
  const requests = [];
  const page = await context.newPage();
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const isApi = /^\/(api\/)?functions\/|^\/api\/auth\//.test(url.pathname);
    if (!isApi) {
      if (url.origin !== ORIGIN) return route.abort();
      const file = path.join(DIST, decodeURIComponent(url.pathname));
      const found = file.startsWith(DIST + path.sep) && path.extname(file) ? await readFile(file).catch(() => null) : null;
      return route.fulfill({
        contentType: found ? (TYPES[path.extname(file)] ?? "application/octet-stream") : "text/html",
        body: found ?? (await readFile(path.join(DIST, "index.html"))),
      });
    }
    const headers = {
      "access-control-allow-origin": ORIGIN,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    url.searchParams.sort();
    requests.push(`${request.method()} ${url.pathname.split("/").pop()}${url.search}`);
    await new Promise((resolve) => setTimeout(resolve, DELAY));
    const refused = refuse && url.pathname.startsWith("/api/auth/");
    const json = url.pathname.startsWith("/api/auth/")
      ? refused
        ? { error: "INVALID_TOKEN", message: "invalid_token", statusCode: 401 }
        : { accessToken: jwt(3600), user: USER, csrfToken: "synthetic" }
      : apiAnswer(url.pathname.split("/").pop(), url.searchParams, open);
    // The page may have dropped the request while it was held back.
    return route.fulfill({ status: refused ? 401 : 200, headers, json }).catch(() => {});
  });
  await page.goto(ORIGIN);
  await page.waitForTimeout(DELAY * 3 + 1500);
  const seen = await page.evaluate(() => window.__firstPaint);
  const storage = await page.evaluate(() => Object.keys(localStorage));
  await page.close();
  return { ...seen, requests, storage };
}

async function setSession(context, token) {
  const page = await context.newPage();
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "" }));
  await page.goto(ORIGIN);
  await page.evaluate(
    ([accessToken, user]) => {
      const prefix = "vibeusage.insforge.session.v1.";
      localStorage.setItem(`${prefix}insforge-auth-token`, JSON.stringify({ v: 1, token: accessToken, expiresAt: Date.now() }));
      localStorage.setItem(`${prefix}insforge-auth-user`, JSON.stringify(user));
    },
    [token, USER],
  );
  await page.close();
}

const problems = [];
const check = (ok, message) => ok || problems.push(message);
const ms = (value) => (value == null ? "never" : `${Math.round(value)}ms`);

// AUDIT_CHROMIUM_ARGS lets a locked-down sandbox pass what its Chromium needs, such as --single-process.
const extraArgs = (process.env.AUDIT_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean);
// Each session gets its own browser: single-process Chromium does not outlive its first context.
async function withContext(run) {
  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND", ...extraArgs] });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.addInitScript(probe);
    await run(context);
  } finally {
    // Not awaited: closing single-process Chromium can take minutes, and exiting takes the browsers down anyway.
    browser.close().catch(() => {});
  }
}

for (const session of ["live", "expired"]) {
  await withContext(async (context) => {
    await setSession(context, jwt(3600));
    const first = await openOnce(context, { open: 1 });
    await setSession(context, jwt(session === "live" ? 3600 : -60));
    const second = await openOnce(context, { open: 2 });

    for (const [name, result] of Object.entries({ first, second })) {
      const unique = new Set(result.requests).size;
      const repeated = [...new Set(result.requests.filter((key, i) => result.requests.indexOf(key) !== i))];
      const shownAt = PANELS.map((panel) => Math.min(...Object.values(result.panels[panel] ?? { never: Infinity })));
      console.log(`[${session} token] ${name} open: first figures ${ms(Math.min(...shownAt))}, all panels ${ms(Math.max(...shownAt))}, first API answer ${ms(result.apiAt)}`);
      console.log(`  requests ${result.requests.length}, distinct ${unique}${repeated.length ? `, repeated: ${repeated.join(" | ")}` : ""}`);
      for (const panel of PANELS) {
        console.log(`  ${panel}: ${Object.entries(result.panels[panel] ?? {}).map(([value, at]) => `${value} at ${ms(at)}`).join(", ") || "never"}`);
      }
      console.log(`  freshness notices: ${JSON.stringify(result.notices)}`);
      check(repeated.length === 0, `${session}/${name}: repeated requests ${repeated.join(" | ")}`);
    }
    for (const panel of PANELS) {
      const { [label(1)]: last, [label(2)]: fresh } = second.panels[panel] ?? {};
      check(last < second.apiAt, `${session}: ${panel} showed the last figures at ${ms(last)}, not before the first API answer at ${ms(second.apiAt)}`);
      check(fresh > last, `${session}: ${panel} did not swap to the new figures (${ms(fresh)})`);
    }
    check(second.notices.some(Boolean), `${session}: nothing said the figures were old`);
    check(second.freshness === null, `${session}: the old-figures notice stayed after the refresh: ${second.freshness}`);
  });
}

await withContext(async (context) => {
  await setSession(context, jwt(3600));
  await openOnce(context, { open: 1 });
  await setSession(context, jwt(-60));
  const refused = await openOnce(context, { open: 2, refuse: true });
  const left = refused.storage.filter((key) => /^vibeusage\.(usage|trend|modelBreakdown|recentUsage|heatmap|cache)\./.test(key));
  console.log(`[refused session] landing ${ms(refused.landingAt)}, cached panels left: ${left.length}`);
  check(refused.landingAt != null, "refused session: the landing page never showed");
  check(left.length === 0, `refused session: cached panels left behind: ${left.join(", ")}`);
});

for (const problem of problems) console.error(`audit:first-paint: ${problem}`);
console.log(problems.length ? `audit:first-paint: ${problems.length} problem(s)` : "audit:first-paint: pass");
process.exit(problems.length && !REPORT_ONLY ? 1 : 0);
