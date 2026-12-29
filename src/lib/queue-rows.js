const { parseObject } = require("./jsonl");

const TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

// The ingest endpoint rejects a whole batch if one token field is not a
// non-negative integer, and the database column is a bigint. Everything that
// enters or leaves the queue goes through here.
function toTokenCount(value) {
  const n = Number(value);
  if (!(n > 0)) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

function tokenFields(totals) {
  const out = {};
  for (const field of TOKEN_FIELDS) out[field] = toTokenCount(totals?.[field]);
  return out;
}

function hourlyQueueLine(source, model, hourStart, totals) {
  return JSON.stringify({ source, model, hour_start: hourStart, ...tokenFields(totals) });
}

// Same half-hour rule as the ingest endpoint, limited to years Postgres and
// the endpoint both read back unchanged.
function isUploadableHourStart(value) {
  if (typeof value !== "string") return false;
  const dt = new Date(value);
  if (!Number.isFinite(dt.getTime())) return false;
  const year = dt.getUTCFullYear();
  return year >= 1970 && year <= 9999 && dt.getTime() % (30 * 60 * 1000) === 0;
}

// Rows on one queue line. Normally exactly one; a line that does not parse may
// be a crash-truncated stub glued to complete rows, which are recovered. Rows
// are flat objects and quotes inside JSON strings are escaped, so `{"` marks
// the start of a row.
function parseQueueLine(line) {
  const row = parseObject(line);
  if (row) return [row];
  return line
    .split(/(?=\{")/)
    .map(parseObject)
    .filter(Boolean);
}

module.exports = {
  toTokenCount,
  tokenFields,
  hourlyQueueLine,
  isUploadableHourStart,
  parseQueueLine,
};
