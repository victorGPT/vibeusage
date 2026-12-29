"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const {
  HALF_HOUR_MS,
  LogHours,
  addTotals,
  hashLogTail,
  normalizeHourlyState,
  normalizeProjectState,
  parseBucketKey,
} = require("./rollout");

// scrubSourceCursors clears every cursor field that, if left in place, would
// cause a re-parse of a source's session files to *accumulate* into
// previously-uploaded buckets instead of *rebuilding* them from scratch.
//
// This is the helper that fixes the bug behind the recent "DB tokens doubled"
// incident: clearing only `cursors.files` causes the parser to re-read the
// jsonl files and add their token totals on top of whatever was still cached
// in `cursors.hourly.buckets`. The result is buckets at roughly 2x the
// ground truth.
//
// `sync --rebuild` runs it on a copy of the cursors, re-parses the source into
// that copy, and then `settleRebuild` decides hour by hour whether the result
// may replace the previous totals. See "Rebuild without losing history" below.
//
// Four cursor surfaces must be cleared in lockstep for a source rebuild to
// be correct:
//   1. cursors.files entries whose path lives under that source's session
//      root (so the parser re-reads each file from offset 0).
//   2. cursors.hourly.buckets keyed `<source>|<model>|<hour>` (so per-bucket
//      totals restart at zero before re-aggregation).
//   3. cursors.hourly.groupQueued keys for that source (so the next sync
//      re-enqueues each touched bucket to queue.jsonl for upload).
//   4. cursors.projectHourly.buckets keyed `<project>|<source>|<hour>`
//      (project-scoped totals are aggregated independently from the global
//      hourly state and would otherwise stay doubled in the dashboard's
//      per-project views).
//
// `cursors.projectHourly.projects` holds project metadata (git remotes,
// display names) and is intentionally preserved — it carries no token
// totals, just identity.
//
// Sources that don't use `cursors.files` (sqlite-backed opencode, ledger-
// backed hermes/openclaw) carry their progress in dedicated cursor fields;
// those are reset directly.

const SOURCES = {
  claude: {
    filePattern: /[\\/]projects[\\/].*\.jsonl$/,
    sessionRoot: ({ home }) => path.join(home, ".claude", "projects"),
  },
  codex: {
    filePattern: /[\\/]rollout-[^\\/]*\.jsonl$/,
    sessionRoot: ({ home, env }) =>
      path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
  },
  "every-code": {
    filePattern: /[\\/]rollout-[^\\/]*\.jsonl$/,
    sessionRoot: ({ home, env }) =>
      path.join(env.CODE_HOME || path.join(home, ".code"), "sessions"),
  },
  gemini: {
    filePattern: /[\\/]session-[^\\/]*\.jsonl?$/,
    sessionRoot: ({ home, env }) =>
      path.join(env.GEMINI_HOME || path.join(home, ".gemini"), "tmp"),
    extraCursorKeys: ["geminiSeen"],
  },
  antigravity: {
    filePattern: /[\\/]transcript\.jsonl$/,
    sessionRoot: ({ home, env }) =>
      // eslint-disable-next-line global-require
      require("./antigravity-config").resolveAntigravityBrainDirs({ home, env }),
    extraCursorKeys: ["antigravitySeen"],
  },
  kimi: {
    filePattern: /[\\/]wire\.jsonl$/,
    sessionRoot: ({ home, env }) => [
      path.join(env.KIMI_HOME || path.join(home, ".kimi"), "sessions"),
      path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "sessions"),
    ],
  },
  pi: {
    filePattern: /[\\/]sessions[\\/](?!.*[\\/](?:rollout-[^\\/]*|wire)\.jsonl$).*\.jsonl$/,
    sessionRoot: ({ home, env }) =>
      // eslint-disable-next-line global-require
      path.join(require("./rollout").resolvePiAgentDir({ home, env }), "sessions"),
    extraCursorKeys: ["piSeen"],
  },
  opencode: {
    extraCursorKeys: ["opencode", "opencodeSqlite"],
  },
  hermes: {
    extraCursorKeys: ["hermesLedger"],
    ledger: { cursorKey: "hermesLedger", fileName: "hermes.usage.jsonl" },
  },
  openclaw: {
    extraCursorKeys: ["openclawLedger"],
    ledger: { cursorKey: "openclawLedger", fileName: "openclaw-usage-ledger.jsonl" },
  },
};

