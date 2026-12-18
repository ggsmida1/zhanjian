export function diagnostic(line) {
  // GCC, Clang and MSVC. Strip common Ninja progress prefixes.
  const body = line.trimStart().replace(/^\[\s*\d+\/\d+\]\s*/, "");
  const match = /^((?:[A-Za-z]:)?[^:\r\n]+\.[\w+]+)(?::(\d+)(?::(\d+))?|\((\d+)(?:,(\d+))?\))\s*:/.exec(body);
  if (!match) return null;
  const [, path, row, col, winRow, winCol] = match;
  const message = body.slice(match[0].length).trimStart();
  return {
    path, line: Number(row || winRow), column: Number(col || winCol || 1),
    error: /^(?:fatal\s+)?error\b|^(?:致命)?错误/i.test(message)
  };
}
