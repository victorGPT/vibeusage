const fs = require("node:fs/promises");

const { ensureDir, readJson, writeJson } = require("./fs");
const { JsonlTail } = require("./jsonl");
const { isUploadableHourStart, parseQueueLine, tokenFields } = require("./queue-rows");
const { ingestHourly } = require("./vibeusage-api");

const DEFAULT_SOURCE = "codex";
const DEFAULT_MODEL = "unknown";
const BUCKET_SEPARATOR = "|";
const MAX_INGEST_BUCKETS = 500;

async function drainQueueToCloud({
  baseUrl,
  deviceToken,
  deviceSubscriptions,
  queuePath,
  queueStatePath,
  projectQueuePath,
  projectQueueStatePath,
  maxBatches,
  batchSize,
  onProgress,
}) {
  await ensureDir(require("node:path").dirname(queueStatePath));
  const projectQueueEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  if (projectQueueEnabled && (!projectQueueStatePath || projectQueueStatePath.length === 0)) {
    throw new Error("projectQueueStatePath is required when projectQueuePath is set");
  }
  if (projectQueueEnabled) {
    await ensureDir(require("node:path").dirname(projectQueueStatePath));
  }

  const state = (await readJson(queueStatePath)) || { offset: 0 };
  let offset = Number(state.offset || 0);
  const projectStatePath = projectQueueEnabled ? projectQueueStatePath : null;
  const projectState = projectQueueEnabled
    ? (await readJson(projectStatePath)) || { offset: 0 }
    : { offset: 0 };
  let projectOffset = Number(projectState.offset || 0);
  let inserted = 0;
  let skipped = 0;
  let attempted = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const queueSize = await safeFileSize(queuePath);
  const projectQueueSize = projectQueueEnabled ? await safeFileSize(projectQueuePath) : 0;
  const maxBuckets = Math.max(1, Math.floor(Number(batchSize || 200)));
  const totalLimit = Math.min(maxBuckets, MAX_INGEST_BUCKETS);

  const normalizedSubscriptions = Array.isArray(deviceSubscriptions)
    ? deviceSubscriptions.filter((entry) => entry && typeof entry === "object")
    : [];

  for (let batch = 0; batch < maxBatches; batch++) {
    const hasHourly = queueSize > offset;
    const hasProject = projectQueueEnabled && projectQueueSize > projectOffset;
    let hourlyLimit = 0;
    let projectLimit = 0;

    if (hasHourly && hasProject) {
      hourlyLimit = Math.ceil(totalLimit / 2);
      projectLimit = totalLimit - hourlyLimit;
    } else if (hasHourly) {
      hourlyLimit = totalLimit;
    } else if (hasProject) {
      projectLimit = totalLimit;
    }

    const res =
      hourlyLimit > 0
        ? await readBatch(queuePath, offset, hourlyLimit)
        : { buckets: [], nextOffset: offset };
    const projectRes =
      projectLimit > 0
        ? await readProjectBatch(projectQueuePath, projectOffset, projectLimit)
        : { buckets: [], nextOffset: projectOffset };
    const hasBuckets = res.buckets.length > 0 || projectRes.buckets.length > 0;
    if (!hasBuckets && res.nextOffset === offset && projectRes.nextOffset === projectOffset) break;

    attempted += res.buckets.length + projectRes.buckets.length;
    // Nothing uploadable up to the new offset: just persist it.
    const ingest = hasBuckets
      ? await ingestHourly({
          baseUrl,
          deviceToken,
          hourly: res.buckets,
          project_hourly: projectRes.buckets,
          device_subscriptions: batch === 0 ? normalizedSubscriptions : undefined,
        })
      : {};
    inserted += ingest.inserted || 0;
    skipped += ingest.skipped || 0;

    offset = res.nextOffset;
    state.offset = offset;
    state.updatedAt = new Date().toISOString();
    await writeJson(queueStatePath, state);
    if (projectQueuePath) {
      projectOffset = projectRes.nextOffset;
      projectState.offset = projectOffset;
      projectState.updatedAt = new Date().toISOString();
      await writeJson(projectStatePath, projectState);
    }

    if (cb) {
      const combinedOffset = offset + projectOffset;
      cb({
        batch: batch + 1,
        maxBatches,
        offset: combinedOffset,
        queueSize: queueSize + projectQueueSize,
        inserted,
        skipped,
      });
    }
  }

  return { inserted, skipped, attempted };
}

function readBatch(queuePath, startOffset, maxBuckets) {
  return readRows(queuePath, startOffset, maxBuckets, (row) => {
    if (!isUploadableHourStart(row.hour_start)) return null;
    const source = normalizeText(row.source)?.toLowerCase() || DEFAULT_SOURCE;
    const model = normalizeText(row.model) || DEFAULT_MODEL;
    return {
      key: bucketKey(source, model, row.hour_start),
      bucket: { ...row, source, model, ...tokenFields(row) },
    };
  });
}

function readProjectBatch(queuePath, startOffset, maxBuckets) {
  return readRows(queuePath, startOffset, maxBuckets, (row) => {
    const projectKey = normalizeText(row.project_key);
    const projectRef = normalizeText(row.project_ref);
    if (!isUploadableHourStart(row.hour_start) || !projectKey || !projectRef) return null;
    const source = normalizeText(row.source)?.toLowerCase() || DEFAULT_SOURCE;
    return {
      key: projectBucketKey(projectKey, source, row.hour_start),
      bucket: {
        ...row,
        source,
        project_key: projectKey,
        project_ref: projectRef,
        ...tokenFields(row),
      },
    };
  });
}

// Rows carry absolute bucket totals and the server upserts them, so sending a
// row twice is harmless while skipping one is not. Hence `wasSkipped`: whenever
// the offset points into a line, that line is read again from its start.
async function readRows(queuePath, startOffset, maxBuckets, toBucket) {
  const tail = new JsonlTail(queuePath, startOffset, { wasSkipped: () => true });
  const buckets = new Map();
  let nextOffset = startOffset;
  let rowsRead = 0;
  let full = false;
  for await (const line of tail.lines()) {
    const rows = parseQueueLine(line).map(toBucket).filter(Boolean);
    if (rowsRead > 0 && rowsRead + rows.length > maxBuckets) {
      full = true;
      break;
    }
    for (const { key, bucket } of rows) buckets.set(key, bucket);
    rowsRead += rows.length;
    nextOffset = tail.endOffset;
    if (rowsRead >= maxBuckets) {
      full = true;
      break;
    }
  }
  // Only a crash leaves an unfinished last line (writer and uploader share the
  // sync lock). Step over it so it does not count as pending forever; if rows
  // get glued to it later, the offset points into that line and it is re-read.
  if (!full) nextOffset = Math.max(nextOffset, tail.size);
  return { buckets: Array.from(buckets.values()), nextOffset };
}

async function safeFileSize(p) {
  try {
    const st = await fs.stat(p);
    return st && st.isFile() ? st.size : 0;
  } catch (_e) {
    return 0;
  }
}

function bucketKey(source, model, hourStart) {
  return `${source}${BUCKET_SEPARATOR}${model}${BUCKET_SEPARATOR}${hourStart}`;
}

function projectBucketKey(projectKey, source, hourStart) {
  return `${projectKey}${BUCKET_SEPARATOR}${source}${BUCKET_SEPARATOR}${hourStart}`;
}

// NUL and lone surrogates cannot be stored by the database and would fail the batch.
function normalizeText(value) {
  if (typeof value !== "string") return null;
  return value.replace(/[\u0000\p{Surrogate}]/gu, "").trim() || null;
}

module.exports = { drainQueueToCloud };
