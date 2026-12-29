#!/usr/bin/env node
"use strict";

// Decides which release gates a pushed range must pass. Called by the
// "Detect changed areas" step in .github/workflows/release.yml, which appends
// stdout to $GITHUB_OUTPUT. Any git failure exits non-zero so the release stops
// instead of skipping a gate.

const { execFileSync } = require("node:child_process");

// A trailing "/" matches everything below that directory; otherwise the match is
// exact. test/release-changed-areas.test.js fails when an entry is not tracked.
const AREAS = {
  functions: ["insforge-src/", "insforge-functions/", "scripts/build-insforge-functions.cjs"],
  dashboard: ["dashboard/"],
};

function matches(file, entry) {
  return entry.endsWith("/") ? file.startsWith(entry) : file === entry;
}

function detectAreas(files) {
  return Object.fromEntries(
    Object.entries(AREAS).map(([area, entries]) => [
      area,
      files.some((file) => entries.some((entry) => matches(file, entry))),
    ]),
  );
}

function listChangedFiles(before, after) {
  // --no-renames: a file moved out of a gated directory must still list its old path.
  // -z: non-ASCII paths stay unquoted.
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", before, after, "--"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
}

function main([before, after]) {
  if (!after) throw new Error("Usage: release-changed-areas.cjs <before> <after>");
  // Manual runs and newly created branches have no previous commit in the event.
  const base = !before || /^0+$/.test(before) ? `${after}^` : before;
  for (const [area, changed] of Object.entries(detectAreas(listChangedFiles(base, after)))) {
    process.stdout.write(`${area}=${changed}\n`);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { AREAS, detectAreas, matches };