const SOURCE_ALIASES = {
  agy: "antigravity",
};

function normalizeRebuildSourceId(sourceId) {
  if (typeof sourceId !== "string") return sourceId;
  return SOURCE_ALIASES[sourceId] || sourceId;
}

function listSupportedSources() {
  return Object.keys(SOURCES);
}

// The progress half of a scrub: which files and messages have been read.
function scrubProgress({ cursors, sourceId, home, env }) {
  const result = { filesRemoved: 0, extraCursorsCleared: [] };

  // 1) cursors.files — strip every entry that belongs to this source, so the
  // parser re-reads them from byte 0.
  if (cursors.files && typeof cursors.files === "object") {
    const ownersOf = createFileOwnerLookup({ home, env });
    for (const [key, entry] of Object.entries(cursors.files)) {
      if (!ownersOf(key, entry).includes(sourceId)) continue;
      delete cursors.files[key];
      result.filesRemoved += 1;
    }
  }

  // 5) Source-specific top-level cursor fields (opencode sqlite progress,
  // hermes/openclaw ledger offsets). Resetting these is what makes a
  // rebuild work for non-file sources.
  for (const key of SOURCES[sourceId].extraCursorKeys || []) {
    if (key in cursors) {
      delete cursors[key];
      result.extraCursorsCleared.push(key);
    }
  }
  return result;
}

function scrubSourceCursors({ cursors, sourceId, home, env = process.env }) {
  if (!cursors || typeof cursors !== "object") {
    throw new Error("scrubSourceCursors: cursors must be an object");
  }
  const canonicalId = normalizeRebuildSourceId(sourceId);
  const config = SOURCES[canonicalId];
  if (!config) {
    throw new Error(
      `scrubSourceCursors: unknown sourceId '${sourceId}'. Supported: ${listSupportedSources().join(", ")}`,
    );
  }

  const result = {
    sourceId: canonicalId,
    filesRemoved: 0,
    bucketsRemoved: 0,
    groupsRemoved: 0,
    projectBucketsRemoved: 0,
    extraCursorsCleared: [],
  };

  // 1) + 5) read progress.
  Object.assign(result, scrubProgress({ cursors, sourceId: canonicalId, home, env }));

  // 2) cursors.hourly.buckets — strip every bucket keyed for this source so
  // its totals restart at zero before re-aggregation.
  if (cursors.hourly && typeof cursors.hourly === "object") {
    const bucketPrefix = `${canonicalId}|`;
    if (cursors.hourly.buckets && typeof cursors.hourly.buckets === "object") {
      for (const key of Object.keys(cursors.hourly.buckets)) {
        if (typeof key === "string" && key.startsWith(bucketPrefix)) {
          delete cursors.hourly.buckets[key];
          result.bucketsRemoved += 1;
        }
      }
    }
    // 3) cursors.hourly.groupQueued — strip per-source enqueue records so
    // the next sync re-enqueues each touched bucket for upload.
    if (cursors.hourly.groupQueued && typeof cursors.hourly.groupQueued === "object") {
      for (const key of Object.keys(cursors.hourly.groupQueued)) {
        if (typeof key === "string" && key.startsWith(bucketPrefix)) {
          delete cursors.hourly.groupQueued[key];
          result.groupsRemoved += 1;
        }
      }
    }
  }

  // 4) cursors.projectHourly.buckets — keyed `<project_key>|<source>|<hour>`.
  // Strip the buckets where the middle segment matches this source, leaving
  // every other source's project-scoped totals (and the projects metadata
  // map) untouched.
  if (
    cursors.projectHourly &&
    typeof cursors.projectHourly === "object" &&
    cursors.projectHourly.buckets &&
    typeof cursors.projectHourly.buckets === "object"
  ) {
    for (const key of Object.keys(cursors.projectHourly.buckets)) {
      if (typeof key !== "string") continue;
      const parts = key.split("|");
      if (parts.length >= 2 && parts[1] === canonicalId) {
        delete cursors.projectHourly.buckets[key];
        result.projectBucketsRemoved += 1;
      }
    }
  }

  return result;
}

