import { diagnostic as diag } from "./diagnostic.mjs";
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const pad2 = (n) => (n < 10 ? "0" + n : String(n));
function clockPrefix() {
  const d = new Date();
  return "[" + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()) + "] ";
}
export function bufferLog(t, text, flush = false) {
  let a = (t.carry + text).split(/\r?\n/);
  t.carry = a.pop() || "";
  if (flush && t.carry) {
    a.push(t.carry);
    t.carry = "";
  }
  const tail = (value) => {
    if (value.length <= 65536) return value;
    t.trimmed = true;
    const start = value.length - 65536;
    return value.slice(start + (/[\uDC00-\uDFFF]/.test(value[start]) ? 1 : 0));
  };
  t.carry = tail(t.carry);
  t.characters ??= 0;
  const prefix = t.serial && a.length ? clockPrefix() : "";
  for (let l of a) {
    l = tail(l);
    l = l.replace(ANSI_RE, "").replace(/\r/g, "");
    if (!t.serial) {
      const hit = diag(l);
      if (hit) {
        if (!t.first && hit.error) t.first = l;
        t.issues ??= [];
        t.issueKeys ??= new Set();
        const key = `${hit.path}:${hit.line}:${hit.column}:${hit.error ? "e" : "w"}`;
        if (!t.issueKeys.has(key)) {
          if (t.issues.length < 300) {
            t.issueKeys.add(key);
            t.issues.push({ line: l, error: !!hit.error, path: hit.path, row: hit.line, col: hit.column, key });
          } else if (hit.error) {
            // Never let 300 warnings starve out later fatal build errors.
            const warnIdx = t.issues.findLastIndex((x) => !x.error);
            if (warnIdx >= 0) {
              const [evicted] = t.issues.splice(warnIdx, 1);
              if (evicted?.key) t.issueKeys.delete(evicted.key);
              t.issueKeys.add(key);
              t.issues.push({ line: l, error: true, path: hit.path, row: hit.line, col: hit.column, key });
            }
          }
        }
      }
    }
    if (t.spec && (l.startsWith("日志 ") || l.startsWith("固件 "))) {
      const path = l.slice(3);
      if (path.startsWith(t.spec.folder + "/")) {
        const relative = path.slice(t.spec.folder.length + 1);
        if (/^logs\/[\w.-]+\/build\.log$/.test(relative))
          (t.outputs ??= {}).logs = relative.slice(0, -10);
        if (/^artifacts\/[\w.-]+\/[\w.-]+$/.test(relative))
          (t.outputs ??= {}).artifacts = relative;
      }
    }
    t.lines.push(t.serial ? prefix + l : l);
    t.characters += t.lines.at(-1).length + 1;
  }
  if (t.lines.length > 150000 || t.characters > 8388608) {
    let count = 0;
    while (t.lines.length - count > 120000 || t.characters > 6291456)
      t.characters -= t.lines[count++].length + 1;
    t.lines.splice(0, count);
    t.trimSeq = (t.trimSeq || 0) + 1;
    t.trimmed = true;
  }
  if (flush) t.finalNewline = text.endsWith("\n") || (!text && !a.length);
}

export function exportLog(t) {
  const newline = t.lines.length && t.finalNewline !== false ? "\n" : "";
  return t.lines.join("\n") + newline + t.carry;
}
