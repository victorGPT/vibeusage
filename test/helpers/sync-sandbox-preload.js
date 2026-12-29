// 用 `node --require` 载入：把上传端换成写本地文件的替身，并可在指定的落盘点模拟崩溃。
const fs = require("node:fs");
const fsp = require("node:fs/promises");

const cloudFile = process.env.TEST_CLOUD_FILE;
// "before:2" / "after:2"：在第 2 次写 cursors.json 之前 / 之后立即退出。
const [crashWhen, crashAt] = (process.env.TEST_CRASH || "").split(":");

const rename = fsp.rename;
let cursorWrites = 0;
fsp.rename = async (from, to) => {
  if (!String(to).endsWith("cursors.json")) return rename(from, to);
  cursorWrites += 1;
  if (crashWhen === "before" && cursorWrites === Number(crashAt)) process.exit(99);
  await rename(from, to);
  if (crashWhen === "after" && cursorWrites === Number(crashAt)) process.exit(99);
};

globalThis.fetch = async (url) => {
  if (!String(url).startsWith("https://api.github.com/")) throw new Error(`unexpected fetch: ${url}`);
  return { status: 200, json: async () => ({ private: false }) };
};

require("../../src/lib/subscriptions").collectLocalSubscriptions = async () => [];

const api = require("../../src/lib/vibeusage-api");
api.syncHeartbeat = async () => ({});
api.ingestHourly = async ({ hourly = [], project_hourly: project = [] }) => {
  const cloud = JSON.parse(fs.readFileSync(cloudFile, "utf8"));
  for (const row of hourly) cloud.hourly[`${row.source}|${row.model}|${row.hour_start}`] = row;
  for (const row of project) cloud.project[`${row.project_key}|${row.source}|${row.hour_start}`] = row;
  fs.writeFileSync(cloudFile, JSON.stringify(cloud));
  return { inserted: hourly.length + project.length, skipped: 0 };
};
