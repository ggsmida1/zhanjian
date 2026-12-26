// Ctrl+P accepts a location only after a file extension. A quoted query
// keeps literal colons available for filenames on the source host.
export function fileQuery(input, root, scope = "") {
  if (/^".+"$/.test(input)) return { term: input.slice(1, -1) };
  const match = /^((?:[a-zA-Z]:)?[^:\r\n]+\.[\w+]+):([1-9]\d{0,8})(?::([1-9]\d{0,8}))?:?$/.exec(input);
  if (!match) return { term: input };
  const term = projectPath(match[1], root, scope);
  return { term, line: Number(match[2]), column: Number(match[3] || 1) };
}

function projectPath(value, root, scope) {
  let term = value.replaceAll("\\", "/");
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
  return term;
}

export function directQuery(input, root, scope = "") {
  const q = fileQuery(input, root, scope);
  const relative = q.line ? q.term : projectPath(q.term, root, scope);
  let path = relative.replace(/^(?:\.\/)+/, "");
  if (scope && !path.startsWith(scope + "/")) {
    if (/^(?:[a-z]:|[\\/])/i.test(input.replace(/^"/, "")))
      throw Error("请核对目录大小写，或按回车搜索");
    path = scope + "/" + path;
  }
  const parts = path.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[:\x00-\x1f]/.test(p)))
    throw Error("请填写完整文件路径，或按回车搜索");
  const ignore = [".git", ".repo", "out", "target", "node_modules", "__pycache__"];
  const windows = /^(?:[a-z]:|[\\/]{2})/i.test(root);
  if (parts.slice(0,-1).some(p => ignore.includes(windows ? p.toLowerCase() : p)))
    throw Error("该目录已被搜索忽略，请从文件树打开");
  return { path, line: q.line, column: q.column };
}

export function diagnostic(line) {
  // GCC, Clang, MSVC, Rustc, GNU Make/Kconfig, Soong (Android.bp) and Device Tree Compiler (DTC).
  // Strip common Ninja progress prefixes and Rustc location arrows.
  let body = line.trimStart().replace(/^\[\s*\d+\/\d+\]\s*/, "");
  let rustArrow = false;
  if (body.startsWith("-->")) {
    const rest = body.slice(3).trimStart();
    if (rest) {
      rustArrow = true;
      body = rest;
    }
  }
  let prefixLevel = null;
  const lead = /^(?:(fatal\s+error|error)|(warning))\s*:\s*/i.exec(body);
  if (lead) {
    prefixLevel = !!lead[1];
    body = body.slice(lead[0].length);
  }
  const match =
    /^((?:[A-Za-z]:)?(?:[^:\r\n]+\.[\w+]+|(?:[^:\r\n]*[\\/])?(?:Makefile|GNUmakefile|Kconfig)))(?::(\d+)(?:[:.](\d+)(?:-\d+)?)?|\((\d+)(?:,(\d+))?\))(?:\s*:|(?=\s|$))/.exec(
      body,
    );
  if (!match) return null;
  const matchedFull = match[0];
  if (prefixLevel === null && !rustArrow && !matchedFull.endsWith(":")) return null;
  const [, path, row, col, winRow, winCol] = match;
  const message = body.slice(matchedFull.length).trimStart();
  return {
    path,
    line: Number(row || winRow),
    column: Number(col || winCol || 1),
    error:
      prefixLevel !== null
        ? prefixLevel
        : /^(?:fatal\s+)?error\b|^(?:致命)?错误|^\*\*\*/i.test(message),
  };
}
