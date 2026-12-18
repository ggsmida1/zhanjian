// Ctrl+P accepts a location only after a file extension. A quoted query
// keeps literal colons available for filenames on the source host.
export function fileQuery(input, root, scope = "") {
  if (/^".+"$/.test(input)) return { term: input.slice(1, -1) };
  const match = /^((?:[a-zA-Z]:)?[^:\r\n]+\.[\w+]+):([1-9]\d{0,8})(?::([1-9]\d{0,8}))?:?$/.exec(input);
  if (!match) return { term: input };
  let term = match[1].replaceAll("\\", "/");
  const windows = /^(?:[a-z]:|[\\/]{2})/i.test(root);
  const same = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (/^(?:[a-z]:|\/)/i.test(term)) {
    const prefix = root.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
    if (!same(term.slice(0, prefix.length), prefix) || term.split("/").includes(".."))
      throw Error("路径不属于当前工程，请核对工程或输入相对路径");
    term = term.slice(prefix.length);
    if (scope && !same(term.slice(0, scope.length + 1), scope + "/"))
      throw Error("路径不在当前目录范围内，可选择整个工程后重试");
  }
  return { term, line: Number(match[2]), column: Number(match[3] || 1) };
}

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