// Which sources a cursors.files entry belongs to: by session root, or by file
// name when no current root contains it (e.g. CODEX_HOME changed since).
function createFileOwnerLookup({ home, env }) {
  const sources = Object.entries(SOURCES).map(([id, config]) => ({
    id,
    pattern: config.filePattern,
    roots: config.sessionRoot
      ? [].concat(config.sessionRoot({ home, env })).map((root) => path.join(root, path.sep))
      : [],
  }));
  return (filePath, entry) => {
    // Written by releases that read OpenCode's per-message JSON files.
    if (entry?.messageKey) return ["opencode"];
    const byRoot = sources.filter(({ roots }) => roots.some((root) => filePath.startsWith(root)));
    const owners = byRoot.length > 0 ? byRoot : sources.filter((s) => s.pattern?.test(filePath));
    return owners.map(({ id }) => id);
  };
}

// ---------------------------------------------------------------------------
// Rebuild without losing history
//
// Totals may only shrink when the logs behind them are proven to be all there.
// The proof is the progress recorded by earlier syncs: every file read before
// must still be readable to at least the same length and hold the same bytes
// there, and every message id counted before must turn up again. Where that fails, the hours the missing
// data can have contributed to keep their previous totals unless the re-parse
// yields at least as much (then it is the same usage, possibly under another
// model name). An hour is taken whole from one side, never summed from both.
//
// A loss is the range of half hours [first, last] a missing log can have
// contributed to, counted since 1970. Every log read by offset keeps that range
// in its cursor (see LogHours). Where it is unknown, for example because the log
// was gone before a release that records it could read it, `first` is null and
// `last` comes from the last sync that saw the log, or is null as well.
//
// `cursors.historyLost[source]` lists the losses whose evidence a sync has
// overwritten (a file that got shorter or was replaced).

// Usage in a lost log cannot be newer than the last sync that read it; the
// margin absorbs clock adjustments.
const LOSS_MARGIN_MS = 24 * 60 * 60 * 1000;
const EVERYTHING_LOST = [null, null];

function lossUntil(time) {
  const ms = Date.parse(time || "");
  if (!Number.isFinite(ms)) return EVERYTHING_LOST;
  return [null, Math.floor((ms + LOSS_MARGIN_MS) / HALF_HOUR_MS)];
}

// What is lost with everything read up to this cursor; [] if that had no usage.
function lossesOf(cursor) {
  const span = LogHours.read(cursor);
  if (!span) return [lossUntil(cursor?.updatedAt)];
  return span.isEmpty ? [] : [[span.first, span.last]];
}

// Joins ranges that overlap or touch, so that the stored list stays short.
function mergeLosses(losses) {
  const start = ([first]) => (first === null ? -Infinity : first);
  const end = ([, last]) => (last === null ? Infinity : last);
  const merged = [];
  for (const loss of [...losses].sort((a, b) => (start(a) === start(b) ? 0 : start(a) - start(b)))) {
    const previous = merged[merged.length - 1];
    if (!previous || start(loss) > end(previous) + 1) merged.push([...loss]);
    else if (end(loss) > end(previous)) previous[1] = loss[1];
  }
  return merged;
}

function mayInclude([first, last], hourStart) {
  const index = Math.floor(Date.parse(hourStart) / HALF_HOUR_MS);
  if (first !== null) return !(index < first || index > last);
  // An hour in the future says the clock was off, so time proves nothing.
  return !(last !== null && index > last && index * HALF_HOUR_MS <= Date.now());
}

function recordedLosses(cursors, sourceId) {
  const recorded = cursors.historyLost?.[sourceId];
  if (!recorded) return [];
  // Unreleased builds stored a time or "unknown".
  return Array.isArray(recorded) ? recorded : [lossUntil(recorded)];
}

function recordHistoryLoss(cursors, sourceId, losses) {
  if (losses.length === 0) return;
  cursors.historyLost = {
    ...cursors.historyLost,
    [sourceId]: mergeLosses([...recordedLosses(cursors, sourceId), ...losses]),
  };
}

