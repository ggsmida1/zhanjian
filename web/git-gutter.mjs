// A zero-length new range names the line *before* the deletion.
export const hunkHeader = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/m;
export const newSideStart = header => Number(header[2]) + (header[3] === "0" ? 1 : 0);

// Only the new side exists in the editor. Check every context and added line
// before publishing any ranges, including those outside the selected hunk.
export function sourceRanges(diff, model) {
  if (!diff || typeof diff !== "string" || diff.startsWith("【差异内容超过") || /\ndiff --git /.test(diff)) return [];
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
