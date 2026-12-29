// Just enough TOML to edit one top-level key in place: locates statements by byte range so that
// everything else in the user's file (comments, tables, line endings) is never rewritten.

// Returns { entries, tableStart }, or null when a string or bracket is left open.
// Each entry is { key, start, end, valueStart, valueEnd }; start..end covers the whole statement line(s).
function scanTopLevel(text) {
  const entries = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const start = i;
    while (/[ \t\r]/.test(text[i] || "")) i += 1;
    if (text[i] === "[") return { entries, tableStart: start };
    if (i >= text.length || text[i] === "\n" || text[i] === "#") {
      i = nextLine(text, i);
      continue;
    }

    const key = /(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^"'=\n#])*/y;
    key.lastIndex = i;
    const rawKey = key.exec(text)[0];
    i += rawKey.length;
    if (text[i] !== "=") {
      i = nextLine(text, i);
      continue;
    }
    i += 1;
    while (/[ \t]/.test(text[i] || "")) i += 1;
    const valueStart = i;
    const stop = skipValue(text, i);
    if (stop === -1) return null;
    const valueEnd = valueStart + text.slice(valueStart, stop).trimEnd().length;
    i = nextLine(text, stop);
    entries.push({ key: rawKey.trim().replace(/^(["'])(.*)\1$/, "$2"), start, end: i, valueStart, valueEnd });
  }
  return { entries, tableStart: null };
}

function nextLine(text, from) {
  const newline = text.indexOf("\n", from);
  return newline === -1 ? text.length : newline + 1;
}

// Index just past the value: a newline or comment outside every bracket, or the end of the text.
function skipValue(text, from) {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      if (i === -1) return -1;
      continue;
    }
    if (depth === 0 && (ch === "\n" || ch === "#")) return i;
    if (ch === "#") {
      i = nextLine(text, i);
      continue;
    }
    if (ch === "[" || ch === "{") depth += 1;
    if (ch === "]" || ch === "}") depth -= 1;
    i += 1;
  }
  return depth > 0 ? -1 : i;
}

function skipString(text, from) {
  const quote = text[from];
  const triple = text.startsWith(quote.repeat(3), from);
  let i = from + (triple ? 3 : 1);
  while (i < text.length) {
    if (text[i] === "\\" && quote === '"') {
      i += 2;
    } else if (triple && text.startsWith(quote.repeat(3), i)) {
      i += 3;
      // The body may itself end in one or two quotes.
      for (let extra = 0; extra < 2 && text[i] === quote; extra += 1) i += 1;
      return i;
    } else if (!triple && text[i] === quote) {
      return i + 1;
    } else if (!triple && text[i] === "\n") {
      return -1;
    } else {
      i += 1;
    }
  }
  return -1;
}

const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };

function decodeString(raw) {
  const size = /^("""|''')/.test(raw) ? 3 : 1;
  let body = raw.slice(size, -size);
  if (size === 3) body = body.replace(/^\r?\n/, "");
  if (raw[0] === "'") return body;
  return body.replace(
    /\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([ \t]*\r?\n\s*)|(.))/g,
    (whole, x, u, U, fold, ch) => {
      const hex = x || u || U;
      if (hex) {
        const code = Number.parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return fold === undefined ? (ESCAPES[ch] ?? whole) : "";
    },
  );
}

// The decoded items of an array of strings; null for any other value.
function parseStringArray(raw) {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return null;
  const out = [];
  let i = 1;
  while (i < raw.length - 1) {
    if (/[\s,]/.test(raw[i])) {
      i += 1;
    } else if (raw[i] === "#") {
      i = nextLine(raw, i);
    } else if (raw[i] === '"' || raw[i] === "'") {
      const end = skipString(raw, i);
      if (end === -1) return null;
      out.push(decodeString(raw.slice(i, end)));
      i = end;
    } else {
      return null;
    }
  }
  return out;
}

function formatStringArray(items) {
  return `[${items.map((item) => JSON.stringify(String(item))).join(", ")}]`;
}

module.exports = { scanTopLevel, parseStringArray, formatStringArray };