// Whether the bytes read up to a cursor are still in the file: "yes", "no",
// "shorter" (no, and fewer bytes than that are left) or "unknown". An inode that
// is still the same vouches for a cursor that has no hash.
async function stillHolds(filePath, before, inode) {
  const offset = Number(before?.offset || 0);
  if (offset === 0) return "yes";
  const st = await fs.stat(filePath).catch(() => null);
  if (!st || st.size < offset) return "shorter";
  const known = LogHours.read(before);
  if (known) return (await hashLogTail(filePath, offset)) === known.tailHash ? "yes" : "no";
  return before.inode === inode ? "yes" : "unknown";
}

// The parsers replace cursor entries instead of mutating them, so a shallow
// copy is a faithful snapshot.
function snapshotProgress(cursors) {
  return { ...cursors, files: { ...cursors.files } };
}

// Called after every sync: the cursor of a truncated or replaced log has been
// overwritten, which would make the source look complete again.
async function recordOverwrittenLogs({ before, cursors, trackerDir, home, env = process.env }) {
  const ownersOf = createFileOwnerLookup({ home, env });
  for (const [key, prev] of Object.entries(before.files)) {
    const next = cursors.files?.[key];
    if (!next || (next.inode === prev?.inode && next.offset === prev?.offset)) continue;
    if ((await stillHolds(key, prev, next.inode)) === "yes") continue;
    for (const id of ownersOf(key, prev)) recordHistoryLoss(cursors, id, lossesOf(prev));
  }
  for (const [id, { ledger }] of Object.entries(SOURCES)) {
    if (!ledger) continue;
    const prev = before[ledger.cursorKey];
    if (cursors[ledger.cursorKey]?.offset === prev?.offset) continue;
    if ((await stillHolds(path.join(trackerDir, ledger.fileName), prev)) !== "yes") {
      recordHistoryLoss(cursors, id, lossesOf(prev));
    }
  }
}

// Sources that dedupe by message id: id -> time it was counted, if recorded.
function countedMessageIds(cursors, sourceId) {
  const ids = new Map();
  if (sourceId === "opencode") {
    for (const [id, entry] of Object.entries(cursors.opencode?.messages || {})) {
      ids.set(id, entry?.updatedAt);
    }
    for (const entry of Object.values(cursors.files || {})) {
      if (entry?.messageKey) ids.set(entry.messageKey, entry.updatedAt);
    }
  } else if (sourceId === "gemini") {
    for (const [session, list] of Object.entries(cursors.geminiSeen || {})) {
      for (const id of Array.isArray(list) ? list : []) ids.set(JSON.stringify([session, id]), null);
    }
  }
  return ids;
}

// Compares the progress of earlier syncs with a full re-parse (`shadow`), and
// moves `cursors` onto the files as they are now, so that the regular parse
// that follows adds only what is new. Returns the losses found, [] when the logs
// are complete.
async function reconcileProgress({ cursors, shadow, sourceId, trackerDir, home, env = process.env }) {
  const { ledger, extraCursorKeys = [] } = SOURCES[sourceId];
  const ownersOf = createFileOwnerLookup({ home, env });
  if (!cursors.files || typeof cursors.files !== "object") cursors.files = {};
  const losses = [];
  let tracked = false;

  for (const [key, prev] of Object.entries(cursors.files)) {
    if (!prev || !ownersOf(key, prev).includes(sourceId)) continue;
    tracked = true;
    if (prev.messageKey) continue; // covered by countedMessageIds
    const next = shadow.files?.[key];
    if (!next) {
      losses.push(...lossesOf(prev));
      continue;
    }
    const held = await stillHolds(key, prev, next.inode);
    if (held !== "yes") recordHistoryLoss(cursors, sourceId, lossesOf(prev));
    if (held === "shorter") {
      cursors.files[key] = next;
    } else if (held !== "no" && prev.offset > 0 && prev.inode !== next.inode) {
      cursors.files[key] = { ...prev, inode: next.inode };
    }
    // "no": other content under the same path is read like any other new log.
  }

  if (ledger && Number(cursors[ledger.cursorKey]?.offset || 0) > 0) {
    tracked = true;
    const prev = cursors[ledger.cursorKey];
    const next = shadow[ledger.cursorKey];
    if ((await stillHolds(path.join(trackerDir, ledger.fileName), prev)) !== "yes") {
      recordHistoryLoss(cursors, sourceId, lossesOf(prev));
      cursors[ledger.cursorKey] = next;
    }
  }

  const found = countedMessageIds(shadow, sourceId);
  for (const [id, updatedAt] of countedMessageIds(cursors, sourceId)) {
    tracked = true;
    if (!found.has(id)) losses.push(lossUntil(updatedAt));
  }

  if (!tracked && usedHours(cursors, sourceId).length > 0) {
    // Totals without any record of what they were read from: nothing can be
    // proven, and reading the logs on top would count them twice.
    recordHistoryLoss(cursors, sourceId, [EVERYTHING_LOST]);
    for (const [key, entry] of Object.entries(shadow.files || {})) {
      if (ownersOf(key, entry).includes(sourceId)) cursors.files[key] = entry;
    }
    for (const key of extraCursorKeys) {
      if (key in shadow) cursors[key] = JSON.parse(JSON.stringify(shadow[key]));
    }
  }

  return mergeLosses([...recordedLosses(cursors, sourceId), ...losses]);
}

