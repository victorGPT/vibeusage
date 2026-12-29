const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { fileURLToPath } = require("node:url");

const { ensureDir } = require("./fs");
const { JsonlTail, appendJsonlLines, parseObject } = require("./jsonl");
const { hourlyQueueLine, tokenFields } = require("./queue-rows");
const { readOpencodeSqliteRows } = require("./opencode-sqlite");
const { hashRepoRoot, resolveGitHubPublicStatus } = require("./vibeusage-public-repo");

const DEFAULT_SOURCE = "codex";
const DEFAULT_MODEL = "unknown";
const BUCKET_SEPARATOR = "|";
const HALF_HOUR_MS = 30 * 60 * 1000;

const LOG_TAIL_BYTES = 1024;

// What one log has contributed so far. `sync --rebuild` needs it to tell which
// hours a log that is gone may have left behind:
// - the half hours from the first to the last one it can have counted into,
//   as numbers since 1970. The parsers add the time of every usage line they
//   see, before deduplication, because an earlier release may have counted a
//   line that is skipped today;
// - a hash of the last bytes read, to recognize a log that was replaced.
//
// Stored per file cursor as `hours: "<first>-<last>@<offset>#<hash>"`, without
// "<first>-<last>" if there was no usage. The offset ties it to the bytes it
// describes: 0.8.2 carries unknown fields along while it reads on, which must
// not pass for up to date.
class LogHours {
  constructor(first = Infinity, last = -Infinity, tailHash = null) {
    this.first = first;
    this.last = last;
    this.tailHash = tailHash;
  }

  static read(cursor) {
    const match = /^(?:(\d+)-(\d+))?@(\d+)#(\w+)$/.exec(cursor?.hours || "");
    if (!match || Number(match[3]) !== cursor.offset) return null;
    const [first, last] = match[1] ? [Number(match[1]), Number(match[2])] : [];
    return new LogHours(first, last, match[4]);
  }

  get isEmpty() {
    return this.first > this.last;
  }

  add(hourStart) {
    const index = Date.parse(hourStart) / HALF_HOUR_MS;
    if (index < this.first) this.first = index;
    if (index > this.last) this.last = index;
  }

  format(offset, tailHash) {
    return `${this.isEmpty ? "" : `${this.first}-${this.last}`}@${offset}#${tailHash}`;
  }
}

// Hash of the bytes right before `offset`; null if the file does not have them.
async function hashLogTail(filePath, offset) {
  if (offset === 0) return "0";
  const fh = await fs.open(filePath, "r").catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(Math.min(offset, LOG_TAIL_BYTES));
    const { bytesRead } = await fh.read(buf, 0, buf.length, offset - buf.length);
    if (bytesRead < buf.length) return null;
    return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  } finally {
    await fh.close();
  }
}

// Runs `parse` and returns its result with the cursor field described above. A
// cursor without a valid one (written by 0.8.2 or earlier) gets it by reading
// the whole log once more through `rescan`, which must count into scratch state.
async function parseWithHours({ filePath, inode, prev, startOffset, parse, rescan }) {
  const known = LogHours.read(prev);
  const hours = known || new LogHours();
  const result = await parse(hours);
  const { endOffset } = result;
  if (known && prev.inode === inode && prev.offset === endOffset) {
    return { result, hoursField: { hours: prev.hours } };
  }
  if (!known && startOffset > 0) {
    // Falls short if the log vanished or shrank meanwhile: then it stays unknown.
    const rescanned = await rescan(hours);
    if (rescanned.endOffset < Math.min(startOffset, endOffset)) return { result, hoursField: {} };
  }
  const tailHash = await hashLogTail(filePath, endOffset);
  return { result, hoursField: tailHash ? { hours: hours.format(endOffset, tailHash) } : {} };
}

function scratchState() {
  return {
    startOffset: 0,
    hourlyState: { buckets: {} },
    touchedBuckets: new Set(),
    projectState: null,
    projectTouchedBuckets: null,
  };
}

