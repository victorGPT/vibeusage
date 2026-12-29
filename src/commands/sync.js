const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const cp = require("node:child_process");

const { ensureDir, readJson, writeJson, openLock } = require("../lib/fs");
const {
  EVERYTHING_LOST,
  scrubSourceCursors,
  listSupportedSources,
  normalizeRebuildSourceId,
  snapshotProgress,
  recordOverwrittenLogs,
  reconcileProgress,
  settleRebuild,
  usedHours,
} = require("../lib/cursor-scrub");
const { resolveAntigravityBrainDirs } = require("../lib/antigravity-config");
const {
  listRolloutFiles,
  listClaudeProjectFiles,
  listGeminiSessionFiles,
  listAntigravityTranscriptFiles,
  listKimiSessionFiles,
  listKimiCodeSessionFiles,
  listPiSessionFiles,
  resolvePiAgentDir,
  parseRolloutIncremental,
  parseClaudeIncremental,
  parseGeminiIncremental,
  parseAntigravityIncremental,
  parseKimiIncremental,
  parsePiIncremental,
  parseOpencodeIncremental,
  normalizeHourlyState,
  normalizeProjectState,
  parseBucketKey,
  getHourlyBucket,
  addTotals,
  bucketKey,
  enqueueTouchedBuckets,
  enqueueRetractedBuckets,
  enqueueRebuiltSource,
  toUtcHalfHourStart,
} = require("../lib/rollout");
const { drainQueueToCloud } = require("../lib/uploader");
const { toTokenCount } = require("../lib/queue-rows");
const { readOpenclawUsageLedger } = require("../lib/openclaw-usage-ledger");
const { readHermesUsageLedger } = require("../lib/hermes-usage-ledger");
const { collectLocalSubscriptions } = require("../lib/subscriptions");
const { createProgress, renderBar, formatNumber, formatBytes } = require("../lib/progress");
const { syncHeartbeat } = require("../lib/vibeusage-api");
const {
  DEFAULTS: UPLOAD_DEFAULTS,
  normalizeState: normalizeUploadState,
  decideAutoUpload,
  recordUploadSuccess,
  recordUploadFailure,
} = require("../lib/upload-throttle");
const { purgeProjectUsage } = require("../lib/project-usage-purge");
const { resolveTrackerPaths } = require("../lib/tracker-paths");
const { resolveRuntimeConfig } = require("../lib/runtime-config");