function isUsed(totals) {
  return Object.values(totals || {}).some((value) => Number(value) > 0);
}

function sumTotals(buckets) {
  const sum = {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  for (const bucket of buckets.values()) addTotals(sum, bucket.totals);
  return sum;
}

function covers(next, prev) {
  return Object.keys(prev).every((field) => next[field] >= prev[field]);
}

function parseProjectKey(key) {
  const [projectKey, source, ...hour] = key.split("|");
  return { projectKey, source, hourStart: hour.join("|") };
}

// hour -> (bucket key -> bucket) for one source.
function groupByHour(buckets, parseKey, sourceId) {
  const hours = new Map();
  for (const [key, bucket] of Object.entries(buckets || {})) {
    const { source, hourStart } = parseKey(key);
    if (source !== sourceId || !hourStart || !bucket?.totals) continue;
    if (!hours.has(hourStart)) hours.set(hourStart, new Map());
    hours.get(hourStart).set(key, bucket);
  }
  return hours;
}

function usedHours(cursors, sourceId) {
  return [...groupByHour(cursors.hourly?.buckets, parseBucketKey, sourceId)]
    .filter(([, buckets]) => isUsed(sumTotals(buckets)))
    .map(([hour]) => hour);
}

// Replaces the source's totals in `cursors` by those re-parsed into `shadow`,
// except for hours that would lose usage. Queues nothing: it leaves
// `cursors.pendingRequeue[source]` for enqueueRebuiltSource, so that one write
// of cursors.json commits the rebuild and a crash after it only repeats the
// enqueueing.
function settleRebuild({
  cursors,
  shadow,
  sourceId,
  losses,
  allowDataLoss,
  home,
  env = process.env,
}) {
  const hourly = normalizeHourlyState(cursors.hourly);
  const project = normalizeProjectState(cursors.projectHourly);
  const nextProject = normalizeProjectState(shadow.projectHourly);
  const mayBeLost = (hour) => !allowDataLoss && losses.some((loss) => mayInclude(loss, hour));
  const earlier = cursors.pendingRequeue?.[sourceId];
  const retract = new Set(earlier?.hourly);
  const retractProjects = new Map((earlier?.projects || []).map((r) => [JSON.stringify(r), r]));
  const none = new Map();
  let keptHours = 0;
  let keptProjectHours = 0;

  const prevHours = groupByHour(hourly.buckets, parseBucketKey, sourceId);
  const nextHours = groupByHour(shadow.hourly?.buckets, parseBucketKey, sourceId);
  for (const hour of new Set([...prevHours.keys(), ...nextHours.keys()])) {
    const prev = prevHours.get(hour) || none;
    const next = nextHours.get(hour) || none;
    for (const [key, bucket] of prev) {
      if (!isUsed(bucket.totals)) continue;
      retract.add(key);
      if (bucket.alignedModel) retract.add(`${sourceId}|${bucket.alignedModel}|${hour}`);
    }
    // Cursors of version < 3 queued one row per hour, "unknown" if models were mixed.
    const groupKey = `${sourceId}|${hour}`;
    if (hourly.groupQueued[groupKey]) retract.add(`${sourceId}|unknown|${hour}`);
    delete hourly.groupQueued[groupKey];

    if (mayBeLost(hour) && !covers(sumTotals(next), sumTotals(prev))) {
      keptHours += 1;
      for (const bucket of prev.values()) bucket.queuedKey = null;
      continue;
    }
    for (const key of prev.keys()) delete hourly.buckets[key];
    for (const [key, { totals }] of next) hourly.buckets[key] = { totals, queuedKey: null };
  }

  for (const [key, meta] of Object.entries(nextProject.projects)) {
    const current = project.projects[key];
    if (!current || String(meta.updated_at) > String(current.updated_at)) {
      project.projects[key] = meta;
    }
  }
  const prevProjectHours = groupByHour(project.buckets, parseProjectKey, sourceId);
  const nextProjectHours = groupByHour(nextProject.buckets, parseProjectKey, sourceId);
  const foundProjects = new Set();
  for (const buckets of nextProjectHours.values()) {
    for (const key of buckets.keys()) foundProjects.add(parseProjectKey(key).projectKey);
  }
  for (const hour of new Set([...prevProjectHours.keys(), ...nextProjectHours.keys()])) {
    const prev = prevProjectHours.get(hour) || none;
    const next = nextProjectHours.get(hour) || none;
    let projectGone = false;
    for (const [key, bucket] of prev) {
      const { projectKey } = parseProjectKey(key);
      if (project.projects[projectKey]?.status === "blocked") {
        // Not public any more: must not be uploaded again, not even as zero.
        delete project.buckets[key];
        prev.delete(key);
        continue;
      }
      if (!isUsed(bucket.totals)) continue;
      if (!foundProjects.has(projectKey)) projectGone = true;
      if (!bucket.project_ref) continue;
      const row = {
        project_ref: bucket.project_ref,
        project_key: projectKey,
        source: sourceId,
        hour_start: hour,
      };
      retractProjects.set(JSON.stringify(row), row);
    }
    // The logs can be complete while the repository they ran in is gone, which
    // leaves usage in this hour that no project claims.
    const nextSum = sumTotals(next);
    const unclaimed = sumTotals(nextHours.get(hour) || none).total_tokens > nextSum.total_tokens;
    if (
      !allowDataLoss &&
      ((projectGone && unclaimed) || (mayBeLost(hour) && !covers(nextSum, sumTotals(prev))))
    ) {
      keptProjectHours += 1;
      for (const bucket of prev.values()) bucket.queuedKey = null;
      continue;
    }
    for (const key of prev.keys()) delete project.buckets[key];
    for (const [key, bucket] of next) project.buckets[key] = { ...bucket, queuedKey: null };
  }

  cursors.hourly = hourly;
  cursors.projectHourly = project;
  if (allowDataLoss || losses.length === 0 || keptHours + keptProjectHours === 0) {
    // Every total now comes from the logs at hand: their progress is the new
    // baseline and earlier losses no longer matter.
    scrubProgress({ cursors, sourceId, home, env });
    const ownersOf = createFileOwnerLookup({ home, env });
    for (const [key, entry] of Object.entries(shadow.files || {})) {
      if (ownersOf(key, entry).includes(sourceId)) cursors.files[key] = entry;
    }
    for (const key of SOURCES[sourceId].extraCursorKeys || []) {
      if (key in shadow) cursors[key] = shadow[key];
    }
    if (cursors.historyLost) delete cursors.historyLost[sourceId];
  }
  cursors.pendingRequeue = {
    ...cursors.pendingRequeue,
    [sourceId]: { hourly: [...retract], projects: [...retractProjects.values()] },
  };
  return { keptHours, keptProjectHours };
}

module.exports = {
  EVERYTHING_LOST,
  scrubSourceCursors,
  listSupportedSources,
  normalizeRebuildSourceId,
  snapshotProgress,
  recordOverwrittenLogs,
  reconcileProgress,
  settleRebuild,
  usedHours,
};
