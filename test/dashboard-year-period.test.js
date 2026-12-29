const assert = require("node:assert/strict");
const { test } = require("node:test");
const { loadDashboardModule } = require("./helpers/load-dashboard-module");

const YEAR_CASES = [
  // [now, time zone, UTC offset in minutes, local year]
  ["2026-01-01T00:00:00Z", "UTC", 0, 2026],
  ["2026-12-31T23:59:59Z", "UTC", 0, 2026],
  ["2024-02-29T12:00:00Z", "UTC", 0, 2024],
  ["2025-12-31T09:59:59Z", "Pacific/Kiritimati", 840, 2025],
  ["2025-12-31T10:00:00Z", "Pacific/Kiritimati", 840, 2026],
  ["2026-01-01T10:59:59Z", "Pacific/Pago_Pago", -660, 2025],
  ["2026-01-01T11:00:00Z", "Pacific/Pago_Pago", -660, 2026],
];

test("the year range is the local calendar year, by zone name or by offset", async () => {
  const { getRangeForPeriod } = await loadDashboardModule("dashboard/src/lib/date-range.ts");
  for (const [now, timeZone, offsetMinutes, year] of YEAR_CASES) {
    const expected = { from: `${year}-01-01`, to: `${year}-12-31` };
    for (const zone of [{ timeZone }, { offsetMinutes }]) {
      assert.deepEqual(
        getRangeForPeriod("year", { ...zone, now: new Date(now) }),
        expected,
        `${now} ${JSON.stringify(zone)}`,
      );
    }
  }
});

test("mock totals, models and months of a year agree and stop at today", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2024, 2, 15, 12).getTime() });
  const mock = await loadDashboardModule("dashboard/src/lib/mock-data.ts");
  const range = { from: "2024-01-01", to: "2024-12-31", seed: "s" };
  const total = mock.getMockUsageSummary(range).totals.total_tokens;
  const months = mock.getMockUsageMonthly({ ...range, months: 12 }).data;
  const models = mock.getMockUsageModelBreakdown(range).sources;
  const sum = (values) => values.reduce((a, b) => a + b, 0);

  assert.ok(total > 0);
  assert.equal(months.length, 12);
  assert.equal(months[0].month, "2024-01");
  assert.equal(months[11].month, "2024-12");
  assert.equal(sum(months.map((row) => row.total_tokens)), total);
  assert.deepEqual(
    months.map((row) => row.total_tokens > 0),
    months.map((_, i) => i < 3),
  );
  // Each source is rounded on its own.
  const modelTotal = sum(models.map((source) => source.totals.total_tokens));
  assert.ok(Math.abs(modelTotal - total) <= models.length);
});