async function cmdSync(argv) {
  const opts = parseArgs(argv);
  const home = os.homedir();
  const { trackerDir } = await resolveTrackerPaths({ home });

  await ensureDir(trackerDir);
  if (opts.fromOpenclaw) {
    await writeOpenclawSignal(trackerDir);
  }

  const lockPath = path.join(trackerDir, "sync.lock");
  const lock = await openLock(lockPath, { quietIfLocked: opts.auto });
  if (!lock) return;

  let progress = null;
  try {
    progress = !opts.auto ? createProgress({ stream: process.stdout }) : null;
    const configPath = path.join(trackerDir, "config.json");
    const cursorsPath = path.join(trackerDir, "cursors.json");
    const queuePath = path.join(trackerDir, "queue.jsonl");
    const queueStatePath = path.join(trackerDir, "queue.state.json");
    const projectQueuePath = path.join(trackerDir, "project.queue.jsonl");
    const projectQueueStatePath = path.join(trackerDir, "project.queue.state.json");
    const uploadThrottlePath = path.join(trackerDir, "upload.throttle.json");

    const config = await readJson(configPath);
    const cursors = (await readJson(cursorsPath)) || { version: 1, files: {}, updatedAt: null };

    if (opts.rebuild) {
      // Only the intent is persisted. The previous totals stay in place until
      // the re-parse is settled, so after a crash the next sync starts the
      // rebuild over from an intact state.
      cursors.pendingRebuild = {
        ...cursors.pendingRebuild,
        [opts.rebuild]: { allowDataLoss: opts.allowDataLoss },
      };
      await writeJson(cursorsPath, cursors);
    }

    const uploadThrottle = normalizeUploadState(await readJson(uploadThrottlePath));
    let uploadThrottleState = uploadThrottle;

    const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
    const codeHome = process.env.CODE_HOME || path.join(home, ".code");
    const claudeProjectsDir = path.join(home, ".claude", "projects");
    const geminiHome = process.env.GEMINI_HOME || path.join(home, ".gemini");
    const geminiTmpDir = path.join(geminiHome, "tmp");
    const antigravityBrainDirs = resolveAntigravityBrainDirs({ home, env: process.env });
    const kimiHome = process.env.KIMI_HOME || path.join(home, ".kimi");
    const kimiSessionsDir = path.join(kimiHome, "sessions");
    const kimiCodeHome = process.env.KIMI_CODE_HOME || path.join(home, ".kimi-code");
    const piSessionsDir = path.join(resolvePiAgentDir({ home, env: process.env }), "sessions");
    const xdgDataHome = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
    const opencodeHome = process.env.OPENCODE_HOME || path.join(xdgDataHome, "opencode");
    const opencodeDbPath = path.join(opencodeHome, "opencode.db");

    const parseSource = createSourceParser({
      trackerDir,
      codexSessionsDir: path.join(codexHome, "sessions"),
      codeSessionsDir: path.join(codeHome, "sessions"),
      claudeProjectsDir,
      geminiTmpDir,
      antigravityBrainDirs,
      kimiSessionsDir,
      kimiCodeSessionsDir: path.join(kimiCodeHome, "sessions"),
      piSessionsDir,
      opencodeDbPath,
    });
    // Each pending rebuild is first re-parsed from scratch into a copy; the
    // regular parse below then brings the previous totals up to date, and
    // finishRebuilds compares the two.
    const rebuilds = [];
    for (const [sourceId, intent] of Object.entries(cursors.pendingRebuild || {})) {
      if (!listSupportedSources().includes(sourceId)) continue;
      rebuilds.push(
        await startRebuild({
          cursors,
          sourceId,
          allowDataLoss: Boolean(intent?.allowDataLoss),
          parseSource,
          trackerDir,
          home,
          quiet: opts.auto,
        }),
      );
    }
    const progressBefore = snapshotProgress(cursors);
    // The OpenClaw ledger is only read on request; a rebuild left over from an
    // interrupted sync is one.
    const readOpenclaw = opts.fromOpenclaw || rebuilds.some((r) => r.sourceId === "openclaw");

    const sources = [
      { source: "codex", sessionsDir: path.join(codexHome, "sessions") },
      { source: "every-code", sessionsDir: path.join(codeHome, "sessions") },
    ];

    const rolloutFiles = [];
    const seenSessions = new Set();
    for (const entry of sources) {
      if (seenSessions.has(entry.sessionsDir)) continue;
      seenSessions.add(entry.sessionsDir);
      const files = await listRolloutFiles(entry.sessionsDir);
      for (const filePath of files) {
        rolloutFiles.push({ path: filePath, source: entry.source });
      }
    }

    if (progress?.enabled) {
      progress.start(
        `Parsing ${renderBar(0)} 0/${formatNumber(rolloutFiles.length)} files | buckets 0`,
      );
    }

    const parseResult = await parseRolloutIncremental({
      rolloutFiles,
      cursors,
      queuePath,
      projectQueuePath,
      onProgress: (p) => {
        if (!progress?.enabled) return;
        const pct = p.total > 0 ? p.index / p.total : 1;
        progress.update(
          `Parsing ${renderBar(pct)} ${formatNumber(p.index)}/${formatNumber(p.total)} files | buckets ${formatNumber(
            p.bucketsQueued,
          )}`,
        );
      },
    });

    const hermesResult = await parseHermesUsageLedger({
      trackerDir,
      cursors,
      queuePath,
    });

    const openclawResult = readOpenclaw
      ? await parseOpenclawSanitizedLedger({
          trackerDir,
          cursors,
          queuePath,
        })
      : { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };

    const claudeFiles = await listClaudeProjectFiles(claudeProjectsDir);
    let claudeResult = { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, dedupSkipped: 0 };
    if (claudeFiles.length > 0) {
      if (progress?.enabled) {
        progress.start(
          `Parsing Claude ${renderBar(0)} 0/${formatNumber(claudeFiles.length)} files | buckets 0`,
        );
      }
      claudeResult = await parseClaudeIncremental({
        projectFiles: claudeFiles,
        cursors,
        queuePath,
        projectQueuePath,
        onProgress: (p) => {
          if (!progress?.enabled) return;
          const pct = p.total > 0 ? p.index / p.total : 1;
          progress.update(
            `Parsing Claude ${renderBar(pct)} ${formatNumber(p.index)}/${formatNumber(p.total)} files | buckets ${formatNumber(
              p.bucketsQueued,
            )}`,
          );
        },
        source: "claude",
      });
      await maybeWarnClaudeDedupSpike({ trackerDir, claudeResult });
    }

    const geminiFiles = await listGeminiSessionFiles(geminiTmpDir);
    let geminiResult = { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    if (geminiFiles.length > 0) {
      if (progress?.enabled) {
        progress.start(
          `Parsing Gemini ${renderBar(0)} 0/${formatNumber(geminiFiles.length)} files | buckets 0`,
        );
      }
      geminiResult = await parseGeminiIncremental({
        sessionFiles: geminiFiles,
        cursors,
        queuePath,
        projectQueuePath,
        onProgress: (p) => {
          if (!progress?.enabled) return;
          const pct = p.total > 0 ? p.index / p.total : 1;
          progress.update(
            `Parsing Gemini ${renderBar(pct)} ${formatNumber(p.index)}/${formatNumber(p.total)} files | buckets ${formatNumber(
              p.bucketsQueued,
            )}`,
          );
        },
        source: "gemini",
      });
    }

    const antigravityFiles = await listAntigravityTranscriptFiles(antigravityBrainDirs);
    let antigravityResult = { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    if (antigravityFiles.length > 0) {
      if (progress?.enabled) {
        progress.start(
          `Parsing Antigravity ${renderBar(0)} 0/${formatNumber(antigravityFiles.length)} files | buckets 0`,
        );
      }
      antigravityResult = await parseAntigravityIncremental({
        sessionFiles: antigravityFiles,
        cursors,
        queuePath,
        projectQueuePath,
        onProgress: (p) => {
          if (!progress?.enabled) return;
          const pct = p.total > 0 ? p.index / p.total : 1;
          progress.update(
            `Parsing Antigravity ${renderBar(pct)} ${formatNumber(p.index)}/${formatNumber(p.total)} files | buckets ${formatNumber(
              p.bucketsQueued,
            )}`,
          );
        },
        source: "antigravity",
      });
    }

    const kimiFiles = [
      ...(await listKimiSessionFiles(kimiSessionsDir)),
      ...(await listKimiCodeSessionFiles(path.join(kimiCodeHome, "sessions"))),
    ];
    let kimiResult = { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    if (kimiFiles.length > 0) {
      if (progress?.enabled) {
        progress.start(
          `Parsing Kimi ${renderBar(0)} 0/${formatNumber(kimiFiles.length)} files | buckets 0`,
        );
      }
      kimiResult = await parseKimiIncremental({
        sessionFiles: kimiFiles,
        cursors,
        queuePath,
        projectQueuePath,
        onProgress: (p) => {
          if (!progress?.enabled) return;
          const pct = p.total > 0 ? p.index / p.total : 1;
          progress.update(
            `Parsing Kimi ${renderBar(pct)} ${formatNumber(p.index)}/${formatNumber(p.total)} files | buckets ${formatNumber(
              p.bucketsQueued,
            )}`,
          );
        },
        source: "kimi",
      });
    }

    const piFiles = await listPiSessionFiles(piSessionsDir);
    let piResult = { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    if (piFiles.length > 0) {
      if (progress?.enabled) {
        progress.start(`Parsing Pi ${renderBar(0)} 0/${formatNumber(piFiles.length)} files | buckets 0`);
      }
      piResult = await parsePiIncremental({
        sessionFiles: piFiles,
        cursors,
        queuePath,
        projectQueuePath,
        onProgress: (p) => {
          if (!progress?.enabled) return;
          const pct = p.total > 0 ? p.index / p.total : 1;
          progress.update(
            `Parsing Pi ${renderBar(pct)} ${formatNumber(p.index)}/${formatNumber(p.total)} files | buckets ${formatNumber(
              p.bucketsQueued,
            )}`,
          );
        },
        source: "pi",
      });
    }

    let opencodeResult = { filesProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    opencodeResult = await parseOpencodeIncremental({
      opencodeDbPath,
      cursors,
      queuePath,
      projectQueuePath,
      source: "opencode",
    });

    await recordOverwrittenLogs({ before: progressBefore, cursors, trackerDir, home });

    const rebuildReports = await finishRebuilds({
      rebuilds,
      cursors,
      parseSource,
      queuePath,
      projectQueuePath,
      opencodeStatus: opencodeResult.sqliteStatus,
      home,
    });
    let rebuiltBucketsQueued = 0;
    if (cursors.pendingRequeue) {
      // Commit first: from here on a crash can only repeat the rows below.
      await writeJson(cursorsPath, cursors);
      cursors.hourly = normalizeHourlyState(cursors.hourly);
      cursors.projectHourly = normalizeProjectState(cursors.projectHourly);
      for (const [source, retract] of Object.entries(cursors.pendingRequeue)) {
        rebuiltBucketsQueued += await enqueueRebuiltSource({
          queuePath,
          projectQueuePath,
          hourlyState: cursors.hourly,
          projectState: cursors.projectHourly,
          source,
          retract,
        });
      }
      delete cursors.pendingRequeue;
    }

    // Left behind by an unfinished rebuild of 0.8.1 / 0.8.2, which dropped the
    // previous totals: only a bucket whose hour has been counted again can be
    // told apart from one whose logs are gone.
    const deferredRetractSources = new Set();
    if (!readOpenclaw) {
      deferredRetractSources.add("openclaw");
    }
    if (
      opencodeResult.sqliteStatus === "query-failed" ||
      opencodeResult.sqliteStatus === "missing-sqlite3"
    ) {
      deferredRetractSources.add("opencode");
    }

    let retractedBucketsQueued = 0;
    if (Array.isArray(cursors.pendingRetractBuckets) && cursors.pendingRetractBuckets.length > 0) {
      const readyKeys = [];
      const deferredKeys = [];
      const countedHours = new Set(
        Object.entries(cursors.hourly?.buckets || {})
          .filter(([, bucket]) => Number(bucket?.totals?.total_tokens) > 0)
          .map(([key]) => parseBucketKey(key))
          .map(({ source, hourStart }) => `${source}|${hourStart}`),
      );
      for (const key of cursors.pendingRetractBuckets) {
        const sep = typeof key === "string" ? key.indexOf("|") : -1;
        const keySource = sep > 0 ? key.slice(0, sep).trim().toLowerCase() : "";
        if (keySource && deferredRetractSources.has(keySource)) {
          deferredKeys.push(key);
        } else {
          const { source, hourStart } = parseBucketKey(key);
          if (countedHours.has(`${source}|${hourStart}`)) readyKeys.push(key);
        }
      }
      if (readyKeys.length > 0) {
        retractedBucketsQueued = await enqueueRetractedBuckets({
          queuePath,
          hourlyState: normalizeHourlyState(cursors.hourly),
          retractedBucketKeys: readyKeys,
        });
      }
      if (deferredKeys.length > 0) {
        cursors.pendingRetractBuckets = deferredKeys;
      } else {
        delete cursors.pendingRetractBuckets;
      }
    }

    if (cursors?.projectHourly?.projects && projectQueuePath && projectQueueStatePath) {
      for (const [projectKey, meta] of Object.entries(cursors.projectHourly.projects)) {
        if (!meta || typeof meta !== "object") continue;
        if (meta.status !== "blocked" || !meta.purge_pending) continue;
        await purgeProjectUsage({
          projectKey,
          projectQueuePath,
          projectQueueStatePath,
          projectState: cursors.projectHourly,
        });
        meta.purge_pending = false;
        meta.purged_at = new Date().toISOString();
      }
    }

    cursors.updatedAt = new Date().toISOString();
    await writeJson(cursorsPath, cursors);

    progress?.stop();
    if (!opts.auto) {
      for (const report of rebuildReports) process.stdout.write(formatRebuildReport(report));
    }

    const runtime = resolveRuntimeConfig({ config: config || {}, env: process.env });
    const deviceToken = runtime.deviceToken;
    const baseUrl = runtime.baseUrl;

    let uploadResult = null;
    let uploadAttempted = false;
    if (deviceToken) {
      const beforeState = (await readJson(queueStatePath)) || { offset: 0 };
      const projectBeforeState = (await readJson(projectQueueStatePath)) || { offset: 0 };
      const queueSize = await safeStatSize(queuePath);
      const projectQueueSize = await safeStatSize(projectQueuePath);
      const pendingBytes =
        Math.max(0, queueSize - Number(beforeState.offset || 0)) +
        Math.max(0, projectQueueSize - Number(projectBeforeState.offset || 0));
      let maxBatches = opts.auto ? 3 : opts.drain ? 10_000 : 10;
      let batchSize = UPLOAD_DEFAULTS.batchSize;
      let allowUpload = pendingBytes > 0;
      let autoDecision = null;

      if (opts.auto) {
        autoDecision = decideAutoUpload({
          nowMs: Date.now(),
          pendingBytes,
          state: uploadThrottle,
        });
        allowUpload = allowUpload && autoDecision.allowed;
        maxBatches = autoDecision.allowed ? autoDecision.maxBatches : 0;
        batchSize = autoDecision.batchSize;
        if (!autoDecision.allowed && pendingBytes > 0 && autoDecision.blockedUntilMs > 0) {
          const reason = deriveAutoSkipReason({ decision: autoDecision, state: uploadThrottle });
          await scheduleAutoRetry({
            trackerDir,
            retryAtMs: autoDecision.blockedUntilMs,
            reason,
            pendingBytes,
            source: "auto-throttled",
            autoRetryNoSpawn: runtime.autoRetryNoSpawn,
          });
        }
      }

      if (progress?.enabled && pendingBytes > 0 && allowUpload) {
        const totalSize = queueSize + projectQueueSize;
        const totalOffset =
          Number(beforeState.offset || 0) + Number(projectBeforeState.offset || 0);
        const pct = totalSize > 0 ? totalOffset / totalSize : 0;
        progress.start(
          `Uploading ${renderBar(pct)} ${formatBytes(totalOffset)}/${formatBytes(totalSize)} | inserted 0 skipped 0`,
        );
      }

      if (allowUpload && maxBatches > 0) {
        uploadAttempted = true;
        const deviceSubscriptions = await collectLocalSubscriptions({
          home,
          env: process.env,
          probeKeychain: true,
          probeKeychainDetails: true,
        });
        try {
          uploadResult = await drainQueueToCloud({
            baseUrl,
            deviceToken,
            deviceSubscriptions,
            queuePath,
            queueStatePath,
            projectQueuePath,
            projectQueueStatePath,
            maxBatches,
            batchSize,
            onProgress: (u) => {
              if (!progress?.enabled) return;
              const pct = u.queueSize > 0 ? u.offset / u.queueSize : 1;
              progress.update(
                `Uploading ${renderBar(pct)} ${formatBytes(u.offset)}/${formatBytes(u.queueSize)} | inserted ${formatNumber(
                  u.inserted,
                )} skipped ${formatNumber(u.skipped)}`,
              );
            },
          });
          if (uploadResult.attempted > 0) {
            const next = recordUploadSuccess({ nowMs: Date.now(), state: uploadThrottleState });
            uploadThrottleState = next;
            await writeJson(uploadThrottlePath, next);
          }
        } catch (e) {
          const next = recordUploadFailure({
            nowMs: Date.now(),
            state: uploadThrottleState,
            error: e,
          });
          uploadThrottleState = next;
          await writeJson(uploadThrottlePath, next);
          if (opts.auto && pendingBytes > 0) {
            const retryAtMs = Math.max(next.nextAllowedAtMs || 0, next.backoffUntilMs || 0);
            if (retryAtMs > 0) {
              await scheduleAutoRetry({
                trackerDir,
                retryAtMs,
                reason: "backoff",
                pendingBytes,
                source: "auto-error",
                autoRetryNoSpawn: runtime.autoRetryNoSpawn,
              });
            }
          }
          throw e;
        }
      } else {
        uploadResult = { inserted: 0, skipped: 0 };
      }

      progress?.stop();
    }

    const afterState = (await readJson(queueStatePath)) || { offset: 0 };
    const queueSize = await safeStatSize(queuePath);
    const projectAfterState = (await readJson(projectQueueStatePath)) || { offset: 0 };
    const projectQueueSize = await safeStatSize(projectQueuePath);
    const pendingBytes =
      Math.max(0, queueSize - Number(afterState.offset || 0)) +
      Math.max(0, projectQueueSize - Number(projectAfterState.offset || 0));

    if (pendingBytes <= 0) {
      await clearAutoRetry(trackerDir);
    } else if (opts.auto && uploadAttempted) {
      const retryAtMs = Number(uploadThrottleState?.nextAllowedAtMs || 0);
      if (retryAtMs > Date.now()) {
        await scheduleAutoRetry({
          trackerDir,
          retryAtMs,
          reason: "backlog",
          pendingBytes,
          source: "auto-backlog",
          autoRetryNoSpawn: runtime.autoRetryNoSpawn,
        });
      }
    }

    await maybeSendHeartbeat({
      baseUrl,
      deviceToken,
      trackerDir,
      uploadResult,
      pendingBytes,
    });

    if (!opts.auto) {
      const totalParsed =
        parseResult.filesProcessed +
        hermesResult.filesProcessed +
        openclawResult.filesProcessed +
        claudeResult.filesProcessed +
        geminiResult.filesProcessed +
        antigravityResult.filesProcessed +
        kimiResult.filesProcessed +
        piResult.filesProcessed +
        opencodeResult.filesProcessed;
      const totalBuckets =
        parseResult.bucketsQueued +
        hermesResult.bucketsQueued +
        openclawResult.bucketsQueued +
        claudeResult.bucketsQueued +
        geminiResult.bucketsQueued +
        antigravityResult.bucketsQueued +
        kimiResult.bucketsQueued +
        piResult.bucketsQueued +
        opencodeResult.bucketsQueued +
        rebuiltBucketsQueued +
        retractedBucketsQueued;
      process.stdout.write(
        [
          "Sync finished:",
          `- Parsed files: ${totalParsed}`,
          `- New 30-min buckets queued: ${totalBuckets}`,
          deviceToken
            ? `- Uploaded: ${uploadResult.inserted} inserted, ${uploadResult.skipped} skipped`
            : "- Uploaded: skipped (no device token)",
          deviceToken && pendingBytes > 0 && !opts.drain
            ? `- Remaining: ${formatBytes(pendingBytes)} pending (run sync again, or use --drain)`
            : null,
          "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
      if (
        opencodeResult.sqliteStatus === "missing-sqlite3" ||
        opencodeResult.sqliteStatus === "query-failed"
      ) {
        const reason = opencodeResult.sqliteErrorCode
          ? `${opencodeResult.sqliteStatus} (${opencodeResult.sqliteErrorCode})`
          : opencodeResult.sqliteStatus;
        process.stderr.write(
          `Warning: OpenCode usage may be incomplete because the SQLite reader is ${reason}. Run \`vibeusage doctor\` for details.\n`,
        );
      }
    }
  } finally {
    progress?.stop();
    await lock.release();
    await fs.unlink(lockPath).catch(() => {});
  }
}

function parseArgs(argv) {
  const out = {
    auto: false,
    fromNotify: false,
    fromRetry: false,
    fromOpenclaw: false,
    drain: false,
    rebuild: null,
    allowDataLoss: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--auto") out.auto = true;
    else if (a === "--from-notify") out.fromNotify = true;
    else if (a === "--from-retry") out.fromRetry = true;
    else if (a === "--from-openclaw") out.fromOpenclaw = true;
    else if (a === "--drain") out.drain = true;
    else if (a === "--allow-data-loss") out.allowDataLoss = true;
    else if (a === "--rebuild") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) {
        throw new Error("--rebuild requires a source id (e.g. --rebuild claude)");
      }
      out.rebuild = v;
    } else if (a.startsWith("--rebuild=")) {
      const v = a.slice("--rebuild=".length);
      if (!v) throw new Error("--rebuild= requires a source id");
      out.rebuild = v;
    } else throw new Error(`Unknown option: ${a}`);
  }
  if (out.allowDataLoss && !out.rebuild) {
    throw new Error("--allow-data-loss only applies to --rebuild <source>");
  }
  if (out.rebuild) {
    out.rebuild = normalizeRebuildSourceId(out.rebuild);
    const supported = listSupportedSources();
    if (!supported.includes(out.rebuild)) {
      throw new Error(
        `--rebuild: unknown source '${out.rebuild}'. Supported: ${supported.join(", ")}`,
      );
    }
    // A rebuild always wants a full upload pass, otherwise the freshly-rebuilt
    // buckets would sit in queue.jsonl behind the default 10-batch cap.
    out.drain = true;
    // OpenClaw is the only source whose ledger parsing is gated behind an
    // explicit flag (see sync flow's `opts.fromOpenclaw ? parseOpenclaw... : noop`).
    // Force the flag so a rebuild leaves the same trigger marker.
    if (out.rebuild === "openclaw") out.fromOpenclaw = true;
  }
  return out;
}

module.exports = { cmdSync };

// Parses one source with the parser the regular sync uses for it.
function createSourceParser({
  trackerDir,
  codexSessionsDir,
  codeSessionsDir,
  claudeProjectsDir,
  geminiTmpDir,
  antigravityBrainDirs,
  kimiSessionsDir,
  kimiCodeSessionsDir,
  piSessionsDir,
  opencodeDbPath,
}) {
  const rollouts = async (source, dir) =>
    (await listRolloutFiles(dir)).map((filePath) => ({ path: filePath, source }));
  const parsers = {
    codex: async (io) =>
      parseRolloutIncremental({ ...io, rolloutFiles: await rollouts("codex", codexSessionsDir) }),
    // When both share a directory the regular sync attributes it to codex.
    "every-code": async (io) =>
      parseRolloutIncremental({
        ...io,
        rolloutFiles:
          codeSessionsDir === codexSessionsDir ? [] : await rollouts("every-code", codeSessionsDir),
      }),
    claude: async (io) =>
      parseClaudeIncremental({
        ...io,
        projectFiles: await listClaudeProjectFiles(claudeProjectsDir),
        source: "claude",
      }),
    gemini: async (io) =>
      parseGeminiIncremental({
        ...io,
        sessionFiles: await listGeminiSessionFiles(geminiTmpDir),
        source: "gemini",
      }),
    antigravity: async (io) =>
      parseAntigravityIncremental({
        ...io,
        sessionFiles: await listAntigravityTranscriptFiles(antigravityBrainDirs),
        source: "antigravity",
      }),
    kimi: async (io) =>
      parseKimiIncremental({
        ...io,
        sessionFiles: [
          ...(await listKimiSessionFiles(kimiSessionsDir)),
          ...(await listKimiCodeSessionFiles(kimiCodeSessionsDir)),
        ],
        source: "kimi",
      }),
    pi: async (io) =>
      parsePiIncremental({
        ...io,
        sessionFiles: await listPiSessionFiles(piSessionsDir),
        source: "pi",
      }),
    opencode: (io) => parseOpencodeIncremental({ ...io, opencodeDbPath, source: "opencode" }),
    hermes: (io) => parseHermesUsageLedger({ ...io, trackerDir }),
    openclaw: (io) => parseOpenclawSanitizedLedger({ ...io, trackerDir }),
  };
  return (sourceId, io) => parsers[sourceId](io);
}

function isReadFailure(sqliteStatus) {
  return sqliteStatus === "query-failed" || sqliteStatus === "missing-sqlite3";
}

async function startRebuild({
  cursors,
  sourceId,
  allowDataLoss,
  parseSource,
  trackerDir,
  home,
  quiet,
}) {
  const shadow = JSON.parse(JSON.stringify(cursors));
  const scrub = scrubSourceCursors({ cursors: shadow, sourceId, home, env: process.env });
  if (!quiet) {
    process.stdout.write(
      `Rebuilding source=${sourceId}: re-reading its logs from scratch ` +
        `(${scrub.filesRemoved} files, ${scrub.bucketsRemoved} hourly buckets and ` +
        `${scrub.projectBucketsRemoved} project buckets so far).\n`,
    );
  }
  // The parsers queue what they count; rows of the copy must never be uploaded.
  const scratchDir = path.join(trackerDir, "rebuild.tmp");
  const reparse = async () => {
    try {
      return await parseSource(sourceId, {
        cursors: shadow,
        queuePath: path.join(scratchDir, "queue.jsonl"),
        projectQueuePath: path.join(scratchDir, "project.queue.jsonl"),
      });
    } finally {
      await fs.rm(scratchDir, { recursive: true, force: true });
    }
  };
  await ensureDir(scratchDir);
  const failed = isReadFailure((await reparse()).sqliteStatus);
  // After a failed read there is nothing to compare with yet.
  const losses =
    failed && !allowDataLoss
      ? [EVERYTHING_LOST]
      : await reconcileProgress({ cursors, shadow, sourceId, trackerDir, home, env: process.env });
  return { sourceId, allowDataLoss, shadow, reparse, failed, losses };
}

const REBUILD_CATCH_UP_LIMIT = 20;

async function finishRebuilds({
  rebuilds,
  cursors,
  parseSource,
  queuePath,
  projectQueuePath,
  opencodeStatus,
  home,
}) {
  const reports = [];
  for (const { sourceId, allowDataLoss, shadow, reparse, failed, losses } of rebuilds) {
    let readFailed = failed || (sourceId === "opencode" && isReadFailure(opencodeStatus));
    // Logs may have grown between the two parses. Both must have seen the same
    // data, or usage would be lost or counted twice where they are mixed.
    let settled = false;
    for (let i = 0; !settled && !readFailed && i < REBUILD_CATCH_UP_LIMIT; i++) {
      const again = await reparse();
      settled = again.bucketsQueued === 0;
      if (!settled) {
        const caughtUp = await parseSource(sourceId, { cursors, queuePath, projectQueuePath });
        readFailed = isReadFailure(caughtUp.sqliteStatus);
      }
      readFailed ||= isReadFailure(again.sqliteStatus);
    }
    if ((readFailed || !settled) && !allowDataLoss) {
      // Nothing has been replaced; the next sync tries again.
      reports.push({
        sourceId,
        keptHours: usedHours(cursors, sourceId).length,
        keptProjectHours: 0,
        unfinished: readFailed ? "its database could not be read" : "its logs kept changing",
      });
      continue;
    }
    reports.push({
      sourceId,
      ...settleRebuild({
        cursors,
        shadow,
        sourceId,
        losses,
        allowDataLoss,
        home,
        env: process.env,
      }),
    });
    delete cursors.pendingRebuild[sourceId];
  }
  if (cursors.pendingRebuild && Object.keys(cursors.pendingRebuild).length === 0) {
    delete cursors.pendingRebuild;
  }
  return reports;
}

function formatRebuildReport({ sourceId, keptHours, keptProjectHours, unfinished }) {
  if (!unfinished && keptHours + keptProjectHours === 0) return "";
  const reason = unfinished
    ? `${unfinished}. The rebuild will be retried on the next sync.`
    : "the logs or repositories they came from are missing or incomplete.";
  return (
    `Kept the previous ${sourceId} usage of ${keptHours} hour buckets ` +
    `(and ${keptProjectHours} project hour buckets), 30 minutes each: ${reason}\n` +
    `To discard it and count only the logs that are still there: ` +
    `vibeusage sync --rebuild ${sourceId} --allow-data-loss\n`
  );
}

async function parseHermesUsageLedger({ trackerDir, cursors, queuePath }) {
  const ledgerCursor =
    cursors?.hermesLedger && typeof cursors.hermesLedger === "object" ? cursors.hermesLedger : {};
  const offset = Math.max(0, Number(ledgerCursor.offset || 0));
  const { events, endOffset } = await readHermesUsageLedger({ trackerDir, offset });

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  let eventsAggregated = 0;

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type !== "usage") continue;
    const bucketStart = toUtcHalfHourStart(event.emitted_at);
    if (!bucketStart) continue;

    const model =
      typeof event.model === "string" && event.model.trim() ? event.model.trim() : "unknown";
    const source = "hermes";
    const delta = {
      input_tokens: toTokenCount(event.input_tokens) + toTokenCount(event.cache_write_tokens),
      cached_input_tokens: toTokenCount(event.cache_read_tokens),
      output_tokens: toTokenCount(event.output_tokens),
      reasoning_output_tokens: toTokenCount(event.reasoning_tokens),
      total_tokens: toTokenCount(event.total_tokens),
    };

    if (
      delta.input_tokens === 0 &&
      delta.cached_input_tokens === 0 &&
      delta.output_tokens === 0 &&
      delta.reasoning_output_tokens === 0 &&
      delta.total_tokens === 0
    ) {
      continue;
    }

    // Fallback: if all fine-grained channels are 0 but total_tokens > 0,
    // route total into output so the event isn't silently dropped.
    // This handles upstream plugins that only report total_tokens.
    if (
      delta.input_tokens === 0 &&
      delta.cached_input_tokens === 0 &&
      delta.output_tokens === 0 &&
      delta.reasoning_output_tokens === 0 &&
      delta.total_tokens > 0
    ) {
      delta.output_tokens = delta.total_tokens;
    }

    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    eventsAggregated += 1;
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const lastUsageEvent = [...events].reverse().find((event) => {
    if (!event || event.type !== "usage") return false;
    return Boolean(toUtcHalfHourStart(event.emitted_at));
  });
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  cursors.hermesLedger = {
    version: 1,
    offset: endOffset,
    updatedAt: new Date().toISOString(),
    lastEventAt:
      typeof lastUsageEvent?.emitted_at === "string"
        ? lastUsageEvent.emitted_at
        : typeof ledgerCursor.lastEventAt === "string"
          ? ledgerCursor.lastEventAt
          : null,
  };

  return {
    filesProcessed: endOffset > offset ? 1 : 0,
    eventsAggregated,
    bucketsQueued,
  };
}

async function parseOpenclawSanitizedLedger({ trackerDir, cursors, queuePath }) {
  const ledgerCursor =
    cursors?.openclawLedger && typeof cursors.openclawLedger === "object"
      ? cursors.openclawLedger
      : {};
  const offset = Math.max(0, Number(ledgerCursor.offset || 0));
  const { events, endOffset } = await readOpenclawUsageLedger({ trackerDir, offset });

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  let eventsAggregated = 0;

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const bucketStart = toUtcHalfHourStart(event.emittedAt);
    if (!bucketStart) continue;

    const model =
      typeof event.model === "string" && event.model.trim() ? event.model.trim() : "unknown";
    const source =
      typeof event.source === "string" && event.source.trim() ? event.source.trim() : "openclaw";
    const delta = {
      input_tokens: toTokenCount(event.inputTokens),
      cached_input_tokens: toTokenCount(event.cachedInputTokens),
      output_tokens: toTokenCount(event.outputTokens),
      reasoning_output_tokens: toTokenCount(event.reasoningOutputTokens),
      total_tokens: toTokenCount(event.totalTokens),
    };

    if (
      delta.input_tokens === 0 &&
      delta.cached_input_tokens === 0 &&
      delta.output_tokens === 0 &&
      delta.reasoning_output_tokens === 0 &&
      delta.total_tokens === 0
    ) {
      continue;
    }

    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    eventsAggregated += 1;
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  cursors.openclawLedger = {
    version: 1,
    offset: endOffset,
    updatedAt: new Date().toISOString(),
  };

  return {
    filesProcessed: endOffset > offset ? 1 : 0,
    eventsAggregated,
    bucketsQueued,
  };
}

// Claude Code occasionally writes the same assistant message multiple times to
// its session .jsonl (same message.id, different outer uuid). Parser dedup
// silently skips the dup rows, but a sudden spike in the dedup-skipped ratio
// usually means an upstream change that deserves human attention. Emit a
// debug.jsonl line when the ratio crosses 50% so vibeusage doctor / retro
// reviewers can find it; intentionally non-blocking.
async function maybeWarnClaudeDedupSpike({ trackerDir, claudeResult }) {
  const events = Number(claudeResult?.eventsAggregated || 0);
  const skipped = Number(claudeResult?.dedupSkipped || 0);
  const total = events + skipped;
  if (total === 0) return;
  const ratio = skipped / total;
  if (ratio <= 0.5) return;
  const line =
    JSON.stringify({
      ts: new Date().toISOString(),
      event: "claude_dedup_spike",
      source: "claude",
      events_aggregated: events,
      dedup_skipped: skipped,
      ratio: Number(ratio.toFixed(3)),
      hint: "Unusual duplicate rate from ~/.claude/projects jsonl; run `vibeusage doctor --audit-tokens` to compare local vs DB totals.",
    }) + "\n";
  const logPath = path.join(trackerDir, "notify.debug.jsonl");
  await fs.appendFile(logPath, line, "utf8").catch(() => {});
}

async function safeStatSize(p) {
  try {
    const st = await fs.stat(p);
    return st && st.isFile() ? st.size : 0;
  } catch (_e) {
    return 0;
  }
}

async function maybeSendHeartbeat({
  baseUrl,
  deviceToken,
  trackerDir,
  uploadResult,
  pendingBytes,
}) {
  if (!deviceToken || !uploadResult) return;
  if (pendingBytes > 0) return;
  if (Number(uploadResult.inserted || 0) !== 0) return;

  const heartbeatPath = path.join(trackerDir, "sync.heartbeat.json");
  const heartbeatState = await readJson(heartbeatPath);
  const lastPingAt = Date.parse(heartbeatState?.lastPingAt || "");
  const nowMs = Date.now();
  if (Number.isFinite(lastPingAt) && nowMs - lastPingAt < HEARTBEAT_MIN_INTERVAL_MS) return;

  try {
    await syncHeartbeat({ baseUrl, deviceToken });
    await writeJson(heartbeatPath, {
      lastPingAt: new Date(nowMs).toISOString(),
      minIntervalMinutes: HEARTBEAT_MIN_INTERVAL_MINUTES,
    });
  } catch (_e) {
    // best-effort heartbeat; ignore failures
  }
}

function deriveAutoSkipReason({ decision, state }) {
  if (!decision || decision.reason !== "throttled") return decision?.reason || "unknown";
  const backoffUntilMs = Number(state?.backoffUntilMs || 0);
  const nextAllowedAtMs = Number(state?.nextAllowedAtMs || 0);
  if (backoffUntilMs > 0 && backoffUntilMs >= nextAllowedAtMs) return "backoff";
  return "throttled";
}

async function scheduleAutoRetry({
  trackerDir,
  retryAtMs,
  reason,
  pendingBytes,
  source,
  autoRetryNoSpawn,
}) {
  const retryMs = coerceRetryMs(retryAtMs);
  if (!retryMs) return { scheduled: false, retryAtMs: 0 };

  const retryPath = path.join(trackerDir, AUTO_RETRY_FILENAME);
  const nowMs = Date.now();
  const existing = await readJson(retryPath);
  const existingMs = coerceRetryMs(existing?.retryAtMs);
  if (existingMs && existingMs >= retryMs - 1000) {
    return { scheduled: false, retryAtMs: existingMs };
  }

  const payload = {
    version: 1,
    retryAtMs: retryMs,
    retryAt: new Date(retryMs).toISOString(),
    reason: typeof reason === "string" && reason.length > 0 ? reason : "throttled",
    pendingBytes: Math.max(0, Number(pendingBytes || 0)),
    scheduledAt: new Date(nowMs).toISOString(),
    source: typeof source === "string" ? source : "auto",
  };

  await writeJson(retryPath, payload);

  const delayMs = Math.min(AUTO_RETRY_MAX_DELAY_MS, Math.max(0, retryMs - nowMs));
  if (delayMs <= 0) return { scheduled: false, retryAtMs: retryMs };
  if (autoRetryNoSpawn) {
    return { scheduled: false, retryAtMs: retryMs };
  }

  spawnAutoRetryProcess({
    retryPath,
    trackerBinPath: path.join(trackerDir, "app", "bin", "tracker.js"),
    fallbackPkg: "vibeusage",
    delayMs,
  });
  return { scheduled: true, retryAtMs: retryMs };
}

async function clearAutoRetry(trackerDir) {
  const retryPath = path.join(trackerDir, AUTO_RETRY_FILENAME);
  await fs.unlink(retryPath).catch(() => {});
}

function spawnAutoRetryProcess({ retryPath, trackerBinPath, fallbackPkg, delayMs }) {
  const script = buildAutoRetryScript({ retryPath, trackerBinPath, fallbackPkg, delayMs });
  try {
    const child = cp.spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch (_e) {}
}

function buildAutoRetryScript({ retryPath, trackerBinPath, fallbackPkg, delayMs }) {
  return (
    `'use strict';\n` +
    `const fs = require('node:fs');\n` +
    `const cp = require('node:child_process');\n` +
    `const retryPath = ${JSON.stringify(retryPath)};\n` +
    `const trackerBinPath = ${JSON.stringify(trackerBinPath)};\n` +
    `const fallbackPkg = ${JSON.stringify(fallbackPkg)};\n` +
    `const delayMs = ${Math.max(0, Math.floor(delayMs || 0))};\n` +
    `setTimeout(() => {\n` +
    `  let retryAtMs = 0;\n` +
    `  try {\n` +
    `    const raw = fs.readFileSync(retryPath, 'utf8');\n` +
    `    retryAtMs = Number(JSON.parse(raw).retryAtMs || 0);\n` +
    `  } catch (_) {}\n` +
    `  if (!retryAtMs || Date.now() + 1000 < retryAtMs) process.exit(0);\n` +
    `  const argv = ['sync', '--auto', '--from-retry'];\n` +
    `  const cmd = fs.existsSync(trackerBinPath)\n` +
    `    ? [process.execPath, trackerBinPath, ...argv]\n` +
    `    : ['npx', '--yes', fallbackPkg, ...argv];\n` +
    `  try {\n` +
    `    const child = cp.spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore', env: process.env });\n` +
    `    child.unref();\n` +
    `  } catch (_) {}\n` +
    `}, delayMs);\n`
  );
}

function coerceRetryMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

async function writeOpenclawSignal(trackerDir) {
  const openclawSignalPath = path.join(trackerDir, "openclaw.signal");
  try {
    await fs.writeFile(openclawSignalPath, new Date().toISOString(), "utf8");
  } catch (_e) {
    // best-effort marker
  }
}

const HEARTBEAT_MIN_INTERVAL_MINUTES = 30;
const HEARTBEAT_MIN_INTERVAL_MS = HEARTBEAT_MIN_INTERVAL_MINUTES * 60 * 1000;
const AUTO_RETRY_FILENAME = "auto.retry.json";
const AUTO_RETRY_MAX_DELAY_MS = 2 * 60 * 60 * 1000;
