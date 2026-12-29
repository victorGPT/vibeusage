const fs = require("node:fs/promises");
const fssync = require("node:fs");

const NEWLINE = 0x0a;
const READ_CHUNK_BYTES = 1024 * 1024;
const BACKTRACK_CHUNK_BYTES = 64 * 1024;

/**
 * The only incremental reader for append-only JSONL files.
 *
 * `endOffset` is always the byte right after the last line handed out, so a
 * caller may persist it at any point:
 * - reading is bounded by the size seen when it started; bytes appended
 *   meanwhile belong to the next read;
 * - an unterminated last line is handed out only if it already is a complete
 *   JSON object. No proper prefix of an object parses, so it cannot still be
 *   growing; anything else stays unread until the writer finishes it.
 *
 * Cursors written by <= 0.8.1 may point into the middle of a line, because
 * those versions skipped half-written lines. If that line is still unfinished
 * it was never counted, so it is read from its start. If it has been finished
 * since, only the caller can tell whether it was counted: `wasSkipped(line)`.
 * A caller that cannot tell sets `legacyCursor` for such cursors, so that they
 * move back to the line start even if nothing was appended since.
 */
class JsonlTail {
  constructor(filePath, startOffset = 0, { wasSkipped = () => false, legacyCursor = false } = {}) {
    this.filePath = filePath;
    this.endOffset = Math.max(0, Number(startOffset) || 0);
    this.size = 0;
    this.wasSkipped = wasSkipped;
    this.legacyCursor = legacyCursor;
  }

  async *lines() {
    const st = await fs.stat(this.filePath).catch((err) => {
      if (err?.code === "ENOENT") return null;
      throw err;
    });
    if (!st || !st.isFile()) return;
    this.size = st.size;
    this.endOffset = Math.min(this.endOffset, st.size);
    // Unchanged files are the common case and must not cost an open().
    if (this.endOffset === st.size && !this.legacyCursor) return;
    if (this.endOffset > 0) this.endOffset = await this.resolveResumeOffset(this.endOffset);
    if (this.endOffset < st.size) yield* this.read();
  }

  async *read() {
    const stream = fssync.createReadStream(this.filePath, {
      start: this.endOffset,
      end: this.size - 1,
      highWaterMark: READ_CHUNK_BYTES,
    });
    let pieces = [];
    for await (const chunk of stream) {
      let from = 0;
      for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, from)) {
        let raw = chunk.subarray(from, nl);
        if (pieces.length > 0) {
          raw = Buffer.concat([...pieces, raw]);
          pieces = [];
        }
        from = nl + 1;
        this.endOffset += raw.length + 1;
        yield raw.toString("utf8");
      }
      if (from < chunk.length) pieces.push(chunk.subarray(from));
    }

    if (pieces.length === 0) return;
    const raw = Buffer.concat(pieces);
    const text = raw.toString("utf8");
    if (!isCompleteObject(text)) return;
    this.endOffset += raw.length;
    yield text;
  }

  async resolveResumeOffset(offset) {
    const prefix = await readLinePrefix(this.filePath, offset);
    if (prefix.length === 0 || isCompleteObject(prefix.toString("utf8"))) return offset;

    const lineStart = offset - prefix.length;
    const probe = new JsonlTail(this.filePath, lineStart);
    probe.size = this.size;
    for await (const line of probe.read()) {
      return this.wasSkipped(line) ? lineStart : offset;
    }
    return lineStart;
  }
}

// Bytes between the start of the line containing `offset` and `offset` itself.
async function readLinePrefix(filePath, offset) {
  const fh = await fs.open(filePath, "r");
  try {
    let prefix = Buffer.alloc(0);
    let end = offset;
    // One byte first: nearly every cursor sits right after a newline.
    let length = 1;
    while (end > 0) {
      const start = Math.max(0, end - length);
      const buf = Buffer.alloc(end - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      if (bytesRead < buf.length) return Buffer.alloc(0);
      const nl = buf.lastIndexOf(NEWLINE);
      prefix = Buffer.concat([buf.subarray(nl + 1), prefix]);
      if (nl !== -1) break;
      end = start;
      length = BACKTRACK_CHUNK_BYTES;
    }
    return prefix;
  } finally {
    await fh.close();
  }
}

// Appends lines, first terminating a stub left behind by a crashed writer so it
// can never merge with (and destroy) the next line.
async function appendJsonlLines(filePath, lines) {
  if (lines.length === 0) return;
  const fh = await fs.open(filePath, "a+");
  try {
    const { size } = await fh.stat();
    let separator = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      await fh.read(last, 0, 1, size - 1);
      if (last[0] !== NEWLINE) separator = "\n";
    }
    await fh.appendFile(`${separator}${lines.join("\n")}\n`, "utf8");
  } finally {
    await fh.close();
  }
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch (_err) {
    return null;
  }
}

function isCompleteObject(text) {
  return text.trimEnd().endsWith("}") && parseObject(text) !== null;
}

module.exports = { JsonlTail, appendJsonlLines, parseObject };
