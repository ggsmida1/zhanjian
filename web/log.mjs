import { diagnostic as diag } from "./diagnostic.mjs";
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
  for (let l of a) {
    l = tail(l);
    l = l.replace(/\x1b\[[\d;]*m/g, "");
    if (!t.serial && !t.first && diag(l)?.error) t.first = l;
    t.lines.push(
      t.serial ? "[" + new Date().toLocaleTimeString() + "] " + l : l,
    );
    t.characters += t.lines.at(-1).length + 1;
  }
  if (t.lines.length > 150000 || t.characters > 8388608) {
    let count = 0;
    while (t.lines.length - count > 120000 || t.characters > 6291456)
      t.characters -= t.lines[count++].length + 1;
    t.lines.splice(0, count);
    t.trimmed = true;
  }
  if (flush) t.finalNewline = text.endsWith("\n") || (!text && !a.length);
}

export function exportLog(t) {
  const newline = t.lines.length && t.finalNewline !== false ? "\n" : "";
  return t.lines.join("\n") + newline + t.carry;
}