async function listRolloutFiles(sessionsDir) {
  const out = [];
  const years = await safeReadDir(sessionsDir);
  for (const y of years) {
    if (!/^[0-9]{4}$/.test(y.name) || !y.isDirectory()) continue;
    const yearDir = path.join(sessionsDir, y.name);
    const months = await safeReadDir(yearDir);
    for (const m of months) {
      if (!/^[0-9]{2}$/.test(m.name) || !m.isDirectory()) continue;
      const monthDir = path.join(yearDir, m.name);
      const days = await safeReadDir(monthDir);
      for (const d of days) {
        if (!/^[0-9]{2}$/.test(d.name) || !d.isDirectory()) continue;
        const dayDir = path.join(monthDir, d.name);
        const files = await safeReadDir(dayDir);
        for (const f of files) {
          if (!f.isFile()) continue;
          if (!f.name.startsWith("rollout-") || !f.name.endsWith(".jsonl")) continue;
          out.push(path.join(dayDir, f.name));
        }
      }
    }
  }

  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listClaudeProjectFiles(projectsDir) {
  const out = [];
  await walkClaudeProjects(projectsDir, out);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listGeminiSessionFiles(tmpDir) {
  const out = [];
  const roots = await safeReadDir(tmpDir);
  for (const root of roots) {
    if (!root.isDirectory()) continue;
    const chatsDir = path.join(tmpDir, root.name, "chats");
    const chats = await safeReadDir(chatsDir);
    for (const entry of chats) {
      if (!entry.isFile()) continue;
      if (!isGeminiSessionName(entry.name)) continue;
      out.push(path.join(chatsDir, entry.name));
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listKimiSessionFiles(sessionsDir) {
  const out = [];
  const projects = await safeReadDir(sessionsDir);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(sessionsDir, project.name);
    const sessions = await safeReadDir(projectDir);
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const wirePath = path.join(projectDir, session.name, "wire.jsonl");
      const st = await fs.stat(wirePath).catch(() => null);
      if (!st || !st.isFile()) continue;
      out.push(wirePath);
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

// Kimi Code CLI: <sessionsDir>/<workDirKey>/<sessionId>/agents/<agentId>/wire.jsonl
async function listKimiCodeSessionFiles(sessionsDir) {
  const out = [];
  for (const workDir of await safeReadDir(sessionsDir)) {
    if (!workDir.isDirectory()) continue;
    const workDirPath = path.join(sessionsDir, workDir.name);
    for (const session of await safeReadDir(workDirPath)) {
      if (!session.isDirectory()) continue;
      const agentsDir = path.join(workDirPath, session.name, "agents");
      for (const agent of await safeReadDir(agentsDir)) {
        if (!agent.isDirectory()) continue;
        const wirePath = path.join(agentsDir, agent.name, "wire.jsonl");
        const st = await fs.stat(wirePath).catch(() => null);
        if (st && st.isFile()) out.push(wirePath);
      }
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listPiSessionFiles(sessionsDir) {
  const out = [];
  for (const project of await safeReadDir(sessionsDir)) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(sessionsDir, project.name);
    for (const f of await safeReadDir(projectDir)) {
      if (f.isFile() && f.name.endsWith(".jsonl")) out.push(path.join(projectDir, f.name));
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

// Antigravity (`agy` CLI / Antigravity 2.0 / Antigravity IDE):
//   <appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
async function listAntigravityTranscriptFiles(brainDirs) {
  const roots = Array.isArray(brainDirs) ? brainDirs : [brainDirs];
  const seen = new Set();
  const out = [];
  for (const brainDir of roots) {
    if (typeof brainDir !== "string" || !brainDir) continue;
    for (const conv of await safeReadDir(brainDir)) {
      if (!conv.isDirectory()) continue;
      const transcriptPath = path.join(
        brainDir,
        conv.name,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const st = await fs.stat(transcriptPath).catch(() => null);
      if (!st || !st.isFile()) continue;
      const resolved = path.resolve(transcriptPath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      out.push(transcriptPath);
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listOpencodeMessageFiles(storageDir) {
  const out = [];
  const messageDir = path.join(storageDir, "message");
  await walkOpencodeMessages(messageDir, out);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function parseRolloutIncremental({
  rolloutFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const totalFiles = Array.isArray(rolloutFiles) ? rolloutFiles.length : 0;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || DEFAULT_SOURCE;

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  for (let idx = 0; idx < rolloutFiles.length; idx++) {
    const entry = rolloutFiles[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const startOffset =
      prev && prev.inode === inode && (prev.offset || 0) <= st.size ? prev.offset || 0 : 0;
    const lastTotal = prev && prev.inode === inode ? prev.lastTotal || null : null;
    const lastModel = prev && prev.inode === inode ? prev.lastModel || null : null;
    const lastCwd = startOffset > 0 && typeof prev.lastCwd === "string" ? prev.lastCwd : null;

    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;

    const { result, hoursField } = await parseWithHours({
      filePath,
      inode,
      prev,
      startOffset,
      parse: (hours) =>
        parseRolloutFile({
          filePath,
          startOffset,
          lastTotal,
          lastModel,
          lastCwd,
          hours,
          hourlyState,
          touchedBuckets,
          source: fileSource,
          projectState,
          projectTouchedBuckets,
          projectRef,
          projectKey,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
        }),
      rescan: (hours) =>
        parseRolloutFile({ ...scratchState(), filePath, source: fileSource, hours }),
    });

    cursors.files[key] = {
      inode,
      offset: result.endOffset,
      lastTotal: result.lastTotal,
      lastModel: result.lastModel,
      ...(result.lastCwd ? { lastCwd: result.lastCwd } : {}),
      ...hoursField,
      updatedAt: new Date().toISOString(),
    };

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function parseClaudeIncremental({
  projectFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;
  let dedupSkipped = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(projectFiles) ? projectFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "claude";

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const startOffset =
      prev && prev.inode === inode && (prev.offset || 0) <= st.size ? prev.offset || 0 : 0;
    const priorSeenIds =
      prev && prev.inode === inode && Array.isArray(prev.seenIds) ? prev.seenIds : [];

    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;

    const { result, hoursField } = await parseWithHours({
      filePath,
      inode,
      prev,
      startOffset,
      parse: (hours) =>
        parseClaudeFile({
          filePath,
          startOffset,
          hours,
          hourlyState,
          touchedBuckets,
          source: fileSource,
          projectState,
          projectTouchedBuckets,
          projectRef,
          projectKey,
          priorSeenIds,
        }),
      rescan: (hours) =>
        parseClaudeFile({ ...scratchState(), filePath, source: fileSource, hours }),
    });

    cursors.files[key] = {
      inode,
      offset: result.endOffset,
      seenIds: result.seenIds,
      ...hoursField,
      updatedAt: new Date().toISOString(),
    };

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;
    dedupSkipped += result.dedupSkipped || 0;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return {
    filesProcessed,
    eventsAggregated,
    bucketsQueued,
    projectBucketsQueued,
    dedupSkipped,
  };
}

async function parseGeminiIncremental({
  sessionFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "gemini";

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }
  // Counted message ids per Gemini sessionId, shared by every file: a session
  // copied into two project dirs counts once, and a rewind can never make an
  // old call look new.
  // ponytail: unbounded (~40 bytes per call); prune sessions whose files are gone if it grows.
  const seenBySession = new Map(
    Object.entries(cursors.geminiSeen && typeof cursors.geminiSeen === "object" ? cursors.geminiSeen : {})
      .filter(([, ids]) => Array.isArray(ids))
      .map(([sid, ids]) => [sid, new Set(ids)]),
  );
  const seenFor = (sid) => {
    if (!seenBySession.has(sid)) seenBySession.set(sid, new Set());
    return seenBySession.get(sid);
  };

  // Legacy cursors stored the last processed message index. Seed every one of
  // them before metering any file, so an uncursored copy of the same session
  // cannot re-count history. A file that cannot be read keeps its legacy
  // cursor (and is not metered) until a later sync can migrate it. A file whose
  // inode changed was replaced: drop its legacy cursor and meter it as new.
  for (const [key, prev] of Object.entries(cursors.files)) {
    if (!Number.isInteger(prev?.lastIndex)) continue;
    const st = await fs.stat(key).catch(() => null);
    if (!st) continue;
    if ((st.ino || 0) !== prev.inode) {
      cursors.files[key] = { inode: st.ino || 0, updatedAt: new Date().toISOString() };
      continue;
    }
    const session = await loadGeminiSession(key);
    if (!session) continue;
    const seen = seenFor(session.sessionId || key);
    for (const msg of session.messages.slice(0, prev.lastIndex + 1)) {
      if (isBillableGeminiMessage(msg)) seen.add(msg.id);
    }
    cursors.files[key] = { inode: prev.inode, updatedAt: new Date().toISOString() };
  }

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const inode = st.ino || 0;
    if (Number.isInteger(cursors.files[key]?.lastIndex)) continue; // migration pending

    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;

    const result = await parseGeminiFile({
      filePath,
      seenFor,
      hourlyState,
      touchedBuckets,
      source: fileSource,
      projectState,
      projectTouchedBuckets,
      projectRef,
      projectKey,
    });

    cursors.files[key] = { inode, updatedAt: new Date().toISOString() };

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  cursors.geminiSeen = Object.fromEntries([...seenBySession].map(([sid, ids]) => [sid, [...ids]]));

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function parseKimiIncremental(opts) {
  return parseJsonlFilesIncremental({ ...opts, defaultSourceId: "kimi", parseFile: parseKimiFile });
}

// ponytail: recent-N dedupe keys; a fork of a parent whose keys already aged out
// of the window double counts. Raise PI_SEEN_LIMIT if forks of huge/old sessions matter.
const PI_SEEN_LIMIT = 10000;

async function parsePiIncremental(opts) {
  const cursors = opts.cursors;
  const seen = new Set(Array.isArray(cursors.piSeen) ? cursors.piSeen : []);
  const result = await parseJsonlFilesIncremental({
    ...opts,
    defaultSourceId: "pi",
    parseFile: (args) => parsePiFile({ seen, ...args }),
    projectStartDir: readPiSessionCwd,
  });
  cursors.piSeen = [...seen].slice(-PI_SEEN_LIMIT);
  return result;
}

const ANTIGRAVITY_SEEN_LIMIT = 10000;

function hydrateAntigravitySeen(raw) {
  if (Array.isArray(raw)) {
    return new Set(raw.filter((v) => typeof v === "string" && v.length > 0));
  }
  if (raw && typeof raw === "object") {
    const migrated = [];
    for (const [cid, ids] of Object.entries(raw)) {
      if (!Array.isArray(ids)) continue;
      for (const id of ids) {
        migrated.push(`${cid}:${id}`);
      }
    }
    return new Set(migrated);
  }
  return new Set();
}

async function parseAntigravityIncremental(opts, { seenLimit = ANTIGRAVITY_SEEN_LIMIT } = {}) {
  const cursors = opts.cursors;
  const seen = hydrateAntigravitySeen(cursors.antigravitySeen);

  const projectEnabled =
    typeof opts.projectQueuePath === "string" && opts.projectQueuePath.length > 0;
  const workspaceMap = projectEnabled
    ? loadAntigravityWorkspaceMap(opts.sessionFiles)
    : null;

  const result = await parseJsonlFilesIncremental({
    ...opts,
    defaultSourceId: "antigravity",
    parseFile: (args) => parseAntigravityFile({ seen, ...args }),
    projectStartDir: async (filePath) => {
      if (!workspaceMap) return null;
      const cid = extractAntigravityConversationId(filePath);
      return workspaceMap.get(cid) || null;
    },
  });

  const cap = Number.isInteger(seenLimit) && seenLimit > 0 ? seenLimit : ANTIGRAVITY_SEEN_LIMIT;
  cursors.antigravitySeen = [...seen].slice(-cap);
  return result;
}

// Shared offset/inode cursor loop for append-only JSONL session logs (Kimi, Pi).
async function parseJsonlFilesIncremental({
  sessionFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
  defaultSourceId,
  parseFile,
  projectStartDir = async (filePath) => path.dirname(filePath),
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || defaultSourceId;

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const startOffset =
      prev && prev.inode === inode && (prev.offset || 0) <= st.size ? prev.offset || 0 : 0;

    const projectContext = projectEnabled
      ? await resolveProjectContextForPath({
          startDir: await projectStartDir(filePath),
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;

    const { result, hoursField } = await parseWithHours({
      filePath,
      inode,
      prev,
      startOffset,
      parse: (hours) =>
        parseFile({
          filePath,
          startOffset,
          prevCursor: startOffset > 0 ? prev : null,
          hours,
          hourlyState,
          touchedBuckets,
          source: fileSource,
          projectState,
          projectTouchedBuckets,
          projectRef,
          projectKey,
        }),
      rescan: (hours) =>
        parseFile({ ...scratchState(), filePath, source: fileSource, seen: new Set(), hours }),
    });

    // Carry parser-owned cursor fields forward on resume so early returns (no new lines) keep them.
    const {
      inode: _i,
      offset: _o,
      updatedAt: _u,
      hours: _h,
      ...prevExtra
    } = startOffset > 0 && prev ? prev : {};
    cursors.files[key] = {
      inode,
      offset: result.endOffset,
      ...prevExtra,
      ...(result.cursorExtra || {}),
      ...hoursField,
      updatedAt: new Date().toISOString(),
    };

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function parseOpencodeIncremental({
  opencodeDbPath,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source = "opencode",
  publicRepoResolver = null,
  readSqliteRows,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const opencodeState = normalizeOpencodeState(cursors?.opencode);
  const opencodeSqliteState = normalizeOpencodeSqliteState(cursors?.opencodeSqlite);
  const messageIndex = opencodeState.messages;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "opencode";
  let sqliteStatus = opencodeSqliteState.lastStatus || "never_checked";
  let sqliteCheckedAt = opencodeSqliteState.lastCheckedAt || null;
  let sqliteErrorCode = opencodeSqliteState.lastErrorCode || null;

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  if (typeof opencodeDbPath === "string" && opencodeDbPath.length > 0) {
    const readRows =
      typeof readSqliteRows === "function" ? readSqliteRows : readOpencodeSqliteRows;
    const sqliteResult = await readRows({
      dbPath: opencodeDbPath,
      lastTimeCreated: opencodeSqliteState.lastTimeCreated,
      lastRowid: opencodeSqliteState.lastRowid,
      expectedInode: opencodeSqliteState.inode,
    });

    sqliteStatus =
      typeof sqliteResult?.status === "string" && sqliteResult.status.trim()
        ? sqliteResult.status.trim()
        : "query-failed";
    sqliteCheckedAt =
      typeof sqliteResult?.checkedAt === "string" && sqliteResult.checkedAt.trim()
        ? sqliteResult.checkedAt.trim()
        : new Date().toISOString();
    sqliteErrorCode =
      typeof sqliteResult?.errorCode === "string" && sqliteResult.errorCode.trim()
        ? sqliteResult.errorCode.trim()
        : typeof sqliteResult?.error?.code === "string" && sqliteResult.error.code.trim()
          ? sqliteResult.error.code.trim()
          : null;

    opencodeSqliteState.lastStatus = sqliteStatus;
    opencodeSqliteState.lastCheckedAt = sqliteCheckedAt;
    opencodeSqliteState.lastErrorCode = sqliteErrorCode;
    opencodeSqliteState.updatedAt = new Date().toISOString();

    if (sqliteStatus === "ok") {
      const sameDb =
        !sqliteResult.cursorReset &&
        opencodeSqliteState.inode &&
        sqliteResult.inode &&
        opencodeSqliteState.inode === sqliteResult.inode;
      const prevProcessedIds = new Set(sameDb ? opencodeSqliteState.lastProcessedIds : []);
      const rawRows = Array.isArray(sqliteResult.rows) ? sqliteResult.rows : [];
      const rows = prevProcessedIds.size
        ? rawRows.filter((row) => !prevProcessedIds.has(row?.id))
        : rawRows;
      const knownMessageKeys = new Set([
        ...Object.keys(messageIndex || {}),
        ...Object.values(cursors.files || {})
          .map((entry) => entry?.messageKey)
          .filter((entry) => typeof entry === "string" && entry.trim()),
      ]);

      for (const row of rows) {
        const result = await parseOpencodeSqliteRow({
          row,
          messageIndex,
          knownMessageKeys,
          hourlyState,
          touchedBuckets,
          source: defaultSource,
          projectState,
          projectTouchedBuckets,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
        });
        eventsAggregated += result.eventsAggregated;
      }

      // A loop, not Math.max(...rows): spreading 100k+ rows overflows the call stack.
      let maxTime = sameDb ? opencodeSqliteState.lastTimeCreated : 0;
      let maxRowid = sameDb ? opencodeSqliteState.lastRowid : 0;
      for (const row of rawRows) {
        const time = Number(row?.time_created);
        if (Number.isFinite(time) && time > maxTime) maxTime = time;
        const rowid = Number(row?.rowid);
        if (Number.isFinite(rowid) && rowid > maxRowid) maxRowid = rowid;
      }
      opencodeSqliteState.lastTimeCreated = maxTime;
      opencodeSqliteState.lastRowid = maxRowid;
      opencodeSqliteState.lastProcessedIds = rawRows
        .filter((row) => Number(row?.time_created) === maxTime)
        .map((row) => row?.id)
        .filter((value) => typeof value === "string" && value.trim());
      opencodeSqliteState.inode = sqliteResult.inode || opencodeSqliteState.inode || 0;
    }
    cursors.opencodeSqlite = opencodeSqliteState;
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  opencodeState.updatedAt = new Date().toISOString();
  cursors.opencode = opencodeState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return {
    filesProcessed,
    eventsAggregated,
    bucketsQueued,
    projectBucketsQueued,
    sqliteStatus,
    sqliteCheckedAt,
    sqliteErrorCode,
  };
}

async function parseRolloutFile({
  filePath,
  startOffset,
  lastTotal,
  lastModel,
  lastCwd,
  hours,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
}) {
  const tail = new JsonlTail(filePath, startOffset, {
    wasSkipped: (line) => isUncountedRolloutLine(line, lastTotal),
  });

  let model = typeof lastModel === "string" ? lastModel : null;
  let totals = lastTotal && typeof lastTotal === "object" ? lastTotal : null;
  let currentCwd = null;
  let currentProjectRef = projectRef || null;
  let currentProjectKey = projectKey || null;
  let eventsAggregated = 0;

  const enterCwd = async (nextCwd) => {
    const context = await resolveProjectContextForPath({
      startDir: nextCwd,
      projectMetaCache,
      publicRepoCache,
      publicRepoResolver,
      projectState,
    });
    currentCwd = nextCwd;
    currentProjectRef = context?.projectRef || null;
    currentProjectKey = context?.projectKey || null;
  };

  let resumeCwd = projectState ? lastCwd : null;
  for await (const line of tail.lines()) {
    if (!line) continue;
    if (resumeCwd) {
      await enterCwd(resumeCwd);
      resumeCwd = null;
    }
    const maybeTokenCount = line.includes('"token_count"');
    const maybeTurnContext =
      !maybeTokenCount &&
      (line.includes('"turn_context"') || line.includes('"session_meta"')) &&
      (line.includes('"model"') || line.includes('"cwd"'));
    if (!maybeTokenCount && !maybeTurnContext) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }

    if (
      (obj?.type === "turn_context" || obj?.type === "session_meta") &&
      obj?.payload &&
      typeof obj.payload === "object"
    ) {
      if (typeof obj.payload.model === "string") {
        model = obj.payload.model;
      }
      if (projectState && typeof obj.payload.cwd === "string") {
        const nextCwd = obj.payload.cwd.trim();
        if (nextCwd && nextCwd !== currentCwd) await enterCwd(nextCwd);
      }
      continue;
    }

    const token = extractTokenCount(obj);
    if (!token) continue;

    const info = token.info;
    if (!info || typeof info !== "object") continue;

    const tokenTimestamp = typeof token.timestamp === "string" ? token.timestamp : null;
    if (!tokenTimestamp) continue;
    const bucketStart = toUtcHalfHourStart(tokenTimestamp);
    if (bucketStart) hours.add(bucketStart);

    const lastUsage = info.last_token_usage;
    const totalUsage = info.total_token_usage;

    const delta = pickDelta(lastUsage, totalUsage, totals);
    if (!delta) continue;

    if (totalUsage && typeof totalUsage === "object") {
      totals = totalUsage;
    }

    if (!bucketStart) continue;

    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (currentProjectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        currentProjectKey,
        source,
        bucketStart,
        currentProjectRef,
      );
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(currentProjectKey, source, bucketStart));
    }
    eventsAggregated += 1;
  }

  return {
    endOffset: tail.endOffset,
    lastTotal: totals,
    lastModel: model,
    lastCwd: currentCwd || lastCwd,
    eventsAggregated,
  };
}

// For a line an old cursor points into (see JsonlTail): cumulative totals only
// grow, so a line above the last counted total cannot have been counted.
function isUncountedRolloutLine(line, lastTotal) {
  const obj = parseObject(line);
  if (!obj) return false;
  const token = extractTokenCount(obj);
  if (!token) return true;
  const total = token.info?.total_token_usage;
  if (!isNonEmptyObject(total)) return false;
  return !lastTotal || toNonNegativeInt(total.total_tokens) > toNonNegativeInt(lastTotal.total_tokens);
}

const CLAUDE_SEEN_IDS_LIMIT = 500;

async function parseClaudeFile({
  filePath,
  startOffset,
  hours,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
  priorSeenIds,
}) {
  const seenOrder = Array.isArray(priorSeenIds) ? priorSeenIds.slice() : [];
  const seenSet = new Set(seenOrder);

  // Replaying a line an old cursor points into is safe when it has a dedupe id.
  const tail = new JsonlTail(filePath, startOffset, {
    wasSkipped: (line) => {
      const obj = parseObject(line);
      return Boolean(obj?.message?.id || obj?.requestId);
    },
  });

  let eventsAggregated = 0;
  let dedupSkipped = 0;
  for await (const line of tail.lines()) {
    if (!line || !line.includes('\"usage\"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }

    const usage = obj?.message?.usage || obj?.usage;
    if (!usage || typeof usage !== "object") continue;

    const bucketStart = typeof obj.timestamp === "string" ? toUtcHalfHourStart(obj.timestamp) : null;
    if (bucketStart) hours.add(bucketStart);

    // Claude Code writes the same assistant message multiple times in the session log
    // (same `message.id` / `requestId`, different outer `uuid`). Aggregate once per
    // upstream Anthropic response to avoid multi-counting token usage.
    const dedupeId = obj?.message?.id || obj?.requestId || null;
    if (dedupeId && seenSet.has(dedupeId)) {
      dedupSkipped += 1;
      continue;
    }

    const model = normalizeModelInput(obj?.message?.model || obj?.model) || DEFAULT_MODEL;
    if (!bucketStart) continue;

    // Top-level usage already sums the "message" iterations; "advisor_message"
    // iterations run on their own model and are not in it, so count them apart.
    const entries = [[model, normalizeClaudeUsage(usage)]];
    for (const it of Array.isArray(usage.iterations) ? usage.iterations : []) {
      if (it?.type !== "advisor_message") continue;
      entries.push([normalizeModelInput(it.model) || model, normalizeClaudeUsage(it)]);
    }
    const counted = entries.filter(([, d]) => d && !isAllZeroUsage(d));
    if (counted.length === 0) continue;

    for (const [entryModel, delta] of counted) {
      const bucket = getHourlyBucket(hourlyState, source, entryModel, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey(source, entryModel, bucketStart));
      if (projectKey && projectState && projectTouchedBuckets) {
        const projectBucket = getProjectBucket(
          projectState,
          projectKey,
          source,
          bucketStart,
          projectRef,
        );
        addTotals(projectBucket.totals, delta);
        projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
      }
    }
    if (dedupeId) {
      seenSet.add(dedupeId);
      seenOrder.push(dedupeId);
    }
    eventsAggregated += 1;
  }

  const trimmedSeenIds =
    seenOrder.length > CLAUDE_SEEN_IDS_LIMIT
      ? seenOrder.slice(seenOrder.length - CLAUDE_SEEN_IDS_LIMIT)
      : seenOrder;
  return {
    endOffset: tail.endOffset,
    eventsAggregated,
    dedupSkipped,
    seenIds: trimmedSeenIds,
  };
}

async function parseKimiFile({
  filePath,
  startOffset,
  prevCursor,
  hours,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  // Cursors written by <= 0.8.1 have no `sinceFork`.
  const tail = new JsonlTail(filePath, startOffset, { legacyCursor: !prevCursor?.sinceFork });

  // Kimi Code /fork copies the parent's wire verbatim and closes the copy with a `forked`
  // record (upstream sessionLifecycleService.ts copyAgentWire / appendForkedMarker), so usage
  // before the last `forked` record is already counted in the parent file: drop it.
  // A sync can land between the copy and the marker, so the cursor remembers what this file
  // has contributed since its last marker and a late marker takes it back.
  let counted = { ...(prevCursor?.sinceFork || {}) };
  let retracted = {};
  const pending = [];
  for await (const line of tail.lines()) {
    if (!line || !/StatusUpdate|usage\.record|forked/.test(line)) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    // Legacy kimi-cli: StatusUpdate.payload.token_usage (snake_case), unix-second timestamp.
    // Kimi Code CLI: one top-level `usage.record` per LLM request (camelCase usage, ms `time`);
    // its `step.end` loop event repeats the same usage and is deliberately not counted.
    let usage;
    let rawTime;
    let rawModel;
    if (obj?.message?.type === "StatusUpdate") {
      usage = obj.message.payload?.token_usage;
      rawTime = obj.timestamp;
      rawModel = obj.message.payload?.model;
    } else if (obj?.type === "usage.record") {
      usage = obj.usage;
      rawTime = obj.time;
      rawModel = obj.model;
    } else if (obj?.type === "forked") {
      pending.length = 0;
      retracted = { ...retracted, ...counted };
      counted = {};
      continue;
    } else {
      continue;
    }

    const delta = normalizeKimiUsage(usage);
    if (!delta || isAllZeroUsage(delta)) continue;

    const tsIso = kimiTimestampToIso(rawTime);
    if (!tsIso) continue;

    const bucketStart = toUtcHalfHourStart(tsIso);
    if (!bucketStart) continue;

    hours.add(bucketStart);
    pending.push({ delta, bucketStart, model: normalizeModelInput(rawModel) || DEFAULT_MODEL });
  }

  for (const [key, totals] of Object.entries(retracted)) {
    const { source: from, model, hourStart } = parseBucketKey(key);
    subtractTotals(getHourlyBucket(hourlyState, from, model, hourStart).totals, totals);
    touchedBuckets.add(key);
    const projectBucketId = projectKey ? projectBucketKey(projectKey, from, hourStart) : null;
    const projectBucket = projectBucketId ? projectState?.buckets?.[projectBucketId] : null;
    if (projectBucket?.totals && projectTouchedBuckets) {
      subtractTotals(projectBucket.totals, totals);
      projectTouchedBuckets.add(projectBucketId);
    }
  }

  for (const { delta, bucketStart, model } of pending) {
    const countedKey = bucketKey(source, model, bucketStart);
    counted[countedKey] = cloneTotals(counted[countedKey]);
    addTotals(counted[countedKey], delta);
    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        projectKey,
        source,
        bucketStart,
        projectRef,
      );
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
    }
  }
  return {
    endOffset: tail.endOffset,
    eventsAggregated: pending.length,
    cursorExtra: { sinceFork: counted },
  };
}

// Pi (pi-coding-agent) session logs: <agentDir>/sessions/<cwd-slug>/<ts>_<uuid>.jsonl.
// Usage sits on assistant `message` entries and top-level `usage` entries
// (cache-warm refreshes). /fork and branch-to-new-session copy the parent's
// entries verbatim into a new file, so every usage entry is deduped by a stable
// key (responseId, else `${id}|${timestamp}`) kept in `seen` across files/syncs.
async function parsePiFile({
  filePath,
  startOffset,
  prevCursor,
  seen,
  hours,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const tail = new JsonlTail(filePath, startOffset);
  let eventsAggregated = 0;
  // Compaction entries carry usage but no model: attribute them to the session's last model.
  let lastModel = typeof prevCursor?.lastModel === "string" ? prevCursor.lastModel : null;
  for await (const line of tail.lines()) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (obj?.type === "model_change" && typeof obj.modelId === "string") lastModel = obj.modelId;
    let carrier = null;
    if (obj?.type === "message" && obj.message?.role === "assistant") carrier = obj.message;
    else if (obj?.type === "usage" || obj?.type === "compaction") carrier = obj;
    if (!carrier) continue;
    if (typeof carrier.model === "string" && carrier.model) lastModel = carrier.model;
    const tsIso = typeof obj.timestamp === "string" ? obj.timestamp : null;
    if (!tsIso) continue;

    const delta = normalizePiUsage(carrier.usage);
    if (!delta || isAllZeroUsage(delta)) continue;
    const bucketStart = toUtcHalfHourStart(tsIso);
    if (!bucketStart) continue;
    hours.add(bucketStart);

    const dedupeKey =
      typeof carrier.responseId === "string" && carrier.responseId
        ? carrier.responseId
        : `${obj.id}|${tsIso}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const model = normalizeModelInput(carrier.model || lastModel) || DEFAULT_MODEL;
    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(projectState, projectKey, source, bucketStart, projectRef);
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
    }
    eventsAggregated += 1;
  }
  return {
    endOffset: tail.endOffset,
    eventsAggregated,
    cursorExtra: lastModel ? { lastModel } : null,
  };
}

async function readPiSessionCwd(filePath) {
  const fh = await fs.open(filePath, "r").catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.toString("utf8", 0, bytesRead);
    const nl = text.indexOf("\n");
    const header = JSON.parse(nl === -1 ? text : text.slice(0, nl));
    return header?.type === "session" && typeof header.cwd === "string" ? header.cwd : null;
  } catch (_e) {
    return null;
  } finally {
    await fh.close();
  }
}

// pi's getAgentDir(): PI_CODING_AGENT_DIR with ~ expanded, else ~/.pi/agent.
function resolvePiAgentDir({ home = os.homedir(), env = process.env } = {}) {
  const raw = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR : "";
  if (!raw) return path.join(home, ".pi", "agent");
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return path.join(home, raw.slice(2));
  return raw;
}

// Antigravity compact transcripts:
//   <appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
// MODEL PLANNER_RESPONSE lines carry model + disjoint input_tokens / cache_read_tokens / output_tokens
// (where output_tokens already includes thinking + response output tokens).
// SYSTEM CHECKPOINT lines carry summarization tokens without a model field and inherit the
// conversation's most recent model via `lastModel` persisted on the file cursor.
const ANTIGRAVITY_EFFORT_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|max)$/i;

function normalizeAntigravityModel(value) {
  const normalized = normalizeModelInput(value);
  if (!normalized) return null;
  const stripped = normalized.replace(ANTIGRAVITY_EFFORT_SUFFIX_RE, "");
  return stripped.length > 0 ? stripped : normalized;
}

function isCountableAntigravityStep(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.source === "MODEL" && obj.type === "PLANNER_RESPONSE") return true;
  if (obj.source === "SYSTEM" && obj.type === "CHECKPOINT") return true;
  return false;
}

async function parseAntigravityFile({
  filePath,
  startOffset,
  prevCursor,
  seen,
  hours,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const tail = new JsonlTail(filePath, startOffset);
  const convId = extractAntigravityConversationId(filePath);
  let eventsAggregated = 0;
  let lastModel =
    typeof prevCursor?.lastModel === "string"
      ? normalizeAntigravityModel(prevCursor.lastModel)
      : null;

  let i = -1;
  for await (const line of tail.lines()) {
    i += 1;
    if (!line || (!line.includes("_tokens") && !line.includes('"model"'))) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    const rawModel = typeof obj.model === "string" ? obj.model.trim() : "";
    if (rawModel) lastModel = normalizeAntigravityModel(rawModel) || rawModel;

    if (!isCountableAntigravityStep(obj)) continue;

    if (
      obj.input_tokens == null &&
      obj.cache_read_tokens == null &&
      obj.cached_input_tokens == null &&
      obj.cache_creation_tokens == null &&
      obj.cache_write_tokens == null &&
      obj.output_tokens == null
    ) {
      continue;
    }

    const tsIso = typeof obj.created_at === "string"
      ? obj.created_at
      : typeof obj.timestamp === "string"
        ? obj.timestamp
        : null;
    if (!tsIso) continue;

    const delta = normalizeAntigravityUsage(obj);
    if (!delta || isAllZeroUsage(delta)) continue;

    const bucketStart = toUtcHalfHourStart(tsIso);
    if (!bucketStart) continue;
    hours.add(bucketStart);

    const stepPart = Number.isInteger(obj.step_index)
      ? obj.step_index
      : typeof obj.request_id === "string" && obj.request_id
        ? obj.request_id
        : typeof obj.id === "string" && obj.id
          ? obj.id
          : `${tsIso}|${startOffset}:${i}`;
    const dedupeKey = `${convId}:${stepPart}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const model = normalizeAntigravityModel(rawModel || lastModel) || DEFAULT_MODEL;
    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        projectKey,
        source,
        bucketStart,
        projectRef,
      );
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
    }
    eventsAggregated += 1;
  }

  return {
    endOffset: tail.endOffset,
    eventsAggregated,
    cursorExtra: lastModel ? { lastModel } : null,
  };
}

function extractAntigravityConversationId(filePath) {
  if (typeof filePath !== "string" || !filePath) return "unknown";
  // Expected: .../<brainDir>/<conversationId>/.system_generated/logs/transcript.jsonl
  const logsDir = path.dirname(filePath);
  const sysDir = path.dirname(logsDir);
  if (path.basename(logsDir) === "logs" && path.basename(sysDir) === ".system_generated") {
    const convDir = path.dirname(sysDir);
    const base = path.basename(convDir);
    if (base) return base;
  }
  return filePath;
}

function loadAntigravityWorkspaceMap(sessionFiles) {
  const map = new Map();
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  const dbPaths = new Set();
  for (const entry of files) {
    const fp = typeof entry === "string" ? entry : entry?.path;
    if (!fp) continue;
    const logsDir = path.dirname(fp);
    const sysDir = path.dirname(logsDir);
    if (path.basename(sysDir) !== ".system_generated") continue;
    const brainDir = path.dirname(path.dirname(sysDir));
    const appDir = path.dirname(brainDir);
    const dbPath = path.join(appDir, "conversation_summaries.db");
    dbPaths.add(dbPath);
  }
  for (const dbPath of dbPaths) {
    if (!fssync.existsSync(dbPath)) continue;
    try {
      const res = spawnSync(
        "sqlite3",
        [
          "-json",
          dbPath,
          "SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE workspace_uris != '' AND workspace_uris != '[]';",
        ],
        { encoding: "utf8", timeout: 3000 },
      );
      if (res.status !== 0 || !res.stdout) continue;
      const rows = JSON.parse(res.stdout);
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const cid = typeof row?.conversation_id === "string" ? row.conversation_id : "";
        if (!cid || map.has(cid)) continue;
        const dir = parseFirstWorkspaceUri(row?.workspace_uris);
        if (dir) map.set(cid, dir);
      }
    } catch (_e) {
      // Optional enrichment: missing sqlite3 or locked DB must never fail sync.
    }
  }
  return map;
}

function parseFirstWorkspaceUri(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let uris = null;
  try {
    uris = JSON.parse(raw);
  } catch (_e) {
    return null;
  }
  if (!Array.isArray(uris)) return null;
  for (const uri of uris) {
    if (typeof uri !== "string" || !uri) continue;
    if (uri.startsWith("file://")) {
      try {
        return fileURLToPath(uri);
      } catch (_e) {
        continue;
      }
    }
    if (path.isAbsolute(uri)) return uri;
  }
  return null;
}

function isGeminiSessionName(name) {
  return name.startsWith("session-") && (name.endsWith(".json") || name.endsWith(".jsonl"));
}

// Returns { sessionId, messages } for the session's current message list
// (null when a legacy .json document does not parse).
// Legacy sessions are one JSON document; Gemini CLI >= 0.65 appends JSONL
// records that the CLI replays (chatRecordingService): message lines upsert by
// id, `$rewindTo` drops that id and everything after it, `$patch` removes
// (removeIds) or reorders (orderIds) messages, `$set.messages` replaces the list.
function readGeminiMessages(raw, filePath) {
  if (!filePath.endsWith(".jsonl")) {
    try {
      const session = JSON.parse(raw);
      return {
        sessionId: typeof session?.sessionId === "string" ? session.sessionId : null,
        messages: Array.isArray(session?.messages) ? session.messages : [],
      };
    } catch (_e) {
      return null;
    }
  }
  let sessionId = null;
  let byId = new Map();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    if (typeof rec.$rewindTo === "string") {
      let found = false;
      for (const id of [...byId.keys()]) {
        if (id === rec.$rewindTo) found = true;
        if (found) byId.delete(id);
      }
      if (!found) byId.clear();
    } else if (rec.$patch && typeof rec.$patch === "object") {
      // Content-only patches do not change usage; removals and reordering do.
      const patch = rec.$patch;
      for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) byId.delete(id);
      if (Array.isArray(patch.orderIds)) {
        const ordered = patch.orderIds.filter((id) => byId.has(id));
        const orderSet = new Set(ordered);
        byId = new Map([
          ...[...byId].filter(([id]) => !orderSet.has(id)),
          ...ordered.map((id) => [id, byId.get(id)]),
        ]);
      }
    } else if (typeof rec.id === "string") {
      byId.set(rec.id, rec);
    } else if (rec.$set && typeof rec.$set === "object") {
      if (!sessionId && typeof rec.$set.sessionId === "string") sessionId = rec.$set.sessionId;
      if (Array.isArray(rec.$set.messages)) {
        byId.clear();
        for (const msg of rec.$set.messages) {
          if (msg && typeof msg.id === "string") byId.set(msg.id, msg);
        }
      }
    } else if (!sessionId && typeof rec.sessionId === "string") {
      sessionId = rec.sessionId;
    }
  }
  return { sessionId, messages: [...byId.values()] };
}

// null when the file cannot be read or parsed, so callers can tell "unreadable"
// from "no messages" and keep their cursor.
async function loadGeminiSession(filePath) {
  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  return raw.trim() ? readGeminiMessages(raw, filePath) : null;
}

function isBillableGeminiMessage(msg) {
  return Boolean(msg && msg.type === "gemini" && typeof msg.id === "string" && msg.tokens);
}

async function parseGeminiFile({
  filePath,
  seenFor,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const session = await loadGeminiSession(filePath);
  if (!session) return { eventsAggregated: 0 };
  const { sessionId, messages } = session;
  const seen = seenFor(sessionId || filePath);

  let eventsAggregated = 0;
  for (const msg of messages) {
    if (!isBillableGeminiMessage(msg) || seen.has(msg.id)) continue;
    seen.add(msg.id);

    const timestamp = typeof msg.timestamp === "string" ? msg.timestamp : null;
    const delta = normalizeGeminiTokens(msg.tokens);
    if (!timestamp || !delta || isAllZeroUsage(delta)) continue;
    const bucketStart = toUtcHalfHourStart(timestamp);
    if (!bucketStart) continue;

    const model = normalizeModelInput(msg.model) || DEFAULT_MODEL;
    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        projectKey,
        source,
        bucketStart,
        projectRef,
      );
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
    }
    eventsAggregated += 1;
  }

  return { eventsAggregated };
}

async function parseOpencodeMessageFile({
  filePath,
  messageIndex,
  fallbackTotals,
  fallbackMessageKey,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const fallbackKey =
    typeof fallbackMessageKey === "string" && fallbackMessageKey.trim()
      ? fallbackMessageKey.trim()
      : null;
  const legacyTotals = fallbackTotals && typeof fallbackTotals === "object" ? fallbackTotals : null;
  const fallbackEntry = messageIndex && fallbackKey ? messageIndex[fallbackKey] : null;
  const fallbackLastTotals =
    fallbackEntry && typeof fallbackEntry.lastTotals === "object"
      ? fallbackEntry.lastTotals
      : legacyTotals;

  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  if (!raw.trim()) {
    return {
      messageKey: fallbackKey,
      lastTotals: fallbackLastTotals,
      eventsAggregated: 0,
      shouldUpdate: false,
    };
  }

  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_e) {
    return {
      messageKey: fallbackKey,
      lastTotals: fallbackLastTotals,
      eventsAggregated: 0,
      shouldUpdate: false,
    };
  }

  const messageKey = deriveOpencodeMessageKey(msg, filePath);
  const prev = messageIndex && messageKey ? messageIndex[messageKey] : null;
  const indexTotals = prev && typeof prev.lastTotals === "object" ? prev.lastTotals : null;
  const fallbackMatch = !fallbackKey || fallbackKey === messageKey;
  const lastTotals = indexTotals || (fallbackMatch ? fallbackLastTotals : null);

  const currentTotals = normalizeOpencodeTokens(msg?.tokens);
  if (!currentTotals) {
    return { messageKey, lastTotals, eventsAggregated: 0, shouldUpdate: false };
  }

  const delta = diffGeminiTotals(currentTotals, lastTotals);
  if (!delta || isAllZeroUsage(delta)) {
    return { messageKey, lastTotals: currentTotals, eventsAggregated: 0, shouldUpdate: true };
  }

  const timestampMs = coerceEpochMs(msg?.time?.completed) || coerceEpochMs(msg?.time?.created);
  if (!timestampMs) {
    return {
      messageKey,
      lastTotals,
      eventsAggregated: 0,
      shouldUpdate: Boolean(lastTotals),
    };
  }

  const tsIso = new Date(timestampMs).toISOString();
  const bucketStart = toUtcHalfHourStart(tsIso);
  if (!bucketStart) {
    return {
      messageKey,
      lastTotals,
      eventsAggregated: 0,
      shouldUpdate: Boolean(lastTotals),
    };
  }

  const model = normalizeModelInput(msg?.modelID || msg?.model || msg?.modelId) || DEFAULT_MODEL;
  const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
  addTotals(bucket.totals, delta);
  touchedBuckets.add(bucketKey(source, model, bucketStart));
  if (projectKey && projectState && projectTouchedBuckets) {
    const projectBucket = getProjectBucket(
      projectState,
      projectKey,
      source,
      bucketStart,
      projectRef,
    );
    addTotals(projectBucket.totals, delta);
    projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
  }
  return { messageKey, lastTotals: currentTotals, eventsAggregated: 1, shouldUpdate: true };
}

async function parseOpencodeSqliteRow({
  row,
  messageIndex,
  knownMessageKeys,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
}) {
  if (!row || typeof row !== "object") {
    return { eventsAggregated: 0 };
  }

  let msg;
  try {
    // the v2 query returns data as an object
    msg = row.data && typeof row.data === "object" ? row.data : JSON.parse(String(row.data || ""));
  } catch (_e) {
    return { eventsAggregated: 0 };
  }

  const rowRole =
    normalizeMessageKeyPart(row.role) ||
    normalizeMessageKeyPart(msg?.role) ||
    normalizeMessageKeyPart(msg?.type);
  if (rowRole && rowRole !== "assistant") {
    return { eventsAggregated: 0 };
  }

  // opencode.db v1 keeps id/session_id in table columns, not in message.data.
  const messageKey = deriveOpencodeMessageKey(
    { ...msg, id: msg?.id ?? row.id, sessionID: msg?.sessionID ?? row.session_id },
    null,
  );
  if (!messageKey || knownMessageKeys.has(messageKey)) {
    return { eventsAggregated: 0 };
  }

  const currentTotals = normalizeOpencodeTokens(msg?.tokens);
  if (!currentTotals || isAllZeroUsage(currentTotals)) {
    return { eventsAggregated: 0 };
  }

  const timestampMs = coerceEpochMs(msg?.time?.completed) || coerceEpochMs(msg?.time?.created);
  if (!timestampMs) {
    return { eventsAggregated: 0 };
  }

  const bucketStart = toUtcHalfHourStart(new Date(timestampMs).toISOString());
  if (!bucketStart) {
    return { eventsAggregated: 0 };
  }

  // v2 stores model as { id, providerID }.
  const model = normalizeModelInput(msg?.modelID || msg?.model?.id || msg?.model || msg?.modelId) || DEFAULT_MODEL;
  const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
  addTotals(bucket.totals, currentTotals);
  touchedBuckets.add(bucketKey(source, model, bucketStart));

  const projectWorktree =
    typeof row.project_worktree === "string" && row.project_worktree.trim()
      ? row.project_worktree.trim()
      : null;
  if (
    projectWorktree &&
    projectState &&
    projectTouchedBuckets &&
    projectMetaCache &&
    publicRepoCache
  ) {
    const projectContext = await resolveProjectContextForPath({
      startDir: projectWorktree,
      projectMetaCache,
      publicRepoCache,
      publicRepoResolver,
      projectState,
    });
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;
    if (projectKey) {
      const projectBucket = getProjectBucket(
        projectState,
        projectKey,
        source,
        bucketStart,
        projectRef,
      );
      addTotals(projectBucket.totals, currentTotals);
      projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
    }
  }

  if (messageIndex && typeof messageIndex === "object") {
    messageIndex[messageKey] = {
      lastTotals: currentTotals,
      updatedAt: new Date().toISOString(),
    };
  }
  knownMessageKeys.add(messageKey);

  return { eventsAggregated: 1 };
}

async function enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets }) {
  if (!touchedBuckets || touchedBuckets.size === 0) return 0;

  const touchedGroups = new Set();
  for (const bucketStart of touchedBuckets) {
    const parsed = parseBucketKey(bucketStart);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    touchedGroups.add(groupBucketKey(parsed.source, hourStart));
  }
  if (touchedGroups.size === 0) return 0;

  const groupQueued =
    hourlyState.groupQueued && typeof hourlyState.groupQueued === "object"
      ? hourlyState.groupQueued
      : {};
  let codexTouched = false;
  const legacyGroups = new Set();
  for (const groupKey of touchedGroups) {
    if (Object.prototype.hasOwnProperty.call(groupQueued, groupKey)) {
      legacyGroups.add(groupKey);
    }
    if (!codexTouched && groupKey.startsWith(`${DEFAULT_SOURCE}${BUCKET_SEPARATOR}`)) {
      codexTouched = true;
    }
  }

  const groupedBuckets = new Map();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const groupKey = groupBucketKey(parsed.source, hourStart);
    if (!touchedGroups.has(groupKey) || legacyGroups.has(groupKey)) continue;

    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    let group = groupedBuckets.get(groupKey);
    if (!group) {
      group = { source, hourStart, buckets: new Map() };
      groupedBuckets.set(groupKey, group);
    }

    if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
      bucket.queuedKey = null;
    }
    group.buckets.set(model, bucket);
  }

  if (codexTouched) {
    const recomputeGroups = new Set();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (!bucket || !bucket.totals) continue;
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
      if (source !== "every-code") continue;
      const groupKey = groupBucketKey(source, hourStart);
      if (legacyGroups.has(groupKey) || groupedBuckets.has(groupKey)) continue;
      const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
      if (model !== DEFAULT_MODEL) continue;
      recomputeGroups.add(groupKey);
    }

    if (recomputeGroups.size > 0) {
      for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
        if (!bucket || !bucket.totals) continue;
        const parsed = parseBucketKey(key);
        const hourStart = parsed.hourStart;
        if (!hourStart) continue;
        const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
        const groupKey = groupBucketKey(source, hourStart);
        if (!recomputeGroups.has(groupKey)) continue;
        let group = groupedBuckets.get(groupKey);
        if (!group) {
          group = { source, hourStart, buckets: new Map() };
          groupedBuckets.set(groupKey, group);
        }
        if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
          bucket.queuedKey = null;
        }
        const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
        group.buckets.set(model, bucket);
      }
    }
  }

  const codexDominants = collectCodexDominantModels(hourlyState);

  const toAppend = [];
  for (const group of groupedBuckets.values()) {
    const unknownBucket = group.buckets.get(DEFAULT_MODEL) || null;
    const dominantModel = pickDominantModel(group.buckets);
    let alignedModel = null;
    if (unknownBucket?.alignedModel) {
      const normalized = normalizeModelInput(unknownBucket.alignedModel);
      alignedModel = normalized && normalized !== DEFAULT_MODEL ? normalized : null;
    }
    const zeroTotals = initTotals();
    const zeroKey = totalsKey(zeroTotals);

    if (dominantModel) {
      if (alignedModel && !group.buckets.has(alignedModel)) {
        toAppend.push(
          hourlyQueueLine(group.source, alignedModel, group.hourStart, zeroTotals),
        );
      }
      if (
        unknownBucket &&
        !alignedModel &&
        unknownBucket.queuedKey &&
        unknownBucket.queuedKey !== zeroKey
      ) {
        if (unknownBucket.retractedUnknownKey !== zeroKey) {
          toAppend.push(
            hourlyQueueLine(group.source, DEFAULT_MODEL, group.hourStart, zeroTotals),
          );
          unknownBucket.retractedUnknownKey = zeroKey;
        }
      }
      if (unknownBucket) unknownBucket.alignedModel = null;
      for (const [model, bucket] of group.buckets.entries()) {
        if (model === DEFAULT_MODEL) continue;
        let totals = bucket.totals;
        if (model === dominantModel && unknownBucket?.totals) {
          totals = cloneTotals(bucket.totals);
          addTotals(totals, unknownBucket.totals);
        }
        const key = totalsKey(totals);
        if (bucket.queuedKey === key) continue;
        toAppend.push(
          hourlyQueueLine(group.source, model, group.hourStart, totals),
        );
        bucket.queuedKey = key;
      }
      continue;
    }

    if (!unknownBucket?.totals) continue;
    let outputModel = DEFAULT_MODEL;
    if (group.source === "every-code") {
      const aligned = findNearestCodexModel(group.hourStart, codexDominants);
      if (aligned) outputModel = aligned;
    }
    const nextAligned = outputModel !== DEFAULT_MODEL ? outputModel : null;
    if (alignedModel && alignedModel !== nextAligned) {
      toAppend.push(
        hourlyQueueLine(group.source, alignedModel, group.hourStart, zeroTotals),
      );
    }
    if (
      !alignedModel &&
      nextAligned &&
      unknownBucket.queuedKey &&
      unknownBucket.queuedKey !== zeroKey
    ) {
      if (unknownBucket.retractedUnknownKey !== zeroKey) {
        toAppend.push(
          hourlyQueueLine(group.source, DEFAULT_MODEL, group.hourStart, zeroTotals),
        );
        unknownBucket.retractedUnknownKey = zeroKey;
      }
    }
    if (unknownBucket) unknownBucket.alignedModel = nextAligned;
    const key = totalsKey(unknownBucket.totals);
    const outputKey = outputModel === DEFAULT_MODEL ? key : `${key}|${outputModel}`;
    if (unknownBucket.queuedKey === outputKey) continue;
    toAppend.push(
      hourlyQueueLine(group.source, outputModel, group.hourStart, unknownBucket.totals),
    );
    unknownBucket.queuedKey = outputKey;
  }

  if (legacyGroups.size > 0) {
    const grouped = new Map();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (!bucket || !bucket.totals) continue;
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const groupKey = groupBucketKey(parsed.source, hourStart);
      if (!legacyGroups.has(groupKey)) continue;

      let group = grouped.get(groupKey);
      if (!group) {
        group = {
          source: normalizeSourceInput(parsed.source) || DEFAULT_SOURCE,
          hourStart,
          models: new Set(),
          totals: initTotals(),
        };
        grouped.set(groupKey, group);
      }
      group.models.add(parsed.model || DEFAULT_MODEL);
      addTotals(group.totals, bucket.totals);
    }

    for (const group of grouped.values()) {
      const model = group.models.size === 1 ? [...group.models][0] : DEFAULT_MODEL;
      const key = totalsKey(group.totals);
      const groupKey = groupBucketKey(group.source, group.hourStart);
      if (groupQueued[groupKey] === key) continue;
      toAppend.push(
        hourlyQueueLine(group.source, model, group.hourStart, group.totals),
      );
      groupQueued[groupKey] = key;
    }
  }

  hourlyState.groupQueued = groupQueued;

  if (toAppend.length > 0) {
    await appendJsonlLines(queuePath, toAppend);
  }

  return toAppend.length;
}

async function enqueueRetractedBuckets({ queuePath, hourlyState, retractedBucketKeys }) {
  if (!queuePath || !Array.isArray(retractedBucketKeys) || retractedBucketKeys.length === 0) {
    return 0;
  }
  const activeBuckets =
    hourlyState && hourlyState.buckets && typeof hourlyState.buckets === "object"
      ? hourlyState.buckets
      : {};
  const liveKeys = new Set();
  for (const [key, bucket] of Object.entries(activeBuckets)) {
    if (!bucket || !bucket.totals || isAllZeroUsage(bucket.totals)) continue;
    liveKeys.add(key);
    const aligned = normalizeModelInput(bucket.alignedModel);
    if (aligned && aligned !== DEFAULT_MODEL) {
      const parsed = parseBucketKey(key);
      if (parsed.hourStart) {
        const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
        liveKeys.add(bucketKey(source, aligned, parsed.hourStart));
      }
    }
  }
  const zeroTotals = initTotals();
  const seen = new Set();
  const toAppend = [];

  for (const rawKey of retractedBucketKeys) {
    if (typeof rawKey !== "string" || !rawKey || seen.has(rawKey)) continue;
    seen.add(rawKey);
    if (liveKeys.has(rawKey)) continue;

    const parsed = parseBucketKey(rawKey);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    toAppend.push(
      hourlyQueueLine(source, model, hourStart, zeroTotals),
    );
  }

  if (toAppend.length > 0) {
    await ensureDir(path.dirname(queuePath));
    await appendJsonlLines(queuePath, toAppend);
  }
  return toAppend.length;
}

// Queues every bucket of a source after a rebuild, plus a zero row for each
// previously uploaded key that no longer carries usage.
async function enqueueRebuiltSource({
  queuePath,
  projectQueuePath,
  hourlyState,
  projectState,
  source,
  retract,
}) {
  const zero = initTotals();
  const keys = Object.keys(hourlyState.buckets).filter((k) => parseBucketKey(k).source === source);
  let queued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets: new Set(keys),
  });

  // The rows written above: "unknown" is folded into a named model of the same
  // hour, or uploaded under the model it is aligned with.
  const namedHours = new Set();
  for (const key of keys) {
    const { model, hourStart } = parseBucketKey(key);
    if (model !== DEFAULT_MODEL) namedHours.add(hourStart);
  }
  const live = new Set();
  for (const key of keys) {
    const { model, hourStart } = parseBucketKey(key);
    if (model !== DEFAULT_MODEL) live.add(key);
    else if (!namedHours.has(hourStart)) {
      live.add(bucketKey(source, hourlyState.buckets[key].alignedModel, hourStart));
    }
  }
  const rows = [];
  for (const key of retract?.hourly || []) {
    if (live.has(key)) continue;
    const { model, hourStart } = parseBucketKey(key);
    rows.push(hourlyQueueLine(source, model, hourStart, zero));
  }
  await appendJsonlLines(queuePath, rows);
  queued += rows.length;

  await enqueueTouchedProjectBuckets({
    projectQueuePath,
    projectState,
    projectTouchedBuckets: new Set(
      Object.keys(projectState.buckets).filter((k) => projectState.buckets[k]?.source === source),
    ),
  });
  const projectRows = (retract?.projects || [])
    .filter((r) => !projectState.buckets[projectBucketKey(r.project_key, source, r.hour_start)])
    .map((r) => JSON.stringify({ ...r, ...tokenFields(zero) }));
  await appendJsonlLines(projectQueuePath, projectRows);
  return queued;
}

async function enqueueTouchedProjectBuckets({
  projectQueuePath,
  projectState,
  projectTouchedBuckets,
}) {
  if (
    !projectQueuePath ||
    !projectState ||
    !projectTouchedBuckets ||
    projectTouchedBuckets.size === 0
  )
    return 0;

  await ensureDir(path.dirname(projectQueuePath));

  const toAppend = [];
  for (const key of projectTouchedBuckets) {
    const bucket = projectState.buckets[key];
    if (!bucket || !bucket.totals) continue;
    const totals = bucket.totals;
    const queuedKey = totalsKey(totals);
    if (bucket.queuedKey === queuedKey) continue;
    const projectRef = typeof bucket.project_ref === "string" ? bucket.project_ref : null;
    const projectKey = typeof bucket.project_key === "string" ? bucket.project_key : null;
    if (!projectRef || !projectKey) continue;

    toAppend.push(
      JSON.stringify({
        project_ref: projectRef,
        project_key: projectKey,
        source: bucket.source,
        hour_start: bucket.hour_start,
        ...tokenFields(totals),
      }),
    );
    bucket.queuedKey = queuedKey;
  }

  if (toAppend.length > 0) {
    await appendJsonlLines(projectQueuePath, toAppend);
  }

  return toAppend.length;
}

function pickDominantModel(buckets) {
  let dominantModel = null;
  let dominantTotal = -1;
  for (const [model, bucket] of buckets.entries()) {
    if (model === DEFAULT_MODEL) continue;
    const total = Number(bucket?.totals?.total_tokens || 0);
    if (
      dominantModel == null ||
      total > dominantTotal ||
      (total === dominantTotal && model < dominantModel)
    ) {
      dominantModel = model;
      dominantTotal = total;
    }
  }
  return dominantModel;
}

function cloneTotals(totals) {
  const cloned = initTotals();
  addTotals(cloned, totals || {});
  return cloned;
}

function collectCodexDominantModels(hourlyState) {
  const grouped = new Map();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    if (source !== DEFAULT_SOURCE) continue;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    if (model === DEFAULT_MODEL) continue;

    let models = grouped.get(hourStart);
    if (!models) {
      models = new Map();
      grouped.set(hourStart, models);
    }
    const total = Number(bucket.totals.total_tokens || 0);
    models.set(model, (models.get(model) || 0) + total);
  }

  const dominants = [];
  for (const [hourStart, models] of grouped.entries()) {
    let dominantModel = null;
    let dominantTotal = -1;
    for (const [model, total] of models.entries()) {
      if (
        dominantModel == null ||
        total > dominantTotal ||
        (total === dominantTotal && model < dominantModel)
      ) {
        dominantModel = model;
        dominantTotal = total;
      }
    }
    if (dominantModel) {
      dominants.push({ hourStart, model: dominantModel });
    }
  }

  return dominants;
}

function findNearestCodexModel(hourStart, dominants) {
  if (!hourStart || !dominants || dominants.length === 0) return null;
  const target = Date.parse(hourStart);
  if (!Number.isFinite(target)) return null;

  let best = null;
  for (const entry of dominants) {
    const candidate = Date.parse(entry.hourStart);
    if (!Number.isFinite(candidate)) continue;
    const diff = Math.abs(candidate - target);
    if (!best || diff < best.diff || (diff === best.diff && candidate < best.time)) {
      best = { diff, time: candidate, model: entry.model };
    }
  }

  return best ? best.model : null;
}

function normalizeHourlyState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const version = Number(state.version || 1);
  const rawBuckets = state.buckets && typeof state.buckets === "object" ? state.buckets : {};
  const buckets = {};
  const groupQueued = {};

  if (!Number.isFinite(version) || version < 2) {
    for (const [key, value] of Object.entries(rawBuckets)) {
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
      // Version 1 keys carry no model. One that does is kept apart, otherwise
      // the models of an hour would overwrite each other here.
      buckets[bucketKey(source, parsed.model, hourStart)] = value;
      if (value?.queuedKey) {
        groupQueued[groupBucketKey(source, hourStart)] = value.queuedKey;
      }
    }
    return {
      version: 3,
      buckets,
      groupQueued,
      updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
    };
  }

  for (const [key, value] of Object.entries(rawBuckets)) {
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const normalizedKey = bucketKey(parsed.source, parsed.model, hourStart);
    buckets[normalizedKey] = value;
  }

  const existingGroupQueued =
    state.groupQueued && typeof state.groupQueued === "object" ? state.groupQueued : {};

  return {
    version: 3,
    buckets,
    groupQueued: version >= 3 ? existingGroupQueued : {},
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeProjectState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const rawBuckets = state.buckets && typeof state.buckets === "object" ? state.buckets : {};
  const buckets = {};
  const rawProjects = state.projects && typeof state.projects === "object" ? state.projects : {};
  const projects = {};

  for (const [key, value] of Object.entries(rawBuckets)) {
    if (!key) continue;
    buckets[key] = value;
  }

  for (const [key, value] of Object.entries(rawProjects)) {
    if (!key || !value || typeof value !== "object") continue;
    projects[key] = { ...value };
  }

  return {
    version: 2,
    buckets,
    projects,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeOpencodeState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const messages = state.messages && typeof state.messages === "object" ? state.messages : {};
  return {
    messages,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeOpencodeSqliteState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  return {
    lastTimeCreated: Number.isFinite(Number(state.lastTimeCreated))
      ? Number(state.lastTimeCreated)
      : 0,
    lastRowid: Number.isFinite(Number(state.lastRowid)) ? Number(state.lastRowid) : 0,
    lastProcessedIds: Array.isArray(state.lastProcessedIds)
      ? state.lastProcessedIds
          .filter((value) => typeof value === "string" && value.trim())
          .map((value) => value.trim())
      : [],
    inode: Number.isFinite(Number(state.inode)) ? Number(state.inode) : 0,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
    lastStatus:
      typeof state.lastStatus === "string" && state.lastStatus.trim() ? state.lastStatus.trim() : null,
    lastCheckedAt:
      typeof state.lastCheckedAt === "string" && state.lastCheckedAt.trim()
        ? state.lastCheckedAt.trim()
        : null,
    lastErrorCode:
      typeof state.lastErrorCode === "string" && state.lastErrorCode.trim()
        ? state.lastErrorCode.trim()
        : null,
  };
}

function normalizeMessageKeyPart(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function deriveOpencodeMessageKey(msg, fallback) {
  const sessionId = normalizeMessageKeyPart(msg?.sessionID || msg?.sessionId || msg?.session_id);
  const messageId = normalizeMessageKeyPart(msg?.id || msg?.messageID || msg?.messageId);
  if (sessionId && messageId) return `${sessionId}|${messageId}`;
  return fallback;
}

function getHourlyBucket(state, source, model, hourStart) {
  const buckets = state.buckets;
  const normalizedSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  const normalizedModel = normalizeModelInput(model) || DEFAULT_MODEL;
  const key = bucketKey(normalizedSource, normalizedModel, hourStart);
  let bucket = buckets[key];
  if (!bucket || typeof bucket !== "object") {
    bucket = { totals: initTotals(), queuedKey: null };
    buckets[key] = bucket;
    return bucket;
  }

  if (!bucket.totals || typeof bucket.totals !== "object") {
    bucket.totals = initTotals();
  }

  if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
    bucket.queuedKey = null;
  }

  return bucket;
}

function getProjectBucket(state, projectKey, source, hourStart, projectRef) {
  const buckets = state.buckets;
  const normalizedSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  const key = projectBucketKey(projectKey, normalizedSource, hourStart);
  let bucket = buckets[key];
  if (!bucket || typeof bucket !== "object") {
    bucket = {
      totals: initTotals(),
      queuedKey: null,
      project_key: projectKey,
      project_ref: projectRef,
      source: normalizedSource,
      hour_start: hourStart,
    };
    buckets[key] = bucket;
    return bucket;
  }

  if (!bucket.totals || typeof bucket.totals !== "object") {
    bucket.totals = initTotals();
  }

  if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
    bucket.queuedKey = null;
  }

  if (projectRef) bucket.project_ref = projectRef;
  if (projectKey) bucket.project_key = projectKey;
  bucket.source = normalizedSource;
  bucket.hour_start = hourStart;

  return bucket;
}

function initTotals() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
}

function addTotals(target, delta) {
  target.input_tokens += delta.input_tokens || 0;
  target.cached_input_tokens += delta.cached_input_tokens || 0;
  target.output_tokens += delta.output_tokens || 0;
  target.reasoning_output_tokens += delta.reasoning_output_tokens || 0;
  target.total_tokens += delta.total_tokens || 0;
}

function subtractTotals(target, delta) {
  for (const field of Object.keys(initTotals())) {
    target[field] = Math.max(0, (target[field] || 0) - (delta[field] || 0));
  }
}

function totalsKey(totals) {
  return [
    totals.input_tokens || 0,
    totals.cached_input_tokens || 0,
    totals.output_tokens || 0,
    totals.reasoning_output_tokens || 0,
    totals.total_tokens || 0,
  ].join("|");
}

function toUtcHalfHourStart(ts) {
  const dt = new Date(ts);
  if (!Number.isFinite(dt.getTime())) return null;
  // Outside these years the ISO form is not one the server can store.
  if (dt.getUTCFullYear() < 1970 || dt.getUTCFullYear() > 9999) return null;
  const minutes = dt.getUTCMinutes();
  const halfMinute = minutes >= 30 ? 30 : 0;
  const bucketStart = new Date(
    Date.UTC(
      dt.getUTCFullYear(),
      dt.getUTCMonth(),
      dt.getUTCDate(),
      dt.getUTCHours(),
      halfMinute,
      0,
      0,
    ),
  );
  return bucketStart.toISOString();
}

function bucketKey(source, model, hourStart) {
  const safeSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  const safeModel = normalizeModelInput(model) || DEFAULT_MODEL;
  return `${safeSource}${BUCKET_SEPARATOR}${safeModel}${BUCKET_SEPARATOR}${hourStart}`;
}

function projectBucketKey(projectKey, source, hourStart) {
  const safeSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  return `${projectKey}${BUCKET_SEPARATOR}${safeSource}${BUCKET_SEPARATOR}${hourStart}`;
}

function groupBucketKey(source, hourStart) {
  const safeSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  return `${safeSource}${BUCKET_SEPARATOR}${hourStart}`;
}

function parseBucketKey(key) {
  if (typeof key !== "string")
    return { source: DEFAULT_SOURCE, model: DEFAULT_MODEL, hourStart: "" };
  const first = key.indexOf(BUCKET_SEPARATOR);
  if (first <= 0) return { source: DEFAULT_SOURCE, model: DEFAULT_MODEL, hourStart: key };
  const second = key.indexOf(BUCKET_SEPARATOR, first + 1);
  if (second <= 0) {
    return { source: key.slice(0, first), model: DEFAULT_MODEL, hourStart: key.slice(first + 1) };
  }
  return {
    source: key.slice(0, first),
    model: key.slice(first + 1, second),
    hourStart: key.slice(second + 1),
  };
}

function normalizeSourceInput(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeModelInput(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function resolveProjectMetaForPath(startDir, cache) {
  if (!startDir || typeof startDir !== "string") return null;
  if (cache && cache.has(startDir)) return cache.get(startDir);

  const visited = [];
  let current = startDir;
  const root = path.parse(startDir).root;
  while (current) {
    if (cache && cache.has(current)) {
      const cached = cache.get(current);
      for (const entry of visited) cache.set(entry, cached);
      return cached;
    }
    visited.push(current);

    const configPath = await resolveGitConfigPath(current);
    if (configPath) {
      const remoteUrl = await readGitRemoteUrl(configPath);
      const projectRef = canonicalizeProjectRef(remoteUrl);
      const meta = { projectRef: projectRef || null, repoRoot: current };
      if (cache) {
        for (const entry of visited) cache.set(entry, meta);
      }
      return meta;
    }

    if (current === root) break;
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }

  if (cache) {
    for (const entry of visited) cache.set(entry, null);
  }
  return null;
}

async function defaultPublicRepoResolver({ projectRef, repoRoot, cache }) {
  if (!projectRef) {
    return {
      status: "blocked",
      projectKey: null,
      projectRef: null,
      repoRootHash: repoRoot ? hashRepoRoot(repoRoot) : null,
      reason: "missing_ref",
    };
  }

  const cached = cache && cache.has(projectRef) ? cache.get(projectRef) : null;
  const base = cached || (await resolveGitHubPublicStatus(projectRef));
  if (cache && !cached) cache.set(projectRef, base);
  return {
    ...base,
    repoRootHash: repoRoot ? hashRepoRoot(repoRoot) : null,
  };
}

function recordProjectMeta(projectState, meta) {
  if (!projectState || !meta || typeof meta !== "object") return;
  const repoRootHash = typeof meta.repoRootHash === "string" ? meta.repoRootHash : null;
  let projectKey = typeof meta.projectKey === "string" ? meta.projectKey : null;
  if (
    !projectKey &&
    repoRootHash &&
    projectState.projects &&
    typeof projectState.projects === "object"
  ) {
    for (const [key, entry] of Object.entries(projectState.projects)) {
      if (entry && entry.repo_root_hash === repoRootHash) {
        projectKey = key;
        break;
      }
    }
  }
  if (!projectKey) return;
  if (!projectState.projects || typeof projectState.projects !== "object") {
    projectState.projects = {};
  }
  const prev = projectState.projects[projectKey] || {};
  const status = typeof meta.status === "string" ? meta.status : null;
  const projectRef = typeof meta.projectRef === "string" ? meta.projectRef : null;
  const next = {
    ...prev,
    project_ref: projectRef || prev.project_ref || null,
    status: status || prev.status || null,
    repo_root_hash: repoRootHash || prev.repo_root_hash || null,
    updated_at: new Date().toISOString(),
  };
  if (status === "blocked" && prev.status !== "blocked") {
    next.purge_pending = true;
  } else if (status && status !== "blocked") {
    next.purge_pending = false;
  }
  projectState.projects[projectKey] = next;
}

async function resolveProjectContextForFile({
  filePath,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectState,
}) {
  if (!filePath) return null;
  return resolveProjectContextForPath({
    startDir: path.dirname(filePath),
    projectMetaCache,
    publicRepoCache,
    publicRepoResolver,
    projectState,
  });
}

async function resolveProjectContextForPath({
  startDir,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectState,
}) {
  if (!startDir) return null;
  const projectMeta = await resolveProjectMetaForPath(startDir, projectMetaCache);
  if (!projectMeta) return null;
  const resolver =
    typeof publicRepoResolver === "function" ? publicRepoResolver : defaultPublicRepoResolver;
  const meta = await resolver({
    projectRef: projectMeta.projectRef,
    repoRoot: projectMeta.repoRoot,
    cache: publicRepoCache,
  });
  const repoRootHash = projectMeta.repoRoot ? hashRepoRoot(projectMeta.repoRoot) : null;
  const normalized = {
    ...(meta || {}),
    projectRef: meta?.projectRef || projectMeta.projectRef,
    projectKey: meta?.projectKey || null,
    status: meta?.status || "blocked",
    repoRootHash: meta?.repoRootHash || repoRootHash,
  };
  recordProjectMeta(projectState, normalized);
  if (normalized.status !== "public_verified") {
    return { projectRef: normalized.projectRef, projectKey: null, status: normalized.status };
  }
  return {
    projectRef: normalized.projectRef,
    projectKey: normalized.projectKey,
    status: normalized.status,
  };
}

async function resolveGitConfigPath(rootDir) {
  const gitPath = path.join(rootDir, ".git");
  const st = await fs.stat(gitPath).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) {
    const configPath = path.join(gitPath, "config");
    const cfg = await fs.stat(configPath).catch(() => null);
    return cfg && cfg.isFile() ? configPath : null;
  }
  if (st.isFile()) {
    const content = await fs.readFile(gitPath, "utf8").catch(() => "");
    const match = content.match(/gitdir:\s*(.+)/i);
    if (!match) return null;
    let gitDir = match[1].trim();
    if (!gitDir) return null;
    if (!path.isAbsolute(gitDir)) {
      gitDir = path.resolve(rootDir, gitDir);
    }
    const configPath = path.join(gitDir, "config");
    const cfg = await fs.stat(configPath).catch(() => null);
    if (cfg && cfg.isFile()) return configPath;

    const commonDirRaw = await fs.readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
    const commonDirRel = commonDirRaw.trim();
    if (!commonDirRel) return null;
    let commonDir = commonDirRel;
    if (!path.isAbsolute(commonDir)) {
      commonDir = path.resolve(gitDir, commonDir);
    }
    const commonConfigPath = path.join(commonDir, "config");
    const commonCfg = await fs.stat(commonConfigPath).catch(() => null);
    return commonCfg && commonCfg.isFile() ? commonConfigPath : null;
  }
  return null;
}

async function readGitRemoteUrl(configPath) {
  const raw = await fs.readFile(configPath, "utf8").catch(() => "");
  if (!raw.trim()) return null;

  const remotes = new Map();
  let current = null;
  for (const line of raw.split(/\r?\n/)) {
    const sectionHeader = line.match(/^\s*\[[^\]]+\]\s*$/);
    if (sectionHeader) {
      const sectionMatch = line.match(/^\s*\[remote\s+"([^"]+)"\]\s*$/i);
      current = sectionMatch ? sectionMatch[1] : null;
      continue;
    }
    if (!current) continue;
    const urlMatch = line.match(/^\s*url\s*=\s*(.+)\s*$/i);
    if (urlMatch) {
      remotes.set(current, urlMatch[1].trim());
    }
  }

  if (remotes.has("origin")) return remotes.get("origin");
  const first = remotes.values().next();
  return first.done ? null : first.value;
}

function canonicalizeProjectRef(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  let ref = remoteUrl.trim();
  if (!ref) return null;

  if (ref.startsWith("file://")) return null;
  if (path.isAbsolute(ref) || path.win32.isAbsolute(ref)) return null;

  const gitAtMatch = ref.match(/^git@([^:]+):(.+)$/i);
  if (gitAtMatch) {
    ref = `https://${gitAtMatch[1]}/${gitAtMatch[2]}`;
  } else if (ref.startsWith("ssh://")) {
    try {
      const parsed = new URL(ref);
      ref = `https://${parsed.hostname}${parsed.pathname}`;
    } catch (_e) {
      return null;
    }
  } else if (ref.startsWith("git://")) {
    ref = `https://${ref.slice("git://".length)}`;
  } else if (ref.startsWith("http://")) {
    ref = `https://${ref.slice("http://".length)}`;
  } else if (!ref.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(ref);
    if (!parsed.hostname) return null;
    ref = `https://${parsed.hostname}${parsed.pathname}`;
  } catch (_e) {
    return null;
  }

  ref = ref.replace(/\.git$/i, "");
  ref = ref.replace(/\/+$/, "");
  return ref || null;
}

function normalizeGeminiTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = toNonNegativeInt(tokens.input);
  const cached = toNonNegativeInt(tokens.cached);
  const output = toNonNegativeInt(tokens.output);
  const tool = toNonNegativeInt(tokens.tool);
  const thoughts = toNonNegativeInt(tokens.thoughts);
  const total = toNonNegativeInt(tokens.total);

  // promptTokenCount includes cachedContentTokenCount; split so channels stay disjoint.
  return {
    input_tokens: Math.max(0, input - cached),
    cached_input_tokens: cached,
    output_tokens: output + tool,
    reasoning_output_tokens: thoughts,
    total_tokens: total,
  };
}

function normalizeKimiUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  // snake_case: legacy kimi-cli; camelCase: Kimi Code CLI.
  const inputOther = toNonNegativeInt(usage.input_other ?? usage.inputOther);
  const cacheCreation = toNonNegativeInt(usage.input_cache_creation ?? usage.inputCacheCreation);
  const cacheRead = toNonNegativeInt(usage.input_cache_read ?? usage.inputCacheRead);
  const output = toNonNegativeInt(usage.output);
  const inputTokens = inputOther + cacheCreation;
  const total = inputTokens + cacheRead + output;
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cacheRead,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: total,
  };
}

// pi-ai Usage: `input` excludes cacheRead/cacheWrite; `reasoning` is a subset of
// `output`. Cache writes fold into input_tokens (Claude convention) and
// reasoning is split out of output so the four channels stay disjoint.
function normalizePiUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = toNonNegativeInt(usage.input) + toNonNegativeInt(usage.cacheWrite);
  const cached = toNonNegativeInt(usage.cacheRead);
  const outputAll = toNonNegativeInt(usage.output);
  const reasoning = Math.min(toNonNegativeInt(usage.reasoning), outputAll);
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: outputAll - reasoning,
    reasoning_output_tokens: reasoning,
    total_tokens: input + cached + outputAll,
  };
}

// Antigravity transcript usage: `input_tokens` is non-cached input; `cache_read_tokens` is
// cache-hit input; `output_tokens` already sums thinking + response tokens in upstream gen_metadata.
function normalizeAntigravityUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const inputOther = toNonNegativeInt(usage.input_tokens);
  const cacheCreation = toNonNegativeInt(
    usage.cache_creation_tokens ?? usage.cache_write_tokens,
  );
  const cacheRead = toNonNegativeInt(usage.cache_read_tokens ?? usage.cached_input_tokens);
  const output = toNonNegativeInt(usage.output_tokens);
  const inputTokens = inputOther + cacheCreation;
  const total = inputTokens + cacheRead + output;
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cacheRead,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: total,
  };
}

function kimiTimestampToIso(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeOpencodeTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = toNonNegativeInt(tokens.input);
  const output = toNonNegativeInt(tokens.output);
  const reasoning = toNonNegativeInt(tokens.reasoning);
  const cached = toNonNegativeInt(tokens.cache?.read);
  const cacheWrite = toNonNegativeInt(tokens.cache?.write);
  const inputTokens = input + cacheWrite;
  // Include cache-read tokens in the total so OpenCode sessions do not
  // under-count the way Claude did before the parallel fix; cache-read is
  // real spend the user pays for on every turn.
  const total = inputTokens + cached + output + reasoning;

  return {
    input_tokens: inputTokens,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  };
}

function sameGeminiTotals(a, b) {
  if (!a || !b) return false;
  return (
    a.input_tokens === b.input_tokens &&
    a.cached_input_tokens === b.cached_input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.reasoning_output_tokens === b.reasoning_output_tokens &&
    a.total_tokens === b.total_tokens
  );
}

function diffGeminiTotals(current, previous) {
  if (!current || typeof current !== "object") return null;
  if (!previous || typeof previous !== "object") return current;
  if (sameGeminiTotals(current, previous)) return null;

  const totalReset = (current.total_tokens || 0) < (previous.total_tokens || 0);
  if (totalReset) return current;

  const delta = {
    input_tokens: Math.max(0, (current.input_tokens || 0) - (previous.input_tokens || 0)),
    cached_input_tokens: Math.max(
      0,
      (current.cached_input_tokens || 0) - (previous.cached_input_tokens || 0),
    ),
    output_tokens: Math.max(0, (current.output_tokens || 0) - (previous.output_tokens || 0)),
    reasoning_output_tokens: Math.max(
      0,
      (current.reasoning_output_tokens || 0) - (previous.reasoning_output_tokens || 0),
    ),
    total_tokens: Math.max(0, (current.total_tokens || 0) - (previous.total_tokens || 0)),
  };

  return isAllZeroUsage(delta) ? null : delta;
}

function extractTokenCount(obj) {
  const payload = obj?.payload;
  if (!payload) return null;
  if (payload.type === "token_count") {
    return { info: payload.info, timestamp: obj?.timestamp || null };
  }
  const msg = payload.msg;
  if (msg && msg.type === "token_count") {
    return { info: msg.info, timestamp: obj?.timestamp || null };
  }
  return null;
}

function pickDelta(lastUsage, totalUsage, prevTotals) {
  const hasLast = isNonEmptyObject(lastUsage);
  const hasTotal = isNonEmptyObject(totalUsage);
  const hasPrevTotals = isNonEmptyObject(prevTotals);

  // Codex rollout logs sometimes emit duplicate token_count records where total_token_usage does not
  // change between adjacent entries. Counting last_token_usage in those cases will double-count.
  if (hasTotal && hasPrevTotals && sameUsage(totalUsage, prevTotals)) {
    return null;
  }

  if (!hasLast && hasTotal && hasPrevTotals && totalsReset(totalUsage, prevTotals)) {
    const normalized = normalizeUsage(totalUsage);
    return isAllZeroUsage(normalized) ? null : normalized;
  }

  if (hasLast) {
    return normalizeUsage(lastUsage);
  }

  if (hasTotal && hasPrevTotals) {
    const delta = {};
    for (const k of [
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
    ]) {
      const a = Number(totalUsage[k]);
      const b = Number(prevTotals[k]);
      if (Number.isFinite(a) && Number.isFinite(b)) delta[k] = Math.max(0, a - b);
    }
    const normalized = normalizeUsage(delta);
    return isAllZeroUsage(normalized) ? null : normalized;
  }

  if (hasTotal) {
    const normalized = normalizeUsage(totalUsage);
    return isAllZeroUsage(normalized) ? null : normalized;
  }

  return null;
}

function normalizeUsage(u) {
  const out = {};
  for (const k of [
    "input_tokens",
    "cached_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    const n = Number(u[k] || 0);
    out[k] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  return out;
}

function normalizeClaudeUsage(u) {
  const inputTokens =
    toNonNegativeInt(u?.input_tokens) + toNonNegativeInt(u?.cache_creation_input_tokens);
  const cachedInputTokens = toNonNegativeInt(u?.cache_read_input_tokens);
  const outputAll = toNonNegativeInt(u?.output_tokens);
  // thinking_tokens is a subset of output_tokens: split it out (as
  // normalizePiUsage does) so the channels stay disjoint and total is unchanged.
  const reasoning = Math.min(toNonNegativeInt(u?.output_tokens_details?.thinking_tokens), outputAll);
  const hasTotal = u && Object.prototype.hasOwnProperty.call(u, "total_tokens");
  // Claude's Messages API does not emit `total_tokens`. When absent, compose it
  // from all four channels (input / cache_creation / cache_read / output). The
  // old formula omitted cache_read, which is ~99% of token spend on long
  // Claude Opus sessions and was the main driver of user-visible under-counts.
  const totalTokens = hasTotal
    ? toNonNegativeInt(u?.total_tokens)
    : inputTokens + cachedInputTokens + outputAll;
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputAll - reasoning,
    reasoning_output_tokens: reasoning,
    total_tokens: totalTokens,
  };
}

function isNonEmptyObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0);
}

function isAllZeroUsage(u) {
  if (!u || typeof u !== "object") return true;
  for (const k of [
    "input_tokens",
    "cached_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    if (Number(u[k] || 0) !== 0) return false;
  }
  return true;
}

function sameUsage(a, b) {
  for (const k of [
    "input_tokens",
    "cached_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    if (toNonNegativeInt(a?.[k]) !== toNonNegativeInt(b?.[k])) return false;
  }
  return true;
}

function totalsReset(curr, prev) {
  const currTotal = curr?.total_tokens;
  const prevTotal = prev?.total_tokens;
  if (!isFiniteNumber(currTotal) || !isFiniteNumber(prevTotal)) return false;
  return currTotal < prevTotal;
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function toNonNegativeInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function coerceEpochMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const ms = Math.floor(n < 1e12 ? n * 1000 : n);
  return Number.isFinite(new Date(ms).getTime()) ? ms : 0;
}

async function safeReadDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (_e) {
    return [];
  }
}

async function walkClaudeProjects(dir, out) {
  const entries = await safeReadDir(dir);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkClaudeProjects(fullPath, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(fullPath);
  }
}

async function walkOpencodeMessages(dir, out) {
  const entries = await safeReadDir(dir);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkOpencodeMessages(fullPath, out);
      continue;
    }
    if (entry.isFile() && entry.name.startsWith("msg_") && entry.name.endsWith(".json"))
      out.push(fullPath);
  }
}

module.exports = {
  HALF_HOUR_MS,
  LogHours,
  hashLogTail,
  listRolloutFiles,
  listClaudeProjectFiles,
  listGeminiSessionFiles,
  readGeminiMessages,
  isGeminiSessionName,
  listKimiSessionFiles,
  listKimiCodeSessionFiles,
  listPiSessionFiles,
  resolvePiAgentDir,
  listAntigravityTranscriptFiles,
  extractAntigravityConversationId,
  isCountableAntigravityStep,
  normalizeAntigravityModel,
  ANTIGRAVITY_SEEN_LIMIT,
  listOpencodeMessageFiles,
  parseRolloutIncremental,
  parseClaudeIncremental,
  parseGeminiIncremental,
  parseKimiIncremental,
  parsePiIncremental,
  parseAntigravityIncremental,
  parseOpencodeIncremental,
  normalizeHourlyState,
  getHourlyBucket,
  addTotals,
  bucketKey,
  enqueueTouchedBuckets,
  enqueueRetractedBuckets,
  enqueueRebuiltSource,
  normalizeProjectState,
  parseBucketKey,
  toUtcHalfHourStart,
  // Exported for the token-conservation property test (see
  // test/parser-total-conservation.test.js and AGENTS.md "新 AI CLI Source
  // 接入 Checklist"). If you add a new normalize<Source>Usage function,
  // export it here so the conservation test covers it automatically.
  normalizeUsage,
  normalizeClaudeUsage,
  normalizeGeminiTokens,
  normalizeKimiUsage,
  normalizePiUsage,
  normalizeAntigravityUsage,
  normalizeOpencodeTokens,
};
