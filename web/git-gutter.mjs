// A zero-length new range names the line *before* the deletion.
export const hunkHeader = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/m;
export const newSideStart = header => Number(header[2]) + (header[3] === "0" ? 1 : 0);

function strictSourceRanges(diff, model) {
  const count = model.getLineCount(), ranges = [];
  let line = 0, before = 0, after = 0, run;
  for (const text of diff.split(/\r?\n/)) {
    const header = hunkHeader.exec(text);
    if (header) {
      if (before || after || newSideStart(header) < line) return [];
      line = newSideStart(header);
      if (!line || line > count + 1) return [];
      before = Number(header[1] ?? 1);
      after = Number(header[3] ?? 1);
      run = null;
      continue;
    }
    if (!line || text.startsWith("\\") || !text) continue;
    const sign = text[0];
    if (sign !== " " && sign !== "+" && sign !== "-") return [];
    if (sign !== "+") before--;
    if (sign !== "-") {
      after--;
      if (line > count || model.getLineContent(line) !== text.slice(1)) return [];
    }
    if (before < 0 || after < 0) return [];
    if (sign === " ") run = null;
    else {
      if (!run) {
        run = {line, added:0, deleted:0};
        ranges.push(run);
      }
      if (sign === "-") run.deleted++;
      else run.added++;
    }
    if (sign !== "-") line++;
  }
  return before || after ? [] : ranges;
}

function findSequence(model, lines, preferred) {
  const n = lines.length;
  const count = model.getLineCount();
  if (!n || n > count) return 0;
  const matchesAt = start => {
    for (let i = 0; i < n; i++) {
      if (model.getLineContent(start + i) !== lines[i]) return false;
    }
    return true;
  };
  if (preferred >= 1 && preferred + n - 1 <= count && matchesAt(preferred)) return preferred;
  let best = 0, bestDist = Infinity;
  for (let s = 1; s + n - 1 <= count; s++) {
    if (!matchesAt(s)) continue;
    const dist = Math.abs(s - preferred);
    if (dist < bestDist) {
      bestDist = dist;
      best = s;
    }
  }
  return best;
}

// Match hunks individually when viewing a commit or staged diff against a
// working tree that may have shifted lines in later edits.
function relaxedSourceRanges(diff, model) {
  const hunks = [];
  let cur = null;
  for (const text of diff.split(/\r?\n/)) {
    const header = hunkHeader.exec(text);
    if (header) {
      cur = {
        start: newSideStart(header),
        before: Number(header[1] ?? 1),
        after: Number(header[3] ?? 1),
        newLines: [],
        runs: [],
        activeRun: null,
      };
      hunks.push(cur);
      continue;
    }
    if (!cur || text.startsWith("\\") || !text) continue;
    const sign = text[0];
    if (sign !== " " && sign !== "+" && sign !== "-") continue;
    if (sign !== "+") cur.before--;
    if (sign !== "-") cur.after--;
    if (cur.before < 0 || cur.after < 0) { cur = null; continue; }
    if (sign === " ") {
      cur.newLines.push(text.slice(1));
      cur.activeRun = null;
    } else {
      if (!cur.activeRun) {
        cur.activeRun = { offset: cur.newLines.length, added: 0, deleted: 0, addedLines: [] };
        cur.runs.push(cur.activeRun);
      }
      if (sign === "-") cur.activeRun.deleted++;
      else {
        cur.activeRun.added++;
        cur.activeRun.addedLines.push(text.slice(1));
        cur.newLines.push(text.slice(1));
      }
    }
  }
  const ranges = [];
  for (const h of hunks) {
    if (!h.runs.length) continue;
    if (h.newLines.length) {
      const base = findSequence(model, h.newLines, h.start);
      if (base) {
        for (const r of h.runs) {
          ranges.push({ line: base + r.offset, added: r.added, deleted: r.deleted });
        }
        continue;
      }
    }
    // Context lines changed later: fall back to matching each non-trivial added block.
    for (const r of h.runs) {
      if (!r.addedLines.length) continue;
      if (r.addedLines.every(l => !l.trim())) continue;
      const base = findSequence(model, r.addedLines, h.start + r.offset);
      if (base) ranges.push({ line: base, added: r.added, deleted: r.deleted });
    }
  }
  ranges.sort((a, b) => a.line - b.line);
  return ranges;
}

// Only the new side exists in the editor. Check every context and added line
// before publishing any ranges, including those outside the selected hunk.
export function sourceRanges(diff, model, options = null) {
  if (!diff || typeof diff !== "string" || diff.startsWith("【差异内容超过") || /\ndiff --git /.test(diff)) return [];
  const strict = strictSourceRanges(diff, model);
  if (strict.length || !options?.relaxed) return strict;
  return relaxedSourceRanges(diff, model);
}
