// Serial output formatting helpers: host receive timestamps and custom keyword highlighting.

const ANSI_COLORS = {
  red: "\x1b[1;31m",
  amber: "\x1b[1;33m",
  green: "\x1b[1;32m",
  cyan: "\x1b[1;36m",
};
const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[90m";
const ANSI_SEQ = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const BSP_HIGHLIGHT_PRESETS = [
  { keyword: "panic", color: "red" },
  { keyword: "avc: denied", color: "red" },
  { keyword: "Call trace", color: "red" },
  { keyword: "ERROR", color: "red" },
  { keyword: "timeout", color: "amber" },
  { keyword: "WARN", color: "amber" },
];

export function formatStamp(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return (
    "[" +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds()) +
    "." +
    pad(date.getMilliseconds(), 3) +
    "] "
  );
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeRules(rules) {
  if (!Array.isArray(rules)) return [];
  const seen = new Set();
  const out = [];
  for (const r of rules) {
    const keyword = String(r?.keyword || "").trim();
    const color = ANSI_COLORS[r?.color] ? r.color : "amber";
    if (!keyword || keyword.length > 80) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ keyword, color });
  }
  return out;
}

export function buildMatcher(rules) {
  const clean = normalizeRules(rules);
  if (!clean.length) return null;
  // Longest keywords match first so "avc: denied" wins over "avc".
  const sorted = [...clean].sort((a, b) => b.keyword.length - a.keyword.length);
  const colors = new Map(sorted.map((r) => [r.keyword.toLowerCase(), r.color]));
  const regex = new RegExp(sorted.map((r) => escapeRegExp(r.keyword)).join("|"), "gi");
  return { regex, colors, rules: sorted };
}

export function highlightAnsi(text, matcher) {
  if (!matcher || !text) return text;
  // Split around existing ANSI escape sequences so we never corrupt control codes.
  let out = "";
  let last = 0;
  ANSI_SEQ.lastIndex = 0;
  let m;
  const paint = (seg) =>
    seg.replace(matcher.regex, (hit) => {
      const c = matcher.colors.get(hit.toLowerCase()) || "amber";
      return ANSI_COLORS[c] + hit + ANSI_RESET;
    });
  while ((m = ANSI_SEQ.exec(text)) !== null) {
    if (m.index > last) out += paint(text.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  if (last < text.length) out += paint(text.slice(last));
  return out;
}

export function highlightHtml(text, matcher, esc) {
  if (!matcher || !text) return esc(text);
  matcher.regex.lastIndex = 0;
  let out = "";
  let last = 0;
  let m;
  while ((m = matcher.regex.exec(text)) !== null) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    const c = matcher.colors.get(m[0].toLowerCase()) || "amber";
    out += '<mark class="hl-' + c + '">' + esc(m[0]) + "</mark>";
    last = m.index + m[0].length;
  }
  if (last < text.length) out += esc(text.slice(last));
  return out;
}

// Stateful chunk transformer: prepends host timestamp at line boundaries (optional)
// and applies keyword ANSI highlighting (optional). Returns { term, plain }.
export function createSerialFormatter({ timestamps = false, rules = [], now = () => new Date() } = {}) {
  let atLineStart = true;
  let tsOn = !!timestamps;
  let matcher = buildMatcher(rules);

  function transform(chunk) {
    if (!chunk) return { term: "", plain: "" };
    if (!tsOn && !matcher) {
      atLineStart = chunk.endsWith("\n");
      return { term: chunk, plain: chunk };
    }
    let plain = chunk;
    let termText = chunk;
    if (tsOn) {
      const stamp = formatStamp(now());
      const dimStamp = ANSI_DIM + stamp + ANSI_RESET;
      let pOut = "";
      let tOut = "";
      let i = 0;
      while (i < chunk.length) {
        const nl = chunk.indexOf("\n", i);
        const end = nl === -1 ? chunk.length : nl + 1;
        const part = chunk.slice(i, end);
        const content = part.replace(/[\r\n]+$/, "");
        if (atLineStart && content.length > 0) {
          pOut += stamp + part;
          tOut += dimStamp + (matcher ? highlightAnsi(part, matcher) : part);
        } else {
          pOut += part;
          tOut += matcher ? highlightAnsi(part, matcher) : part;
        }
        atLineStart = nl !== -1;
        i = end;
      }
      plain = pOut;
      termText = tOut;
    } else if (matcher) {
      atLineStart = chunk.endsWith("\n");
      termText = highlightAnsi(chunk, matcher);
    }
    return { term: termText, plain };
  }

  return {
    transform,
    setTimestamps(on) {
      tsOn = !!on;
      atLineStart = true;
    },
    setRules(next) {
      matcher = buildMatcher(next);
    },
    get matcher() {
      return matcher;
    },
    get timestamps() {
      return tsOn;
    },
  };
}
