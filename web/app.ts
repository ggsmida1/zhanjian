import { bufferLog } from "./log.mjs";
import { fileIcon } from "./file-icons.mjs";
import { createLogView } from "./log-view.mjs";
import { createBuildPanel, taskLabel } from "./build-panel.mjs";
import { createTransfers } from "./transfer.mjs";
import { createDock, names as paneNames } from "./docking.mjs";
import { registerWindow } from "monaco-editor/esm/vs/base/browser/dom.js";
import { createGitPanel, matchAncestor, commitSources } from "./git.mjs";
import { cacheStats, clearAllCaches } from "./git-cache.mjs";
import { hunkHeader, newSideStart, sourceRanges } from "./git-gutter.mjs";
import { extractOutline } from "./outline.mjs";
import { BSP_HIGHLIGHT_PRESETS, buildMatcher, createSerialFormatter, normalizeRules } from "./serial-format.mjs";
import { diagnostic as diag, fileQuery, directQuery } from "./diagnostic.mjs";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
// The standalone editor API registers find icons without importing their font.
import "monaco-editor/esm/vs/base/browser/ui/codicons/codiconStyles.js";
import "monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution.js";
import { language as cppLanguage } from "monaco-editor/esm/vs/basic-languages/cpp/cpp.js";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution.js";
import { conf as shellConf, language as shellLanguage } from "monaco-editor/esm/vs/basic-languages/shell/shell.js";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js";
import "monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js";
import "monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js";
import "monaco-editor/esm/vs/basic-languages/ini/ini.contribution.js";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution.js";
import "monaco-editor/esm/vs/basic-languages/java/java.contribution.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import { CommonFindController } from "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./ui.css";
import "./docking.css";
declare const ICONS: Record<string, string>;
window.MonacoEnvironment = { getWorker: () => new Worker("worker.js") };
const { invoke, Channel } = window.__TAURI__.core;
const childDocs = new Set<Document>();
function $(id) {
  const local = document.getElementById(id);
  if (local) return local;
  for (const doc of childDocs) {
    const el = doc.getElementById(id);
    if (el) return el;
  }
  return null;
}
const
  html = (id, s) => ($(id).innerHTML = s),
  hide = (id, bool) => ($(id).hidden = bool),
  esc = (x) =>
    String(x ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;"),
  btn = (a, t = "", i = "", css = "", title = t, value = "", trailingIcon = "") =>
    '<button type="button" data-action="' +
    a +
    '" data-value="' +
    esc(value) +
    '" class="' +
    css +
    '" title="' +
    esc(title) +
    '" aria-label="' +
    esc(title) +
    '">' +
    (ICONS[i] || "") +
    (t ? '<span class="ellipsis">' + esc(t) + "</span>" : "") +
    (ICONS[trailingIcon] || "") +
    "</button>",
  fill = "<div class=grow></div>",
  base = (p) =>
    p
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || p,
  join = (a, b) => (a && a !== "." ? a + "/" + b : b),
  item = (a, t, d, i, v, css = "") =>
    '<button class="' + (css ? "row " + css : "row") + '" type=button data-action="' +
    a +
    '" data-value="' +
    esc(v) +
    '">' +
    (i === "FileCode2" || i === "Folder" ? fileIcon(t, i === "Folder") : ICONS[i] || "") +
    "<span class=double><strong>" +
    esc(t) +
    "</strong><small>" +
    esc(d) +
    "</small></span></button>",
  cap = (s) => "<div class=caption>" + esc(s) + "</div>",
  uid = () => crypto.randomUUID(),
  read = (k, def) => JSON.parse(localStorage.getItem(k) || "null") ?? def,
  put = (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  perfBuckets = { ls: [], read: [], search: [], git: [] },
  perfOps = {
    ls: "ls",
    read: "read",
    search: "search",
    repos: "git",
    status: "git",
    diff: "git",
    history: "git",
    show: "git",
    branches: "git",
    blame: "git",
    switch: "git",
    stageFiles: "git",
    unstageFiles: "git",
    commitStaged: "git",
  },
  recordPerf = (op, ms) => {
    const key = perfOps[op];
    if (!key) return;
    const list = perfBuckets[key];
    list.push(Math.max(0, Math.round(ms)));
    if (list.length > 20) list.shift();
  },
  summarizePerf = (key) => {
    const list = perfBuckets[key];
    if (!list.length) return "暂无样本";
    const last = list[list.length - 1];
    const sorted = [...list].sort((a, b) => a - b);
    const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
    const max = sorted[sorted.length - 1];
    return "最近 " + last + " ms · 中位 " + p50 + " ms · 峰值 " + max + " ms（" + list.length + " 次）";
  },
  api = (w, op, path = "", more = {}) => {
    const t0 = performance.now();
    const p = invoke("api", { q: { host: w.host, root: w.root, op, path, ...(op === "read" ? {view: "editor"} : {}), ...more } });
    if (perfOps[op]) {
      const done = () => recordPerf(op, performance.now() - t0);
      p.then(done, done);
    }
    return p;
  },
  io = (id, op, opts = {}) => invoke("io", { q: { id, op, ...opts } }),
  bytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
let toastTimer, resultToast, formHandler;
const dialog = $("dialog");
function notify(e, background = false) {
  let t = String(e?.message || e).slice(0, 500);
  if (!background && dialog.open && $("message")) {
    $("message").textContent = t;
    return;
  }
  $("toast").textContent = t;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").textContent = ""), 5500);
}
window.addEventListener("unhandledrejection", (e) => notify(e.reason));
function form(title, body, ok = "", fn = null) {
  if (!pendingRead?.resuming) nextTabRequest();
  cancelActiveSearch();
  closeProjectMenu();
  picker = null;
  formHandler = fn;
  dialog.dataset.mode = title === "打开文件夹" ? "folder" : "";
  html(
    "dialog",
    "<div class=line><h2>" +
      esc(title) +
      "</h2>" +
      fill +
      btn("cancel", "", "X", "", "关闭") +
      "</div><form>" +
      body +
      '<div id=message class="wrap bad"></div>' +
      (ok
        ? "<div class=line>" +
          fill +
          btn("cancel", "取消") +
          "<button class=primary type=submit>" +
          esc(ok) +
          "</button></div>"
        : "") +
      "</form>",
  );
  if (childDocs.size) {
    window.focus();
    invoke("focus_main").catch(() => {});
    for (const doc of childDocs) doc.body.inert = true;
  }
  if (!dialog.open) dialog.showModal();
  dialog.querySelector("input,textarea,select")?.focus();
}
dialog.addEventListener("close", () => {
  if (!dialog.open) for (const doc of childDocs) doc.body.inert = false;
});
dialog.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fn = formHandler, origin = e.target;
  if (!fn) return;
  const el = origin.querySelector("[type=submit]");
  if (el.disabled) return;
  // Changing a query allows another submission while its predecessor drains.
  const submission = Symbol();
  el.submission = submission;
  el.disabled = true;
  try {
    let r = await fn(Object.fromEntries(new FormData(e.target)));
    if (origin.isConnected && dialog.open && fn === formHandler && r !== false) dialog.close();
  } catch (e) {
    if (origin.isConnected && dialog.open) notify(e);
  } finally {
    if (el.submission === submission) el.disabled = false;
  }
});
const field = (name, label, ph = "", val = "") =>
  "<label>" +
  esc(label) +
  '<input name="' +
  name +
  '" placeholder="' +
  esc(ph) +
  '" value="' +
  esc(val) +
  '" required spellcheck=false></label>';
let recent = read("recent", []),
  lastProject = read("lastProject", null),
  workspaces = new Map(),
  w = null,
  side = "tree",
  back = [],
  forward = [],
  ocean = read("theme", "") === "ocean",
  dark = ocean || ["contrast", "graphite"].includes(read("theme", read("dark", true) ? "contrast" : "fog")),
  left = read("left", false),
  tabSeq = 0,
  historySeq = 0;
let tasks = read("tasks", []).map((t) => ({
    ...t,
    stored: true,
    state: t.code == null ? "待核实" : t.state,
    lines: [],
    offset: 0,
    carry: "",
    decoder: new TextDecoder(),
  })),
  active = tasks[0],
  serial = null,
  shell = null,
  sessions = [];
let dock;
const identity = (x) => JSON.stringify([x.host, x.root]),
  address = (x) => (x.host || "本机") + "  /  " + x.root,
  project = (x) => x.name || base(x.root);
monaco.languages.register({ id: "git-patch" });
monaco.languages.setMonarchTokensProvider("git-patch", {
  tokenizer: {
    root: [
      [/^@@.*$/, "patchHunk"],
      [/^(?:diff --git |index |commit [a-f0-9]{40,64}|--- "?a\/|\+\+\+ "?b\/|--- \/dev\/null|\+\+\+ \/dev\/null).*$/, "patchMeta"],
      [/^(?:Author|AuthorDate|Commit|CommitDate|Date|Merge|分支|基线):.*$/, "patchMeta"],
      [/^ (?:.+ \| +\d+(?: [+-]+)?|\d+ files? changed(?:, \d+ insertions?\(\+\))?(?:, \d+ deletions?\(-\))?)$/, "patchStat"],
      [/^\+.*$/, "patchAddition"],
      [/^-.*$/, "patchDeletion"],
    ],
  },
});
const cppTokens = {
  ...cppLanguage,
  tokenizer: {
    ...cppLanguage.tokenizer,
    root: [
      [/^(\s*#\s*(?:define|undef|ifdef|ifndef)\s+)([A-Za-z_]\w*)/, ["keyword.directive", "macro"]],
      [/[A-Za-z_]\w*(?=\s*\()/, { cases: { "@keywords": { token: "keyword.$0" }, "@default": "function" } }],
      ...cppLanguage.tokenizer.root,
    ],
  },
};
monaco.languages.setMonarchTokensProvider("cpp", cppTokens);

monaco.languages.register({ id: "device-tree" });
monaco.languages.setMonarchTokensProvider("device-tree", {
  tokenizer: {
    root: [
      [/^\s*\/(?:dts-v1|plugin|memreserve|include|bits|delete-node|delete-property)\//, "keyword.directive"],
      [/^\s*#\s*(?:include|define|ifdef|ifndef|endif|if|else)\b.*$/, "keyword.directive"],
      [/\/\//, { token: "comment", next: "@lineComment" }],
      [/\/\*/, { token: "comment", next: "@comment" }],
      [/#.*$/, "comment"],
      [/"(?:[^"\\]|\\.)*"/, "string"],
      [/&[A-Za-z_]\w*/, "type.identifier"],
      [/\b(?:true|false|okay|ok|disabled|fail)\b/, "keyword"],
      [/\b0[xX][0-9a-fA-F]+\b/, "number.hex"],
      [/\b\d+\b/, "number"],
      [/[A-Za-z_][\w,.-]*(?=\s*:\s*)/, "type.identifier"],
      [/[A-Za-z_][\w,.-]*(?=\s*=)/, "identifier"],
      [/[A-Za-z_][\w,.-]*/, "identifier"],
      [/[{}\[\]();:,<>]/, "delimiter"],
    ],
    lineComment: [[/.*$/, "comment", "@pop"]],
    comment: [[/[^/*]+/, "comment"], [/\*\//, "comment", "@pop"], [/[/*]/, "comment"]],
  },
});

monaco.languages.register({ id: "makefile" });
monaco.languages.setMonarchTokensProvider("makefile", {
  tokenizer: {
    root: [
      [/^\s*#.*$/, "comment"],
      [/^\s*(?:-?include|ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|export|override|unexport|vpath)\b.*$/, "keyword"],
      [/\$\([^)]+\)|\$\{[^}]+\}|\$[@%<?^+*]/, "variable"],
      [/^[^\s:=#][^:=#]*(?=\s*(?:::|:))/, "type.identifier"],
      [/\b[A-Za-z_][\w.-]*(?=\s*[:+?!]?=)/, "macro"],
      [/[:+?!]?=/, "operator"],
      [/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/, "string"],
      [/\b0[xX][0-9a-fA-F]+\b/, "number.hex"],
      [/\b\d+\b/, "number"],
      [/[A-Za-z_][\w.-]*/, "identifier"],
      [/[\\|&;(){}]/, "delimiter"],
    ],
  },
});
// Markdown resolves fenced languages by alias. Include bash and zsh in the Shell registration.
monaco.languages.register({ id: "shell", aliases: ["Shell", "sh", "bash", "zsh"], extensions: [".sh", ".bash", ".zsh"] });
monaco.languages.setLanguageConfiguration("shell", shellConf);
monaco.languages.setMonarchTokensProvider("shell", {
  ...shellLanguage,
  tokenizer: {
    ...shellLanguage.tokenizer,
    root: [[/(?:^|\s)\.{1,2}\/[\w./-]+/, "function"], ...shellLanguage.tokenizer.root],
  },
});
function setupTheme() {
  document.body.classList.toggle("dark", dark);
  document.body.classList.toggle("ocean", ocean);
  document.body.classList.toggle("left", left);
  for (const doc of childDocs) doc.body.className = "floating " + document.body.className;
  const css = getComputedStyle(document.body);
  const color = name => css.getPropertyValue(name).trim().replace(/^#/, "").toUpperCase();
  monaco.editor.defineTheme("desk", {
    base: ocean ? "vs-dark" : dark ? "hc-black" : "vs",
    inherit: true,
    rules: [
      { token: "identifier", foreground: color("--code-foreground") },
      { token: "delimiter", foreground: color("--code-foreground") },
      { token: "keyword.md", foreground: color("--code-keyword"), fontStyle: "bold" },
      { token: "strong.md", foreground: color("--code-macro"), fontStyle: "bold" },
      { token: "emphasis.md", foreground: color("--code-directive"), fontStyle: "italic" },
      { token: "variable.md", foreground: color("--code-type") },
      { token: "variable.source.md", foreground: color("--code-string") },
      { token: "comment.md", foreground: color("--code-directive") },
      { token: "string.link.md", foreground: color("--code-keyword"), fontStyle: "underline" },
      { token: "attribute.name.shell", foreground: color("--code-directive") },
      { token: "keyword", foreground: color("--code-keyword") },
      { token: "keyword.directive", foreground: color("--code-directive") },
      { token: "macro", foreground: color("--code-macro") },
      { token: "type", foreground: color("--code-type") },
      { token: "type.identifier", foreground: color("--code-type") },
      { token: "function", foreground: color("--code-function") },
      { token: "variable", foreground: color("--code-variable") },
      { token: "string", foreground: color("--code-string") },
      { token: "number", foreground: color("--code-number") },
      { token: "number.hex", foreground: color("--code-hex") },
      { token: "comment", foreground: color("--code-comment") },
      { token: "patchMeta", foreground: color("--patch-meta") },
      { token: "patchHunk", foreground: color("--patch-hunk"), background: color("--patch-hunk-bg"), fontStyle: "bold" },
      { token: "patchStat", foreground: color("--patch-stat") },
      { token: "patchAddition", foreground: color("--git-add-fg") },
      { token: "patchDeletion", foreground: color("--git-del-fg") },
    ],
    colors: {
      "editor.background": css.getPropertyValue("--bg").trim(),
      "editor.foreground": css.getPropertyValue("--code-foreground").trim(),
      "editorLineNumber.foreground": css.getPropertyValue("--sub").trim(),
      "editorLineNumber.activeForeground": css.getPropertyValue("--accent").trim(),
      "editorCursor.foreground": css.getPropertyValue("--accent").trim(),
      "editorIndentGuide.background1": css.getPropertyValue("--line").trim(),
      "editorIndentGuide.activeBackground1": css.getPropertyValue("--sub").trim(),
      "focusBorder": css.getPropertyValue("--accent").trim(),
      "editor.lineHighlightBackground": css.getPropertyValue("--editor-line-highlight").trim(),
      "editor.lineHighlightBorder": "#00000000",
      "editorOverviewRuler.border": css.getPropertyValue("--line").trim(),
      "editor.selectionBackground": css.getPropertyValue("--selection").trim(),
      "editor.inactiveSelectionBackground": css.getPropertyValue("--selection").trim(),
      "editor.selectionForeground": "#00000000",
      "editor.selectionHighlightBackground": css.getPropertyValue("--selection-highlight").trim(),
      "diffEditor.insertedLineBackground": css.getPropertyValue("--git-diff-add-line").trim(),
      "diffEditor.removedLineBackground": css.getPropertyValue("--git-diff-del-line").trim(),
      "diffEditor.insertedTextBackground": css.getPropertyValue("--git-diff-add-bg").trim(),
      "diffEditor.removedTextBackground": css.getPropertyValue("--git-diff-del-bg").trim(),
      "diffEditor.insertedTextBorder": "#00000000",
      "diffEditor.removedTextBorder": "#00000000",
      "diffEditor.diagonalFill": css.getPropertyValue("--line").trim(),
    },
  });
  monaco.editor.setTheme("desk");
  invoke("set_window_theme", { dark, ocean }).catch(() => {});
}
setupTheme();
const monoFont = getComputedStyle(document.body).getPropertyValue("--mono-font").trim();
const terminalFont = getComputedStyle(document.body).getPropertyValue("--terminal-font").trim();
// WebView2 can measure the fallback during startup, before the embedded face is decoded.
function loadEditorFont(doc) {
  doc.fonts.load("16px " + monoFont, "mｍ中").then(() => monaco.editor.remeasureFonts()).catch(console.warn);
}
loadEditorFont(document);
const editorHost = document.createElement("div");
editorHost.style.cssText = "position:absolute;inset:0";
const diffHost = document.createElement("div");
diffHost.id = "diffEditorHost";
diffHost.style.cssText = "position:absolute;inset:0";
diffHost.hidden = true;
$("editor").append(editorHost, diffHost);
let editorFontSize = Math.min(24, Math.max(11, Number(read("editorFontSize", 16)) || 16));
let editorWordWrap = read("editorWordWrap", false) === true;
let gitFullDiff = read("gitFullDiff", false) === true;
const rawGitDock = read("gitDock", "workspace");
let gitDock =
  rawGitDock === "after-files"
    ? "right-outer"
    : rawGitDock === "before-files"
      ? "right-inner"
      : ["workspace", "in-files", "right-outer", "right-inner", "left-outer", "left-inner"].includes(rawGitDock)
        ? rawGitDock
        : "workspace";
const isGitSideHost = () =>
  gitDock === "right-outer" || gitDock === "right-inner" || gitDock === "left-outer" || gitDock === "left-inner";
let sidebarTab = read("sidebarTab", "tree") === "git" ? "git" : "tree";
let gitSideOpen = read("gitSideOpen", true) !== false;
let diffEd = null;
function getDiffEditor() {
  if (diffEd) return diffEd;
  diffEd = monaco.editor.createDiffEditor(diffHost, {
    theme: "desk",
    automaticLayout: true,
    readOnly: true,
    originalEditable: false,
    renderSideBySide: false,
    useInlineViewWhenSpaceIsLimited: false,
    hideUnchangedRegions: { enabled: false },
    renderOverviewRuler: true,
    diffAlgorithm: "advanced",
    ignoreTrimWhitespace: false,
    fontSize: editorFontSize,
    lineHeight: Math.round(editorFontSize * 1.625),
    fontFamily: monoFont,
    padding: { top: 10 },
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderLineHighlight: "all",
    lineNumbersMinChars: 4,
    wordWrap: editorWordWrap ? "on" : "off",
    fixedOverflowWidgets: true,
    links: false,
    unicodeHighlight: { ambiguousCharacters: false },
    scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 10 },
  });
  diffEd.getModifiedEditor().onDidChangeCursorPosition(() => {
    if (w?.file?.fullDiffActive) footer();
  });
  diffEd.getOriginalEditor().onDidChangeCursorPosition(() => {
    if (w?.file?.fullDiffActive) footer();
  });
  return diffEd;
}
function activeEditor() {
  return w?.file?.fullDiffActive && diffEd ? diffEd.getModifiedEditor() : ed;
}
function disposeFullDiff(f) {
  if (!f?.fullDiff) return;
  const cur = diffEd?.getModel();
  if (cur && (cur.original === f.fullDiff.original || cur.modified === f.fullDiff.modified)) {
    diffEd.setModel(null);
  }
  f.fullDiff.original?.dispose();
  f.fullDiff.modified?.dispose();
  f.fullDiff = null;
  f.fullDiffActive = false;
}
function langForPath(path) {
  const filename = base(path).toLowerCase();
  const extension = filename.includes(".") ? filename.split(".").pop() : "";
  return (
    {
      c: "cpp",
      cc: "cpp",
      h: "cpp",
      cpp: "cpp",
      hpp: "cpp",
      cxx: "cpp",
      hxx: "cpp",
      dts: "device-tree",
      dtsi: "device-tree",
      java: "java",
      kt: "kotlin",
      kts: "kotlin",
      md: "markdown",
      markdown: "markdown",
      mdx: "markdown",
      xml: "xml",
      yaml: "yaml",
      yml: "yaml",
      ini: "ini",
      properties: "ini",
      js: "javascript",
      mjs: "javascript",
      cjs: "javascript",
      py: "python",
      sh: "shell",
      bash: "shell",
      zsh: "shell",
      ts: "typescript",
      mk: "makefile",
    }[extension] || (/(?:^|\/)(?:makefile|gnumakefile|kbuild)$/.test(filename) ? "makefile" : "plaintext")
  );
}
const ed = monaco.editor.create(editorHost, {
  model: null,
  theme: "desk",
  automaticLayout: true,
  fontSize: editorFontSize,
  lineHeight: Math.round(editorFontSize * 1.625),
  fontFamily: monoFont,
  padding: { top: 10 },
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: "all",
  lineNumbersMinChars: 4,
  lineDecorationsWidth: 4,
  wordWrap: "off",
  fixedOverflowWidgets: true,
  links: false,
  unicodeHighlight: { ambiguousCharacters: false },
  overviewRulerLanes: 2,
  scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 10 },
});
function home() {
  const target = !w && startupProject();
  html(
    "welcome",
    "<article><span class=accent>" +
      ICONS.Layers +
      "　" +
      (w ? "工程已打开" : recentOpen ? "正在恢复上次工程…" : target ? "上次打开的工程" : "打开文件夹") +
      (recentOpen?.next ? "　恢复后" + esc(recentOpen.next.label) : "") +
      "</span><h1>" +
      esc(w ? project(w) : target ? project(target) : "打开工作目录") +
      "</h1><p>" +
      esc(
        w ? address(w) : target ? address(target) : "从本机目录开始，或通过 SSH 打开 Linux 上的源码树。",
      ) +
      "</p>" +
      (target?.resume?.path ? cap(target.resume.path) : "") +
      (target && !recentOpen ? btn("retryWorkspace", "重新打开上次工程", "RefreshCw", "on") : "") +
      "<div id=hero>" +
      (w
        ? item("search", "查找源码", "按文件名或内容搜索", "Search", "") +
          item("newShell", "新建终端", w.host || "PowerShell", "Terminal", "")
        : item("local", "本地目录", "Windows · Python 3", "Laptop", "") +
          item("remote", "远程工程", "Linux · OpenSSH", "Server", "")) +
      "</div>" +
      "<hr><p><kbd>Ctrl O</kbd>　打开工程　　 <kbd>Ctrl P</kbd>　搜索　　 <kbd>Ctrl B</kbd>　侧栏</p></article>",
  );
}
// Keep the same controls mounted while a background task starts or polls.
function sceneBadge(id, value, alert = false) {
  const el = $("tools").querySelector('[data-drag="' + id + '"]');
  if (!el) return;
  let tag = el.querySelector(".sceneCount");
  if (!value) return tag?.remove();
  if (!tag) { tag = document.createElement("small"); el.append(tag); }
  tag.className = "sceneCount" + (alert ? " bad" : "");
  tag.textContent = String(value);
}
function updateTaskBadge() {
  const list = projectTasks();
  const failed = list.some(t => t.state === "失败" && !t.seen);
  const running = list.filter(t => !t.stored && !t.finished && !t.error).length;
  sceneBadge("build", running || (failed ? "!" : ""), failed);
}
const BRAND_LOGO =
  '<svg viewBox="0 0 24 24" aria-hidden="true">' +
  '<defs><linearGradient id="wbz1" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#7dd3fc"/></linearGradient>' +
  '<linearGradient id="wbz2" x1="0" y1="1" x2="1" y2="0">' +
  '<stop offset="0%" stop-color="#0284c7"/><stop offset="100%" stop-color="#38bdf8"/></linearGradient></defs>' +
  '<path fill="url(#wbz1)" d="M6.2 4.5h10.8c1 0 1.6.6 2 1.4l1.3 2.7c.2.4-.1.9-.6.9H4.2c-.5 0-.8-.5-.6-.9l1.8-3.3c.2-.5.5-.8.8-.8z"/>' +
  '<path fill="url(#wbz2)" d="M19.8 9.5H13.4L4.2 14.5h6.4z"/>' +
  '<path fill="url(#wbz1)" d="M4.2 14.5h15.5c.5 0 .8.5.6.9l-1.8 3.3c-.3.5-.8.8-1.4.8H6.9c-1 0-1.6-.6-2-1.4l-1.3-2.7c-.2-.4.1-.9.6-.9z"/>' +
  '</svg>';
function head() {
  closeProjectMenu();
  html(
    "top",
    '<span class="brand" aria-label="Workbench">' + BRAND_LOGO + '</span>' +
      (back.length
        ? btn("back", "返回", "ArrowLeft", "", "返回上一处 Alt+←")
        : "") +
      (forward.length ? btn("forward", "", "ArrowRight", "", "前进 Alt+→") : "") +
      btn("projects", w ? project(w) : "选择工程", "ChevronDown") +
      (w
        ? '<span title="' +
          esc(address(w)) +
          '" class="ellipsis dim"> /　' +
          esc(address(w)) +
          "</span>"
        : "") +
      fill +
      btn("search", "找文件　Ctrl P", "Search", "topSearch", "搜索 Ctrl+P · 上次结果 Ctrl+Shift+F · 下一条 F4 · 上一条 Shift+F4") +
      btn("diagnostics", "", "ScrollText", "", "工作台资源与会话状态诊断") +
      btn("palette", "", "Palette", ocean ? "on" : "", ocean ? "切换到高对比度黑色" : "切换到深海蓝") +
      btn("theme", "", dark ? "Sun" : "Moon", "", dark ? "切换到清冽雾灰主题" : "切换到高对比度黑色主题") +
      btn(
        "toggle",
        "",
        left ? "PanelLeft" : "PanelRight",
        side && w ? "on" : "",
        "侧栏 Ctrl+B",
      ),
  );
  const projectButton = $("top").querySelector('[data-action="projects"]');
  projectButton?.setAttribute("aria-haspopup", "dialog");
  projectButton?.setAttribute("aria-expanded", "false");
  updateTaskBadge();
  footer();
}
let pendingRead = null, recentOpen = null, fileMenu = null;
function clearReadStatus(seq) {
  if (pendingRead?.seq !== seq) return;
  const snapshot = pendingRead.snapshot;
  if (snapshot?.unverified && w?.file === snapshot)
    $("gitSnapshot")?.replaceChildren("缓存快照 · 未核实");
  clearTimeout(pendingRead.timer);
  pendingRead.trigger?.removeAttribute("aria-busy");
  pendingRead = null;
  $("readStatus")?.remove();
}
function nextTabRequest() {
  fileMenu?.hidePopover();
  clearReadStatus(tabSeq);
  return ++tabSeq;
}
function watchRead(seq, x, path, position = null, gitKey = null) {
  const pending = pendingRead = {seq, position, gitKey};
  function display() {
    if (pendingRead?.seq !== seq) return;
    const status = document.createElement("span");
    status.id = "readStatus";
    status.className = "ellipsis";
    status.setAttribute("role", "status");
    status.title = address(x) + " / " + path;
    status.textContent = "正在读取 · " + (gitKey ? path : base(path)) + (x.host ? " · " + x.host : "");
    pendingRead.element = status;
    $("status").querySelector(".grow").before(status);
  }
  if (gitKey) display();
  else pending.timer = setTimeout(display, 800);
}
let lastFooterKey = "";
function footer() {
  const p = activeEditor().getPosition();
  const cursorText = p ? "　行 " + p.lineNumber + "，列 " + p.column + "　 UTF-8　" : "";
  const key =
    (w ? identity(w) + ":" + (w.git?.status || "Git") : "") +
    "|" + (w?.file?.dirty ? "1" : "0") +
    "|" + (serial ? serial.port + ":" + serial.name + ":" + (w && serial.key !== identity(w) ? "1" : "0") : "") +
    "|" + (left ? "1" : "0") +
    "|" + (pendingRead?.element ? "1" : "0");
  const posEl = $("cursorPos");
  const crumbPos = $("crumbPos");
  const crumbPosText = p ? "行 " + p.lineNumber + ", 列 " + p.column : "";
  if (crumbPos && crumbPos.textContent !== crumbPosText) crumbPos.textContent = crumbPosText;
  const crumbGitCount = $("crumbGitCount");
  if (crumbGitCount) {
    const gitText = gitHunkLabel(w?.file);
    if (crumbGitCount.textContent !== gitText) crumbGitCount.textContent = gitText;
  }
  if (key === lastFooterKey && posEl) {
    if (posEl.textContent !== cursorText) posEl.textContent = cursorText;
    return;
  }
  lastFooterKey = key;
  html(
    "status",
    (w ? btn("git", w.git?.status || "Git", "GitBranch") : "") +
      (w?.file?.dirty ? "<span class=accent>未保存</span>" : "") +
      fill +
      (serial
        ? btn(
            "serial",
            serial.port + " · " + serial.name,
            "Usb",
            w && serial.key !== identity(w) ? "bad" : "",
          )
        : "") +
      '<span id="cursorPos">' + esc(cursorText) + "</span>" +
      btn(
        "dock",
        "",
        "PanelRight",
        "",
        "侧栏移到" + (left ? "右" : "左") + "侧",
      ),
  );
  if (pendingRead?.element) $("status").querySelector(".grow").before(pendingRead.element);
}
let workspaceTimer;
ed.onDidChangeCursorPosition(() => {
  footer();
  if (w?.file?.blameOn) renderBlame(w.file);
  if (!w?.file?.path || w.file.preview) return;
  clearTimeout(workspaceTimer);
  workspaceTimer = setTimeout(storeWorkspace, 350);
});
// A new input target wins over pending reads, previews and navigation.
$("bottom").addEventListener("focusin", (event) => {
  nextTabRequest();
});
for (const type of ["focusin", "input"]) {
  $("gitList").addEventListener(type, event => {
    if (event.target.id === "gitRepoFilter" || event.target.id === "gitMessage") nextTabRequest();
  });
}
// A search dialog can restore terminal focus before its preview starts.
// Only user activity supersedes that preview, not automatic PTY replies.
for (const type of ["keydown", "input", "paste", "compositionstart", "pointerdown"]) {
  $("terms").addEventListener(type, e => {
    if (type === "keydown" && ["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
    nextTabRequest();
  }, true);
}
ed.onDidChangeModelContent(nextTabRequest);
// Monaco drops the selection scope on a model switch. Keep Find available,
// but require reopening Replace before it can edit the whole new file.
const findState = CommonFindController.get(ed).getState();
ed.onWillChangeModel(() => {
  if (findState.isReplaceRevealed) findState.change({isReplaceRevealed: false}, false);
});
function checkReplacementScope() {
  if (!findState.isReplaceRevealed || !findState.searchScope) return;
  // Decorations track edits and multiline boundaries, unlike the initial selection.
  const selection = ed.getSelection();
  if (ed.getLineDecorations(selection.startLineNumber)?.some(d =>
    d.options.className === "findScope" && d.range.containsRange(selection))) return;
  findState.change({isReplaceRevealed: false}, false);
  notify("已跳出原替换范围，替换栏已收起。原范围仍保留，请核对后再替换。");
}
// Monaco also enables both replace shortcuts when only Find is visible.
$("editor").addEventListener("keydown", e => {
  if (!e.ctrlKey || e.metaKey || !findState.isRevealed || findState.isReplaceRevealed) return;
  const replace = e.altKey && !e.shiftKey && e.key === "Enter" ||
    e.shiftKey && !e.altKey && e.code === "Digit1";
  if (replace) {
    e.preventDefault();
    e.stopPropagation();
    notify("请先按 Ctrl+H 打开替换，核对替换内容和范围");
  }
}, true);
// An explicit selection, even without edits, establishes the next typing target.
ed.onDidChangeCursorSelection(e => { if (e.source === "keyboard") nextTabRequest(); });
// Ctrl+F can take focus during a read. A dialog may also restore find focus
// before a preview starts, so protect subsequent typing in that field too.
for (const type of ["focusin", "input"]) {
  $("editor").addEventListener(type, e => {
    if (e.composedPath()[0].closest(".find-widget")) nextTabRequest();
  }, true);
}
$("editor").addEventListener("compositionstart", nextTabRequest, true);
// Clicking back into the editor supersedes any pending file or folder navigation.
$("editor").addEventListener("pointerdown", nextTabRequest, true);
function tabParent(file) {
  if (!file.path) return "";
  const peers = w.tabs.filter(f => f !== file && f.path && f.title === file.title);
  if (!peers.length) return "";
  const parent = file.path.split("/").slice(0, -1);
  let depth = 1;
  while (depth < parent.length && peers.some(f => f.path.endsWith("/" + parent.slice(-depth).join("/") + "/" + file.title) ||
    f.path === parent.slice(-depth).join("/") + "/" + file.title)) depth++;
  const suffix = parent.slice(-depth);
  const label = suffix.join("/") || ".";
  if (!suffix.length || (label.length <= 14 && suffix[0].length <= 9)) return " · " + label;
  // The outermost component of this shortest suffix distinguishes the tabs.
  const part = Array.from(suffix[0]);
  if (part.length <= 9) return " · " + suffix[0] + (depth > 1 ? "/…" : "");
  // Find the nearest namesake even when a third directory diverges much earlier.
  let start = 0;
  const tail = suffix.slice(1).join("/");
  for (const peer of peers) {
    const dirs = peer.path.split("/").slice(0, -1);
    if (dirs.length < depth || dirs.slice(dirs.length - depth + 1).join("/") !== tail) continue;
    const sibling = Array.from(dirs.at(-depth));
    let i = 0;
    while (i < part.length && part[i] === sibling[i]) i++;
    start = Math.max(start, i);
  }
  const offset = Math.min(Math.max(0, start - 1), part.length - 7);
  return " · " + (offset ? "…" : "") + part.slice(offset, offset + 7).join("") +
    (offset + 7 < part.length ? "…" : "");
}
function tabButton(f, j) {
  const parent = tabParent(f), title = esc(f.path || f.title);
  return '<button type="button" data-action="tab" data-value="' + j +
    '" title="' + title + '" aria-label="' + title + (f.dirty ? "，未保存" : f.preview ? "，预览" : "") + '">' +
    (f.path ? fileIcon(f.title) : ICONS.FileDiff) + '<span class="ellipsis">' + esc(f.title) + '</span>' +
    (f.dirty ? '<span class="dirtyMark"> •</span>' : '') +
    (parent ? '<span class="tabParent ellipsis">' + esc(parent) + '</span>' : '') +
    '</button>';
}
function tabs() {
  storeWorkspace();
  html(
    "tabs",
    (w?.tabs || [])
      .map(
        (f, j) =>
          '<div class="tab ' +
          (w.file === f ? "on" : "") + (f.preview ? " preview" : "") +
          '">' +
          tabButton(f, j) +
          (f.preview ? btn("pinTab", "", "Pin", "", f.ro ? "固定只读预览标签" : "固定预览标签 · 编辑后自动固定", j) : "") +
          btn("untab", "", "X", "", "关闭", j) +
          "</div>",
      )
      .join("") +
      fill +
      (w?.file && !w.file.ro ? btn("save", "", "Save", "", "保存 Ctrl+S") : ""),
  );
  $("tabs")
    .querySelector(".tab.on")
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function clearStaleSelection() {
  // Old offsets can select unrelated text. Keep the primary caret and scroll.
  const selections = ed.getSelections();
  if (selections.length > 1 || !selections[0].isEmpty()) ed.setPosition(ed.getPosition());
}
function patchDecorations(model, first, last) {
  const decorations = [];
  for (let lineNumber = first; lineNumber <= last; lineNumber++) {
    const line = model.getLineContent(lineNumber);
    const added = line.startsWith("+") && !/^\+\+\+ (?:"?b\/|\/dev\/null)/.test(line);
    const deleted = line.startsWith("-") && !/^--- (?:"?a\/|\/dev\/null)/.test(line);
    const hunk = line.startsWith("@@");
    if (!added && !deleted && !hunk) continue;
    const kind = hunk ? "Hunk" : added ? "Added" : "Deleted";
    decorations.push({
      range: new monaco.Range(lineNumber, 1, lineNumber, 1),
      options: {
        isWholeLine: true,
        className: "gitDiff" + kind + "Line",
        linesDecorationsClassName: hunk ? undefined : "gitDiff" + kind + "Stripe",
      },
    });
  }
  return decorations;
}
// Keep the entire patch searchable, but only paint a window around the
// viewport. The margin lets short scrolls reuse the current decorations.
function updatePatchWindow() {
  const f = w?.file, win = f?.patchWindow;
  if (!win || f.m !== ed.getModel() || win.version !== f.m.getVersionId()) return;
  const ranges = ed.getVisibleRanges();
  const top = ranges[0]?.startLineNumber ?? 1;
  const bottom = ranges.at(-1)?.endLineNumber ?? top;
  const total = f.m.getLineCount();
  if (win.first <= Math.max(1, top - 24) && win.last >= Math.min(total, bottom + 24)) return;
  win.first = Math.max(1, top - 96);
  win.last = Math.min(total, bottom + 96);
  win.ids = f.m.deltaDecorations(win.ids, patchDecorations(f.m, win.first, win.last));
}
ed.onDidScrollChange(e => { if (e.scrollTopChanged) updatePatchWindow(); });
ed.onDidLayoutChange(updatePatchWindow);
function fileSize(size) {
  if (size < 1024) return size + " B";
  const unit = Math.min(4, Math.floor(Math.log2(size) / 10));
  return (size / 1024 ** unit).toFixed(2) + " " + ["B","KiB","MiB","GiB","TiB"][unit];
}
function fileProblem(f) {
  const { problem, size, detail } = f;
  const large = problem === "large";
  const reason = {
    large: "文件过大，无法完整显示。可以只读预览文件开头的 256 KiB。",
    binary: "这是二进制文件，无法在文本编辑器中显示。",
    encoding: "文件可能是二进制文件，或使用了 UTF-8 以外的编码。",
    special: "这不是普通文件，无法在文本编辑器中显示。",
  }[problem] || detail || "无法读取文件，请确认文件路径和访问权限。";
  return '<section>' + ICONS.TriangleAlert +
    '<h2>' + esc(f.title) + (Number.isFinite(size) ? "（" + fileSize(size) + "）" : "") +
    '</h2><p>' + esc(reason) + '</p><div class="line">' +
    (large ? btn("previewHead", "预览开头", "", "primary") : btn("reload", "重新读取", "", "primary")) +
    btn("closeProblem", "关闭文件") +
    '</div></section>';
}
function showFile(f, line = 0, column = 1, result = null) {
  if (f?.lazy) return openFile(f.path).catch(notify);
  nextTabRequest();
  if (resultToast && toastTimer === resultToast) $("toast").textContent = "";
  resultToast = null;
  if (w.file && !w.file.fullDiffActive && ed.getModel() === w.file.m) {
    w.file.view = ed.saveViewState();
    w.file.cursor = ed.getPosition();
  }
  w.file = f;
  if (f?.path) w.lastSourcePath = f.path;
  syncTreeSelection();
  if (isGitShown()) gitPanel.syncPreview(w);
  tabs();
  hide("welcome", !!f);
  hide("editor", !f?.m);
  hide("fileProblem", !f?.problem);
  html("fileProblem", f?.problem ? fileProblem(f) : "");
  const showFull = !!(f?.fullDiffActive && f.fullDiff);
  editorHost.hidden = showFull;
  diffHost.hidden = !showFull;
  if (showFull) {
    ed.setModel(null);
    const de = getDiffEditor();
    de.setModel({ original: f.fullDiff.original, modified: f.fullDiff.modified });
    de.layout();
  } else {
    if (diffEd?.getModel()) diffEd.setModel(null);
    ed.setModel(f?.m || null);
  }
  if (f?.gutter) syncSourceGutter(w, f);
  renderCrumb(f);
  renderBlame(f);
  if (!f) {
    home();
    return;
  }
  if (f.problem) {
    footer();
    return;
  }
  if (showFull) {
    footer();
    return;
  }
  ed.updateOptions({
    readOnly: switchingBranch || f.ro,
    wordWrap: editorWordWrap || f.wrapSearch || f.m.getLanguageId() === "markdown" ? "on" : "off",
    guides: { indentation: !["git-patch", "markdown"].includes(f.m.getLanguageId()) },
  });
  ed.layout();
  if (f.view) ed.restoreViewState(f.view);
  if (f.m.getLanguageId() === "git-patch") {
    const lines = f.m.getLineCount();
    if (lines > 2000) {
      f.patchWindow ??= {version:f.m.getVersionId(), ids:[]};
      updatePatchWindow();
    } else if (!f.patchDecorated) {
      f.m.deltaDecorations([], patchDecorations(f.m, 1, lines));
      f.patchDecorated = true;
    }
  }
  if (line) {
    // The snippet may be trimmed, truncated or older than this draft.
    const hit = result?.term && line <= f.m.getLineCount()
      ? matchOffsets(f.m.getLineContent(line), result.term) : null;
    const target = f.m.validatePosition({ lineNumber: line, column });
    const limit = ed.getOption(monaco.editor.EditorOption.stopRenderingLineAfter);
    if (limit >= 0 && (hit ? hit.right : target.column) > limit && !ed.getLayoutInfo().isViewportWrapping) {
      f.wrapSearch = true;
      ed.updateOptions({ wordWrap: "on" });
    }
    if (hit) {
      const selection = new monaco.Selection(line, hit.right + 1, line, hit.left + 1);
      ed.setSelection(selection);
      ed.revealRangeInCenter(selection);
    } else {
      ed.setPosition(target);
      ed.revealPositionInCenter(target);
    }
    if (result?.term && !hit) notify("该行已找不到关键词，请重新搜索");
    else if (result?.location && (line !== target.lineNumber || column !== target.column)) {
      notify("位置 " + line + ":" + column + " 超出文件范围，已定位到 " + target.lineNumber + ":" + target.column);
      resultToast = toastTimer;
    } else if (result?.notice) {
      notify(result.notice);
      resultToast = toastTimer;
    }
    f.searchPosition = result?.position;
    checkReplacementScope();
  }
  if (!dialog.open && dock.visible("source")) ed.focus();
  footer();
}
function renderCrumb(f) {
  html(
    "crumb",
    f
      ? '<span class=ellipsis title="' +
          esc(f.path || f.title) +
          '">' +
          esc(
            project(w) + "　/　" + (f.path || f.title).split("/").join("　/　"),
          ) +
          "</span>" +
          fill +
          (f.diffOpts
            ? (f.fullDiffActive
                ? '<span id="crumbGitNav" class="crumbGitNav">' +
                  btn("prevGitDiff", "", "ChevronUp", "", "上一处差异 (Shift+Alt+F5)") +
                  '<span class="crumbGitCount" title="当前对比范围">' +
                  esc((f.fullDiff?.originalLabel || "旧版") + " ↔ " + (f.fullDiff?.modifiedLabel || "新版")) +
                  "</span>" +
                  btn("nextGitDiff", "", "ChevronDown", "", "下一处差异 (Alt+F5)") +
                  "</span>"
                : "") +
              btn(
                "toggleFullDiff",
                "对比全文",
                "FileDiff",
                f.fullDiffActive ? "on" : "",
                f.fullDiffActive
                  ? "当前为单栏完整文件对比视图，点击切回差异片段"
                  : "切换为单栏完整文件对比视图",
              )
            : "") +
          (f.source ? btn("gitSource", "转到源码", "ArrowUpRight", "accent",
            f.source.files ? "打开光标所在文件的工作区源码，或按文件名选择" : "在工作区打开 · " + f.source.path) : "") +
          (!f.diffOpts && f.gutterHunks?.length
            ? '<span id="crumbGitNav" class="crumbGitNav">' +
              btn("prevGitChange", "", "ChevronUp", "", "上一处修改 (Shift+Alt+F5)") +
              '<span id="crumbGitCount" class="crumbGitCount" title="当前文件工作区修改块">' +
              esc(gitHunkLabel(f)) +
              "</span>" +
              btn("nextGitChange", "", "ChevronDown", "", "下一处修改 (Alt+F5)") +
              "</span>"
            : "") +
          (f.m && !f.problem
            ? '<button type="button" id="crumbPos" class="crumbPos" data-action="gotoLine" title="跳转到行号 (Ctrl+G)">' +
              (activeEditor().getPosition()
                ? "行 " + activeEditor().getPosition().lineNumber + ", 列 " + activeEditor().getPosition().column
                : "") +
              "</button>"
            : "") +
          (f.path && !f.repo && !f.problem && !f.externalLink
            ? btn("outline", "", "ListFilter", "", "源码符号大纲 (Ctrl+Shift+O)") +
              btn("fileHistory", "", "History", "", "查看当前文件 Git 提交历史") +
              btn("fileBlame", "", "GitGraph", f.blameOn ? "on" : "", f.blameOn ? "关闭 Git Blame 归责视图" : "显示当前文件 Git Blame 逐行归责")
            : f.m && !f.problem && f.m.getLanguageId() !== "git-patch"
              ? btn("outline", "", "ListFilter", "", "源码符号大纲 (Ctrl+Shift+O)")
              : "") +
          (f.truncated ? '<span class="accent" title="' + esc(f.externalLink || f.path) + '">' +
            (f.externalLink ? "工程外链接 · " : "") + '仅预览前 256 KiB · 只读</span>' :
            f.externalLink ? '<span class="accent" title="' + esc(f.externalLink) + '">工程外链接 · 只读</span>' :
            f.problem ? "" :
            f.unverified ? '<span id="gitSnapshot" class="accent">缓存快照 · 未核实</span>' :
            f.repo ? "" : f.ro ? "只读" : btn("reload", "", "RefreshCw", "", "重新读取文件"))
      : esc(address(w)),
  );
}
function remember(stack = back, navigating = false) {
  if (w) {
    if (w.file?.m) w.file.view = ed.saveViewState();
    const droppedProjects = !navigating && forward.some(entry => entry.w !== w);
    if (!navigating) forward.length = 0;
    stack.push({
      w,
      file: w.file,
      layout: dock.snapshot(),
      side: w.side ?? side,
      active,
      shellId: shell?.id,
      view: w.file?.view,
      wrapSearch: w.file?.wrapSearch,
      searchPosition: w.file?.searchPosition,
      modelId: w.file?.m?.id,
      version: w.file?.m?.getAlternativeVersionId(),
      hash: w.file?.dirty ? undefined : w.file?.hash,
    });
    const removed = stack.length > 40 ? stack.shift() : null;
    head();
    return droppedProjects || (removed && removed.w !== w);
  }
}
function rememberFile() {
  // Project switches collect after activating the target. In-place jumps have no such step.
  if (remember()) releaseIdleProjects();
}
function hasOpenFiles(x) {
  return x.tabs.some(f => !f.preview || f.dirty || f.busy);
}
function reclaimIdleMemory() {
  const modelsBefore = monaco.editor.getModels().length;
  const activeShellRoots = new Set(sessions.filter((s) => !s.closed).map((s) => identity(s)));
  let droppedWorkspaces = 0;
  for (const [key, x] of [...workspaces]) {
    if (
      x === w ||
      activeShellRoots.has(key) ||
      x.tabs.some((f) => f.dirty || f.busy) ||
      x.gitWrite ||
      x.unconfirmedGit?.size ||
      x.gitDrafts?.size
    ) continue;
    if (x.git) gitPanel.stop(x, x.git);
    cancelExpansions(x);
    x.git = null;
    for (const f of x.tabs) {
      disposeFullDiff(f);
      f.m?.dispose();
    }
    x.tabs.length = 0;
    x.dirs?.clear();
    x.ages?.clear();
    x.repoHints?.clear();
    back = back.filter((entry) => entry.w !== x);
    forward = forward.filter((entry) => entry.w !== x);
    workspaces.delete(key);
    droppedWorkspaces++;
  }
  const freedCache = clearAllCaches();
  const freedModels = Math.max(0, modelsBefore - monaco.editor.getModels().length);
  head();
  return { droppedWorkspaces, freedModels, freedCache };
}

function openDiagnostics() {
  const stats = cacheStats();
  const models = monaco.editor.getModels().length;
  let dirtyTabs = 0, totalTabs = 0;
  for (const x of workspaces.values()) {
    totalTabs += x.tabs.length;
    dirtyTabs += x.tabs.filter((f) => f.dirty).length;
  }
  const liveShells = sessions.filter((s) => !s.closed).length;
  const runningBuilds = tasks.filter((t) => !t.stored && !t.finished && !t.error).length;
  const pendingTransfers = transfers.pending();
  const mem = performance?.memory;
  const heapText = mem
    ? fileSize(mem.usedJSHeapSize) + " / " + fileSize(mem.jsHeapSizeLimit)
    : "由 WebView2 管理";
  const body =
    '<div class="diagGrid">' +
    '<div class="diagCard"><small>已加载工程 / 标签</small><strong>' +
    workspaces.size + " 工程 · " + totalTabs + " 标签" + (dirtyTabs ? "（" + dirtyTabs + " 草稿）" : "") +
    "</strong></div>" +
    '<div class="diagCard"><small>Monaco 编辑器模型</small><strong>' + models + " 个</strong></div>" +
    '<div class="diagCard"><small>Git 共享缓存（上限 32 MiB）</small><strong>' +
    fileSize(stats.totalBytes) + " / 32 MiB</strong></div>" +
    '<div class="diagCard"><small>JS 堆内存</small><strong>' + esc(heapText) + "</strong></div>" +
    "</div>" +
    '<ul class="diagList">' +
    "<li>Git 缓存明细：提交 " + fileSize(stats.commits.bytes) + "（" + stats.commits.size + " 项） · 分支 " +
    fileSize(stats.branches.bytes) + "（" + stats.branches.size + " 项） · 工作区差异 " +
    fileSize(stats.work.bytes) + " · 暂存差异 " + fileSize(stats.staged.bytes) + "</li>" +
    "<li>终端会话：活动 " + liveShells + " / 总计 " + sessions.length + " · 宿主连接：<span id=\"diagNative\">查询中…</span></li>" +
    "<li>串口：" + (serial ? esc(serial.port + " (" + serial.baud + ") · 缓存 " + serial.lines.length + " 行" + (serial.closed ? " · 已断开" : "") + (serial.recordPath ? " · 录制中" : "")) : "未连接") + "</li>" +
    "<li>后台编译：运行中 " + runningBuilds + " / 记录 " + tasks.length + " · 文件传输待完成：" + pendingTransfers + " 项</li>" +
    "<li>操作耗时 · 目录：" + esc(summarizePerf("ls")) + "</li>" +
    "<li>操作耗时 · 读文件：" + esc(summarizePerf("read")) + " · 搜索：" + esc(summarizePerf("search")) + "</li>" +
    "<li>操作耗时 · Git：" + esc(summarizePerf("git")) + "</li>" +
    "</ul>";
  form("工作台资源与会话诊断", body, "释放闲置工程与缓存", () => {
    const { droppedWorkspaces, freedModels, freedCache } = reclaimIdleMemory();
    dialog.close();
    notify(
      "已清理：释放 " + droppedWorkspaces + " 个闲置工程、" + freedModels + " 个模型、" + fileSize(freedCache) + " Git 缓存",
    );
  });
  invoke("connected").then(
    (n) => {
      const el = dialog.querySelector("#diagNative");
      if (el) el.textContent = String(n) + " 路";
    },
    () => {
      const el = dialog.querySelector("#diagNative");
      if (el) el.textContent = "无法读取";
    },
  );
}

function releaseIdleProjects() {
  const keep = new Set([...back, ...forward].map(entry => entry.w));
  for (const target of recent) keep.add(workspaces.get(identity(target)));
  for (const [key, x] of workspaces) {
    if (x === w || keep.has(x) || hasOpenFiles(x) || x.gitWrite || x.unconfirmedGit?.size || x.gitDrafts?.size) continue;
    // A preview-only project has no remaining route back to its models.
    if (x.git) gitPanel.stop(x, x.git);
    cancelExpansions(x);
    x.git = null;
    for (const f of x.tabs) {
      disposeFullDiff(f);
      f.m?.dispose();
    }
    workspaces.delete(key);
  }
}
function switchTo(x, save = true) {
  historySeq++;
  opening++;
  if (w && w !== x) {
    cancelExpansions(w);
    if (w.gitWrite || w.git?.busy || w.git?.repos.some(r => r.loading || r.checkingFile)) {
      gitPanel.stop(w, w.git);
      if (!w.gitWrite) w.git = null;
    }
  }
  if (w && save && x !== w) remember();
  const switching = w !== x;
  recentOpen = null;
  w = x;
  if (switching) {
    dock.projectChanged(identity(x));
    shell = projectShell() || null;
    active = tasks.find(t=>identity(t)===identity(x));
  }
  releaseIdleProjects();
  const savedSide = read("workspaceSides", {})[identity(w)];
  // Older versions stored Git as a file-tree tab. Restore it in its own scene.
  w.side ??= savedSide === "" ? "" : "tree";
  side = w.side;
  if (switching && savedSide === "git") dock.select("git");
  displayTool(false);
  head();
  showFile(w.file);
  // SSH startup should overlap file browsing even when the sidebar is hidden.
  if (x.host && !x.git) gitPanel.scan(x);
}
// Explicit project opens refresh a completed SSH scan. Back/forward navigation
// reuses the last view and only starts a scan when there is no usable result.
function activateProject(x) {
  const refresh = x.host && x.git && !x.git.busy && !x.gitWrite &&
    !x.git.repos.some(r => r.loading || r.checkingFile);
  switchTo(x);
  if (refresh) gitPanel.scan(x);
}
let opening = 0;
function readRoot(target) {
  return api(target, "ls", "", target.host ? {limit: directoryPage} : {});
}
async function enter(target, stale = () => false) {
  const seq = ++opening,
    origin = dialog.open ? dialog.querySelector("form") : null;
  const data = await readRoot(target);
  if (stale() || seq !== opening || (origin && (!dialog.open || !origin.isConnected)))
    return false;
  return openWorkspace(target, data, origin);
}
function openWorkspace(target, data, origin, next = null) {
  const c = {
    host: target.host,
    root: data.root,
    name: target.name || base(data.root),
  };
  const k = identity(c);
  let x = workspaces.get(k);
  const restore = !w && !x && lastProject && identity(lastProject) === k;
  if (!x) {
    const saved = restore ? restoredTabs(lastProject) : [];
    x = {
      ...c,
      tabs: saved,
      resumePath: saved.find(f => f.path === lastProject?.resume?.path)?.path ?? saved.at(-1)?.path,
      file: null,
      dirs: new Map(),
      pages: new Map(),
      visible: new Map(),
      pending: new Map(),
      errors: new Map(),
      ages: new Map(),
      expanded: new Set([""]),
      paths: [],
      epoch: 0,
    };
    workspaces.set(k, x);
  }
  x.errors.delete("");
  x.pending.delete("");
  cacheDirectory(x, "", data);
  x.ages.set("", Date.now());
  recent = [c, ...recent.filter((a) => identity(a) !== k)].slice(0, 12);
  put("recent", recent);
  // A modal blocks editor focus until the successful picker closes.
  if (origin) dialog.close();
  activateProject(x);
  if (next) action(next.a, next.v).catch(notify);
  if (restore && x.resumePath) resumeSource(x);
  return true;
}
let picker = null;
function openForm(remote, preset = null) {
  if (!remote)
    return form(
      "打开文件夹",
      field("root", "文件夹路径", "E:\\projects", preset?.root || "") +
        btn("browse", "浏览目录", "Folder") +
        btn("remote", "显示远程", "Server"),
      "打开",
      (d) => enter({ host: "", root: d.root.trim() }),
    );
  form(
    "打开文件夹",
    '<div id=aliases class=aliasGroup></div><div id=hostRow class=line><input id=host name=host required placeholder="SSH 别名或 user@host" aria-label="SSH 主机">' +
      btn("connectHost", "连接", "Server", "on") +
      "</div><div id=picker></div>",
    "",
    null,
  );
  $("message").setAttribute("role", "status");
  const state = (picker = { seq: 0, host: "", current: null, positions: new Map() });
  const reset = () => {
    state.seq++;
    state.loading = null;
    state.current = null;
    state.positions.clear();
    html("picker", "");
    $("message").textContent = "";
  };
  $("host").oninput = reset;
  $("host").onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      browseHost("~");
    }
  };
  if (preset?.host) {
    $("host").value = preset.host;
    $("hostRow").hidden = true;
    $("aliases").hidden = true;
    browseHost(preset.root || "~");
  }
  sshAliases()
    .then((all) => {
      if (state !== picker || !$("aliases")) return;
      html(
        "aliases",
        all.map((x) => btn("alias", x, "Server", "", x, x)).join(""),
      );
    })
    .catch((e) => { if (state === picker && dialog.open) notify(e); });
}
async function sshAliases() {
  const names = await invoke("api", { q: { op: "aliases" } });
  return [...new Set([...recent.map(x => x.host).filter(Boolean), ...names])];
}
dialog.addEventListener("close", () => {
  if (!dialog.open) {
    picker = null;
  }
});
async function browseHost(path, mode = "browse", offset = 0) {
  const state = picker,
    host = $("host").value.trim();
  if (!host) return notify("选择或输入一个 SSH 主机");
  if (!path) return notify("请填写远程目录，或点击主目录");
  const key = JSON.stringify([host, path, mode, offset]);
  if (state.loading === key) return;
  state.loading = key;
  const seq = ++state.seq;
  if (host !== state.host || path === "~") {
    state.current = null;
    state.positions.clear();
  }
  state.host = host;
  $("message").textContent = "";
  const current = state.current;
  const stale = () => state !== picker || state.seq !== seq || !dialog.open;
  const folders = $("folders"), scroll = folders?.scrollTop, focus = document.activeElement;
  const canFocus = () => document.activeElement === document.body ||
    (document.activeElement === focus && focus.matches("[data-action=alias], [data-action=connectHost], #host"));
  const previous = mode !== "browse" ? Array.from($("picker").childNodes) : [];
  const restore = () => {
    $("picker").replaceChildren(...previous);
    if (folders) folders.scrollTop = scroll;
    if (document.activeElement === document.body && focus?.isConnected)
      focus.focus({ preventScroll: true });
  };
  // Remember only the row within its parent, never the directory contents.
  const child = current && folders?.querySelector(rowSelector("browseDir", path));
  if (child) {
    state.positions.delete(current.root);
    state.positions.set(current.root, {
      anchor: path.slice(path.lastIndexOf("/") + 1), revision: current.revision,
      y: child.getBoundingClientRect().top - folders.getBoundingClientRect().top,
    });
    if (state.positions.size > 40) state.positions.delete(state.positions.keys().next().value);
  }
  const position = mode === "browse" && !child && state.positions.get(path);
  html("picker", cap((mode === "open" ? "正在打开 " : "正在读取 ") + host + " · " + path + " …"));
  try {
    const target = { host, root: path };
    if (mode === "open") {
      // A directory-only page is never a valid file tree, even on page one.
      if (!(await enter(target, stale)) && !stale()) restore();
      return;
    }
    const readPage = (options = {}) => api(target, "ls", "", {
      limit: directoryPage, dirsOnly: true, ...options,
    });
    let data, missing = false;
    if (position) {
      const {anchor, revision} = position;
      data = await readPage({anchor, revision, fallback: true});
      missing = !!data.anchorMissing;
    } else data = await readPage(mode === "page" ? {offset, revision: current.revision} : {});
    if (stale()) return;
    state.current = data;
    const dirs = data.items.filter((x) => x[1]);
    const start = data.offset ?? 0, end = start + dirs.length;
    const total = data.total ?? dirs.length;
    const count = total > directoryPage ? (start + 1) + "–" + end + " / " + total : total + " 个子目录";
    const parent = data.root.slice(0, data.root.lastIndexOf("/")) || "/";
    html(
      "picker",
      "<div class=line>" +
        btn("browseDir", "", "ArrowLeft", "", "上一级", parent) +
        btn("browseDir", "主目录", "Folder", "", "返回主目录", "~") +
        '<input id=jumpPath aria-label="远程目录" value="' +
        esc(data.root) +
        '">' +
        btn("goDir", "", "ArrowRight", "", "转到路径") +
        btn("refreshFolders", "", "RefreshCw", "", "刷新当前目录并回到第一页") +
        "</div><div id=folders>" +
        (dirs
          .map(([n]) =>
            btn(
              "browseDir",
              n,
              "Folder",
              "row",
              n,
              (data.root === "/" ? "" : data.root) + "/" + n,
            ),
          )
          .join("") || cap("没有子目录，可打开当前文件夹")) +
        "</div><div class=line>" +
        (start ? btn("folderPage", "", "ArrowLeft", "", "上一页", start - directoryPage) : "") +
        cap(count) +
        (end < total ? btn("folderPage", "", "ArrowRight", "", "下一页", end) : "") +
        nameHint +
        btn("local", "显示本地", "Laptop") +
        btn("useFolder", "确定", "Check", "primary") +
        "</div>",
    );
    const list = $("folders");
    const row = position && list.querySelector(rowSelector("browseDir", join(data.root === "/" ? "" : data.root, position.anchor)));
    if (position) state.positions.delete(path);
    if (missing) notify("原子目录已移走或更名，已返回第一页。");
    if (row) list.scrollTop = row.getBoundingClientRect().top - list.getBoundingClientRect().top - position.y;
    folderKeys(list, row || list.querySelector("button"), parent, canFocus());
    $("jumpPath").onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        browseHost(e.target.value.trim());
      }
    };
    $("jumpPath").oninput = () => {
      const changed = $("jumpPath").value !== data.root;
      for (const button of $("picker").querySelectorAll(
        "[data-action=useFolder],[data-action=folderPage],[data-action=refreshFolders]",
      )) button.disabled = changed;
    };
  } catch (e) {
    if (stale()) return;
    if (previous.length) restore();
    else html(
      "picker",
      "<div class=line>" +
        btn("browseDir", "重试", "RefreshCw", "", "重试", path) +
        (current
          ? btn(
              "browseDir",
              "回到上个目录",
              "ArrowLeft",
              "",
              "返回",
              current.root,
            )
          : "") +
        "</div>",
    );
    if (!previous.length && canFocus()) $("picker").querySelector("button")?.focus();
    notify(
      String(e).includes("Permission denied") && !String(e).includes("Errno 13")
        ? "SSH 登录失败，请选正确的主机别名并检查免交互登录。"
        : e,
    );
  } finally {
    if (state.seq === seq) state.loading = null;
  }
}
// Match only names already rendered in this list. Moving focus never reads a directory.
nameKeys($("list"), '[data-action=dir], [data-action=file]');
// A refresh can replace the pressed row, or expanding a sibling can move
// an existing directory out from under a stationary pointer.
$("list").addEventListener("pointerdown", e => {
  const row = e.target.closest('[data-action=dir], [data-action=file], [data-action=previewFile]');
  if (!row || e.button !== 0 || !e.isPrimary) return;
  const list = e.currentTarget, doc = list.ownerDocument, bar = $("tabs");
  const rect = row.getBoundingClientRect(), project = w, generation = opening;
  const events = new AbortController(), options = {capture:true, signal:events.signal};
  const currentProject = () => w === project && generation === opening && side === "tree" &&
    !dialog.open && !switchingBranch && list.ownerDocument === doc;
  const overTabs = event => bar.contains(doc.elementFromPoint(event.clientX, event.clientY));
  let dragging = false;
  const cancel = () => {
    events.abort();
    if (!dragging) return;
    delete bar.dataset.dropFile;
    bar.classList.remove("dropReady");
    list.classList.remove("draggingFile");
    if (list.hasPointerCapture(e.pointerId)) list.releasePointerCapture(e.pointerId);
  };
  doc.defaultView.addEventListener("blur", cancel, {signal:events.signal});
  doc.addEventListener("pointercancel", cancel, options);
  doc.addEventListener("keydown", cancel, options);
  list.addEventListener("wheel", cancel, {signal:events.signal, passive:true});
  doc.addEventListener("pointermove", event => {
    if (event.pointerId !== e.pointerId) return;
    if (!currentProject() || !row.isConnected || !(event.buttons & 1)) return cancel();
    if (!dragging) {
      if (Math.hypot(event.clientX - e.clientX, event.clientY - e.clientY) <= 5) return;
      const toTabs = row.dataset.action === "file" && bar.clientHeight;
      const toWindows = project.host && ["file","dir"].includes(row.dataset.action);
      if ((!toTabs && !toWindows) || e.pointerType === "touch") return cancel();
      // Capture on the list so dropping over an existing tab never clicks or closes it.
      list.setPointerCapture(e.pointerId);
      list.addEventListener("lostpointercapture", cancel, options);
      dragging = true;
      list.classList.add("draggingFile");
      if (toTabs) bar.dataset.dropFile = base(row.dataset.value);
    }
    bar.classList.toggle("dropReady", row.dataset.action === "file" && overTabs(event));
  }, options);
  doc.addEventListener("pointerup", event => {
    if (event.pointerId !== e.pointerId) return;
    cancel();
    if (!currentProject()) return;
    if (dragging) {
      if (!row.isConnected) return;
      if (row.dataset.action === "file" && overTabs(event))
        openFile(row.dataset.value, {dropped:true, allowExternalLink:true}).catch(notify);
      else transfers.treeDrop(event, doc, project, row.dataset.value);
      return;
    }
    // Leave ordinary clicks to the browser. Never replay across project switches.
    if (row.contains(event.target) || !list.contains(event.target) ||
        event.clientX < rect.left || event.clientX >= rect.right ||
        event.clientY < rect.top || event.clientY >= rect.bottom) return;
    const current = list.querySelector(rowSelector(row.dataset.action, row.dataset.value));
    if (row.dataset.action === "dir" ? current !== doc.activeElement : row.isConnected) return;
    current?.click();
  }, options);
});
const nameHint = '<small class="grow ellipsis nameHint" style="text-align:center" role="status"></small>';
function nameKeys(list, selector = "button") {
  let query = "", missed = false, timer, hint;
  const reset = () => {
    clearTimeout(timer);
    if (hint) hint.textContent = "";
    hint = null;
    query = "";
    missed = false;
  };
  list.addEventListener("focusout", reset);
  list.addEventListener("pointerdown", reset);
  list.addEventListener("keydown", e => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey ||
        e.target !== list.ownerDocument.activeElement || !e.target.matches(selector)) return;
    let next;
    if (e.key === "Backspace" && !e.shiftKey && query) {
      e.preventDefault();
      next = Array.from(query).slice(0, -1).join("");
      if (!next) return reset();
    } else if (Array.from(e.key).length === 1 && e.key !== " ") {
      // After a miss, Backspace corrects the fragment. Typing starts a fresh one.
      next = (missed ? "" : query) + e.key;
    } else {
      if (e.key !== "Shift") reset();
      return;
    }
    const term = next.toLowerCase();
    let match;
    for (const row of list.querySelectorAll(selector)) {
      if (row.textContent.toLowerCase().includes(term)) {
        match = row;
        break;
      }
    }
    // A focus change clears the previous fragment synchronously.
    match?.focus();
    query = next;
    missed = !match;
    clearTimeout(timer);
    hint = list.parentElement.querySelector(".nameHint");
    hint.textContent = match ? next : list.id === "folders" ? "本页未匹配 · " + next : "未匹配";
    timer = setTimeout(reset, 900);
  });
}
// One Tab stop for the page. Browsing a row never opens the project itself.
function folderKeys(list, initial, parent, moveFocus) {
  nameKeys(list);
  const rows = list.querySelectorAll("button");
  for (const row of rows) row.tabIndex = row === initial ? 0 : -1;
  let selected = initial;
  list.addEventListener("focusin", ({target}) => {
    if (target === selected || !target.matches("button")) return;
    if (selected) selected.tabIndex = -1;
    selected = target;
    selected.tabIndex = 0;
  });
  list.onkeydown = (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const row = e.target;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      if (!e.repeat) browseHost(e.key === "ArrowLeft" ? parent : row.dataset.value);
      return;
    }
    const next = { ArrowDown: row.nextElementSibling, ArrowUp: row.previousElementSibling,
      Home: rows[0], End: rows[rows.length - 1] };
    if (!Object.hasOwn(next, e.key)) return;
    e.preventDefault();
    next[e.key]?.focus();
  };
  if (moveFocus) {
    const target = initial || $("jumpPath");
    target.focus({preventScroll: true});
    target.scrollIntoView({block: "nearest"});
  }
}
let projectMenu = null;
function projectParentPath(path) {
  // A Windows drive or UNC share is a root, not a folder under "C:" or "\\server".
  if (/^[A-Za-z]:[\\/]$/.test(path) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(path)) return path;
  const sep = path.startsWith("/") || !path.includes("\\") ? "/" : "\\";
  const dir = path.replace(sep === "/" ? /\/+$/ : /\\+$/, "");
  const at = dir.lastIndexOf(sep);
  if (at < 0) return path;
  if (at === 0 || (at === 2 && /^[A-Za-z]:/.test(dir))) return dir.slice(0, at + 1);
  return dir.slice(0, at);
}
function projectChildPath(parent, name) {
  const sep = parent.startsWith("/") || !parent.includes("\\") ? "/" : "\\";
  return parent + (parent.endsWith(sep) ? "" : sep) + name;
}
function closeProjectMenu(restore = false) {
  const state = projectMenu;
  if (!state) return;
  projectMenu = null;
  clearTimeout(state.timer);
  state.controller.abort();
  state.box.remove();
  state.button.setAttribute("aria-expanded", "false");
  if (restore && state.button.isConnected) state.button.focus({ preventScroll: true });
}
function positionProjectMenu(state) {
  const rect = state.button.getBoundingClientRect();
  const box = state.box;
  box.style.left = Math.max(8, Math.min(rect.left, innerWidth - box.offsetWidth - 8)) + "px";
  box.style.top = rect.bottom + 5 + "px";
  box.style.maxHeight = Math.max(120, innerHeight - rect.bottom - 16) + "px";
}
function renderProjectMenu(state, data) {
  const { root, items, offset = 0, total = items.length } = data;
  const parent = projectParentPath(root);
  const rows = items.filter(([, dir]) => dir).map(([name]) => {
    const path = projectChildPath(root, name);
    const selected = state.host === w.host && path === w.root;
    return btn("projectBrowse", name, selected ? "FolderOpen" : "Folder",
      "projectChoice projectMenuRow" + (selected ? " on" : ""), "浏览 " + path, path, "ChevronRight");
  });
  const end = offset + rows.length;
  state.content.innerHTML =
    '<div class="projectMenuRows">' +
      (parent !== root ? btn("projectBrowse", "..", "ArrowLeft", "projectChoice", "上一级", parent) : "") +
      (rows.join("") || cap("没有子目录")) +
    '</div>' +
    (total > directoryPage ? '<div class="projectMenuFoot">' +
      (offset ? btn("projectMenuPage", "", "ArrowLeft", "", "上一页", offset - directoryPage) : "") +
      '<small class="grow">' + (offset + 1) + '–' + end + ' / ' + total + '</small>' +
      (end < total ? btn("projectMenuPage", "", "ArrowRight", "", "下一页", end) : "") +
    '</div>' : "");
  const current = state.content.querySelector(".projectChoice.on");
  current?.setAttribute("aria-current", "true");
  current?.scrollIntoView({ block: "nearest" });
}
async function loadProjectMenu(state, root, { offset = 0, open = false, anchor, typing = false } = {}) {
  clearTimeout(state.timer);
  if (state.host === null) {
    if (!root) return state.input.focus();
    return projectLocation(state, root);
  }
  if (open && state.opening === root) return;
  state.opening = open ? root : null;
  const seq = ++state.seq;
  const stale = () => projectMenu !== state || state.seq !== seq || w !== state.workspace;
  const { host, input, content } = state;
  if (!root) {
    content.innerHTML = cap("请输入文件夹路径");
    return;
  }
  if (open && host === w.host && root === w.root) return closeProjectMenu(true);
  if (!typing) {
    input.value = root;
    input.focus({ preventScroll: true });
    input.scrollLeft = input.scrollWidth;
  }
  content.innerHTML = cap(open ? "正在打开工程…" : "正在读取目录…");
  try {
    if (open) {
      // The project tree needs files too. Never reuse the directory-only page.
      await enter({ host, root }, stale);
      return;
    }
    const readPage = (options = {}) =>
      api({ host, root }, "ls", "", { limit: directoryPage, dirsOnly: true, ...options });
    const data = await readPage(offset ? { offset, revision: state.revision } : anchor ? { anchor, fallback: true } : {});
    if (stale()) return;
    state.revision = data.revision;
    state.root = data.root;
    if (!typing) {
      input.value = data.root;
      input.scrollLeft = input.scrollWidth;
    }
    renderProjectMenu(state, data);
  } catch (error) {
    if (stale()) return;
    content.innerHTML = '<div class="projectMenuError">' + esc(error?.message || error) + '</div>' +
      btn(open ? "projectDir" : "projectMenuRefresh", "重试", "RefreshCw", "", "重试", root);
  } finally {
    if (seq === state.seq) state.opening = null;
  }
}
// Keep the directory list, path entry and host selection under the same button.
async function projectLocation(state, host) {
  clearTimeout(state.timer);
  const seq = ++state.seq;
  if (state.host != null && state.root) state.paths.set(state.host, state.root);
  state.host = host;
  state.root = null;
  state.opening = null;
  const choosingHost = host === null;
  const prompt = choosingHost ? "SSH 别名或 user@host" : "工程目录";
  state.box.querySelector(".projectMenuHead").innerHTML =
    (!choosingHost && host !== w.host ? '<small class="projectHost ellipsis">' + esc(host || "本机") + '</small>' : "") +
    '<input id="projectPath" aria-label="' + prompt + '" placeholder="' + prompt + '" spellcheck="false" autocomplete="off">' +
    (choosingHost ? "" : btn("projectMenuRefresh", "", "RefreshCw", "", "读取路径下的目录")) +
    btn("projectDir", choosingHost ? "连接" : "确定", "", "primary", choosingHost ? "连接" : "打开当前路径") +
    btn("projectLocation", host === "" ? "显示远程" : "显示本地");
  const input = state.input = $("projectPath");
  input.focus({preventScroll:true});
  if (choosingHost) {
    state.content.innerHTML = "";
    try {
      const aliases = await sshAliases();
      if (projectMenu !== state || seq !== state.seq) return;
      state.content.innerHTML = '<div class="projectMenuRows">' + aliases.map(name =>
        btn("projectHost", name, "Server", "projectChoice", name, name)).join("") + '</div>';
    } catch (error) {
      if (projectMenu === state && seq === state.seq) state.content.innerHTML = cap(error?.message || error);
    }
    return;
  }
  input.title = (host || "本机") + " · 输入路径后按回车浏览，点击确定打开";
  input.oninput = event => {
    ++state.seq;
    state.opening = null;
    clearTimeout(state.timer);
    state.content.innerHTML = "";
    if (!event.isComposing)
      state.timer = setTimeout(() => loadProjectMenu(state, input.value.trim(), { typing:true }), 400);
  };
  const root = state.paths.get(host) || "~";
  const anchor = host === w.host && root !== w.root && root === projectParentPath(w.root) ? base(w.root) : undefined;
  return loadProjectMenu(state, root, { anchor });
}
function projectMenuKeys(event, state) {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
  const { input, content } = state;
  const target = event.target;
  const key = event.key;
  if (target === input && key === "Enter") {
    event.preventDefault();
    if (!event.repeat) loadProjectMenu(state, input.value.trim());
    return;
  }
  if (target !== input && !target.matches(".projectChoice")) return;
  const rows = [...content.querySelectorAll(".projectChoice")];
  const index = rows.indexOf(target);
  let next;
  if (key === "ArrowDown") next = rows[index + 1];
  else if (key === "ArrowUp") next = index < 0 ? rows.at(-1) : rows[index - 1] || input;
  else if (target === input) return;
  else if (key === "Home") next = rows[0];
  else if (key === "End") next = rows.at(-1);
  else if (key === "Enter" && target.matches(".projectMenuRow")) {
    if (!event.repeat) loadProjectMenu(state, target.dataset.value, { open: true });
  }
  else if (state.host !== null && (key === "ArrowLeft" || key === "ArrowRight")) {
    if (!event.repeat) loadProjectMenu(state, key === "ArrowLeft" ? projectParentPath(state.root) : target.dataset.value);
  } else return;
  event.preventDefault();
  next?.focus();
}
function projects() {
  const button = $("top").querySelector('[data-action="projects"]');
  if (!w || !button) return openForm(false);
  if (projectMenu) return closeProjectMenu(true);
  nextTabRequest();
  const box = document.createElement("div");
  box.id = "projectMenu";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "切换工程目录");
  box.innerHTML = '<div class="projectMenuHead"></div><div class="projectMenuContent" aria-live="polite"></div>';
  document.body.append(box);
  const root = projectParentPath(w.root);
  const state = projectMenu = {
    button, box, workspace: w, paths: new Map([[w.host, root]]), seq: 0,
    controller: new AbortController(), content: box.querySelector(".projectMenuContent"),
  };
  button.setAttribute("aria-expanded", "true");
  positionProjectMenu(state);
  const { signal } = state.controller;
  const dismiss = (event) => {
    if (!box.contains(event.target) && !button.contains(event.target)) closeProjectMenu();
  };
  document.addEventListener("pointerdown", dismiss, { capture: true, signal });
  document.addEventListener("focusin", dismiss, { signal });
  window.addEventListener("resize", () => positionProjectMenu(state), { signal });
  box.onkeydown = event => projectMenuKeys(event, state);
  return projectLocation(state, w.host);
}
// Keep only the latest unsent choice per host. Explicit opens stay independent
// of previews, so rapid stepping cannot delay a pinned choice in the UI.
const previewReads = new Map(), fileReads = new Map(), directReads = new Map();
function readChoice(reads, x, path, current, options = {}, queuedAt = performance.now()) {
  const active = reads.get(x.host);
  if (active) {
    active.next?.resolve(null);
    active.next = null;
    if (active.x === x && active.path === path && active.options.scope === options.scope &&
        active.options.allowExternalLink === options.allowExternalLink &&
        active.options.expectedLink === options.expectedLink && !active.stale) return active.promise;
    return new Promise((resolve) => { active.next = { x, path, current, options, queuedAt, resolve }; });
  }
  const queueWaitMs = Math.floor(performance.now() - queuedAt);
  if (queueWaitMs >= 25000) return Promise.reject(new Error("文件读取超时，请重试"));
  const job = { x, path, options, next: null };
  job.promise = api(x, "read", path, { ...options, queueWaitMs }).finally(() => {
    reads.delete(x.host);
    const next = job.next;
    if (!next) return;
    next.resolve(next.x === w && next.current()
      ? readChoice(reads, next.x, next.path, next.current, next.options, next.queuedAt) : null);
  });
  reads.set(x.host, job);
  return job.promise;
}
const fileTabLimit = 8;
function fileSlot(x, preview, dropped) {
  if (dropped) return;
  const files = x.tabs.filter(t => t.path);
  const reusable = preview && files.find(t => t.preview && !t.dirty && !t.busy);
  return reusable || files[fileTabLimit - 1];
}
async function openFile(path, {
  line = 0, column = 1, force = false, track = false, preview = false, loaded = null, result = null,
  allowExternalLink = false, showReadError = allowExternalLink, headOnly = false, dropped = false, resuming = false,
} = {}) {
  const x = w,
    seq = nextTabRequest();
  let f = x.tabs.find((a) => a.path === path);
  if (force && f?.busy) throw Error("正在保存，请稍后重新读取");
  if (f && force && f.dirty)
    throw Error("有未保存修改，请先复制草稿或放弃修改后再打开");
  const previous = f;
  if (f?.lazy && !line && !result) {
    line = f.cursor.lineNumber;
    column = f.cursor.column;
  }
  if (!f || f.lazy || force) {
    let data = loaded;
    if (!data) {
      watchRead(seq, x, path, result?.position);
      pendingRead.resuming = resuming;
      try {
        const options = allowExternalLink ? { allowExternalLink } :
          f?.externalLink ? { expectedLink: f.externalLink } : {};
        if (headOnly) options.view = "head";
        data = x.host && !force
          ? await readChoice(preview ? previewReads : fileReads, x, path, () => seq === tabSeq, options)
          : await api(x, "read", path, options);
      } catch (error) {
        if (x !== w || seq !== tabSeq) return;
        if ((!showReadError && !f?.problem && !f?.lazy) || f?.m) throw error;
        data = { problem: "failed", detail: String(error?.message || error).slice(0, 500), externalLink: f?.externalLink };
      } finally {
        clearReadStatus(seq);
      }
    }
    if (x !== w || seq !== tabSeq) return;
    if (f && (!x.tabs.includes(f) || f.m?.isDisposed())) return;
    if (f?.busy || f?.dirty) throw Error("文件正在编辑，已取消重新读取");
    let txt = data.text ?? "",
      cr = txt.includes("\r\n"),
      mixed = cr && txt.replaceAll("\r\n", "").includes("\n");
    const extension = path.split(".").pop().toLowerCase();
    const lang = langForPath(path);
    const m = data.problem ? undefined : monaco.editor.createModel(txt, data.truncated ? "plaintext" : lang);
    f = {
      path,
      title: base(path),
      m,
      cursor: previous?.cursor,
      hash: data.hash,
      externalLink: data.externalLink,
      problem: data.problem,
      size: data.size,
      detail: data.detail,
      truncated: data.truncated,
      ro: !m || data.truncated || data.readonly || data.link || mixed || /\r(?!\n)/.test(txt),
      saved: m?.getAlternativeVersionId(),
      preview: previous ? previous.preview : preview,
    };
    if (previous) {
      if (previous.hash && previous.hash === f.hash) {
        f.wrapSearch = previous.wrapSearch;
        f.searchPosition = previous.searchPosition;
      }
      if (m && previous.m) f.view = ed.getModel() === previous.m ? ed.saveViewState() : previous.view;
      x.tabs.splice(x.tabs.indexOf(previous), 1, f);
      for (const entry of [...back, ...forward]) if (entry.file === previous) entry.file = f;
      previous.m?.dispose();
    }
    m?.onDidChangeContent(() => {
      const dirty = m.getAlternativeVersionId() !== f.saved;
      if (dirty === !!f.dirty) return;
      f.dirty = dirty;
      if (!dirty && f.gutter && x === w && f === w.file) syncSourceGutter(x, f);
      if (dirty) f.preview = false;
      gitPanel.editState(x);
      if (w === x) {
        tabs();
        footer();
      }
    });
  }
  if (track && (x.file || !preview) && (x.file !== f || line)) rememberFile();
  if (!previous) {
    // Choose the slot only once the read has succeeded and is still current.
    const replace = fileSlot(x, preview, dropped);
    if (replace && (replace.dirty || replace.busy)) {
      // Keep the draft or pending save intact immediately after the reusable slot.
      x.tabs.splice(x.tabs.indexOf(replace), 0, f);
    } else if (replace) {
      x.tabs.splice(x.tabs.indexOf(replace), 1, f);
      // Keep only a path and editor position. Re-read on history navigation.
      for (const entry of [...back, ...forward]) {
        if (entry.file !== replace) continue;
        entry.previewPath = replace.path;
        entry.reopenAsPreview = replace.preview;
        entry.externalPreview = !!replace.externalLink;
        entry.file = null;
      }
      replace.m?.dispose();
    } else x.tabs.push(f);
    for (const entry of [...back, ...forward]) {
      if (entry.w === x && entry.previewPath === path) {
        delete entry.previewPath;
        entry.file = f;
      }
    }
  } else if (!preview && !force) f.preview = false;
  if (!resuming && !dock.visible("source")) dock.show("source");
  showFile(f, line, column, result);
  if (f.problem) return false;
  if (previous && previous.hash !== f.hash) clearStaleSelection();
  return true;
}
async function save() {
  const x = w,
    f = x?.file;
  if (!f || f.ro || (!f.dirty && !f.busy)) return;
  const version = f.m.getAlternativeVersionId();
  if (f.pending?.version === version || (!f.pending && f.writing === version)) return;
  // Keep the latest explicit save. Later typing stays in the editor.
  f.pending = {
    version,
    text: f.m.getValue(monaco.editor.EndOfLinePreference.TextDefined, true),
  };
  if (f.busy) return;
  const source = address(x) + " / " + f.path;
  let wrote = false;
  f.busy = true;
  gitPanel.editState(x);
  try {
    while (f.pending) {
      const next = f.pending;
      f.pending = null;
      f.writing = next.version;
      if (next.version === f.saved) continue;
      f.hash = await api(x, "save", f.path, { hash: f.hash, text: next.text });
      for (const reads of [previewReads, fileReads, directReads]) {
        const active = reads.get(x.host);
        if (active?.x === x && active.path === f.path) active.stale = true;
      }
      wrote = true;
      f.blame = null;
      f.saved = next.version;
      f.dirty = f.m.getAlternativeVersionId() !== f.saved;
      if (x === w) {
        tabs();
        footer();
        if (f.blameOn && x.file === f) loadFileBlame(x, f);
      }
    }
    notify((f.dirty ? "已保存上一版，仍有未保存修改 · " : "已保存 · ") + source, true);
  } catch (e) {
    notify("保存失败 · " + source + "\n" + String(e?.message || e), true);
  } finally {
    f.pending = null;
    f.writing = null;
    f.busy = false;
    gitPanel.editState(x);
    if (wrote) {
      if (f.gutter && !f.m.isDisposed()) setSourceGutter(f, "");
      if (x.git && pendingRead?.scan === x.git) nextTabRequest();
      if (x === w && (isGitShown() || x.host || x.git)) {
        if (!gitPanel.refreshFile(x, f.path)) gitPanel.scan(x);
      } else if (!x.gitWrite) {
        if (x.git) gitPanel.stop(x, x.git);
        x.git = null;
        if (x === w) footer();
      }
    }
  }
}
function adjustFontSize(delta) {
  const next = delta === 0 ? 16 : Math.min(24, Math.max(11, editorFontSize + delta));
  if (next === editorFontSize) return;
  editorFontSize = next;
  put("editorFontSize", editorFontSize);
  ed.updateOptions({ fontSize: editorFontSize, lineHeight: Math.round(editorFontSize * 1.625) });
  diffEd?.updateOptions({ fontSize: editorFontSize, lineHeight: Math.round(editorFontSize * 1.625) });
  const termSize = Math.max(11, editorFontSize - 1);
  for (const s of sessions) {
    if (s.removed || !s.term) continue;
    s.term.options.fontSize = termSize;
    if (dock.visible("shell") && shell === s) s.fit.fit();
  }
  if (serial?.term) {
    serial.term.options.fontSize = termSize;
    logs.serial.fit();
  }
  notify("字体大小：" + editorFontSize + "px");
}
function toggleWordWrap() {
  editorWordWrap = !editorWordWrap;
  put("editorWordWrap", editorWordWrap);
  if (w?.file?.m && !w.file.problem) {
    ed.updateOptions({
      wordWrap: editorWordWrap || w.file.wrapSearch || w.file.m.getLanguageId() === "markdown" ? "on" : "off",
    });
  }
  diffEd?.updateOptions({ wordWrap: editorWordWrap ? "on" : "off" });
  notify(editorWordWrap ? "已开启自动换行 (Alt+Z)" : "已关闭自动换行 (Alt+Z)");
}
function gotoLineDialog() {
  const f = w?.file;
  const targetEd = activeEditor();
  const targetModel = f?.fullDiffActive ? f.fullDiff?.modified : f?.m;
  if (!targetModel || f.problem) return;
  const maxLine = targetModel.getLineCount();
  const cur = targetEd.getPosition()?.lineNumber || 1;
  form(
    "跳转到行",
    "<p>" + esc(f.path || f.title) + " · 共 " + maxLine + " 行（支持 <code>行号</code> 或 <code>行号:列号</code>）</p>" +
      field("pos", "行号 / 位置", "例如 42 或 42:10", String(cur)),
    "跳转",
    (d) => {
      const m = /^\s*(\d+)(?:\s*[:：,，]\s*(\d+))?\s*$/.exec(String(d.pos || ""));
      if (!m) {
        notify("请输入有效行号，例如 42 或 42:10");
        return false;
      }
      const lineNumber = Math.min(maxLine, Math.max(1, Number(m[1])));
      const column = Math.max(1, Number(m[2] || 1));
      rememberFile();
      const pos = targetModel.validatePosition({ lineNumber, column });
      targetEd.setPosition(pos);
      targetEd.revealPositionInCenter(pos);
      footer();
      dialog.addEventListener("close", () => queueMicrotask(() => targetEd.focus()), { once: true });
    },
  );
  const inp = dialog.querySelector('input[name="pos"]');
  inp?.select();
}
async function stepBuildIssue(delta) {
  const listTasks = projectTasks();
  const t = (active?.issues?.length ? active : listTasks.find((x) => x.issues?.length)) || null;
  if (!t?.issues?.length) return notify("当前工程编译输出暂无可跳转的报错或警告");
  const errOnly = logs.build.issuesFilter();
  const errs = t.issues.filter((x) => x.error);
  const pool = errOnly && errs.length ? errs : t.issues;
  const next =
    t.issueCursor == null
      ? delta > 0
        ? 0
        : pool.length - 1
      : (t.issueCursor + delta + pool.length) % pool.length;
  t.issueCursor = next;
  const item = pool[next];
  await jump(item.line, t);
  notify("编译诊断 " + (next + 1) + " / " + pool.length + " · " + item.path + ":" + item.row);
}
function closeTab(i, discard = false) {
  const owner = w,
    f = owner.tabs[i];
  nextTabRequest();
  if (!f) return;
  if (f.busy) return notify("正在保存，请稍后关闭文件");
  if (f.dirty && !discard) {
    // Escape and Cancel should return typing to the editor, not the close button.
    ed.focus();
    return form(
      "放弃未保存的修改？",
      "<p>" + esc(f.path) + "</p>",
      "放弃修改",
      () => {
        // Release the modal before showFile focuses the next editor model.
        dialog.close();
        if (w === owner && owner.tabs.includes(f))
          closeTab(owner.tabs.indexOf(f), true);
      },
    );
  }
  forgetFile(f);
  w.tabs.splice(i, 1);
  gitPanel.editState(w);
  if (w.file === f) {
    const next = w.tabs[i] || w.tabs.at(-1);
    if (next?.lazy) showFile(null);
    showFile(next);
  } else ed.focus();
  disposeFullDiff(f);
  f.m?.dispose();
  tabs();
  head();
}
function forgetFile(f) {
  back = back.filter((entry) => entry.file !== f);
  forward = forward.filter((entry) => entry.file !== f);
}
function gitOverviewColors() {
  const css = getComputedStyle(document.body);
  return {
    added: css.getPropertyValue("--git-add-edge").trim() || "#52d889",
    deleted: css.getPropertyValue("--git-del-edge").trim() || "#ff6d7a",
  };
}
function gitHunkLabel(f) {
  const hunks = f?.gutterHunks;
  if (!hunks?.length) return "";
  const line = ed.getPosition()?.lineNumber || 0;
  const idx = hunks.findIndex(h => line >= h.line && line <= h.end);
  return (idx >= 0 ? (idx + 1) + "/" : "") + hunks.length + " 处修改";
}
function setSourceGutter(f, diff) {
  const marks = [], hunks = [], model = f.m;
  const stickiness = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;
  const colors = gitOverviewColors();
  const lanes = monaco.editor.OverviewRulerLane;
  const prevCount = f.gutterHunks?.length || 0;
  for (const {line, added, deleted} of sourceRanges(diff, model)) {
    const clamped = Math.min(line, model.getLineCount());
    const end = added ? line + added - 1 : clamped;
    const prev = hunks.at(-1);
    if (prev && clamped <= prev.end) {
      prev.end = Math.max(prev.end, end);
      prev.added += added;
      prev.deleted += deleted;
    } else {
      hunks.push({ line: clamped, end, added, deleted });
    }
    if (added) {
      marks.push({
        range: new monaco.Range(line, 1, end, model.getLineMaxColumn(end)),
        options: {
          stickiness,
          lineNumberClassName: "gitSourceNumber",
          linesDecorationsClassName: "gitSourceAdded",
          linesDecorationsTooltip: "工作区新增 " + added + " 行",
          overviewRuler: {
            color: colors.added,
            position: deleted ? lanes.Left : lanes.Full,
          },
        },
      });
    }
    if (deleted) {
      const tail = clamped < line;
      const column = tail ? model.getLineMaxColumn(clamped) : 1;
      marks.push({
        range: new monaco.Range(clamped, column, clamped, column),
        options: {
          stickiness,
          linesDecorationsClassName: tail ? "gitSourceDeletedEnd" : "gitSourceDeleted",
          linesDecorationsTooltip: "此处删除 " + deleted + " 行",
          overviewRuler: {
            color: colors.deleted,
            position: added ? lanes.Right : lanes.Full,
          },
          zIndex: 2,
        },
      });
    }
  }
  f.gutterIds = model.deltaDecorations(f.gutterIds || [], marks);
  f.gutterDiff = marks.length ? diff : "";
  f.gutterHunks = hunks;
  if (w?.file === f && (prevCount !== hunks.length || hunks.length > 0)) renderCrumb(f);
}
function refreshSourceGutters() {
  for (const x of workspaces.values()) {
    for (const f of x.tabs) {
      if (f.gutterDiff && f.m && !f.m.isDisposed()) setSourceGutter(f, f.gutterDiff);
    }
  }
}
function stepGitChange(step) {
  const f = w?.file, hunks = f?.gutterHunks;
  if (!f?.m || !hunks?.length) return;
  const cur = ed.getPosition()?.lineNumber || 1;
  let idx = hunks.findIndex(h => cur >= h.line && cur <= h.end);
  if (idx >= 0) {
    idx = (idx + step + hunks.length) % hunks.length;
  } else if (step > 0) {
    idx = hunks.findIndex(h => h.line > cur);
    if (idx < 0) idx = 0;
  } else {
    for (idx = hunks.length - 1; idx >= 0; idx--) {
      if (hunks[idx].line < cur) break;
    }
    if (idx < 0) idx = hunks.length - 1;
  }
  const target = hunks[idx];
  rememberFile();
  const pos = f.m.validatePosition({ lineNumber: target.line, column: 1 });
  ed.setPosition(pos);
  ed.revealPositionInCenter(pos);
  ed.focus();
  footer();
}

// Reuse the verified patch on a jump. Only re-read an opted-in file when
// a subsequent complete status replaces its repository snapshot.
async function syncSourceGutter(x, f, r = x.git?.repos.find(repo => repo.path === f.gutter.repo)) {
  const state = f.gutter, g = x.git;
  if (!r || r.path !== state.repo || g.stopped || r.loading || x.gitWrite || f.busy) return;
  if (r.error || r.warning) return setSourceGutter(f, "");
  if (!r.done || state.version === r.statusVersion) return;
  setSourceGutter(f, "");
  if (f.dirty) return;
  const file = r.items.find(a => a.name === state.name);
  const version = r.statusVersion;
  state.version = version;
  if (!file || !/[MRTC]/.test(file.state[1]) || file.state.includes("U")) return;
  const opts = {stage:false, name:file.name, old:file.old, state:file.state};
  const saved = f.saved;
  try {
    const diff = await g.reads.diff(r.path, opts, () => api(x, "diff", r.path, {...opts, prefetch:true})).fresh;
    if (x.git !== g || g.stopped || f.m.isDisposed() || state !== f.gutter || state.version !== version ||
        r.statusVersion !== version || f.saved !== saved) return;
    if (f.dirty || f.busy || r.error || r.warning) {
      state.version = null;
      return;
    }
    setSourceGutter(f, diff);
  } catch {
    // The file stays editable even when a background refresh fails.
    if (state.version === version) state.version = null;
  }
}
// A commit can contain multiple patches with independent line numbering.
function patchTarget(model, cursor, block = null) {
  let line = 0, first = true, lastTarget = null;
  const totalLines = block?.end ?? model.getLineCount();
  for (let i = block?.hunk ?? 1; i <= totalLines; i++) {
    const text = model.getLineContent(i);
    const header = hunkHeader.exec(text);
    if (header) {
      line = newSideStart(header);
      first = cursor <= i;
    } else if (line) {
      // Unified diffs usually end with a trailing newline, leaving an empty final line.
      if (i === totalLines && !text) break;
      const sign = text[0];
      if (sign === "\\") continue; // Git's missing-newline marker.
      if (text && ![" ", "+", "-"].includes(sign)) break;
      const changed = sign === "+" || sign === "-";
      // Only look ahead from the chosen deletion, not every line of a large removed block.
      const selected = first ? changed : i >= cursor;
      const candidate = { line, expected: sign === "-" ? null : text.slice(1) };
      if (changed) lastTarget = candidate;
      if (selected) {
        if (sign === "-") {
          let next = i + 1;
          while (next <= totalLines && /^[-\\]/.test(model.getLineContent(next))) next++;
          if (next <= totalLines && model.getLineContent(next).startsWith("+"))
            candidate.expected = model.getLineContent(next).slice(1);
        }
        return candidate;
      }
      if (sign !== "-") line++;
    }
  }
  return lastTarget;
}
function openOutline(x, f, button) {
  if (!x || !f?.m || f.problem || f.m.getLanguageId() === "git-patch") return;
  const pop = openGitPopup(x, x.git, button, "筛选函数 / 结构体 / DTS 节点…", f, () => ed.focus());
  if (!pop) return;
  const { input, list, hint } = pop;
  const symbols = extractOutline(f.m.getValue(), f.path || f.title || "");
  const cursorLine = ed.getPosition()?.lineNumber || 1;
  hint.textContent = symbols.length
    ? base(f.path || f.title || "") + " · 共 " + symbols.length + " 个符号（回车跳转）"
    : "当前文件未识别到函数、结构体或节点";
  function render() {
    const term = input.value.trim().toLowerCase();
    const visible = symbols.filter(
      (s) => !term || s.name.toLowerCase().includes(term) || s.kind.toLowerCase().includes(term),
    );
    let activeIdx = -1;
    for (let i = 0; i < visible.length; i++) {
      if (visible[i].line <= cursorLine) activeIdx = i;
    }
    const shown = visible.slice(0, 300);
    list.innerHTML =
      shown
        .map((s, i) =>
          item(
            "outlineJump",
            s.name,
            s.kind + (s.detail ? " · " + s.detail : "") + " · 第 " + s.line + " 行",
            "FileCode2",
            String(s.line),
            i === activeIdx ? "chosen" : "",
          ),
        )
        .join("") +
      (visible.length > shown.length ? cap("仅显示前 " + shown.length + " 项（共 " + visible.length + " 项），请输入关键词筛选") : "") ||
      cap(symbols.length ? "没有匹配的符号" : "暂无可跳转的大纲项");
    if (!term) list.querySelector(".chosen")?.scrollIntoView({ block: "nearest" });
  }
  input.oninput = render;
  render();
}

function pickCommitFile(f) {
  const pop = openGitPopup(w, w.git, $("crumb").querySelector('[data-action="gitSource"]'), "查找本次提交中的源码", f);
  if (!pop) return;
  const {input, list} = pop;
  function render() {
    const term = input.value.trim().toLowerCase();
    list.innerHTML = f.source.files.map(({path}, i) => {
      if (!path.toLowerCase().includes(term)) return "";
      return item("commitFile", base(path), path, "FileCode2", i);
    }).join("") || cap("没有匹配的源码文件");
  }
  input.oninput = render;
  render();
}

async function resolveFileRepo(x, filePath) {
  const known = x.git?.repos?.length ? new Set(x.git.repos.map(r => r.path)) : null;
  let repoPath = known ? matchAncestor(known, filePath) : null;
  if (!repoPath) {
    x.repoHints ??= new Map();
    if (x.repoHints.has(filePath)) {
      repoPath = x.repoHints.get(filePath);
    } else {
      const found = await api(x, "repos", "", { hints: [filePath] });
      repoPath = matchAncestor(new Set(found?.dirs || []), filePath) || "";
      x.repoHints.set(filePath, repoPath);
    }
  }
  if (!repoPath) throw Error("当前文件不在已识别的 Git 仓库内");
  const relFile = repoPath === "." ? filePath : filePath.slice(repoPath.length + 1);
  return { repoPath, relFile };
}

async function openFileCommit(x, repoPath, commitId, relFile = null) {
  const seq = nextTabRequest();
  const g = x.git;
  const label = commitId.slice(0, 8) + " · " + (relFile ? base(relFile) : (repoPath === "." ? project(x) : repoPath));
  const payload = relFile ? { commit: commitId, file: relFile } : { commit: commitId };
  const text = await api(x, "show", repoPath, payload);
  if (x !== w || seq !== tabSeq) return;
  preview(x, label, text, seq, x.git, repoPath, commitSources(text, repoPath), { commit: commitId });
}

async function openFileHistory(x, f, button) {
  if (!x || !f?.path || f.repo || f.problem || f.externalLink) return;
  const pop = openGitPopup(x, x.git, button, "筛选本文件提交历史", f);
  if (!pop) return;
  const { input, list, hint, valid } = pop;
  hint.textContent = "正在读取文件提交历史…";
  let repoPath = "", relFile = "", rows = [], more = false, tip = "", loadingMore = false;
  function render() {
    if (!valid()) return;
    const term = input.value.trim().toLowerCase();
    const visible = rows.filter(r => !term || r.join(" ").toLowerCase().includes(term));
    list.innerHTML = visible.map((r) =>
      item("fileHistoryCommit", r[3] || "(无提交说明)", r[0].slice(0, 8) + " · " + r[1] + " · " + r[2], "History",
        JSON.stringify([repoPath, r[0], relFile]))
    ).join("") +
      (more && !term ? btn("fileHistoryMore", loadingMore ? "正在加载…" : "加载更多历史", "ChevronDown", "row") : "") ||
      cap(rows.length ? "没有匹配的提交" : "该文件尚无提交记录");
    const moreBtn = list.querySelector('[data-action="fileHistoryMore"]');
    if (moreBtn) {
      moreBtn.disabled = loadingMore;
      moreBtn.onclick = async (e) => {
        e.stopPropagation();
        if (loadingMore || !more || !valid()) return;
        loadingMore = true;
        render();
        try {
          const next = await api(x, "history", repoPath, { file: relFile, limit: 41, skip: rows.length, tip });
          if (!valid()) return;
          more = next.length > 40;
          rows = rows.concat(next.slice(0, 40).map((s) => {
            const cols = s.split("\t");
            return [cols[0], cols[1], cols[2], cols.slice(3).join(" ")];
          }));
          hint.textContent = relFile + " · 已加载 " + rows.length + " 条提交";
        } catch (err) {
          if (valid()) hint.textContent = "加载失败 · " + (err?.message || err);
        } finally {
          loadingMore = false;
          render();
        }
      };
    }
  }
  input.oninput = render;
  try {
    const resolved = await resolveFileRepo(x, f.path);
    if (!valid()) return;
    repoPath = resolved.repoPath;
    relFile = resolved.relFile;
    const raw = await api(x, "history", repoPath, { file: relFile, limit: 41 });
    if (!valid()) return;
    more = raw.length > 40;
    rows = raw.slice(0, 40).map((s) => {
      const cols = s.split("\t");
      return [cols[0], cols[1], cols[2], cols.slice(3).join(" ")];
    });
    tip = rows[0]?.[0] || "";
    hint.textContent = relFile + " · " + (rows.length ? "共 " + rows.length + (more ? "+" : "") + " 条提交" : "尚无提交记录");
    render();
  } catch (err) {
    if (valid()) {
      hint.textContent = String(err?.message || err);
      list.innerHTML = cap("无法读取文件提交历史");
    }
  }
}

function clearBlameDecorations(f) {
  if (f?.m && f.blameIds?.length) {
    f.blameIds = f.m.deltaDecorations(f.blameIds, []);
  }
}

function renderBlame(f) {
  const bar = $("blameBar");
  if (!bar) return;
  if (!f || !f.blameOn || !f.m || f.problem || f !== w?.file) {
    clearBlameDecorations(f);
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  bar.hidden = false;
  if (f.blameLoading) {
    clearBlameDecorations(f);
    bar.innerHTML = ICONS.GitGraph + '<span>正在加载 Git Blame 归责信息…</span>' + fill +
      btn("closeBlame", "", "X", "", "关闭 Blame");
    return;
  }
  if (!f.blame || !f.blame.lines?.length) {
    clearBlameDecorations(f);
    bar.innerHTML = ICONS.GitGraph + '<span>当前文件暂无 Git Blame 数据</span>' + fill +
      btn("closeBlame", "", "X", "", "关闭 Blame");
    return;
  }
  const line = ed.getPosition()?.lineNumber || 1;
  const idx = f.blame.lines[line - 1];
  const entry = idx != null ? f.blame.commits[idx] : null;
  if (!entry) {
    clearBlameDecorations(f);
    bar.innerHTML = ICONS.GitGraph + '<span>第 ' + line + ' 行 · 尚未提交或超出基线范围</span>' + fill +
      btn("closeBlame", "", "X", "", "关闭 Blame");
    return;
  }
  const [hash, author, date, summary] = entry;
  const short = hash.slice(0, 8);
  const inlineText = "   · " + (author || "未知作者") + " · " + (date || "") + (summary ? " · " + summary : "");
  const maxCol = f.m.getLineMaxColumn(Math.min(line, f.m.getLineCount()));
  f.blameIds = f.m.deltaDecorations(f.blameIds || [], [{
    range: new monaco.Range(line, maxCol, line, maxCol),
    options: {
      after: { content: inlineText, inlineClassName: "blameInline" },
      stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
    },
  }]);
  bar.innerHTML =
    ICONS.GitGraph +
    btn("blameCommit", short, "", "blameHash", "查看提交 " + short + " 详情",
      JSON.stringify([f.blame.repoPath, hash, f.blame.relFile])) +
    '<span>' + esc((author || "未知作者") + (date ? " · " + date : "")) + '</span>' +
    '<span class="blameSummary ellipsis" title="' + esc(summary || "") + '">' + esc(summary || "(无提交说明)") + '</span>' +
    fill +
    (f.dirty ? '<span class="blameNote">有未保存修改</span>' : "") +
    btn("closeBlame", "", "X", "", "关闭 Blame");
}

async function loadFileBlame(x, f) {
  const seq = (f.blameSeq = (f.blameSeq || 0) + 1);
  f.blameLoading = true;
  if (x === w && x.file === f) {
    renderCrumb(f);
    renderBlame(f);
  }
  try {
    const { repoPath, relFile } = await resolveFileRepo(x, f.path);
    const data = await api(x, "blame", repoPath, { file: relFile });
    if (f.blameSeq !== seq || !f.blameOn) return;
    f.blame = { ...data, repoPath, relFile, hash: f.hash };
  } catch (err) {
    if (f.blameSeq !== seq) return;
    f.blameOn = false;
    notify(err?.message || String(err));
  } finally {
    if (f.blameSeq === seq) {
      f.blameLoading = false;
      if (x === w && x.file === f) {
        renderCrumb(f);
        renderBlame(f);
      }
    }
  }
}

async function toggleFileBlame(x, f) {
  if (!x || !f?.path || f.repo || f.problem || f.externalLink) return;
  if (f.blameOn) {
    f.blameSeq = (f.blameSeq || 0) + 1;
    f.blameOn = false;
    f.blameLoading = false;
    clearBlameDecorations(f);
    renderCrumb(f);
    renderBlame(f);
    return;
  }
  f.blameOn = true;
  if (f.blame && f.blame.hash === f.hash) {
    f.blameLoading = false;
    renderCrumb(f);
    renderBlame(f);
    return;
  }
  return loadFileBlame(x, f);
}

function uniqueSourceLine(model, expected) {
  if (!expected.trim()) return 0;
  let match = 0;
  const count = model.getLineCount();
  for (let n = 1; n <= count; n++) {
    if (model.getLineContent(n) !== expected) continue;
    if (match) return 0;
    match = n;
  }
  return match;
}

async function gitSource(f, picked = null) {
  const inFullDiff = !!(f.fullDiffActive && diffEd);
  const cursor = inFullDiff ? (diffEd.getModifiedEditor().getPosition()?.lineNumber || 1) : ed.getPosition().lineNumber;
  const { files, blocks, staged } = f.source;
  let block = picked;
  if (files && !block) {
    block = blocks.find(b => b.stat === cursor || (cursor >= b.start && cursor <= b.end));
    if (block && !block.path) return notify("此项没有可跳转的文本源码");
    if (!block && files.length > 1) return pickCommitFile(f);
    block ??= files[0];
  }
  const path = block?.path || f.source.path;
  const target = inFullDiff
    ? { line: cursor, expected: f.fullDiff?.modified ? f.fullDiff.modified.getLineContent(Math.min(cursor, f.fullDiff.modified.getLineCount())) : null }
    : patchTarget(f.m, cursor, block);
  const existing = w.tabs.find(tab => tab.path === path);
  try {
    const opened = await openFile(path, { track: true });
    if (!opened || w.file?.path !== path || !target) return;
  } catch (error) {
    if (!files) throw error;
    return notify("当前工作区无法打开 " + path + "，文件可能已移动或删除。\n" + (error?.message || error));
  }
  let { line, expected } = target;
  const model = w.file.m;
  if (existing?.dirty || existing?.busy) {
    notify("已打开现有草稿，保留原光标位置");
    return;
  }
  if (!files && !staged) {
    w.file.gutter = {repo:f.repo, name:f.gitMark.name, version:f.source.version};
    setSourceGutter(w.file, f.m.getValue());
    syncSourceGutter(w, w.file);
  }
  if (expected !== null && (line > model.getLineCount() || model.getLineContent(line) !== expected)) {
    if (!files) {
      notify(staged ? "工作区与暂存区内容不同，已打开文件，请核对位置" : "源码与差异内容不同，请刷新后核对位置");
      return;
    }
    // A later commit may have shifted the same line. Only move to an exact, unique match.
    const match = uniqueSourceLine(model, expected);
    if (match) line = match;
    else notify("工作区与该提交的内容不同，已按原行号定位，请核对位置");
  }
  const pos = model.validatePosition({ lineNumber: line, column: 1 });
  ed.setPosition(pos);
  ed.revealPositionInCenter(pos);
  footer();
  if (expected === null) notify("该行已删除，已定位到工作区的相邻位置");
}
function stepGitDiff(step) {
  if (!w?.file?.fullDiffActive || !diffEd) return;
  diffEd.goToDiff(step < 0 ? "previous" : "next");
  diffEd.getModifiedEditor().focus();
  footer();
}
async function loadFullDiff(x, f, targetLine = 0) {
  if (!x || !f?.diffOpts) return;
  const opts = f.diffOpts;
  if (!f.fullDiff) {
    const seq = ++f.fullDiffSeq || (f.fullDiffSeq = 1);
    const data = await api(x, "diff", opts.repo, {
      stage: opts.stage,
      name: opts.name,
      old: opts.old,
      state: opts.state,
      full: true,
    });
    if (x !== w || !x.tabs.includes(f) || f.fullDiffSeq !== seq) return;
    const lang = langForPath(opts.path);
    f.fullDiff = {
      original: monaco.editor.createModel(String(data?.original ?? ""), lang),
      modified: monaco.editor.createModel(String(data?.modified ?? ""), lang),
      originalLabel: data?.originalLabel || (opts.stage ? "HEAD" : "暂存区"),
      modifiedLabel: data?.modifiedLabel || (opts.stage ? "暂存区" : "工作区"),
    };
  }
  f.fullDiffActive = true;
  if (w === x && w.file === f) {
    showFile(f);
    const mod = diffEd.getModifiedEditor();
    const firstHunkLine = targetLine || patchTarget(f.m, 1)?.line || 1;
    const pos = f.fullDiff.modified.validatePosition({ lineNumber: firstHunkLine, column: 1 });
    mod.setPosition(pos);
    mod.revealPositionInCenter(pos);
    mod.focus();
    footer();
  }
}
async function toggleFullDiff() {
  const f = w?.file;
  if (!f?.diffOpts) return;
  if (f.fullDiffActive) {
    gitFullDiff = false;
    put("gitFullDiff", false);
    f.fullDiffActive = false;
    showFile(f);
    ed.focus();
    return;
  }
  gitFullDiff = true;
  put("gitFullDiff", true);
  const targetLine = patchTarget(f.m, ed.getPosition()?.lineNumber || 1)?.line || 0;
  try {
    await loadFullDiff(w, f, targetLine);
  } catch (err) {
    gitFullDiff = false;
    put("gitFullDiff", false);
    f.fullDiffActive = false;
    notify("无法打开全文对比：" + (err?.message || err));
  }
}
function preview(x, title, text, seq, g, repo, source = null, gitMark = null, unverified = false, diffOpts = null) {
  if (x !== w || seq !== tabSeq || x.git !== g) return;
  if (w.file?.path) rememberFile();
  // Only the disposable read-only Git tab can share its model. setValue
  // clears its previous decorations and undo history, unlike an edit.
  const index = x.tabs.findIndex(t => t.preview && !t.path && t.ro && t.m?.getLanguageId() === "git-patch");
  const model = x.tabs[index]?.m;
  const content = text || "没有可显示的文本差异";
  if (model) model.setValue(content);
  const f = {
    title,
    repo,
    source,
    gitMark,
    diffOpts,
    unverified,
    ro: true,
    preview: true,
    m: model || monaco.editor.createModel(content, "git-patch"),
  };
  // Git snapshots cannot be recreated by reading a source file.
  if (index >= 0) {
    const [previous] = x.tabs.splice(index, 1, f);
    disposeFullDiff(previous);
    forgetFile(previous);
    head();
  } else x.tabs.push(f);
  if (!dock.visible("source")) dock.show("source");
  showFile(f);
  if (model) {
    ed.setPosition({ lineNumber: 1, column: 1 });
    ed.setScrollPosition({ scrollLeft: 0, scrollTop: 0 });
  }
  if (diffOpts && gitFullDiff && !unverified) {
    loadFullDiff(x, f).catch(err => {
      if (w === x && w.file === f) notify("全文对比加载失败，已保留差异片段：" + (err?.message || err));
    });
  }
  return f;
}
const directoryPage = 250;
function validTabPath(path) {
  return typeof path === "string" && !/[\\\0\r\n]|^[a-z]:/i.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}
function showFileMenu(e, path) {
  if (!path || dialog.open) return;
  e.preventDefault();
  nextTabRequest();
  const doc = e.target.ownerDocument, win = doc.defaultView;
  const menu = fileMenu = doc.createElement("div");
  menu.className = "fileMenu";
  menu.popover = "auto";
  menu.innerHTML = btn("copyPath", "复制文件路径", "Copy", "row", "复制文件路径", path) +
    btn("reveal", "在文件树中定位", "LocateFixed", "row", "在文件树中定位 Ctrl+Shift+E", path) +
    transfers.menu(path);
  menu.addEventListener("click", () => menu.hidePopover());
  menu.addEventListener("beforetoggle", event => {
    if (event.newState === "closed") {
      if (fileMenu === menu) fileMenu = null;
      queueMicrotask(() => menu.remove());
    }
  });
  doc.body.append(menu);
  menu.showPopover();
  menu.style.left = Math.max(0, Math.min(e.clientX, win.innerWidth - menu.offsetWidth)) + "px";
  menu.style.top = Math.max(0, Math.min(e.clientY, win.innerHeight - menu.offsetHeight)) + "px";
  menu.firstElementChild.focus({preventScroll:true});
}
$("tabs").addEventListener("contextmenu", e => {
  const tab = e.target.closest('[data-action=tab]');
  if (tab) showFileMenu(e, w.tabs[+tab.dataset.value]?.path);
});
$("crumb").addEventListener("contextmenu", e => {
  if (e.target.closest(".ellipsis")) showFileMenu(e, w?.file?.path);
});
function folderActions(path, menu = false) {
  const button = (action, label, icon) => btn(action, menu ? label : "", icon,
    menu ? "row" : "findIn", label + " · " + path, path);
  const excluded = /(^|\/)(?:out|target|node_modules|__pycache__)(\/|$)/.test(w.host ? path : path.toLowerCase());
  return (excluded ? "" : button("findIn", "在此目录搜索", "Search")) +
    button("shellIn", "在此目录新建终端", "Terminal");
}
function folderMenu(row) {
  const path = row.dataset.value;
  form("目录操作", '<div class="wrap">' + esc(path) + '</div>' +
    folderActions(path, true) + transfers.menu(path, true));
  dialog.querySelector("form button").focus();
}
$("list").addEventListener("contextmenu", e => {
  const file = e.target.closest('[data-action=file]');
  if (file) return showFileMenu(e, file.dataset.value);
  const row = e.target.closest('[data-action=dir]');
  if (!row) return;
  e.preventDefault();
  row.focus({preventScroll:true});
  folderMenu(row);
});
// Only main rows participate. Tab still reaches the row's secondary commands.
$("list").addEventListener("keydown", e => {
  if (side !== "tree" || dialog.open || e.defaultPrevented || e.isComposing || e.keyCode === 229 ||
      e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !e.target.matches("button.row")) return;
  const row = e.target;
  let next;
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    const right = e.key === "ArrowRight";
    if (row.dataset.action === "dir" && right !== (row.getAttribute("aria-expanded") === "true")) {
      e.preventDefault();
      if (!e.repeat) row.click();
      return;
    }
    if (!right) next = row.closest(".treeChildren")?.previousElementSibling?.querySelector("button.row");
    else if (row.dataset.action === "dir")
      next = row.parentElement.nextElementSibling?.querySelector("button.row");
  } else {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const rows = $("list").querySelectorAll("button.row");
    const i = Array.prototype.indexOf.call(rows, row);
    next = rows[{ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1}[e.key]];
  }
  e.preventDefault();
  next?.focus();
});
function treeBranch(path, depth) {
  const loading = w.pending.has(path) && w.pages.get(path)?.loading == null;
  const warning = w.errors.has(path) ? btn("retryDirectory",
    w.dirs.has(path) ? "读取失败，显示缓存 · 重试" : "读取失败 · 重试",
    "RefreshCw", "bad row", w.errors.get(path), path) : "";
  return (loading ? cap("正在读取…") : "") + warning +
    (w.dirs.get(path)?.length === 0 && !w.pending.has(path) ? cap("空目录") : "") +
    tree(path, depth);
}
function tree(folder = "", depth = 0, start = 0) {
  const entries = w.dirs.get(folder) || [];
  const page = w.pages.get(folder);
  const limit = page ? entries.length : w.visible.get(folder) || directoryPage;
  const gap = (start, end, previous = false) => {
    if (start >= end) return "";
    const loading = page.loading === (previous ? end - directoryPage : start);
    const label = (loading ? "正在读取…" : previous ? "向前加载" : "继续加载") + " · 还有 " + (end - start) + " 项";
    const middle = !previous && end < page.total;
    return btn(previous ? "previousFiles" : middle ? "fillGap" : "moreFiles", label,
      previous ? "ChevronUp" : "ChevronDown", "row", label,
      middle ? JSON.stringify([folder, start]) : folder);
  };
  const rows = entries.slice(start, limit)
    .map(([n, d], i) => {
      const index = start + i;
      let path = join(folder, n),
        opened = w.expanded.has(path);
      return (
        (page?.gaps.has(index) ? gap(...page.gaps.get(index), !index) : "") +
        '<div class=folderRow>' +
        '<button type=button class="row ' +
        (!d && path === w.file?.path ? "on" : "") +
        '" data-action="' +
        (d ? "dir" : "file") +
        '" data-value="' +
        esc(path) +
        '" title="' +
        esc(path) +
        '" style="padding-left:' +
        (depth * 14 + (d ? 3 : 25)) +
        'px" ' +
        (d
          ? 'aria-expanded="' +
            opened +
            '" aria-busy="' +
            w.pending.has(path) +
            '"'
          : "") +
        ">" +
        (d ? ICONS[opened ? "ChevronDown" : "ChevronRight"] : "") +
        fileIcon(n, d, opened) +
        "<span class=ellipsis>" +
        esc(n) +
        "</span></button>" +
        (d ? folderActions(path)
        : btn("previewFile", "", "Eye", "findIn", "预览 · " + path, path)) + "</div>" +
        (d ? '<div class="treeChildren">' + (opened ? treeBranch(path, depth + 1) : "") + "</div>" : "")
      );
    })
    .join("");
  if (page) return rows + gap(page.end, page.total);
  if (entries.length <= limit) return rows;
  const label = "继续显示 · 还有 " + (entries.length - limit) + " 项";
  return rows + btn("moreFiles", label, "ChevronDown", "row", label, folder);
}
let displayedPanel = null, displayedGit = null;
function rowSelector(action, value) {
  return '[data-action="' + action + '"][data-value="' + CSS.escape(value) + '"]';
}
// Opening, previewing or switching files only changes selection. Keep the
// mounted rows and scroll position even when the active path is collapsed.
function syncTreeSelection() {
  if (side !== "tree" || displayedPanel !== w.positions?.tree) return;
  const list = $("list"), path = w.file?.path;
  const current = list.querySelector(".row.on");
  if (current?.dataset.value === path) return;
  current?.classList.remove("on");
  if (path) list.querySelector(rowSelector("file", path))?.classList.add("on");
}
// During a page request the user can scroll or leave this tree. Save a row
// from the last visible frame, including its offset inside the viewport.
function pageAnchor(list, position) {
  const view = list.getBoundingClientRect();
  const rows = list.querySelectorAll('[data-action="file"], [data-action="dir"]');
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].getBoundingClientRect().bottom <= view.top) low = mid + 1;
    else high = mid;
  }
  const prev = position.before && list.querySelector(position.before);
  const after = prev?.getBoundingClientRect().bottom;
  for (let i = low; i < rows.length; i++) {
    const row = rows[i];
    const rect = row.getBoundingClientRect();
    if (rect.top >= view.bottom) break;
    if (after && after <= view.bottom && rect.top < after) continue;
    return { selector: rowSelector(row.dataset.action, row.dataset.value), y: rect.top - view.top };
  }
}
// Directory reads need not replace a sibling's rows or the panel toolbar.
// In a contiguous append only the tail button changes, including while busy.
function updateBranch(list, {path, append}) {
  const button = path && list.querySelector(rowSelector("dir", path));
  if (path && !button) return;
  const depth = path ? path.split("/").length : 0;
  if (button) {
    const expanded = w.expanded.has(path);
    button.setAttribute("aria-busy", String(w.pending.has(path)));
    if (button.getAttribute("aria-expanded") !== String(expanded)) {
      button.setAttribute("aria-expanded", String(expanded));
      button.querySelector("svg").outerHTML = ICONS[expanded ? "ChevronDown" : "ChevronRight"];
      button.querySelector(".fileIcon").outerHTML = fileIcon(base(path), true, expanded);
    }
  }
  const children = button ? button.parentElement.nextElementSibling : list;
  if (button && !w.expanded.has(path)) {
    children.replaceChildren();
    return;
  }
  if (append != null) {
    const tail = children.querySelector(rowSelector("moreFiles", path));
    if (tail) {
      tail.outerHTML = tree(path, depth, append);
      return;
    }
  }
  if (button) children.innerHTML = treeBranch(path, depth);
  else return false;
}
function savePanelScroll() {
  const list = $("list"), previous = displayedPanel;
  if (!previous || !list.clientHeight) return;
  previous.top = list.scrollTop;
  if (previous.paging) previous.anchor = pageAnchor(list, previous);
}
function saveGitScroll() {
  const list = $("gitList"), previous = displayedGit;
  if (!previous || !list.clientHeight) return;
  previous.top = list.scrollTop;
  if (previous.gitRepo && $("gitLogRows")) {
    previous.gitRepo.logTop = $("gitLogRows").scrollTop;
    previous.gitRepo.upperTop = list.querySelector(".gitUpper").scrollTop;
  }
}
function isGitShown() {
  if (dock.floating("git")) return true;
  if (gitDock === "workspace") return dock.visible("git");
  if (!w || !dock.visible("source")) return false;
  if (gitDock === "in-files") return side === "tree" && sidebarTab === "git";
  return gitSideOpen;
}
function syncShellOrder() {
  const ws = $("workspace"), sb = $("sidebar"), gh = $("gitSideHost");
  if (!ws || !sb || !gh) return;
  ws.style.order = "4";
  sb.style.order = left ? "2" : "6";
  const gitOrders = { "left-outer": "1", "left-inner": "3", "right-inner": "5", "right-outer": "7" };
  gh.style.order = gitOrders[gitDock] || "7";
  gh.dataset.side = gitDock === "left-outer" || gitDock === "left-inner" ? "left" : "right";
}
function renderSidebarHeader(force = false) {
  const panelEl = $("panel");
  const headerKey = gitDock + "|" + sidebarTab + "|" + (left ? "1" : "0");
  if (!force && panelEl.dataset.headerKey === headerKey && panelEl.childElementCount) return;
  panelEl.dataset.headerKey = headerKey;
  const gitCount = w?.git?.count || 0;
  const badge = gitCount ? '<span class="sidebarTabBadge">' + gitCount + "</span>" : "";
  if (gitDock === "in-files") {
    html(
      "panel",
      '<div class="sidebarTabs">' +
        '<button type="button" class="sidebarTab' + (sidebarTab === "tree" ? " on" : "") +
          '" data-action="sidebarTab" data-value="tree" data-drag="files" title="文件树（拖动可左右移动）">' +
          ICONS.Folder + '<span>文件</span></button>' +
        '<button type="button" class="sidebarTab' + (sidebarTab === "git" ? " on" : "") +
          '" data-action="sidebarTab" data-value="git" data-drag="git" title="Git（拖出可恢复独立面板或放到文件栏右侧）">' +
          ICONS.GitGraph + '<span>Git</span>' + badge + "</button>" +
      "</div>" + fill +
      btn("dock", "", left ? "PanelRight" : "PanelLeft", "dockControl", "侧栏移到" + (left ? "右侧" : "左侧")) +
      btn(sidebarTab === "git" ? "refreshGit" : "refresh", "", "RefreshCw", "dockControl", sidebarTab === "git" ? "刷新 Git" : "刷新") +
      btn("toggle", "", "X", "dockControl", "收起"),
    );
  } else {
    html(
      "panel",
      '<span class="line fileHeading" data-drag="files" title="拖动标题栏可左右移动文件栏">' +
        ICONS.Folder + "文件</span>" + nameHint +
      btn("dock", "", left ? "PanelRight" : "PanelLeft", "dockControl", "文件栏移到" + (left ? "右侧" : "左侧")) +
      btn("refresh", "", "RefreshCw", "dockControl", "刷新") +
      btn("toggle", "", "X", "dockControl", "收起"),
    );
  }
}
function setGitDock(nextDock, opts = {}) {
  const prev = gitDock;
  gitDock = nextDock;
  put("gitDock", gitDock);
  if (opts.tab) {
    sidebarTab = opts.tab;
    put("sidebarTab", sidebarTab);
  }
  if (opts.open != null) {
    gitSideOpen = !!opts.open;
    put("gitSideOpen", gitSideOpen);
  }
  if (gitDock === "in-files") {
    side = "tree";
    if (!dock.visible("source")) dock.show("source");
    if (dock.visible("git") && !dock.floating("git")) dock.hide("git");
  } else if (isGitSideHost()) {
    gitSideOpen = true;
    put("gitSideOpen", true);
    if (!dock.visible("source")) dock.show("source");
    if (dock.visible("git") && !dock.floating("git")) dock.hide("git");
  } else if (prev !== "workspace") {
    const gitEl = $("gitSidebar"), gitPane = $("gitPane");
    if (gitEl && gitPane && gitEl.parentElement !== gitPane) {
      saveGitScroll();
      displayedGit = null;
      gitPane.append(gitEl);
    }
  }
  displayTool(false);
  head();
}
function saveWorkspaceSide() {
  if (!w) return;
  w.side = side;
  const sides = read("workspaceSides", {});
  const saved = isGitShown() && (dock.scene === "git" || gitDock !== "workspace") ? "git" : w.side;
  if (sides[identity(w)] !== saved) {
    sides[identity(w)] = saved;
    put("workspaceSides", sides);
  }
}
function renderGitPanel() {
  closeGitPopup();
  saveGitScroll();
  const list = $("gitList"), previous = displayedGit;
  const previousRepo = previous?.gitRepo;
  if (previous) previous.gitRepo = null;
  displayedGit = null;
  saveWorkspaceSide();
  const showGit = !!w && isGitShown();
  $("gitSidebar").hidden = !showGit;
  if (!showGit) {
    if (w) updateGitBadge(w);
    return;
  }
  if (!w.git) {
    const owner = w;
    queueMicrotask(() => {
      if (w === owner && isGitShown() && !owner.git) gitPanel.scan(owner);
    });
  }
  w.positions ??= {};
  displayedGit = w.positions.git ??= { top: 0 };
  updateGitBadge(w);
  const top = displayedGit.top;
  html("gitList", gitPanel.view(w));
  list.scrollTop = top;
  const log = $("gitLogRows");
  if (log) {
    gitPanel.syncPreview(w);
    const repo = displayedGit.gitRepo = w.git.selected;
    if (repo !== previousRepo) gitPanel.checkActive();
    log.scrollTop = repo.logTop || 0;
    log.lastTop = log.scrollTop;
    list.querySelector(".gitUpper").scrollTop = repo.upperTop || 0;
  }
}
function panel(pageFocus = null, change = null) {
  savePanelScroll();
  const list = $("list"), previous = displayedPanel;
  let focused;
  if (previous && list.clientHeight) {
    if (side === "tree" && list.contains(list.ownerDocument.activeElement)) {
      const { action, value } = list.ownerDocument.activeElement.dataset;
      if (action) focused = rowSelector(action, value);
      if (focused && pageFocus?.button === focused) focused = pageFocus.target;
    }
  }
  displayedPanel = null;
  saveWorkspaceSide();
  syncShellOrder();
  const sidebarEl = $("sidebar");
  const showSidebar = !!w && side === "tree" && (dock.visible("git") || dock.visible("source"));
  const wasHidden = sidebarEl.hidden;
  sidebarEl.hidden = !showSidebar;
  if (wasHidden !== sidebarEl.hidden && sidebarEl.parentElement === $("workspaceShell")) {
    dock.draw();
  }
  if (!showSidebar) {
    if (w) updateGitBadge(w);
    return;
  }
  w.positions ??= {};
  displayedPanel = w.positions.tree ??= { top: 0 };
  renderSidebarHeader();
  const showTreeList = gitDock !== "in-files" || sidebarTab === "tree";
  list.hidden = !showTreeList;
  updateGitBadge(w);
  if (!showTreeList) return;
  const top = displayedPanel.top;
  const warning = w.pending.has("") && w.pages.get("")?.loading == null ? cap("正在读取…") : w.errors.has("")
    ? btn("retryDirectory", w.dirs.has("") ? "根目录刷新失败，显示缓存 · 重试" : "根目录读取失败 · 重试", "RefreshCw", "bad row", w.errors.get(""), "")
    : "";
  if (!change || previous !== displayedPanel || updateBranch(list, change) === false)
    html("list", '<div class="line treeHeading">' + cap(project(w)) + fill +
      (w.host ? btn("transferPick", "", "Upload", "", "上传到工程根目录") : "") +
      '</div>' + warning + tree());
  list.scrollTop = top;
  const anchor = displayedPanel.anchor;
  if (anchor && list.clientHeight) {
    const row = list.querySelector(anchor.selector);
    if (row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.y;
    displayedPanel.anchor = null;
  }
  if (previous === displayedPanel && focused)
    list.querySelector(focused)?.focus({ preventScroll: true });
}
function cacheDirectory(x, path, data) {
  let items = data.items;
  const { revision, offset, total } = data;
  if (revision && total > items.length) {
    const old = x.pages.get(path);
    const chunks = old?.revision === revision ? old.chunks : new Map();
    chunks.set(offset, items);
    const gaps = new Map();
    let end = 0;
    items = [];
    for (const start of [...chunks.keys()].sort((a,b) => a-b)) {
      if (start > end) gaps.set(items.length, [end, start]);
      const rows = chunks.get(start);
      items.push(...rows);
      end = start + rows.length;
    }
    x.pages.set(path, {revision, total, chunks, gaps, end});
  } else x.pages.delete(path);
  const prefix = path ? path + "/" : "";
  const children = new Set(items.filter(([, dir]) => dir).map(([name]) => name));
  for (const store of [x.dirs, x.pages, x.ages, x.visible, x.errors, x.pending, x.expanded]) {
    for (const key of store.keys()) {
      if (!key || !key.startsWith(prefix)) continue;
      const child = key.slice(prefix.length).split("/", 1)[0];
      if (!children.has(child)) {
        if (store === x.pending) cancelExpansions(x, key);
        store.delete(key);
      }
    }
  }
  x.dirs.set(path, items);
}
// The SSH worker reads one directory at a time per host. Keep waiting opens
// here so a collapse can withdraw them before crossing IPC. Never abort a
// running read: a quick reopen can share its promise and cache the result.
const treeQueues = new Map();
function queueExpansion(x, path, read) {
  const host = x.host, queuedAt = performance.now();
  let queue = treeQueues.get(host);
  if (!queue) treeQueues.set(host, queue = new Set());
  // Same limit as the worker: one active and 32 waiting.
  if (queue.size >= 33) return Promise.reject("目录请求过多，请稍后重试");
  return new Promise((resolve, reject) => {
    const job = {
      x, path, waiting: true,
      async start() {
        job.waiting = false;
        clearTimeout(timer);
        try {
          const queueWaitMs = Math.floor(performance.now() - queuedAt);
          if (queueWaitMs >= 25000) throw new Error("目录查询超时，请重试");
          resolve(await read(queueWaitMs));
        } catch (e) {
          reject(e);
        } finally {
          queue.delete(job);
          if (queue.size) queue.values().next().value.start();
          else treeQueues.delete(host);
        }
      },
      cancel(error = null) {
        clearTimeout(timer);
        queue.delete(job);
        if (error) reject(error);
        else resolve(null);
      },
    };
    const timer = setTimeout(() => job.cancel("目录查询超时，请重试"), 25000);
    queue.add(job);
    if (queue.size === 1) job.start();
  });
}
function cancelExpansions(x, path) {
  for (const job of treeQueues.get(x.host) || []) {
    if (job.waiting && job.x === x && (!path || job.path === path || job.path.startsWith(path + "/"))) {
      x.expanded.delete(job.path);
      x.pending.delete(job.path);
      job.cancel();
    }
  }
}
async function directory(path, force = false, x = w, options = {}, pager = null) {
  if (!force && x.expanded.has(path)) {
    x.expanded.delete(path);
    cancelExpansions(x, path);
    panel(null, {path});
    return;
  }
  if (!force) x.expanded.add(path);
  let pageFocus;
  let append = pager?.action === "moreFiles" && !x.errors.has(path) ? x.dirs.get(path).length : null;
  const redraw = () => {
    if (w === x && side === "tree") panel(pageFocus, {path, append});
  };
  if (x.pending.has(path)) {
    redraw();
    return x.pending.get(path);
  }
  if (
    !force &&
    x.dirs.has(path) &&
    !x.errors.has(path) &&
    Date.now() - x.ages.get(path) < 30000
  ) {
    redraw();
    return;
  }
  x.errors.delete(path);
  const read = (queueWaitMs = 0) => api(x, "ls", path, x.host ? {limit: directoryPage, ...options, queueWaitMs} : {});
  const pending = (x.host && !force && !options.anchor ? queueExpansion(x, path, read) : read())
    .then((data) => {
      if (x.pending.get(path) !== pending) return;
      if (append != null && (data.offset !== options.offset || data.revision !== options.revision)) append = null;
      cacheDirectory(x, path, data);
      if (pager && data.items.length) {
        const [name, dir] = data.items.at(pager.action === "previousFiles" ? -1 : 0);
        pageFocus = { button: rowSelector(pager.action, pager.value), target: rowSelector(dir ? "dir" : "file", join(path, name)) };
      }
      x.ages.set(path, Date.now());
    })
    .catch((e) => {
      if (x.pending.get(path) !== pending) return;
      append = null;
      x.errors.set(path, String(e));
      if (w === x) notify(e);
    })
    .finally(() => {
      if (x.pending.get(path) !== pending) return;
      x.pending.delete(path);
      if (pager && x.pages.has(path)) delete x.pages.get(path).loading;
      redraw();
    });
  if (pager) x.pages.get(path).loading = options.offset;
  x.pending.set(path, pending);
  redraw();
  return pending;
}
function copyPath({ host, root }, relative) {
  const absolute = !host && /^(?:[a-z]:|[\\/]{2})/i.test(root)
    ? join(root.replace(/[\\/]+$/, ""), relative).replaceAll("/", "\\")
    : root.replace(/\/+$/, "") + "/" + relative;
  const paths = [["工程相对路径", relative], ["绝对路径", absolute]];
  form("复制文件路径", '<div class="line">' + (host ? ICONS.Server : ICONS.Laptop) +
    '<span class="wrap">' + esc(host || "本机") + '</span></div>' +
    paths.map(([label], i) =>
      '<div class="copyChoice"><div class=line><label for="copyValue' + i + '">' +
      label + '</label>' + fill + '<button type="button" aria-label="复制' + label +
      '">' + ICONS.Copy + '复制</button></div><textarea readonly rows="2" id="copyValue' + i + '"></textarea></div>'
    ).join(""));
  const buttons = dialog.querySelectorAll(".copyChoice button");
  buttons.forEach((button, i) => {
    const [label, value] = paths[i], field = $("copyValue" + i);
    field.value = value;
    button.onclick = async () => {
      buttons.forEach(b => b.disabled = true);
      try {
        await navigator.clipboard.writeText(value);
        if (!dialog.open || !field.isConnected) return;
        dialog.close();
        notify("已复制" + label);
      } catch {
        if (!dialog.open || !field.isConnected) return;
        field.focus();
        field.select();
        notify("无法写入剪贴板，已选中" + label + "，请按 Ctrl+C 复制");
      } finally {
        buttons.forEach(b => b.disabled = false);
      }
    };
  });
  buttons[0].focus();
}
async function revealPath(path, folder = false) {
  if (!dock.visible("source")) dock.show("source");
  if (gitDock === "in-files") {
    sidebarTab = "tree";
    put("sidebarTab", "tree");
  }
  if (dock.visible("git")) dock.hide("git", true);
  const x = w, request = nextTabRequest(), token = ++historySeq;
  const stale = () => request !== tabSeq || token !== historySeq || w !== x || side !== "tree";
  side = "tree";
  panel();
  head();
  if (!folder) ed.focus();
  let prefix = "";
  const parts = path.split("/");
  for (const [i, part] of parts.entries()) {
    const dir = folder || i < parts.length - 1;
    const index = () => (x.dirs.get(prefix) || []).findIndex(([name, d]) => !!d === dir && name === part);
    if (x.pending.has(prefix)) await x.pending.get(prefix);
    if (stale() || !x.expanded.has(prefix)) return;
    if (index() < 0 || x.errors.has(prefix)) await directory(prefix, true, x, {anchor: part});
    if (stale() || x.errors.has(prefix) || !x.expanded.has(prefix)) return;
    const pos = index();
    if (pos < 0) return notify(folder ? "目录已变化，请刷新 Git 面板" : "文件路径已变化，无法定位 · " + path);
    if (pos >= (x.visible.get(prefix) || directoryPage))
      x.visible.set(prefix, directoryPage * Math.ceil((pos + 1) / directoryPage));
    prefix = join(prefix, part);
    if (dir) {
      if (!x.expanded.has(prefix)) await directory(prefix, false, x, parts[i+1] ? {anchor: parts[i+1]} : {});
      else if (x.pending.has(prefix)) await x.pending.get(prefix);
      if (stale() || !x.expanded.has(prefix) || x.errors.has(prefix)) return;
    }
  }
  panel();
  const kind = folder ? "dir" : "file";
  const target = $("list").querySelector(rowSelector(kind, path));
  target?.scrollIntoView({ block: "center", inline: "nearest" });
}
// Only one host scan at a time. Re-check intent after any earlier scan finishes.
let activeSearch = null;
function cancelActiveSearch() {
  const job = activeSearch;
  if (!job || job.cancelled) return;
  job.cancelled = true;
  clearTimeout(job.timer);
  // The scan still owns its slot until its worker returns, even if cancellation fails.
  invoke("api", { q: { op: "cancelSearch", searchId: job.id } }).catch(() => {
    if (activeSearch === job && job.state.isConnected && dialog.open)
      job.state.textContent = "取消请求未送达，等待上次搜索结束…";
  });
}
dialog.addEventListener("close", () => {
  // A queued close may run after a new dialog has opened.
  if (dialog.open) return;
  cancelActiveSearch();
  const results = $("results");
  if (results) {
    // Removing the input on close can move Chromium's selection away from
    // the focused editor. Release only the result data and rendered rows.
    formHandler = null;
    results.snapshot = null;
    results.replaceChildren();
    $("queries").replaceChildren();
  }
});
function matchOffsets(text, term) {
  const folded = text.toLowerCase(), query = term.toLowerCase();
  const at = folded.indexOf(query);
  if (at < 0) return null;
  let left = at, right = at + query.length;
  // Map both edges back to the original UTF-16 offsets when folding expands a letter.
  if (folded.length !== text.length) {
    let offset = 0, index = 0;
    for (const c of text) {
      const next = offset + c.toLowerCase().length;
      if (offset <= at && at < next) left = index;
      index += c.length;
      if (next >= at + query.length) { right = index; break; }
      offset = next;
    }
  }
  return { left, right };
}
function previewMatch(text, term) {
  const hit = matchOffsets(text, term);
  if (!hit) return esc(text);
  const { left, right } = hit;
  const prefix = Array.from(text.slice(0, left));
  const before = prefix.length <= 24 ? prefix.join("") : "…" + prefix.slice(-12).join("");
  return esc(before) + "<mark>" + esc(text.slice(left, right)) + "</mark>" + esc(text.slice(right));
}
async function openResult(snapshot, index, preview, notice = "") {
  w.searchAccess = ++searchAccess;
  const [path, line] = snapshot.response.items[index];
  const location = snapshot.location;
  const result = { term: snapshot.content ? snapshot.term : "", notice, location,
    position: { id: snapshot.id, index } };
  try {
    const opened = await openFile(path, { line: location?.line ?? line, column: location?.column, track: true, preview, result });
    // A notice also occupies a tab. F4 must advance past it.
    if (opened !== undefined) snapshot.selected = index;
    return opened;
  } catch (error) {
    // An actual failure is skippable. Superseded reads return without opening.
    snapshot.selected = index;
    throw error;
  }
}
async function stepResult(delta) {
  const snapshot = w?.lastSearch;
  const items = snapshot?.response.items;
  if (!items?.length) return;
  const pending = pendingRead?.position;
  const index = (pending?.id === snapshot.id ? pending.index : snapshot.selected) + delta;
  if (index < 0 || index >= items.length) {
    notify(index < 0 ? "已到首个搜索结果" : "已到最后一个搜索结果");
    resultToast = toastTimer;
    return;
  }
  return openResult(snapshot, index, true, "上次搜索 · " + (index + 1) + " / " + items.length);
}
// Navigation and open tabs may retain many workspaces. Limit cached result
// bodies separately without holding extra references to released workspaces.
let searchAccess = 0;
const searchWorkspaceLimit = 12;
function rememberSearch(x, snapshot) {
  x.searchAccess = ++searchAccess;
  if (!x.lastSearch) {
    const cached = [...workspaces.values()].filter(y => y.lastSearch);
    if (cached.length >= searchWorkspaceLimit) {
      const oldest = cached.reduce((a,b) => a.searchAccess < b.searchAccess ? a : b);
      oldest.lastSearch = null;
      oldest.recentSearches = [];
    }
  }
  const others = (x.recentSearches || []).filter(s =>
    s.term !== snapshot.term || s.scope !== snapshot.scope || s.content !== snapshot.content);
  x.recentSearches = [snapshot, ...others.slice(0, 3)];
  x.lastSearch = snapshot;
}
function search(scope = "", resume = false) {
  const x = w;
  if (!x) return projects();
  const previous = resume && x.lastSearch;
  if (previous) {
    x.searchAccess = ++searchAccess;
    scope = previous.scope;
  }
  let generation = 0, selected = -1, refreshing = null;
  form(
    "查找 · " + project(x),
    '<div id=searchHeader><div class=line><small class=ellipsis title="' + esc(address(x)) + '">' + esc(address(x)) + '</small>' + fill +
      btn("resumeSearch", "上次结果", "History", "", "恢复本工程上次搜索结果 Ctrl+Shift+F") +
      btn("recentSearches", "最近搜索", "ChevronDown", "", "查看本工程最近搜索 Alt+↓") + '</div>' +
      '<div id=queries role=group aria-label="本次运行中的最近搜索" hidden></div></div>' +
      (scope ? '<div class=line id=scope><span class=ellipsis title="' + esc(scope) + '">仅搜索　' + esc(scope) + '</span>' + fill +
        btn("clearScope", "整个工程", "X", "", "取消目录限制，搜索整个工程") + '</div>' : '') +
      '<div class=line><select name=type aria-label="搜索类型" style="width:145px"><option value=name>文件名或路径</option><option value=body>内容</option></select>' +
      '<input name=term aria-label="搜索关键词" role=combobox aria-controls=results aria-expanded=false autocomplete=off spellcheck=false placeholder="输入关键词后回车" required></div>' +
      '<small>跳过 .git、.repo、out、target、node_modules、__pycache__ 和链接。内容限 4 MiB 内 UTF-8 文本。最多 200 条，扫描限时 10 秒。</small>' +
      '<div id=searchState role=status></div><div id=results role=listbox aria-label="匹配结果"></div>',
    "搜索",
    async (d) => {
      const before = box.snapshot ?? refreshing;
      reset();
      refreshing = before;
      // Disabling the clicked submit button drops focus. Restore it before
      // waiting so a late response never overrides a subsequent Tab or click.
      input.focus();
      const token = generation;
      const current = () => token === generation && box.isConnected && dialog.open && x === w;
      try {
        if (activeSearch) {
          state.textContent = "等待上一次搜索结束…";
          await activeSearch.done;
          if (!current()) return false;
        }
        state.textContent = "正在搜索…";
        const content = d.type === "body";
        const id = uid();
        const query = content ? { term: d.term } : fileQuery(d.term, x.root, scope);
        const request = api(x, "search", "", { searchId: id, term: query.term, content, scope });
        const finished = () => {
          clearTimeout(job.timer);
          if (activeSearch === job) activeSearch = null;
        };
        const job = { id, state, done: request.then(finished, finished), cancelled: false, timer: undefined };
        activeSearch = job;
        if (x.host) {
          const start = performance.now();
          const host = x.host.length > 24 ? x.host.slice(0, 21) + "…" : x.host;
          const progress = () => {
            if (activeSearch !== job || job.cancelled || !current()) return;
            const seconds = Math.round((performance.now() - start) / 1000);
            state.textContent = "正在搜索 " + host + " · 已等待 " + seconds + " 秒";
            job.timer = setTimeout(progress, 1000);
          };
          job.timer = setTimeout(progress, 800);
        }
        const r = await request;
        if (!current()) return false;
        if (r.reason === "cancelled") {
          state.textContent = "搜索已取消";
          return false;
        }
        // A refresh can reorder the list. Follow the exact result, never its old row number.
        const hit = before?.response.items[before.selected];
        const index = hit ? r.items.findIndex(([path,line]) => path === hit[0] && line === hit[1]) : -1;
        rememberSearch(x, { id: Symbol(), term: d.term, content, scope, response: r, selected: Math.max(0, index),
          location: query.line ? { line: query.line, column: query.column } : null });
        render(x.lastSearch, false, !!hit && index < 0);
      } catch (e) {
        if (current()) {
          state.textContent = "";
          throw e;
        }
      }
      return false;
    },
  );
  const box = $("results"), state = $("searchState"), input = dialog.querySelector("[name=term]");
  const resumeButton = dialog.querySelector("[data-action=resumeSearch]");
  const submit = dialog.querySelector("[type=submit]");
  resumeButton.hidden = !x.lastSearch;
  const recents = dialog.querySelector("[data-action=recentSearches]"), queries = $("queries");
  recents.setAttribute("aria-controls", "queries");
  function hideQueries() {
    queries.hidden = true;
    queries.replaceChildren();
    recents.hidden = !(x.recentSearches?.length > 1);
    recents.setAttribute("aria-expanded", "false");
  }
  hideQueries();
  recents.onclick = () => {
    if (!queries.hidden) { hideQueries(); input.focus(); return; }
    // Opening history supersedes a pending scan or direct open. Preserve the
    // text and any completed results so Esc can return to the same query.
    if (submit.disabled || direct.disabled) {
      const before = refreshing;
      changed();
      if (before) render(before, true);
    }
    const entries = x.recentSearches;
    queries.innerHTML = entries.map((s,i) => item("restoreSearch", s.term,
      (s.content ? "内容" : "文件名或路径") + " · " + (s.scope || "整个工程") + " · " +
      s.response.items.length + " 条" + (s.response.partial ? " · 未完成" : ""), "History", i)).join("");
    for (const [i, row] of Array.from(queries.children).entries()) {
      row.title = entries[i].term + " · " + (entries[i].scope || "整个工程");
      row.onclick = () => {
        if (w !== x || !dialog.open || !row.isConnected || queries.hidden) return;
        rememberSearch(x, entries[i]);
        search("", true);
      };
    }
    queries.hidden = false;
    recents.setAttribute("aria-expanded", "true");
    queries.firstElementChild.focus();
  };
  $("searchHeader").onkeydown = e => {
    if (queries.hidden) return;
    if (e.isComposing || e.keyCode === 229) return;
    const i = Number(e.target.closest("button")?.dataset.value);
    if (e.key === "Escape" || (e.key === "Tab" && !e.shiftKey && e.target === queries.lastElementChild)) {
      hideQueries();
      input.focus();
    }
    else if (queries.contains(e.target) && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      const rows = queries.children;
      rows[(i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length].focus();
    } else return;
    e.preventDefault();
  };
  $("searchHeader").onfocusout = e => {
    if (!queries.hidden && !queries.contains(e.relatedTarget) && e.relatedTarget !== recents) hideQueries();
  };
  const direct = document.createElement("button");
  direct.type = "button";
  direct.dataset.action = "directFile";
  direct.textContent = "按路径打开　Alt+回车";
  direct.title = "按完整路径打开文件，无需搜索。限定目录时可输入相对该目录的路径";
  submit.parentElement.prepend(direct);
  direct.onclick = async () => {
    if (direct.disabled || direct.hidden || w !== x || !dialog.open) return;
    input.focus();
    let target;
    try { target = directQuery(input.value, x.root, scope); }
    catch (error) { notify(error); return; }
    reset();
    submit.disabled = false;
    direct.disabled = true;
    const token = generation;
    const current = () => token === generation && box.isConnected && dialog.open && x === w;
    const { path, line, column } = target;
    state.textContent = "正在打开 · " + path;
    let loaded;
    try {
      // Preserve an existing draft. A new read only commits while this exact
      // dialog and query are current, even if Esc is followed by another Ctrl+P.
      if (!x.tabs.some(f => f.path === path && !f.lazy)) {
        loaded = x.host ? await readChoice(directReads, x, path, current, { exactPath: true, scope })
          : await api(x, "read", path, { exactPath: true, scope });
      }
    } catch (error) {
      if (current()) {
        state.textContent = "";
        direct.disabled = false;
        notify(error);
      }
      return;
    }
    if (!current()) return;
    dialog.close();
    await openFile(path, { line, column, track: true, loaded, result: { location: !!line } }).catch(notify);
  };
  function render(snapshot, restored, missing = false) {
    refreshing = null;
    hideQueries();
    const {term, content, response: r, location} = snapshot;
    const destination = location ? " · " + location.line + ":" + location.column : "";
    resumeButton.hidden = true;
    submit.textContent = "重新搜索";
    const notes = [];
    if (r.partial) {
      if (r.reason === "timeout") notes.push("搜索超时，请缩小范围重试");
      if (r.reason === "limit") notes.push("达到结果上限");
      if (r.skipped) notes.push(r.skipped + " 个路径不可读");
      if (!notes.length) notes.push("搜索未完成");
    }
    const count = r.items.length ? r.items.length + " 个结果" : r.partial ? "已查范围内暂无匹配" : "未找到匹配项";
    if (restored) notes.unshift("上次结果 · 文件可能已变化");
    if (missing) notes.unshift(r.items.length ? "原选中项不在本次结果中，已选首项" : "原选中项不在本次结果中");
    state.textContent = [...notes, count].join(" · ") +
      (r.items.length ? "　↑↓ 选择　回车打开　Ctrl+回车预览　打开后 F4 下一条，Shift+F4 上一条" : "");
    box.innerHTML = r.items.map(([path, line, snippet], i) =>
      '<button type=button class=row role=option aria-selected=false tabindex=-1 id="hit' + i +
      '" data-action=result data-value="' + i + '" title="' + esc(path) + '">' + fileIcon(base(path)) +
      '<span class=double><strong>' + esc(base(path)) + (content ? " · " + line : destination) + '</strong>' +
      (content ? '<code>' + previewMatch(snippet, term) + '</code>' : '') + '<small>' + esc(path) + '</small></span></button>'
    ).join("");
    box.scrollTop = 0;
    box.snapshot = snapshot;
    if (r.items.length) select(snapshot.selected);
  }
  function reset() {
    refreshing = null;
    cancelActiveSearch();
    generation++;
    direct.disabled = false;
    selected = -1;
    box.snapshot = null;
    resumeButton.hidden = !x.lastSearch;
    submit.textContent = "搜索";
    box.replaceChildren();
    state.textContent = "";
    $("message").textContent = "";
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
  function select(index) {
    const previous = box.children[selected];
    previous?.classList.remove("on");
    previous?.setAttribute("aria-selected", "false");
    selected = index;
    box.snapshot.selected = index;
    const row = box.children[index];
    row.classList.add("on");
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }
  const changed = () => {
    reset();
    dialog.querySelector("[type=submit]").disabled = false;
  };
  input.oninput = changed;
  const searchType = dialog.querySelector("[name=type]");
  function updateHint() {
    direct.hidden = searchType.value !== "name";
    input.placeholder = searchType.value === "body" ? "输入关键词后回车" : "输入文件名或路径，如 src/main.c:42:5";
  }
  searchType.onchange = () => { changed(); updateHint(); };
  if (scope) $("scope").querySelector("button").onclick = () => {
    scope = "";
    $("scope").remove();
    changed();
    input.focus();
  };
  input.onkeydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (!recents.hidden && e.key === "ArrowDown" && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault();
      if (!e.repeat) recents.click();
      return;
    }
    if (e.key === "Enter" && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && !direct.hidden) {
      e.preventDefault();
      if (!e.repeat) direct.click();
      return;
    }
    if (selected < 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      select(Math.max(0, Math.min(box.children.length - 1, selected + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.ctrlKey) action("previewResult", String(selected)).catch(notify);
      else box.children[selected].click();
    }
  };
  if (previous) {
    input.value = previous.term;
    dialog.querySelector("[name=type]").value = previous.content ? "body" : "name";
    render(previous, true);
  } else if (resume) searchType.value = "body";
  updateHint();
  input.focus();
}
function updateGitBadge(x) {
  if (x !== w) return;
  const tab = $("tools").querySelector('[data-drag="git"]');
  const g = x.git;
  const label = g?.failed || g?.warned || g?.partial || g?.error ? "!" : g?.count || (g?.busy ? "…" : "");
  sceneBadge("git", label, label === "!");
  if (gitDock === "in-files" && !$("sidebar").hidden) {
    const tabBadge = $("panel")?.querySelector('.sidebarTab[data-value="git"] .sidebarTabBadge');
    const gitCount = g?.count || 0;
    if (tabBadge && !gitCount) tabBadge.remove();
    else if (tabBadge && tabBadge.textContent !== String(gitCount)) tabBadge.textContent = String(gitCount);
    else if (!tabBadge && gitCount) {
      $("panel")?.querySelector('.sidebarTab[data-value="git"]')?.insertAdjacentHTML("beforeend", '<span class="sidebarTabBadge">' + gitCount + "</span>");
    }
  }
  if (!tab) return;
  tab.title = (g?.status || "Git") + " · 拖动到面板边缘分屏，中央合并";
  tab.setAttribute("aria-busy", String(!!g?.busy || !!g?.repos.some(r => r.loading || r.checkingFile)));
}
const gitPanel = createGitPanel({
  api, btn, item, cap, esc, project, panel: renderGitPanel, icon: ICONS, notify,
  el: (id) => (id === "list" ? $("gitList") : $(id)),
  isCurrent: x => x === w,
  visible: x => x === w && isGitShown(),
  switching: () => switchingBranch,
  updateFooter(x, status, repo) {
    if (x !== w) return;
    if (repo && x.file?.gutter) syncSourceGutter(x, x.file, repo);
    updateGitBadge(x);
    gitPopup?.updateHint?.();
    const button = $("status").querySelector('[data-action="git"]');
    if (!button) return;
    lastFooterKey = "";
    button.title = status;
    button.setAttribute("aria-label", status);
    button.querySelector("span").textContent = status;
  },
});
function persist() {
  put(
    "tasks",
    tasks.map(({ host, root, id, name, state, code, stopped, time, seen, spec, label, started, ended, outputs }) => ({
      host,
      root,
      id,
      name,
      state,
      code,
      stopped,
      time,
      seen,
      spec, label, started, ended, outputs,
    })),
  );
}
function projectTasks() {
  return w ? tasks.filter(t => identity(t) === identity(w)) : [];
}
const starting = new Set();
function buildBusy(x, spec) {
  if (starting.has(JSON.stringify([x.host,spec.folder]))) return true;
  return tasks.find(t =>
    t.host === x.host && t.spec?.folder === spec.folder && !t.stored && !t.finished && !t.error && t.state !== "状态未知") || false;
}
async function startBuild(x, spec = null, command = "") {
  if (x !== w) throw Error("工程已切换，请重新选择");
  if (x.tabs.some(f => f.busy || f.dirty)) throw Error("请先保存当前工程的修改");
  if (spec) {
    for (const other of workspaces.values()) {
      if (other.host === x.host && other.tabs.some(f => (f.busy || f.dirty) &&
        (other.root + "/" + f.path).startsWith(spec.folder + "/")))
        throw Error("请先保存 " + project(other) + " 中的修改");
    }
  }
  const key = spec && JSON.stringify([x.host,spec.folder]);
  if (spec && buildBusy(x,spec)) throw Error("该配置正在编译");
  const origin = dialog.open ? dialog.querySelector("form") : null;
  const previous = active;
  const started = Date.now();
  if (key) starting.add(key);
  try {
    buildPanel.update();
    const id = await api(x, "start", "", spec ? {spec} : {command});
    const t = {
      host:x.host, root:x.root, name:x.name, id, spec, started,
      label:spec ? taskLabel(spec) : "", time:new Date(started).toLocaleString(),
      lines:[], decoder:new TextDecoder(), offset:0, carry:"", state:"启动中",
    };
    tasks.unshift(t);
    persist();
    if (w === x && active === previous && (!origin || (origin.isConnected && dialog.open))) {
      active = t;
      if (origin && !spec) tool("build");
    }
    if (dock.visible("build")) logs.build.bind(active, true, projectTasks());
    updateTaskBadge();
    poll(t);
  } finally {
    if (key) starting.delete(key);
    buildPanel.update();
  }
}
const buildHistoryKey = "buildCustomHistory.v1";
function getBuildHistory(x) {
  const all = read(buildHistoryKey, {});
  const list = all[identity(x)];
  return Array.isArray(list) ? list.filter((s) => typeof s === "string" && s.trim()) : [];
}
function recordBuildHistory(x, cmd) {
  const clean = String(cmd || "").trim();
  if (!clean) return;
  const all = read(buildHistoryKey, {});
  const k = identity(x);
  const prev = Array.isArray(all[k]) ? all[k] : [];
  all[k] = [clean, ...prev.filter((s) => s !== clean)].slice(0, 8);
  put(buildHistoryKey, all);
}
function build() {
  if (!w) return projects();
  const x = w;
  const hist = getBuildHistory(x);
  form(
    "启动编译",
    "<p>" +
      esc(address(x)) +
      "<br>" +
      (x.host ? "独立 bash -lc" : "本地 PowerShell") +
      ' · 先保存改动。关闭输出不会终止任务。</p><textarea name=command rows=5 required placeholder="输入完整构建命令，包括所需的环境初始化"></textarea>' +
      (hist.length
        ? '<div class="buildHistory"><small class="dim">本工程近期自定义命令（点击填入）</small>' +
          hist.map((c, i) => btn("pickBuildCmd", c, "History", "row", c, String(i))).join("") +
          "</div>"
        : ""),
    "在 " + project(x) + " 运行",
    async (d) => {
      if (!d.command.trim()) return false;
      recordBuildHistory(x, d.command);
      return startBuild(x, null, d.command);
    },
  );
  for (const el of dialog.querySelectorAll('[data-action="pickBuildCmd"]')) {
    el.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const area = dialog.querySelector("textarea[name=command]");
      if (area) {
        area.value = hist[+el.dataset.value] || "";
        area.focus();
      }
    };
  }
}
function cleanProjectBuilds() {
  if (!w) return;
  const x = w;
  const finished = projectTasks().filter((t) => (t.finished || (t.stored && t.code != null)) && !t.busy);
  if (!finished.length) return notify("当前工程没有可清理的已结束构建日志");
  form(
    "清理已结束构建日志",
    "<p>将删除本工程 " + finished.length + " 条已结束构建记录及其主机日志目录（运行中的任务不受影响）。</p>",
    "清理 " + finished.length + " 条日志",
    async () => {
      let removed = 0, failed = 0;
      for (const t of finished) {
        if (t.busy || (!t.finished && !(t.stored && t.code != null))) continue;
        clearTimeout(t.timer);
        t.timer = 0;
        try {
          await api(t, "cleanBuild", "", { id: t.id });
          const idx = tasks.indexOf(t);
          if (idx >= 0) tasks.splice(idx, 1);
          if (active === t) active = projectTasks()[0] || null;
          removed++;
        } catch {
          failed++;
        }
      }
      persist();
      updateTaskBadge();
      if (dock.visible("build")) logs.build.bind(active, true, projectTasks());
      buildPanel.update();
      dialog.close();
      notify(
        failed
          ? "已清理 " + removed + " 条已结束构建日志，" + failed + " 条未能删除"
          : "已清理 " + removed + " 条已结束构建日志",
        failed > 0,
      );
    },
  );
}
function append(t, text, flush = false) {
  const trimmed = t.trimmed;
  bufferLog(t, text, flush);
  logs[t.serial ? "serial" : "build"].append(t, !trimmed && t.trimmed);
}
function confirmStopBuild(t) {
  if (!t || t.finished || t.stopping || t.stored || t.code != null) return;
  const title = t.label || project(t);
  form(
    "停止编译任务",
    "<p>将终止该构建及其子进程，已输出的日志会保留。</p><code class=buildPath>" +
      esc(title) +
      "<br>" +
      esc(address(t)) +
      "</code>",
    "停止编译",
    () => stopBuild(t),
  );
}
async function stopBuild(t) {
  if (!t || t.finished || t.stopping || t.code != null) return;
  const prevState = t.state;
  t.stopping = true;
  t.state = "正在停止";
  t.error = "";
  clearTimeout(t.timer);
  logs.build.status(t);
  buildPanel.update();
  updateTaskBadge();
  try {
    const res = await api(t, "stop", "", { id: t.id });
    if (res?.stopped) t.stopped = true;
    t.stopping = false;
    if (t.busy) {
      t.repoll = true;
    } else if (!t.finished) {
      poll(t);
    }
    logs.build.status(t);
    buildPanel.update();
    updateTaskBadge();
  } catch (e) {
    t.stopping = false;
    if (!t.finished) {
      t.state = prevState;
      t.error = String(e);
      if (!t.busy) t.timer = setTimeout(() => poll(t), 1500);
    }
    logs.build.status(t);
    buildPanel.update();
    updateTaskBadge();
    throw e;
  }
}
async function poll(t) {
  if (t.busy || t.finished) return;
  const restored = t.stored;
  t.busy = true;
  t.repoll = false;
  t.stored = false;
  logs.build.status(t);
  clearTimeout(t.timer);
  let delay = 2000;
  try {
    const d = await api(t, "poll", "", { id: t.id, offset: t.offset });
    t.offset = d.offset;
    t.finished = !d.more && d.code != null;
    if (d.stopped) t.stopped = true;
    append(
      t,
      t.decoder.decode(bytes(d.chunk), { stream: !t.finished }),
      t.finished,
    );
    t.code = d.code;
    if (t.finished) t.stopping = false;
    t.state = d.more
      ? "补读中"
      : d.code == null
        ? t.stopping
          ? "正在停止"
          : d.active
            ? "运行中"
            : "状态未知"
        : t.stopped
          ? "已停止"
          : d.code === 0
            ? "成功"
            : "失败";
    t.error = "";
    if (t.finished && !t.ended && !restored) {
      t.ended = Date.now();
      if (!dialog.open && (t.spec || t.stopped))
        notify((t.label || project(t)) + " · " + (t.stopped ? "编译已停止" : "编译" + t.state));
    }
    delay = d.more || t.repoll ? 50 : (d.active || t.stopping || Date.now() - t.started < 15000) ? 2000 : 0;
  } catch (e) {
    t.state = t.stopping ? "正在停止" : "状态未知";
    t.error = String(e);
    delay = t.repoll ? 50 : 0;
  }
  t.busy = false;
  persist();
  updateTaskBadge();
  logs.build.status(t);
  buildPanel.update();
  if (!t.finished && delay) t.timer = setTimeout(() => poll(t), delay);
}
async function jump(line, t = active) {
  let m = diag(line);
  if (!m) return;
  if (!t) return;
  let path = m.path.replaceAll("\\", "/"),
    root = t.root.replaceAll("\\", "/").replace(/\/$/, "");
  if (path.startsWith(root + "/")) path = path.slice(root.length + 1);
  if (t.spec) {
    const seq = nextTabRequest();
    path = await api(t, "buildSource", m.path, {spec:t.spec});
    if (seq !== tabSeq) return;
  }
  let x = workspaces.get(identity(t));
  if (!x || x !== w) {
    if (x) switchTo(x);
    else if (!(await enter(t))) return;
  } else rememberFile();
  if (!dock.visible("source")) dock.select("source");
  if (!(await openFile(path, { line: m.line, column: m.column }))) return;
  head();
  notify("显示当前工作树 · " + path + " 第 " + m.line + " 行");
}
function tool(next) {
  if (next) {
    dock.show(next, true);
    if (next === "shell" && shell) shell.term.focus();
    if (next === "serial" && serial && !logs.serial.isFiltering()) focusSerialSoon(serial);
  } else dock.hide("shell");
}
const ioTheme = () => ({
  background: getComputedStyle(document.body).getPropertyValue("--bg").trim(),
  foreground: getComputedStyle(document.body).getPropertyValue("--ink").trim(),
  cursor: getComputedStyle(document.body).getPropertyValue("--accent").trim(),
  selectionBackground: getComputedStyle(document.body).getPropertyValue("--selection").trim(),
});
function displayTool(focusTerminal = false) {
  const floatingSource = dock.floating("source");
  const floatingGit = dock.floating("git");
  const parent = floatingSource ? $("sourcePane") : $("workspaceShell");
  const sidebarEl = $("sidebar");
  const gitEl = $("gitSidebar");
  const gitSideHost = $("gitSideHost");
  if (sidebarEl.parentElement !== parent) {
    // Reparenting clears scroll offsets before the new panel is rendered.
    savePanelScroll();
    displayedPanel = null;
    parent.append(sidebarEl);
  }
  const gitTarget = floatingGit || gitDock === "workspace"
    ? $("gitPane")
    : gitDock === "in-files"
      ? sidebarEl
      : gitSideHost;
  if (gitEl.parentElement !== gitTarget) {
    saveGitScroll();
    displayedGit = null;
    gitTarget.append(gitEl);
  }
  syncShellOrder();
  const showGitSide = !!w && !floatingGit && isGitSideHost() && gitSideOpen && dock.visible("source");
  const wasGitSideHidden = gitSideHost.hidden;
  gitSideHost.hidden = !showGitSide;
  if (showGitSide) {
    html(
      "gitSideHead",
      '<div class="dockTabs"><button type="button" data-drag="git" class="on" title="拖动可移回工作区或拖到「文件」栏内合并为标签">' +
        ICONS.GitGraph + "Git</button></div>" +
        btn("refreshGit", "", "RefreshCw", "dockControl", "刷新 Git") +
        btn("floatGitSide", "", "ExternalLink", "dockControl", "独立窗口 · Git") +
        btn("closeGitSide", "", "X", "dockControl", "隐藏面板 · Git"),
    );
  }
  const showGit = isGitShown();
  const showSidebar = !!w && side === "tree" && (dock.visible("git") || dock.visible("source"));
  const wasHidden = sidebarEl.hidden;
  sidebarEl.hidden = !showSidebar;
  if ((wasHidden !== sidebarEl.hidden && parent === $("workspaceShell")) || wasGitSideHidden !== gitSideHost.hidden) {
    dock.draw();
  }
  // Keep top nav Git pill lit when Git is shown inside/beside the file sidebar.
  const gitNav = $("tools")?.querySelector('[data-drag="git"]');
  if (gitNav && gitDock !== "workspace") {
    gitNav.classList.toggle("pinned", showGit);
  }
  // Changing a neighbour must leave Git composition, selection and scroll alone.
  if (!showSidebar || !displayedPanel || displayedPanel !== w.positions?.tree || gitDock === "in-files") panel();
  if (!showGit || !w || !displayedGit || displayedGit !== w.positions?.git) renderGitPanel();
  for (const kind of ["build","serial"])
    logs[kind].bind(kind === "serial" ? serial : active, dock.visible(kind), kind === "serial" ? [] : projectTasks());
  if (dock.visible("build")) buildPanel.bind(w);
  if (dock.visible("transfer")) transfers.bind(w);
  sceneBadge("serial", serial ? (serial.closed || serial.closeFailed ? "!" : "●") : "", !!serial?.closed);
  for (const s of sessions) s.el.hidden = s !== shell;
  if (dock.visible("shell")) {
    bar();
    if (shell) {
      if (w && shell.key === identity(w) && !shell.closed) w.lastShellId = shell.id;
      shell.fit.fit();
      if (focusTerminal) shell.term.focus();
    }
  }
}
// Keep a distinguishing parent when multiple shells share a directory name.
function shellPath(path, peers, depth) {
  const parts = path.split("/");
  while (depth < parts.length) {
    const suffix = parts.slice(-depth).join("/");
    if (!peers.some(p => p !== path && (p === suffix || p.endsWith("/" + suffix)))) break;
    depth++;
  }
  return depth >= parts.length ? path : (depth === 1 ? "" : "…/") + parts.slice(-depth).join("/");
}
const shellPrefix = s => s.no + (s.status ? " · " + s.status : "") + " · ";
const shellTitle = s => "终端 " + shellPrefix(s) + s.desc;
function shellLabel(s) {
  const here = s.key === identity(w);
  const peers = sessions.filter(t => t.key === s.key);
  const dir = s.cwd && shellPath(s.cwd, peers.map(t => t.cwd), here ? 1 : 2);
  const root = here ? s.name : "其他工程 · " + s.host + " " +
    shellPath(s.root, sessions.filter(t => t.host === s.host).map(t => t.root), 2);
  return shellPrefix(s) + root + (dir ? " · " + dir : "");
}
function shellStatus(s, status) {
  s.status = status;
  if (!dock.visible("shell") || s.removed) return;
  // Keep the original button and its keyboard focus when a background session exits.
  const tab = $("bar").querySelector('[data-action="session"][data-value="' + sessions.indexOf(s) + '"]');
  if (!tab) return;
  tab.title = shellTitle(s);
  tab.setAttribute("aria-label", tab.title);
  tab.querySelector("span").textContent = shellLabel(s);
  revealSession();
}
function bar() {
  html("bar", sessions.map((s,i) => {
    const title = esc("关闭终端 " + s.no + " · " + s.desc + "（前台程序可能中断）");
    return '<div class="sessionTab">' +
      btn("session",shellLabel(s),"Terminal",s===shell?"on":"",shellTitle(s),i) +
      '<button type="button" tabindex="-1" data-action="endShell" data-value="' + s.id +
      '" title="' + title + '" aria-label="' + title + '">' + ICONS.X + '</button></div>';
  }).join("") + btn("newShell",shell?"":"新建终端","Plus","","新终端") +
    (shell ? fill + btn("clearShell", "", "Eraser", "", "清空当前终端显示") : ""));
  revealSession();
}
async function endShell(s) {
  if (!s || s.removed || s.closing) return;
  // Invalidate pending input, including commands typed before registration.
  s.inputEpoch++;
  s.closing = io(s.id, "close");
  try {
    await s.closing;
  } catch (error) {
    notify("终端 " + s.no + " 关闭失败 · " + (error?.message || error), true);
    return;
  } finally {
    s.closing = null;
  }
  const bar = $("bar");
  const tab = bar.querySelector(rowSelector("endShell", s.id))?.closest(".sessionTab");
  const focus = bar.ownerDocument.activeElement;
  const refocus = !dialog.open && (tab?.contains(focus) || s.el.contains(focus));
  const index = disposeShell(s);
  if (index < 0) return;
  if (shell !== s) {
    // Preserve the other buttons and their focus even if their indices change.
    if (dock.visible("shell")) {
      tab?.remove();
      bar.querySelectorAll('[data-action="session"]').forEach((button, i) => {
        button.dataset.value = String(i);
        button.querySelector("span").textContent = shellLabel(sessions[i]);
      });
      revealSession();
      if (refocus) shell?.term.focus();
    }
    return;
  }
  tab?.remove();
  shell = null;
  if (!dock.visible("shell")) return;
  if (w && s.key === identity(w)) shell = projectShell();
  if (shell) displayTool(refocus);
  else tool("");
}
function projectShell() {
  if (!w) return null;
  const key = identity(w);
  const usable = (s) => s.key === key && !s.closed && !s.closing;
  return sessions.find((s) => s.id === w.lastShellId && usable(s)) ?? sessions.findLast(usable);
}
function disposeShell(s) {
  const index = sessions.indexOf(s);
  if (index < 0) return -1;
  s.removed = true;
  s.closed = true;
  sessions.splice(index, 1);
  // xterm 5.5 does not register its screen DPR monitor for disposal.
  // Recheck this private compatibility hook when upgrading xterm.
  s.term._core?._coreBrowserService?._screenDprMonitor?.dispose?.();
  s.ch.onmessage = () => {};
  s.term.dispose();
  s.el.remove();
  return index;
}
async function newShell(cwd = "") {
  if (!w) return projects();
  const fonts = $("terms").ownerDocument.fonts;
  const termSize = Math.max(11, editorFontSize - 1);
  const readyFont = fonts.check(termSize + "px " + terminalFont);
  const x = w,
    term = new Terminal({
      fontSize: termSize,
      fontFamily: readyFont ? terminalFont : monoFont,
      scrollback: 10000,
      minimumContrastRatio: 4.5,
      theme: ioTheme(),
    }),
    fit = new FitAddon(),
    el = document.createElement("div"),
    id = uid(),
    ch = new Channel();
  const s = {
    id,
    term,
    el,
    fit,
    ch,
    name: project(x),
    cwd,
    host: x.host || "本机",
    root: x.host ? x.root : x.root.replaceAll("\\", "/"),
    key: identity(x),
    desc: cwd ? address(x) + " · 启动目录 " + cwd : address(x),
    no: ++shellCount,
    status: "连接中",
    inputEpoch: 0,
  };
  // Retry only empty startup failures. Preserve any actual terminal output.
  for (const previous of sessions.filter(t =>
    t.retryable && !t.closing && t.key === s.key && t.cwd === cwd
  )) disposeShell(previous);
  sessions.push(s);
  shell = s;
  $("terms").append(el);
  term.loadAddon(fit);
  term.open(el);
  tool("shell");
  // Updating fontFamily after decoding makes xterm measure the real cell width.
  if (!readyFont) fonts.load("15px " + terminalFont).then(() => {
    if (s.removed) return;
    term.options.fontFamily = terminalFont;
    if (dock.visible("shell") && shell === s) fit.fit();
  }).catch(console.warn);
  const live = () => !s.closed && !s.closing && !s.removed;
  const report = (e) => { if (live()) notify(e, true); };
  let ready;
  let writes = new Promise((resolve) => { ready = resolve; });
  const sendShellText = (text) => {
    if (!live() || !text) return;
    const epoch = s.inputEpoch;
    writes = writes.then(() => {
      if (live() && epoch === s.inputEpoch) return io(id, "write", { text });
    }).catch(e => {
      // A missing prefix can change a command. Discard its queued tail, including Enter.
      if (!live() || epoch !== s.inputEpoch) return;
      s.inputEpoch++;
      notify("终端 " + s.no + " 输入失败，已取消待发输入，请核对命令行。" + (e?.message || e), true);
    });
  };
  const pasteToShell = async () => {
    if (!live()) return;
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text || !live()) return;
      const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").filter((l) => l.length > 0);
      if (lines.length > 1 && !dialog.open) {
        const preview = lines.slice(0, 4).join("\n") + (lines.length > 4 ? "\n…" : "");
        return form(
          "粘贴多行文本到终端？",
          "<p>即将向终端 " + s.no + "（" + esc(s.host) + "）连续发送 " + lines.length + " 行内容：</p><pre>" +
            esc(preview) + "</pre>",
          "确认发送",
          () => {
            sendShellText(text);
            dialog.addEventListener("close", () => queueMicrotask(() => term.focus()), { once: true });
          },
        );
      }
      sendShellText(text);
    } catch {
      notify("无法读取剪贴板，请使用快捷键粘贴");
    }
  };
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    if (e.ctrlKey && !e.altKey && e.key === "Tab" && w?.tabs?.length > 1 &&
        !inputTarget.closest("input, select, textarea:not(.inputarea)")) {
      e.preventDefault();
      e.stopPropagation();
      const idx = w.tabs.indexOf(w.file);
      const next = (idx + (e.shiftKey ? -1 : 1) + w.tabs.length) % w.tabs.length;
      showFile(w.tabs[next]);
      return;
    }
    const key = e.key.toLowerCase();
    if (((e.ctrlKey && e.shiftKey && key === "c") || (e.ctrlKey && e.key === "Insert")) && term.hasSelection()) {
      navigator.clipboard?.writeText?.(term.getSelection()).catch(() => {});
      return false;
    }
    if ((e.ctrlKey && e.shiftKey && key === "v") || (e.shiftKey && e.key === "Insert")) {
      pasteToShell();
      return false;
    }
    return true;
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (term.hasSelection()) {
      navigator.clipboard?.writeText?.(term.getSelection()).catch(() => {});
      term.clearSelection();
      notify("已复制选中文本");
    } else {
      pasteToShell();
    }
  });
  term.onData(sendShellText);
  let emptyStartup = true;
  ch.onmessage = (data) => {
    if (s.removed || s.closed) return;
    if (!data) {
      s.closed = true;
      shellStatus(s, "已结束");
      term.writeln("\r\n[会话已结束]");
      return;
    }
    emptyStartup = false;
    term.write(bytes(data));
  };
  try {
    const { cols, rows } = term;
    await invoke("connect", {
      q: { id, host: x.host, root: x.root, cwd, cols, rows },
      ch,
    });
    // A close sent before registration can miss the session. Wait for its
    // outcome before cleaning up a late registration or resuming a failed close.
    if (s.closing) await s.closing.catch(() => {});
    if (s.removed) return io(id, "close").catch(e => notify(e, true));
    if (s.closed) return;
    emptyStartup = false;
    shellStatus(s, "");
    if (dock.visible("shell") && shell === s) fit.fit();
    // The visible terminal can resize while the host is still registering it.
    const resize = ({ cols, rows }) => {
      if (live()) return io(id, "resize", { cols, rows }).catch(report);
    };
    term.onResize(resize);
    if (cols !== term.cols || rows !== term.rows) await resize(term);
  } catch (e) {
    if (s.closed) return;
    s.retryable = emptyStartup;
    s.closed = true;
    shellStatus(s, "连接失败");
    if (!s.removed) term.writeln(String(e));
  } finally {
    ready();
  }
}
let shellCount = 0, portRequest = 0;
const pendingSerial = new Map();
const defaultSerialCommands = [
  "dmesg | grep -i camera",
  "ls /dev/video*",
  "uname -a",
  "getprop ro.product.board",
];
let serialPortsBusy = false;
let serialConnecting = false;
async function refreshSerialPorts({ quiet = true } = {}) {
  if (serialPortsBusy || serial) return;
  serialPortsBusy = true;
  try {
    const [list, labels] = await Promise.all([
      io("", "ports"),
      io("", "portLabels").catch(() => ({})),
    ]);
    if (!serial) logs.serial.setPorts(list, read("serialPort", ""), read("serialBaud", "115200"), labels || {});
  } catch (e) {
    if (!quiet) notify(e, true);
  } finally {
    serialPortsBusy = false;
  }
}
let serialEchoOn = read("serialEcho", false) === true;
function renderSerialSendBar(s) {
  html(
    "send",
    "<small>" +
      esc(s.port) +
      " · " +
      esc(s.name) +
      '</small><input class=grow id=line placeholder="输入整行串口文本"><select id=eol style="width:90px"><option>CRLF</option><option>LF</option><option>CR</option><option>无</option></select>' +
      '<label class="serialEcho" title="本地回显已发送指令（适合 U-Boot 或无远程回显的原始串口）"><input type="checkbox" id="serialEcho"' +
      (serialEchoOn ? " checked" : "") +
      ">回显</label>" +
      btn("send", "发送", "Send"),
  );
}
function echoSerialTx(s, text) {
  if (!serialEchoOn || !s || !text) return;
  const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");
  if (!clean) return;
  s.term?.writeln("\r\n\x1b[36m[TX] " + clean.replace(/\n/g, "\r\n[TX] ") + "\x1b[0m");
  append(s, "[TX] " + clean + "\n");
}
async function connectSerialInline() {
  if (serial || serialConnecting) return;
  const { port, baud } = logs.serial.quickSelection();
  if (!port) {
    await refreshSerialPorts({ quiet: false });
    return notify("未发现可用串口，请插入设备后刷新", true);
  }
  if (!Number.isFinite(baud) || baud <= 0) return notify("请输入有效的波特率", true);
  serialConnecting = true;
  const ch = new Channel(),
    id = uid();
  const s = {
    id,
    ch,
    lines: [],
    carry: "",
    earlyBytes: [],
    serial: true,
    port,
    baud,
    key: w ? identity(w) : "",
    name: w ? project(w) : "本机",
    inputEpoch: 0,
    writes: Promise.resolve(),
    locked: false,
    confirmedKey: "",
  };
  attachSerialChannel(s, ch);
  const previous = pendingSerial.get(s.port);
  logs.serial.setConnecting(true);
  const connecting = (async () => {
    if (previous) await previous.catch(() => {});
    if (serial) return false;
    await invoke("connect", { q: { id, port: s.port, baud: s.baud }, ch });
    if (!serial) return true;
    await io(id, "close").catch((e) => notify(e, true));
    return false;
  })();
  pendingSerial.set(s.port, connecting);
  try {
    if (!(await connecting)) return;
  } catch (e) {
    notify("串口连接失败 · " + (e?.message || e), true);
    return;
  } finally {
    if (pendingSerial.get(s.port) === connecting) pendingSerial.delete(s.port);
    serialConnecting = false;
    logs.serial.setConnecting(false);
  }
  put("serialPort", s.port);
  put("serialBaud", String(s.baud));
  serial = s;
  logs.serial.resetConnection();
  mountSerialTerm(s);
  renderSerialSendBar(s);
  tool("serial");
  head();
}
function getSerialCommands() {
  const saved = read("serialCommands", null);
  return Array.isArray(saved) ? saved.filter((s) => typeof s === "string" && s.trim()) : defaultSerialCommands;
}
function saveSerialCommands(list) {
  put("serialCommands", list);
  logs.serial.renderCommands();
}
function focusSerialSoon(s) {
  const focus = () => {
    if (serial === s && !dialog.open && dock.visible("serial") && !logs.serial.isFiltering())
      s.term?.focus();
  };
  if (dialog.open) dialog.addEventListener("close", () => queueMicrotask(focus), { once: true });
  else focus();
}
function disposeSerialTerm(s) {
  if (!s) return;
  if (s.ch) s.ch.onmessage = () => {};
  if (!s.term) return;
  // xterm 5.5 does not register its screen DPR monitor for disposal.
  s.term._core?._coreBrowserService?._screenDprMonitor?.dispose?.();
  s.term.dispose();
  s.el?.remove();
  s.term = null;
  s.fit = null;
  s.el = null;
}
let serialTimestampOn = read("serialTimestamp", false) === true;
let serialAutoReconnectOn = read("serialAutoReconnect", false) === true;
let serialHighlightRules = normalizeRules(read("serialHighlights", []));
let serialHighlightMatcher = buildMatcher(serialHighlightRules);
function cancelSerialReconnect(s) {
  if (!s) return;
  if (s.reconnectTimer) {
    clearTimeout(s.reconnectTimer);
    s.reconnectTimer = 0;
  }
  s.autoWaiting = false;
}
function scheduleSerialReconnect(s, delay = 1500) {
  if (!s || serial !== s || !s.closed || s.closing || s.closeFailed || s.reconnecting || !serialAutoReconnectOn) return;
  cancelSerialReconnect(s);
  s.autoWaiting = true;
  logs.serial.status(s);
  s.reconnectTimer = setTimeout(async () => {
    s.reconnectTimer = 0;
    if (serial !== s || !s.closed || s.closing || s.closeFailed || s.reconnecting || !serialAutoReconnectOn) {
      s.autoWaiting = false;
      if (serial === s) logs.serial.status(s);
      return;
    }
    try {
      const list = await io("", "ports").catch(() => []);
      if (serial !== s || !s.closed || s.closing || s.reconnecting || !serialAutoReconnectOn) return;
      if (Array.isArray(list) && list.includes(s.port)) {
        const ok = await reconnectSerial({ silent: true });
        if (ok) return;
      }
    } catch {}
    if (serial === s && s.closed && !s.closing && !s.closeFailed && !s.reconnecting && serialAutoReconnectOn) {
      scheduleSerialReconnect(s, Math.min(4000, Math.round(delay * 1.4)));
    } else {
      s.autoWaiting = false;
      if (serial === s) logs.serial.status(s);
    }
  }, delay);
}
async function toggleSerialRecord() {
  const s = serial;
  if (!s || s.closing || s.closeFailed || s.pickingRecord) return;
  if (s.recordPath) {
    const prev = s.recordPath;
    s.recordPath = "";
    try {
      if (!s.closed) await io(s.id, "recordStop");
    } catch (e) {
      notify("停止录制失败 · " + (e?.message || e), true);
    }
    logs.serial.status(s);
    notify("已停止录制：" + prev);
    return;
  }
  if (s.closed) return notify("串口已断开，重连后可开始录制", true);
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const defaultName = "serial-" + s.port.replace(/[^\w.-]+/g, "_") + "-" + stamp + ".log";
  s.pickingRecord = true;
  let picked = "";
  try {
    picked = await invoke("api", { q: { op: "pickSaveLog", name: defaultName } });
  } finally {
    s.pickingRecord = false;
  }
  if (!picked || serial !== s || s.closed || s.closing) return;
  await io(s.id, "recordStart", { path: picked, append: false });
  if (serial !== s || s.closed || s.closing) {
    io(s.id, "recordStop").catch(() => {});
    return;
  }
  s.recordPath = picked;
  logs.serial.status(s);
  notify("已开始实时落盘录制：" + picked);
}
function setSerialHighlights(rules) {
  serialHighlightRules = normalizeRules(rules);
  serialHighlightMatcher = buildMatcher(serialHighlightRules);
  put("serialHighlights", serialHighlightRules);
  serial?.formatter?.setRules(serialHighlightRules);
  logs.serial.redraw();
}
function attachSerialChannel(s, ch) {
  s.ch = ch;
  s.dec = new TextDecoder();
  s.formatter = createSerialFormatter({ timestamps: serialTimestampOn, rules: serialHighlightRules });
  ch.onmessage = (data) => {
    if (s.ch !== ch) return;
    if (!data) {
      append(s, s.dec.decode(), true);
      s.closed = true;
      s.inputEpoch++;
      s.term?.writeln(
        serialAutoReconnectOn
          ? "\r\n\x1b[33m[串口已断开 · 正在等待端口恢复自动重连…]\x1b[0m"
          : "\r\n\x1b[33m[串口已断开 · 可点顶部「重连」恢复连接]\x1b[0m",
      );
      if (serial === s) {
        notify(
          serialAutoReconnectOn ? "串口已断开，正在等待端口恢复自动重连" : "串口已断开，历史数据仍可导出",
          true,
        );
        logs.serial.status(s);
        sceneBadge("serial", "!", true);
        if (serialAutoReconnectOn) scheduleSerialReconnect(s, 1200);
      }
      return;
    }
    const raw = bytes(data);
    s.rxBytes = (s.rxBytes || 0) + raw.byteLength;
    const now = Date.now();
    if (serial === s && now - (s.rxStamp || 0) >= 500) {
      s.rxStamp = now;
      logs.serial.status(s);
    }
    const decoded = s.dec.decode(raw, { stream: true });
    if (s.formatter.timestamps || s.formatter.matcher) {
      const formatted = s.formatter.transform(decoded);
      if (s.term) s.term.write(formatted.term);
      else s.earlyBytes.push(new TextEncoder().encode(formatted.term));
    } else {
      if (s.term) s.term.write(raw);
      else s.earlyBytes.push(raw);
    }
    append(s, decoded);
  };
}
function enqueueSerial(s, text) {
  const live = () => serial === s && !s.closed && !s.closing && !s.closeFailed && !s.reconnecting;
  if (!live()) return;
  const epoch = s.inputEpoch;
  s.writes = s.writes
    .then(() => {
      if (live() && epoch === s.inputEpoch) return io(s.id, "write", { text });
    })
    .catch((e) => {
      if (!live() || epoch !== s.inputEpoch) return;
      s.inputEpoch++;
      notify("串口发送失败，已取消待发输入。" + (e?.message || e), true);
    });
}
function writeSerialRaw(s, text, { confirmMultiline = false } = {}) {
  if (!s || !text) return;
  if (s.closeFailed) return notify("串口状态未确认，请重试断开", true);
  if (s.closed || s.closing || s.reconnecting) return notify("串口未连接", true);
  if (s.locked) return notify("串口已锁定为只读，点击顶部锁图标解锁");
  const currentKey = w ? identity(w) : "";
  const proceed = () => {
    if (serial !== s || s.closed || s.closing || s.closeFailed || s.locked) return;
    const normalized = confirmMultiline ? text.replace(/\r\n/g, "\r").replace(/\n/g, "\r") : text;
    const nonEmptyLines = confirmMultiline
      ? normalized.split("\r").filter((line) => line.length > 0)
      : [];
    if (confirmMultiline && nonEmptyLines.length > 1) {
      if (dialog.open) return;
      const preview = nonEmptyLines.slice(0, 4).join("\n") + (nonEmptyLines.length > 4 ? "\n…" : "");
      return form(
        "粘贴多行文本到串口？",
        "<p>即将向 " +
          esc(s.port + " · " + s.name) +
          " 连续发送 " +
          nonEmptyLines.length +
          " 行内容：</p><pre>" +
          esc(preview) +
          "</pre>",
        "确认发送",
        () => {
          enqueueSerial(s, normalized);
          focusSerialSoon(s);
        },
      );
    }
    enqueueSerial(s, normalized);
  };
  if (w && s.key !== currentKey && s.confirmedKey !== currentKey) {
    if (dialog.open) return;
    return form(
      "跨工程串口输入",
      "<p>当前串口关联 " + esc(s.name + " · " + s.port) + "，确认在当前工程向该设备输入？</p>",
      "允许输入",
      () => {
        s.confirmedKey = currentKey;
        proceed();
        focusSerialSoon(s);
      },
    );
  }
  proceed();
}
async function pasteSerial(s) {
  if (!s || s.closed || s.closing || s.closeFailed) return;
  if (s.locked) return notify("串口已锁定为只读，点击顶部锁图标解锁");
  try {
    const text = await navigator.clipboard?.readText?.();
    if (text) writeSerialRaw(s, text, { confirmMultiline: true });
  } catch {
    notify("无法读取剪贴板，请使用快捷键粘贴");
  }
}
function mountSerialTerm(s) {
  const host = logs.serial.termHost;
  const fonts = host.ownerDocument.fonts;
  const termSize = Math.max(11, editorFontSize - 1);
  const readyFont = fonts.check(termSize + "px " + terminalFont);
  const term = new Terminal({
    fontSize: termSize,
    fontFamily: readyFont ? terminalFont : monoFont,
    scrollback: 10000,
    minimumContrastRatio: 4.5,
    convertEol: true,
    cursorBlink: true,
    theme: ioTheme(),
  });
  const fit = new FitAddon();
  const el = document.createElement("div");
  const bottomBtn = document.createElement("button");
  bottomBtn.type = "button";
  bottomBtn.className = "serialBottomBtn";
  bottomBtn.textContent = "↓ 回到底部";
  bottomBtn.hidden = true;
  bottomBtn.onclick = () => {
    term.scrollToBottom();
    bottomBtn.hidden = true;
    term.focus();
  };
  s.term = term;
  s.fit = fit;
  s.el = el;
  host.replaceChildren(el, bottomBtn);
  term.loadAddon(fit);
  term.open(el);
  const syncBottomBtn = () => {
    const buf = term.buffer?.active;
    if (!buf) return;
    const away = buf.baseY - buf.viewportY > 2;
    if (bottomBtn.hidden === away) bottomBtn.hidden = !away;
  };
  term.onScroll(syncBottomBtn);
  term.onRender(syncBottomBtn);
  if (!readyFont)
    fonts
      .load("15px " + terminalFont)
      .then(() => {
        if (serial !== s || !s.term) return;
        term.options.fontFamily = terminalFont;
        logs.serial.fit();
      })
      .catch(console.warn);
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    if (e.ctrlKey && !e.altKey && e.key === "Tab" && w?.tabs?.length > 1 &&
        !inputTarget.closest("input, select, textarea:not(.inputarea)")) {
      e.preventDefault();
      e.stopPropagation();
      const idx = w.tabs.indexOf(w.file);
      const next = (idx + (e.shiftKey ? -1 : 1) + w.tabs.length) % w.tabs.length;
      showFile(w.tabs[next]);
      return;
    }
    const key = e.key.toLowerCase();
    if (((e.ctrlKey && e.shiftKey && key === "c") || (e.ctrlKey && e.key === "Insert")) && term.hasSelection()) {
      navigator.clipboard?.writeText?.(term.getSelection()).catch(() => {});
      return false;
    }
    if ((e.ctrlKey && e.shiftKey && key === "v") || (e.shiftKey && e.key === "Insert")) {
      pasteSerial(s);
      return false;
    }
    return true;
  });
  el.addEventListener("mousedown", (e) => {
    // Allow dragging an existing selection (e.g. double-clicked word or triple-clicked line)
    // straight into the bottom-right scratchpad notepad.
    if (e.button !== 0 || e.detail !== 1 || !term.hasSelection()) return;
    const screen = el.querySelector(".xterm-screen");
    const pos = term.getSelectionPosition();
    if (!screen || !pos) return;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const col = Math.max(0, Math.min(term.cols - 1, Math.floor(((e.clientX - rect.left) / rect.width) * term.cols)));
    const row = Math.max(0, Math.min(term.rows - 1, Math.floor(((e.clientY - rect.top) / rect.height) * term.rows)));
    const bufRow = term.buffer.active.viewportY + row;
    const afterStart = bufRow > pos.start.y || (bufRow === pos.start.y && col >= pos.start.x);
    const beforeEnd = bufRow < pos.end.y || (bufRow === pos.end.y && col <= pos.end.x);
    if (!afterStart || !beforeEnd) return;
    const selected = term.getSelection();
    if (!selected) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const doc = el.ownerDocument,
      win = doc.defaultView;
    const startX = e.clientX,
      startY = e.clientY;
    let dragging = false,
      ghost = null;
    const finish = (dropEvent, cancelled = false) => {
      win.removeEventListener("mousemove", move, true);
      win.removeEventListener("mouseup", up, true);
      win.removeEventListener("keydown", key, true);
      win.removeEventListener("blur", cancel, true);
      ghost?.remove();
      ghost = null;
      logs.serial.scratch?.classList.remove("dropActive");
      if (dragging && !cancelled && dropEvent) {
        const hit = doc.elementFromPoint(dropEvent.clientX, dropEvent.clientY);
        if (hit?.closest("#serialPane .serialNoteSection, #serialScratch")) {
          logs.serial.appendScratch(selected);
        }
      } else if (!dragging && !cancelled) {
        term.clearSelection();
        term.focus();
      }
    };
    const cancel = () => finish(null, true);
    const move = (ev) => {
      if (!(ev.buttons & 1)) return finish(ev, !dragging);
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      if (!dragging) {
        dragging = true;
        ghost = doc.createElement("div");
        ghost.className = "serialDragGhost";
        const preview = selected.replace(/\s+/g, " ").trim();
        ghost.textContent = preview.length > 48 ? preview.slice(0, 48) + "…" : preview;
        doc.body.append(ghost);
      }
      ghost.style.left = ev.clientX + 12 + "px";
      ghost.style.top = ev.clientY + 12 + "px";
      const hit = doc.elementFromPoint(ev.clientX, ev.clientY);
      logs.serial.scratch?.classList.toggle("dropActive", !!hit?.closest("#serialPane .serialNoteSection, #serialScratch"));
    };
    const up = (ev) => finish(ev, false);
    const key = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        finish(null, true);
      }
    };
    win.addEventListener("mousemove", move, true);
    win.addEventListener("mouseup", up, true);
    win.addEventListener("keydown", key, true);
    win.addEventListener("blur", cancel, true);
  }, true);
  el.addEventListener("mouseup", () => {
    if (term.hasSelection()) navigator.clipboard?.writeText?.(term.getSelection()).catch(() => {});
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (term.hasSelection()) {
      navigator.clipboard?.writeText?.(term.getSelection()).catch(() => {});
      term.clearSelection();
      notify("已复制选中文本");
    } else {
      pasteSerial(s);
    }
  });
  term.onData((data) => {
    const multiline = data.length > 1 && /[\r\n]/.test(data.slice(0, -1));
    writeSerialRaw(s, data, { confirmMultiline: multiline });
  });
  for (const chunk of s.earlyBytes) term.write(chunk);
  s.earlyBytes = [];
}
async function reconnectSerial({ silent = false } = {}) {
  const s = serial;
  if (!s || !s.closed || s.closing || s.closeFailed || s.reconnecting) return false;
  cancelSerialReconnect(s);
  const previous = pendingSerial.get(s.port);
  s.reconnecting = true;
  logs.serial.status(s);
  const id = uid();
  const ch = new Channel();
  const earlyMessages = [];
  ch.onmessage = (data) => earlyMessages.push(data);
  const task = (async () => {
    if (previous) await previous.catch(() => {});
    if (serial !== s || s.closing) return false;
    await invoke("connect", { q: { id, port: s.port, baud: s.baud }, ch });
    if (serial === s && !s.closing) return true;
    await io(id, "close").catch((e) => notify(e, true));
    return false;
  })();
  pendingSerial.set(s.port, task);
  try {
    if (!(await task)) return false;
    s.id = id;
    s.closed = false;
    s.autoWaiting = false;
    s.inputEpoch++;
    s.writes = Promise.resolve();
    attachSerialChannel(s, ch);
    s.term?.writeln("\r\n\x1b[32m[已重新连接 " + s.port + " · " + s.baud + "]\x1b[0m");
    sceneBadge("serial", "●", false);
    for (const msg of earlyMessages) ch.onmessage(msg);
    if (s.recordPath && !s.closed && !s.closing) {
      await io(s.id, "recordStart", { path: s.recordPath, append: true }).catch((e) => {
        s.recordPath = "";
        notify("重连后恢复录制失败 · " + (e?.message || e), true);
      });
    }
    if (!s.closed && dock.visible("serial") && !logs.serial.isFiltering()) s.term?.focus();
    return !s.closed;
  } catch (e) {
    if (!silent) notify("串口重连失败 · " + (e?.message || e), true);
    return false;
  } finally {
    if (pendingSerial.get(s.port) === task) pendingSerial.delete(s.port);
    s.reconnecting = false;
    if (serial === s) logs.serial.status(s);
  }
}
async function ports() {
  const token = ++portRequest, tab = tabSeq, origin = dialog.querySelector("form");
  const current = () => token === portRequest && tab === tabSeq && !serial &&
    !dialog.open && origin === dialog.querySelector("form");
  let list;
  try {
    list = await io("", "ports");
  } catch (e) {
    if (current()) throw e;
    return;
  }
  if (!current()) return;
  form(
    "连接本机串口",
    "<p>8N1 · UTF-8　手动关联 " +
      esc(w ? project(w) : "本机") +
      "</p><label>端口<select name=port required>" +
      list.map((p) => "<option>" + esc(p) + "</option>").join("") +
      "</select></label>" +
      (!list.length
        ? "<small>未发现可用端口，请插入设备后重新打开。</small>"
        : "") +
      field("baud", "波特率", "", "115200"),
    "连接",
    async (d) => {
      const ch = new Channel(),
        id = uid();
      const s = {
        id,
        ch,
        lines: [],
        carry: "",
        earlyBytes: [],
        serial: true,
        port: d.port,
        baud: Number(d.baud),
        key: w ? identity(w) : "",
        name: w ? project(w) : "本机",
        inputEpoch: 0,
        writes: Promise.resolve(),
        locked: false,
        confirmedKey: "",
      };
      attachSerialChannel(s, ch);
      const origin = dialog.querySelector("form");
      // A dismissed connection may still own this port. Wait only for this
      // port and skip any intervening forms that have since been dismissed.
      const current = () => origin.isConnected && dialog.open && !serial;
      const previous = pendingSerial.get(s.port);
      const connecting = (async () => {
        if (previous) {
          notify("正在等待上一次连接释放串口…");
          await previous.catch(() => {});
          if (!current()) return false;
          $("message").textContent = "";
        }
        await invoke("connect", { q: { id, port: s.port, baud: s.baud }, ch });
        if (current()) return true;
        await io(id, "close").catch((e) => notify(e, true));
        return false;
      })();
      pendingSerial.set(s.port, connecting);
      try {
        if (!(await connecting)) return false;
      } finally {
        if (pendingSerial.get(s.port) === connecting) pendingSerial.delete(s.port);
      }
      put("serialPort", s.port);
      put("serialBaud", String(s.baud));
      serial = s;
      logs.serial.resetConnection();
      mountSerialTerm(s);
      // Keep the draft, selection and line ending for this connection only.
      renderSerialSendBar(s);
      tool("serial");
      head();
    },
  );
}
let serialDraft = 0;
$("send").addEventListener("keydown", e => {
  if (e.key === "Enter" && e.repeat && e.target.closest('[data-action="send"]'))
    e.preventDefault();
});
$("send").addEventListener("input", (event) => {
  if (event.target.id === "line") serialDraft++;
});
$("send").addEventListener("change", (event) => {
  if (event.target.id === "serialEcho") {
    serialEchoOn = !!event.target.checked;
    put("serialEcho", serialEchoOn);
  }
});
async function send() {
  if (serial?.closeFailed) throw Error("串口状态未确认，请重试断开");
  if (!serial || serial.closed || serial.closing) throw Error("串口未连接");
  if (serial.locked) throw Error("串口已锁定为只读，请先解锁");
  // Do not create a second confirmation holding a copy of an in-flight draft.
  if (serial.sending) throw Error("上一条仍在发送，请稍后重试");
  const s = serial,
    input = $("line"),
    draft = serialDraft,
    value = input.value,
    data =
      value +
      { CRLF: "\r\n", LF: "\n", CR: "\r", 无: "" }[$("eol").value];
  const act = async () => {
    if (serial !== s || s.closed || s.closing || s.closeFailed) throw Error("串口未连接");
    if (s.locked) throw Error("串口已锁定为只读，请先解锁");
    if (s.sending) throw Error("上一条仍在发送，请稍后重试");
    s.sending = true;
    try {
      await io(s.id, "write", { text: data });
      echoSerialTx(s, value);
      if (serial === s && draft === serialDraft && input.value === value) input.value = "";
    } finally {
      s.sending = false;
    }
  };
  if (w && s.key !== identity(w))
    return form(
      "跨工程发送",
      "<p>发送到 " + esc(s.name + " · " + s.port) + "，确认目标设备正确？</p>",
      "确认发送",
      act,
    );
  await act().catch(e => notify(e, true));
}
function revealSession() {
  const bar = $("bar");
  const target = bar.contains(bar.ownerDocument.activeElement) ? bar.ownerDocument.activeElement : bar.querySelector('[data-action="session"].on');
  target?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
new ResizeObserver(() => {
  if (dock?.visible("shell") && shell) {
    shell.fit.fit();
    revealSession();
  }

}).observe($("bottom"));
async function refreshCheckoutTree(x, belongs) {
  // Invalidate reads started on the previous branch, including collapsed
  // folders whose cached listings would otherwise be reused for 30 seconds.
  for (const cache of [x.pending, x.ages, x.dirs, x.pages, x.errors]) {
    for (const path of cache.keys()) {
      if (belongs(path, true)) cache.delete(path);
    }
  }
  const visible = [...x.expanded].filter(path => belongs(path, true));
  for (const path of visible.sort((a, b) => a.length - b.length)) {
    if (!x.expanded.has(path) || x.dirs.has(path)) continue;
    await directory(path, true, x);
  }
}
let switchingBranch = false;
// The popup lives outside the scrolling list. Keep the anchor and the originating
// scan together so a late response cannot open a menu on another repository.
let gitPopup = null;
function closeGitPopup(restore = false) {
  if (!gitPopup) return;
  const { button, box, controller, restoreFocus } = gitPopup;
  gitPopup = null;
  controller.abort();
  box.remove();
  button.setAttribute("aria-expanded", "false");
  if (restore) {
    if (restoreFocus) restoreFocus();
    else if (button.isConnected) button.focus({ preventScroll: true });
  }
}
function openGitPopup(x, g, button, placeholder, file = null, restoreFocus = null) {
  if (!button || (!file && x.gitWrite)) return;
  if (gitPopup?.button === button) return closeGitPopup(true);
  closeGitPopup();
  nextTabRequest();
  const document = button.ownerDocument, window = document.defaultView;
  const { innerWidth, innerHeight } = window;
  const box = document.createElement("div"), controller = new AbortController();
  const { signal } = controller;
  const rect = button.getBoundingClientRect();
  box.id = "gitPopup";
  box.innerHTML = '<label>' + ICONS.Search + '<input type="search" aria-label="' + esc(placeholder) +
    '" placeholder="' + esc(placeholder) + '" spellcheck="false"></label>' +
    '<div class="gitHint"></div><div class="gitChoices"></div><div class="gitConfirm"></div>';
  document.body.append(box);
  box.style.left = Math.max(6, Math.min(rect.right - box.offsetWidth, innerWidth - box.offsetWidth - 6)) + "px";
  const above = rect.bottom > innerHeight * 0.6;
  if (above) box.style.bottom = (innerHeight - rect.top + 4) + "px";
  else box.style.top = (rect.bottom + 4) + "px";
  box.style.maxHeight = (above ? rect.top - 12 : innerHeight - rect.bottom - 12) + "px";
  button.setAttribute("aria-expanded", "true");
  const input = box.querySelector("input"), list = box.querySelector(".gitChoices");
  const hint = box.querySelector(".gitHint"), confirm = box.querySelector(".gitConfirm");
  const valid = () => !signal.aborted && button.isConnected && w === x &&
    (file ? x.file === file : x.git === g && isGitShown());
  gitPopup = {button, box, controller, restoreFocus};
  const dismiss = e => {
    if (!box.contains(e.target) && !button.contains(e.target)) closeGitPopup();
  };
  document.addEventListener("pointerdown", dismiss, {capture: true, signal});
  document.addEventListener("focusin", dismiss, {signal});
  window.addEventListener("resize", () => closeGitPopup(), {signal});
  window.addEventListener("blur", () => closeGitPopup(), {signal});
  document.addEventListener("scroll", e => {
    if (e.target !== document && e.target.contains(button)) closeGitPopup();
  }, {capture: true, signal});
  box.onkeydown = e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeGitPopup(true);
      return;
    }
    const entries = [...list.querySelectorAll("button:enabled")];
    if (e.key === "Enter" && e.target === input) {
      e.preventDefault();
      const chosen = !input.value.trim() ? list.querySelector("button.chosen:enabled") : null;
      (chosen || entries[0])?.click();
    }
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const pos = entries.indexOf(document.activeElement);
    const next = pos + (e.key === "ArrowDown" ? 1 : -1);
    (pos < 0 && next < 0 ? entries.at(-1) : entries[next] || input)?.focus();
  };
  input.focus({preventScroll: true});
  return { box, list, hint, input, confirm, valid };
}

function pickRepo(x, g) {
  const pop = openGitPopup(x, g, $("gitList").querySelector('[data-action="repoPicker"]'), "查找仓库或分支");
  if (!pop) return;
  const { list, input } = pop;
  function render() {
    const q = input.value.trim().toLowerCase();
    list.innerHTML = g.repos.filter(r => (r.path + " " + (r.branch || "")).toLowerCase().includes(q)).map(r => {
      const name = r.path === "." ? project(x) : r.path;
      const status = r.error ? "查询失败" : r.warning ? "不完整" : !r.done ? "未查完" : r.items.length + " 项";
      return item("chooseRepo", name, (r.branch || "未读取分支") + " · " + status,
        g.selected === r ? "Check" : "FolderGit2", r.index);
    }).join("") || cap("没有匹配的仓库");
  }
  input.oninput = render;
  render();
}

async function pickBranch(x, g, r) {
  if (!r || !isGitShown()) return;
  const repos = new Set(g.repos.map(repo => repo.path));
  const belongs = (path, folder = false) =>
    typeof path === "string" && matchAncestor(repos, path, folder) === r.path;
  const blocked = () => {
    const dirty = x.tabs.filter(f => belongs(f.path) && (f.dirty || f.busy));
    if (dirty.length) return "先保存或关闭此仓库中未保存的文件 · " + dirty.map(f => f.path).join("、");
    if (x.unconfirmedGit?.has(r.path)) return "请先核对上次 Git 写入的结果";
    if (r.items?.length) return "工作区有未提交的改动，处理后才能切换。";
    if (!r.done || r.checkingFile) return "工作区尚未查完，暂时只能查看分支。";
    return "";
  };
  const button = $("repo-" + r.index)?.querySelector(".gitBranch");
  const pop = openGitPopup(x, g, button, "查找分支");
  if (!pop) return;
  const { list, input, hint, confirm, valid } = pop;
  list.innerHTML = cap("正在读取分支…");
  let listing;
  try {
    listing = await g.reads.branches(r.path, r.branch, () =>
      api(x, "branches", r.path, {interactive:true}));
  } catch (err) {
    if (valid()) list.innerHTML = cap("读取失败 · " + (err?.message || err));
    return;
  }
  if (!valid()) return;
  const { branches, current, tracking = [] } = listing;
  gitPopup.updateHint = () => { if (valid()) hint.textContent = blocked(); };
  gitPopup.updateHint();
  const options = [...branches, ...tracking];
  function render() {
    const q = input.value.toLowerCase().trim();
    confirm.replaceChildren();
    let local = "", remote = "";
    for (const [i, b] of options.entries()) {
      const label = b.ref ? b.ref.slice("refs/remotes/".length) : b.name;
      if (!label.toLowerCase().includes(q)) continue;
      const on = !b.ref && b.name === current;
      const row = '<button type="button" class="row' + (on ? ' on' : '') + '" title="' + esc(label) +
        '" data-branch="' + i + '"><span class="branchMark">' + (on ? ICONS.Check : "") +
        '</span><span class="ellipsis">' + esc(label) + '</span>' +
        (on ? '<small>当前</small>' : b.ref ? ICONS.ChevronRight : "") + '</button>';
      if (b.ref) remote += row;
      else local += row;
    }
    list.innerHTML = (local ? cap("本地分支") + local : "") + (remote ? cap("已获取的远程分支") + remote : "") +
      (!local && !remote && q ? cap("没有匹配的分支") : "") +
      (!q && !tracking.length && !branches.some(b => b.name !== current)
        ? cap("没有其他可切换的分支。可在终端运行 git fetch 后再打开列表。") : "");
  }
  input.oninput = render;
  list.onclick = event => {
    const row = event.target.closest("[data-branch]");
    if (!row || !valid()) return;
    const target = options[+row.dataset.branch];
    if (!target.ref && target.name === current) return closeGitPopup(true);
    hint.textContent = blocked();
    if (hint.textContent) return;
    if (!target.ref) return checkout(target).catch(notify);
    confirm.innerHTML = '<p>创建本地分支 <b>' + esc(target.name) + '</b> 并跟踪 ' +
      esc(target.ref.slice("refs/remotes/".length)) + '。</p><div class="line">' + fill +
      '<button type="button">取消</button><button type="button" class="primary">创建并切换</button></div>';
    const [cancel, accept] = confirm.querySelectorAll("button");
    cancel.onclick = () => { confirm.replaceChildren(); input.focus(); };
    accept.onclick = () => checkout(target).catch(notify);
    accept.focus();
  };
  render();
  async function checkout(target) {
    if (!valid() || switchingBranch || x.gitWrite) return;
    hint.textContent = blocked();
    if (hint.textContent) return;
    switchingBranch = true;
    closeGitPopup();
    ed.updateOptions({readOnly: true});
    notify("正在切换到 " + target.name);
    try {
      const result = await api(x, "switch", r.path, { branch: target.name, remoteRef: target.ref, interactive: true });
      if (w !== x || x.git !== g) return;
      const previous = x.file;
      refreshCheckoutTree(x, belongs).catch(error => notify(error, true));
      for (const file of x.tabs.filter(f => f.repo === r.path)) closeTab(x.tabs.indexOf(file), true);
      const unavailable = [];
      for (const file of x.tabs.filter(f => !f.lazy && belongs(f.path))) {
        try {
          await openFile(file.path, { force: true });
        } catch {
          if (x.tabs.includes(file) && !file.dirty && !file.busy) {
            unavailable.push(file.path);
            closeTab(x.tabs.indexOf(file), true);
          }
        }
      }
      const active = previous?.path ? x.tabs.find(f => f.path === previous.path) : previous;
      if (active && x.tabs.includes(active) && active !== x.file) showFile(active);
      gitPanel.scan(x);
      notify((result.changed ? "已切换到分支 · " : "已在分支 · ") + result.branch +
        (unavailable.length ? " · 已关闭无法重新读取的文件 " + unavailable.join("、") : ""), true);
    } catch (error) {
      if (x.git === g && w === x) gitPanel.scan(x);
      throw error;
    } finally {
      switchingBranch = false;
      ed.updateOptions({readOnly: !!w?.file?.ro});
    }
  }
}

async function action(a, v = "", trigger = null) {
  if (switchingBranch) return;
  if (!w && recentOpen && ["scene", "shell", "search", "resumeSearch", "toggle"].includes(a)) {
    const label = a === "toggle" ? "切换侧栏" : "打开" + (a === "scene" ? paneNames[v] : a === "shell" ? "终端" : "查找");
    recentOpen.next = {a, v, label};
    home();
    return;
  }
  if (a === "alias" || a === "connectHost") {
    if (a === "alias") $("host").value = v;
    picker.current = null;
    return browseHost("~");
  }
  if (a === "browseDir") return browseHost(v);
  if (a === "goDir") return browseHost($("jumpPath").value.trim());
  if (a === "folderPage") return browseHost(picker.current.root, "page", Number(v));
  if (a === "refreshFolders") return browseHost(picker.current.root, "refresh");
  if (a === "useFolder") return browseHost(picker.current.root, "open");
  if (a === "fillGap" || a === "previousFiles" || a === "moreFiles") {
    const [path, at] = a === "fillGap" ? JSON.parse(v) : [v];
    const page = w.pages.get(path);
    if (page) {
      const offset = at ?? (a === "previousFiles" ? page.gaps.get(0)[1] - directoryPage : page.end);
      const position = w.positions.tree;
      if (w.pending.has(path)) return;
      position.paging = (position.paging || 0) + 1;
      if (a === "previousFiles") position.before = rowSelector(a, v);
      try {
        await directory(path, true, w, {offset, revision:page.revision}, { action: a, value: v });
      } finally {
        if (!--position.paging) position.before = null;
      }
      return;
    }
    const start = w.visible.get(path) || directoryPage;
    const first = w.dirs.get(path)?.[start];
    if (!first) return;
    const [name, dir] = first;
    w.visible.set(path, start + directoryPage);
    return panel({button: rowSelector(a, v), target: rowSelector(dir ? "dir" : "file", join(path, name))},
      {path, append: start});
  }
  if (a === "retryDirectory") {
    // The retry button disappears immediately. Move focus before redrawing,
    // so a later response leaves any newer editor or terminal focus alone.
    const target = v ? $("list").querySelector(rowSelector("dir", v))
      : $("panel").querySelector('[data-action="refresh"]');
    target?.focus({ preventScroll: true });
    return v ? directory(v, true) : action("refresh");
  }
  if (a === "cancel") return dialog.close();
  if (a === "browse") {
    const input = dialog.querySelector("[name=root]");
    const path = await invoke("api", { q: { op: "browse" } });
    if (path && dialog.open && input?.isConnected) input.value = path;
    return;
  }
  if (["local", "remote", "result", "previewResult", "task"].includes(a))
    dialog.close();
  if (a === "projects") return projects();
  if (a === "retryWorkspace" && !w && !recentOpen) return restoreWorkspace();
  if (a === "local" || a === "remote") return openForm(a === "remote");
  if (a === "projectLocation" && projectMenu)
    return projectLocation(projectMenu, projectMenu.host === "" ? null : "");
  if (a === "projectHost" && projectMenu) return projectLocation(projectMenu, v);
  if (a === "projectDir" || a === "projectMenuRefresh" || a === "projectBrowse" || a === "projectMenuPage") {
    const state = projectMenu;
    if (!state || state.workspace !== w) return;
    if (a === "projectMenuPage") return loadProjectMenu(state, state.root, { offset: Number(v) });
    return loadProjectMenu(state, v || state.input.value.trim(), { open: a === "projectDir" });
  }
  if (a === "branchPicker") return pickBranch(w, w?.git, w?.git?.repos[+v]);
  if (a === "repoPicker" && w?.git) return pickRepo(w, w.git);
  if ((a === "findIn" || a === "shellIn") && dialog.open) dialog.close();
  if (a === "findIn") return search(v);
  if (a === "search") return search();
  if (a === "resumeSearch") return search("", true);
  if (a === "result" || a === "previewResult") {
    const snapshot = $("results").snapshot;
    if (!snapshot || snapshot !== w.lastSearch) return;
    return openResult(snapshot, Number(v), a === "previewResult");
  }
  if (a === "diagnostics") return openDiagnostics();
  if (a === "theme" || a === "palette") {
    ocean = a === "palette" && !ocean;
    dark = a === "palette" || !dark;
    put("theme", ocean ? "ocean" : dark ? "contrast" : "fog");
    put("dark", dark);
    setupTheme();
    refreshSourceGutters();
    for (let s of sessions) s.term.options.theme = ioTheme();
    if (serial?.term) serial.term.options.theme = ioTheme();
    head();
    return;
  }
  if (a === "dock") {
    left = !left;
    put("left", left);
    setupTheme();
    syncShellOrder();
    if (!$("sidebar").hidden) renderSidebarHeader();
    dock.draw();
    head();
    return;
  }
  if (a === "back" || a === "forward") {
    const backwards = a === "back";
    const source = backwards ? back : forward;
    const b = source.at(-1);
    if (!b) return;
    if (b.retryToast && b.retryToast === toastTimer) $("toast").textContent = "";
    let data;
    if (b.previewPath) {
      // Repeated Back/Forward while this exact entry is loading is one navigation.
      if (b.w.host && b.restoring?.seq === tabSeq && b.restoring.navigation === historySeq) return;
      const seq = nextTabRequest(), navigation = historySeq;
      if (b.w.host) b.restoring = {seq, navigation};
      const stale = () => seq !== tabSeq || navigation !== historySeq || source.at(-1) !== b || dialog.open;
      watchRead(seq, b.w, b.previewPath);
      try {
        data = await api(b.w, "read", b.previewPath, b.externalPreview ? { allowExternalLink: true } : {});
      } catch (e) {
        if (!stale()) {
          const reason = String(e?.message || e);
          const compact = s => {
            const chars = Array.from(s);
            return chars.length > 90 ? chars.slice(0, 24).join("") + "…" + chars.slice(-56).join("") : s;
          };
          const target = compact(address(b.w)) + " / " + compact(b.previewPath);
          // Keep one manual retry for transient SSH failures without blocking older entries.
          const summary = reason.replace(/，请(?:稍后)?重试$/, "");
          if (b.w.host && !b.retryToast && ["文件读取超时，请重试", "只读请求中断或超时，请重试",
            "目录请求过多，请稍后重试", "只读请求响应格式不正确，请重试"].includes(reason)) {
            notify("无法恢复预览 · " + target + " · " + summary +
              (backwards ? "，可再次后退重试" : "，可再次前进重试"));
            b.retryToast = toastTimer;
            return;
          }
          source.pop();
          head();
          notify("无法恢复预览 · " + target + " · " +
            (b.retryToast ? summary + "，已跳过此记录" : reason));
        }
        return;
      } finally {
        if (b.restoring?.seq === seq) delete b.restoring;
        clearReadStatus(seq);
      }
      if (stale()) return;
    }
    source.pop();
    remember(backwards ? forward : back, true);
    switchTo(b.w, false);
    side = b.side;
    active = b.active;
    shell = sessions.find(s => s.id === b.shellId && s.key === identity(w) && !s.closing) ?? null;
    dock.restore(b.layout);
    if (!shell && dock.visible("shell")) dock.hide("shell", true);
    if (b.previewPath) {
      await openFile(b.previewPath, { preview: b.reopenAsPreview, loaded: data });
    } else if (b.file && w.tabs.includes(b.file)) {
      showFile(b.file);
    }
    const f = w.file;
    if (b.view && f?.m && (f === b.file || (b.previewPath && f.path === b.previewPath))) {
      const unchanged = b.modelId === f.m.id
        ? b.version === f.m.getAlternativeVersionId()
        : !f.dirty && b.hash != null && b.hash === f.hash;
      if (unchanged && b.wrapSearch && !f.wrapSearch) {
        f.wrapSearch = true;
        ed.updateOptions({ wordWrap: "on" });
      }
      ed.restoreViewState(b.view);
      if (!unchanged) clearStaleSelection();
      checkReplacementScope();
      // Only a successfully restored view from this exact search can reposition F4.
      f.searchPosition = b.searchPosition;
      if (b.searchPosition && b.searchPosition.id === w.lastSearch?.id) {
        w.lastSearch.selected = b.searchPosition.index;
      }
    }
    // Reading history must leave typing in the restored editor, even with a terminal below it.
    displayTool(!w.file || dock.zoom === "shell");
    head();
    return;
  }
  if (a.startsWith("bsp")) return buildPanel.action(a,v);
  if (a.startsWith("transfer")) return transfers.action(a,v);
  if (a === "scene") {
    if (!w && (v === "git" || v === "build")) return projects();
    if (v === "git" && gitDock !== "workspace") {
      if (!isGitShown()) gitPanel.followFile(w);
      if (!dock.visible("source")) dock.select("source");
      if (gitDock === "in-files") {
        side = "tree";
        sidebarTab = "git";
        put("sidebarTab", "git");
      } else {
        gitSideOpen = true;
        put("gitSideOpen", true);
      }
      displayTool(false);
      gitPanel.checkActive();
      head();
      return;
    }
    if (v === "git" && !isGitShown()) gitPanel.followFile(w);
    dock.select(v);
    if (v === "git") gitPanel.checkActive();
    if (v === "serial" && !serial) refreshSerialPorts({ quiet: true });
    if (v === "source" && w?.file?.repo) {
      const previous = w.tabs.find(f => f.path && f.path === w.lastSourcePath) || w.tabs.findLast(f => f.path);
      if (previous) showFile(previous);
    }
    return;
  }
  if (a === "sidebarTab") {
    sidebarTab = v === "git" ? "git" : "tree";
    put("sidebarTab", sidebarTab);
    displayTool(false);
    if (sidebarTab === "git") gitPanel.checkActive();
    head();
    return;
  }
  if (a === "refreshGit") {
    if (!w || w.git?.busy || w.gitWrite) return;
    if (pendingRead?.gitKey) nextTabRequest();
    return gitPanel.scan(w);
  }
  if (a === "closeGitSide") {
    gitSideOpen = false;
    put("gitSideOpen", false);
    displayTool(false);
    head();
    return;
  }
  if (a === "floatGitSide") {
    setGitDock("workspace");
    dock.pop("git");
    return;
  }
  if (a === "layouts") return layoutDialog();
  if (a === "resetLayout") {
    dialog.close();
    gitDock = "workspace";
    sidebarTab = "tree";
    gitSideOpen = true;
    put("gitDock", gitDock);
    put("sidebarTab", sidebarTab);
    put("gitSideOpen", gitSideOpen);
    return dock.reset();
  }
  if (a === "floatPane") { dialog.close(); return dock.pop(v); }
  if (a === "ports") return ports();
  if (a === "serial") return serial ? tool("serial") : ports();
  if (a === "unplug") {
    const s = serial;
    if (!s || s.closing) return;
    return form(
      "断开串口？",
      "<p>未发送的草稿和未导出的串口缓冲会被清除。</p>",
      "断开",
      async () => {
        if (serial !== s || s.closing) return;
        cancelSerialReconnect(s);
        s.recordPath = "";
        s.inputEpoch++;
        s.closing = true;
        try {
          await io(s.id, "close");
        } catch (error) {
          s.closeFailed = true;
          logs.serial.status(s);
          sceneBadge("serial", "!", true);
          throw error;
        } finally {
          s.closing = false;
        }
        if (serial !== s) return;
        disposeSerialTerm(s);
        serial = null;
        logs.serial.resetConnection();
        html("send", "");
        logs.serial.bind(null,dock.visible("serial"),tasks);
        sceneBadge("serial","");
        if (dock.visible("serial") && dock.temporary("serial")) dock.hide("serial");
        else if (dock.visible("serial")) refreshSerialPorts({ quiet: true });
        head();
      },
    );
  }
  if (a === "serialRefreshPorts") return refreshSerialPorts({ quiet: false });
  if (a === "serialQuickConnect") return connectSerialInline();
  if (a === "clearSerialFilter") return logs.serial.clearFilter(true);
  if (a === "copySerialScratch") {
    const text = logs.serial.scratch?.value || "";
    if (!text) return notify("临时记事为空");
    return navigator.clipboard?.writeText?.(text).then(
      () => notify("已复制临时记事"),
      () => notify("无法写入剪贴板", true),
    );
  }
  if (a === "clearSerialScratch") {
    if (logs.serial.scratch) logs.serial.scratch.value = "";
    return;
  }
  if (a === "serialReconnect") return reconnectSerial();
  if (a === "serialAutoReconnect") {
    serialAutoReconnectOn = !serialAutoReconnectOn;
    put("serialAutoReconnect", serialAutoReconnectOn);
    if (serial) {
      if (serialAutoReconnectOn && serial.closed && !serial.closing && !serial.closeFailed) {
        scheduleSerialReconnect(serial, 600);
      } else if (!serialAutoReconnectOn) {
        cancelSerialReconnect(serial);
      }
      logs.serial.status(serial);
    }
    notify(serialAutoReconnectOn ? "已开启串口掉线自动重连" : "已关闭串口掉线自动重连");
    return;
  }
  if (a === "serialRecord") return toggleSerialRecord();
  if (a === "serialTimestamp") {
    serialTimestampOn = !serialTimestampOn;
    put("serialTimestamp", serialTimestampOn);
    serial?.formatter?.setTimestamps(serialTimestampOn);
    logs.serial.redraw();
    notify(serialTimestampOn ? "已开启串口接收时间戳" : "已关闭串口接收时间戳");
    return;
  }
  if (a === "serialHighlights") {
    const initial = serialHighlightRules.map((r) => r.color + ":" + r.keyword).join("\n");
    const presetText = BSP_HIGHLIGHT_PRESETS.map((r) => r.color + ":" + r.keyword).join("\n");
    form(
      "串口关键词高亮规则",
      '<p>每行一条，格式为 <code>颜色:关键词</code>（颜色支持 <code>red</code> / <code>amber</code> / <code>green</code> / <code>cyan</code>，省略颜色默认为 <code>amber</code>）。实时终端与筛选视图同步生效。</p>' +
        '<div class="line" style="margin-bottom:6px">' +
        btn("serialHighlightPreset", "填入 BSP 常用预设", "Palette") +
        '</div>' +
        '<textarea id="serialHighlightInput" name="rules" rows="7" spellcheck="false" placeholder="red:panic&#10;red:avc: denied&#10;amber:timeout">' +
        esc(initial) +
        "</textarea>",
      "保存规则",
      (d) => {
        const parsed = String(d.rules || "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const m = /^(red|amber|green|cyan)\s*:\s*(.+)$/i.exec(line);
            return m ? { color: m[1].toLowerCase(), keyword: m[2] } : { color: "amber", keyword: line };
          });
        setSerialHighlights(parsed);
        notify(serialHighlightRules.length ? "已启用 " + serialHighlightRules.length + " 条串口高亮规则" : "已清空串口高亮规则");
      },
    );
    const presetBtn = dialog.querySelector('[data-action="serialHighlightPreset"]');
    if (presetBtn) {
      presetBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const area = dialog.querySelector("#serialHighlightInput");
        if (area) area.value = presetText;
      };
    }
    return;
  }
  if (a === "serialLock" && serial) {
    serial.locked = !serial.locked;
    logs.serial.status(serial);
    notify(serial.locked ? "串口已锁定为只读" : "串口已解锁，可直接输入");
    if (!serial.locked && !logs.serial.isFiltering()) serial.term?.focus();
    return;
  }
  if (a === "serialClear" && serial) {
    serial.term?.clear();
    serial.rxBytes = 0;
    serial.rxStamp = 0;
    logs.serial.status(serial);
    if (!logs.serial.isFiltering()) serial.term?.focus();
    return;
  }
  if (a === "serialBar" && serial) {
    const open = logs.serial.toggleBar();
    if (open) $("line")?.focus();
    else if (!logs.serial.isFiltering()) serial.term?.focus();
    return;
  }
  if (a === "serialAside") {
    const open = logs.serial.toggleAside();
    put("serialAside", open);
    return;
  }
  if (a === "runSerial" && serial) {
    if (!serial.locked && !serial.closed && !serial.closing && !serial.closeFailed && !serial.reconnecting) {
      echoSerialTx(serial, v);
    }
    writeSerialRaw(serial, v + "\r");
    if (!logs.serial.isFiltering()) serial.term?.focus();
    return;
  }
  if (a === "addSerialCmd") {
    return form(
      "添加串口快捷指令",
      field("cmd", "指令内容", "如 logcat -b main | grep -i camera", ""),
      "添加",
      (d) => {
        const cmd = String(d.cmd || "").trim();
        if (!cmd) throw Error("请输入指令内容");
        const list = getSerialCommands();
        if (!list.includes(cmd)) saveSerialCommands([...list, cmd]);
      },
    );
  }
  if (a === "delSerialCmd") {
    const idx = Number(v);
    const list = getSerialCommands();
    if (idx >= 0 && idx < list.length) {
      saveSerialCommands(list.filter((_, i) => i !== idx));
    }
    return;
  }
  if (a === "send") return send();
  if (a === "tasks")
    return form(
      "编译记录",
      tasks.length
        ? tasks
            .map((t) =>
              item(
                "task",
                project(t) + " · " + t.state,
                t.time + " · " + address(t),
                "Hammer",
                t.id,
              ),
            )
            .join("")
        : "<p>尚未启动编译。打开工程后，点击「编译」旁的加号输入命令。</p>",
    );
  if (a === "task") {
    const selected = projectTasks().find((t) => t.id === v);
    if (!selected) return;
    active = selected;
    active.seen = true;
    tool("build");
    buildPanel.selectTask(active);
    poll(active);
    head();
    return;
  }
  if (a === "poll" && active) {
    if (active.error) notify(active.error);
    return poll(active);
  }
  if (a === "stopBuild" && active) return confirmStopBuild(active);
  if (a === "toggleIssues") return logs.build.toggleIssues();
  if (a === "filterIssues") return logs.build.toggleIssuesFilter();
  if (a === "cleanBuilds") return cleanProjectBuilds();
  if (a === "first" && active?.first) return jump(active.first);
  if (a === "pause") return logs[v].pause();
  if (a === "export") return logs[v].download();
  if (a === "fillSerial" && serial && $("line")) {
    logs.serial.toggleBar(true);
    const input = $("line");
    if (input.value && input.value !== v) return notify("请先处理未发送的串口草稿");
    input.value = v;
    serialDraft++;
    input.focus();
    return;
  }
  if (a === "build" && !w) return projects();
  if (!w) return projects();
  if (a === "git") return action("scene", "git");
  if (a === "toggle") {
    if (pendingRead?.gitKey) nextTabRequest();
    historySeq++;
    if (!dock.visible("source") && !dock.visible("git")) dock.show("source");
    side = side ? "" : "tree";
    displayTool(false);
    head();
    return;
  }
  if (a === "refresh") {
    const isGitRefresh = !!trigger?.closest(".dockStrip, .floatTitle, #gitPane, #gitSideHost") || (!trigger && isGitShown() && (side !== "tree" || (gitDock === "in-files" && sidebarTab === "git")));
    if (isGitRefresh) {
      if (w.git?.busy || w.gitWrite) return;
      if (pendingRead?.gitKey) nextTabRequest();
      return gitPanel.scan(w);
    }
    const target = w;
    if (target.refreshing) return;
    target.refreshing = true;
    // Reuse reads already requested at the start of this pass, even when a
    // previous directory takes long enough for them to finish or time out.
    const started = target.host ? new Map(target.pending) : null;
    try {
      for (const path of [...target.expanded].sort((a,b) => a.length - b.length)) {
        if ([...target.errors.keys()].some(parent => path.startsWith(parent + "/"))) continue;
        if (w !== target || side !== "tree") break;
        if (path && !$("list").querySelector('[data-action="dir"][aria-expanded="true"][data-value="' + CSS.escape(path) + '"]')) continue;
        await (started?.get(path) ?? directory(path, true, target));
        if (!path && target.errors.has("")) break;
      }
    } finally {
      target.refreshing = false;
    }
    return;
  }
  if (a === "copyPath" && v) return copyPath(w, v);
  if (a === "reveal" && (v || w.file?.path)) return revealPath(v || w.file.path);
  if (a === "dir") {
    historySeq++;
    return directory(v);
  }
  if (a === "previewFile") return openFile(v, { track: true, preview: true, allowExternalLink: true });
  if (a === "pinTab") {
    const f = w.tabs[+v];
    if (f?.preview) {
      nextTabRequest();
      f.preview = false;
      tabs();
      if (w.file === f) ed.focus();
    }
    return;
  }
  if (a === "file") return openFile(v, { allowExternalLink: true });
  if (a === "tab") return showFile(w.tabs[+v]);
  if (a === "untab") return closeTab(+v);
  if (a === "closeProblem" && w.file?.problem) return closeTab(w.tabs.indexOf(w.file));
  if (a === "previewHead" && w.file?.problem === "large")
    return openFile(w.file.path, { force: true, headOnly: true });
  if (a === "save") return save();
  if (a === "reload") return openFile(w.file.path, { force: true });
  if (a === "gitSource" && w.file?.source) return gitSource(w.file);
  if (a === "toggleFullDiff") return toggleFullDiff();
  if (a === "prevGitDiff") return stepGitDiff(-1);
  if (a === "nextGitDiff") return stepGitDiff(1);
  if (a === "prevGitChange") return stepGitChange(-1);
  if (a === "nextGitChange") return stepGitChange(1);
  if (a === "clearShell" && shell) {
    shell.term?.clear();
    shell.term?.focus();
    return;
  }
  if (a === "gotoLine") return gotoLineDialog();
  if (a === "wordWrap") return toggleWordWrap();
  if (a === "fontUp") return adjustFontSize(1);
  if (a === "fontDown") return adjustFontSize(-1);
  if (a === "fontReset") return adjustFontSize(0);
  if (a === "closeActiveTab" && w?.file) return closeTab(w.tabs.indexOf(w.file));
  if (a === "outline" && w.file?.m)
    return openOutline(w, w.file, $("crumb").querySelector('[data-action="outline"]'));
  if (a === "outlineJump" && w.file?.m) {
    closeGitPopup();
    const targetLine = Number(v);
    if (Number.isInteger(targetLine) && targetLine > 0) {
      rememberFile();
      const pos = w.file.m.validatePosition({ lineNumber: targetLine, column: 1 });
      ed.setPosition(pos);
      ed.revealPositionInCenter(pos);
      ed.focus();
      footer();
    }
    return;
  }
  if (a === "fileHistory" && w.file?.path)
    return openFileHistory(w, w.file, $("crumb").querySelector('[data-action="fileHistory"]'));
  if (a === "fileBlame" && w.file?.path) return toggleFileBlame(w, w.file);
  if (a === "closeBlame" && w.file?.blameOn) return toggleFileBlame(w, w.file);
  if (a === "fileHistoryCommit" || a === "blameCommit") {
    closeGitPopup();
    const [repoPath, hash, relFile] = JSON.parse(v);
    return openFileCommit(w, repoPath, hash, a === "fileHistoryCommit" ? relFile : null);
  }
  if (a === "commitFile" && w.file?.source?.files) {
    const block = w.file.source.files[+v];
    closeGitPopup();
    if (block) return gitSource(w.file, block);
    return;
  }
  if (a === "build") return build();
  if (a === "shellIn") return newShell(v);
  if (a === "newShell") return newShell();
  if (a === "shell") {
    shell = projectShell();
    dock.select("shell");
    if (!shell) return newShell();
    return shell.term.focus();
  }
  if (a === "session") {
    shell = sessions[+v];
    return tool("shell");
  }
  if (a === "endShell") return endShell(sessions.find(s => s.id === v));
  let x = w,
    g = x.git;
  if (!g) return;
  if (a === "chooseRepo" || a === "gitOverview") {
    closeGitPopup();
    nextTabRequest();
    historySeq++;
    return gitPanel.select(x, g, a === "chooseRepo" ? g.repos[+v] : null);
  }
  const [i, j] = (v || "").split(","), r = g.repos[i], file = r?.items?.[j];
  if (a === "toggleGroup") return gitPanel.toggleGroup(x, g, r, j);
  if (a === "moreLog") return gitPanel.appendLog(x, g, r);
  if (a === "reloadLog") return gitPanel.loadHistory(x, g, r, {refresh: true});
  if (a === "expandUntracked") return gitPanel.expandFolder(x, g, r, file);
  if (a === "checkWrite") return gitPanel.checkWrite(x, g, r);
  if (["stageFiles", "unstageFiles", "commitStaged"].includes(a)) {
    nextTabRequest();
    return gitPanel.write(x, g, r, a, j);
  }
  if (a === "retry" || a === "queryNow") return gitPanel.query(x, g, g.repos[+v], true);
  if (a === "toggleRepoRecent") return gitPanel.toggleRepoRecent(x, g, g.repos[+v]);
  if (a === "gitMore") return gitPanel.more(x, g, r, j);
  if (a === "gitPage") {
    nextTabRequest();
    return gitPanel.turnPage(x, g, Number(v));
  }
  if (a === "gitFilter") return gitPanel.filter(x, g);
  if (a === "gitStaged") return gitPanel.filterStaged(x, g);
  if (a === "changes") {
    if (pendingRead?.gitKey) nextTabRequest();
    historySeq++;
    g.history = null;
    renderGitPanel();
    $("gitList").scrollTop = g.changesTop || 0;
    return;
  }
  const historyAction = ["history", "repoHistory", "refreshHistory", "moreHistory"].includes(a);
  if (!historyAction && !["parentGit", "commit", "recentCommit", "repoRecentCommit", "changed", "work", "stage", "repoStage"].includes(a)) return;
  // A status refresh can reuse the same row number for a different file.
  // Deduplicate only the current target in the current scan.
  const historyTarget = historyAction ? g.history?.target || r : null;
  const key = JSON.stringify([a === "repoHistory" ? "history" : a, v, file?.name, file?.old, file?.state]);
  if (pendingRead?.gitKey === key && pendingRead.scan === g) return;
  const token = ++historySeq;
  let seq = nextTabRequest();
  const stale = () => token !== historySeq || seq !== tabSeq || w !== x || x.git !== g || !isGitShown();
  function loading(label) {
    watchRead(seq, x, label, null, key);
    pendingRead.scan = g;
    pendingRead.trigger = trigger;
    trigger?.setAttribute("aria-busy", "true");
  }
  try {
    if (a === "parentGit") {
      if (!g.parentRoot) return;
      loading(g.parentRoot);
      if (await enter({ host: x.host, root: g.parentRoot }, stale)) return action("git");
      return;
    }
    if (historyAction) {
      const h = g.history, append = a === "moreHistory";
      const target = historyTarget;
      if (!target || (append && !h?.hasMore)) return;
      const repo = target.path;
      loading("提交历史 · " + (repo === "." ? project(x) : repo));
      const page = await gitPanel.loadHistory(x, g, target, append
        ? { skip: h.rows.length, tip: h.rows[0][0] }
        : { refresh: a === "refreshHistory" });
      if (stale() || h !== g.history) return;
      if (target.historyNotice && target.historyNotice === toastTimer) $("toast").textContent = "";
      target.historyNotice = null;
      if (!h) g.changesTop = $("gitList").scrollTop;
      const rows = append ? h.rows.concat(page.rows) : page.rows;
      target.historyCache = { rows, hasMore: page.hasMore };
      g.history = { repo, target, rows, hasMore: page.hasMore };
      const moveFocus = $("gitList").contains($("gitList").ownerDocument.activeElement);
      renderGitPanel();
      if (!append) $("gitList").scrollTop = 0;
      if (moveFocus) {
        const first = append ? h.rows.length : 0;
        const button = $("gitList").querySelector(rowSelector("commit", String(first))) ||
          $("gitList").querySelector('[data-action="changes"]');
        button?.focus({preventScroll: true});
        button?.scrollIntoView({block: "nearest"});
      }
      return;
    }
    if (a === "commit" || a === "recentCommit" || a === "repoRecentCommit") {
      const h = a === "commit" ? g.history
        : a === "repoRecentCommit" ? { repo: r?.path, rows: r?.historyCache?.rows }
        : { repo: g.selected?.path, rows: g.selected?.historyCache?.rows };
      const commitRow = h?.rows?.[+(a === "repoRecentCommit" ? j : v)];
      if (!h?.repo || !commitRow) return;
      const id = commitRow[0];
      const repoLabel = h.repo === "." ? project(x) : h.repo;
      loading("提交 · " + id.slice(0, 8));
      const text = await g.reads.commit(h.repo, id, () => api(x, "show", h.repo, { commit: id }));
      if (!stale()) preview(x, id.slice(0, 8) + " · " + repoLabel, text, seq, g, h.repo, commitSources(text, h.repo), {commit: id});
      return;
    }
    if (!r) return;
    if (a === "repoStage") {
      const title = "已暂存 · " + (r.path === "." ? project(x) : r.path);
      loading(title);
      const text = await api(x, "diff", r.path, { all: true, stage: true });
      if (!stale()) preview(x, title, text, seq, g, r.path);
      return;
    }
    if (!file) return;
    const path = join(r.path, file.name);
    if (a === "changed" && file.name.endsWith("/")) return revealPath(path.slice(0, -1), true);
    const missingOnDisk = file.state[1] === "D" || file.state === "D " || file.state === "DD";
    if (a === "changed" && !missingOnDisk) return openFile(path, { track: !!w.file, showReadError: true });
    const stage = a === "stage" || (a === "changed" && file.state === "D ");
    const options = { stage, name: file.name, old: file.old, state: file.state };
    const title = (stage ? "已暂存 · " : "未暂存 · ") + path;
    const mark = {layer: stage ? "stage" : "work", name: file.name};
    const diffOpts = { repo: r.path, stage, name: file.name, old: file.old, state: file.state, path };
    const { cached, fresh } = g.reads.diff(r.path, options, () => api(x, "diff", r.path, options));
    let snapshot;
    if (cached !== undefined) {
      snapshot = preview(x, title, cached, seq, g, r.path, null, mark, true, diffOpts);
      // Showing a preview consumes the previous navigation token.
      seq = tabSeq;
      $("gitSnapshot")?.replaceChildren("缓存快照 · 核对中");
    }
    loading((stage ? "暂存区 · " : "工作区 · ") + path);
    pendingRead.snapshot = snapshot;
    const diff = await fresh;
    if (stale()) return;
    if (diff?.problem) return openFile(path, { loaded: diff, preview: true, track: true });
    const canLocate = !missingOnDisk && hunkHeader.test(diff) &&
      !/^(?:index \S+|new (?:file )?mode) (?:160000|120000)\r?$/m.test(diff) && !/\ndiff --git /m.test(diff);
    const source = canLocate ? { path, staged: stage, version: r.statusVersion } : null;
    if (snapshot && diff === cached && x.file === snapshot) {
      snapshot.unverified = false;
      snapshot.source = source;
      snapshot.diffOpts = diffOpts;
      renderCrumb(snapshot);
      if (gitFullDiff && !snapshot.fullDiffActive) {
        loadFullDiff(x, snapshot).catch(err => {
          if (w === x && w.file === snapshot) notify("全文对比加载失败，已保留差异片段：" + (err?.message || err));
        });
      }
    } else preview(x, title, diff, seq, g, r.path, source, mark, false, diffOpts);
  } catch (e) {
    if (stale()) return;
    if (historyTarget) {
      const name = historyTarget.path === "." ? project(x) : historyTarget.path;
      notify("提交历史读取失败 · " + name + "\n" + String(e?.message || e));
      historyTarget.historyNotice = toastTimer;
    } else notify(e);
  } finally {
    clearReadStatus(seq);
  }
}
function dispatchClick(e) {
  if (dialog.open && e.target.ownerDocument !== document) return;
  const b = e.target.closest("[data-action]");
  if (b) action(b.dataset.action, b.dataset.value, b).catch(notify);
}
function dispatchAuxClick(e) {
  if (e.button !== 1 || (dialog.open && e.target.ownerDocument !== document)) return;
  const tab = e.target.closest("#tabs .tab");
  if (tab && w) {
    const btnEl = tab.querySelector('[data-action="tab"]');
    if (btnEl) {
      e.preventDefault();
      closeTab(Number(btnEl.dataset.value));
    }
    return;
  }
  const sess = e.target.closest("#bar .sessionTab");
  if (sess && !switchingBranch) {
    const btnEl = sess.querySelector('[data-action="session"]');
    if (btnEl) {
      e.preventDefault();
      endShell(sessions[Number(btnEl.dataset.value)]).catch(notify);
    }
  }
}
document.addEventListener("click", dispatchClick);
document.addEventListener("auxclick", dispatchAuxClick);
document.addEventListener("keydown", dispatchKey, true);
function dispatchKey(e) {
    if (projectMenu && e.key === "Escape") {
      e.preventDefault();
      closeProjectMenu(true);
      return;
    }
    if (dialog.open || e.isComposing) return;
    if (e.key === "Delete" && e.target.matches?.('[data-action="session"]')) {
      e.preventDefault();
      if (!e.repeat && !switchingBranch) endShell(sessions[+e.target.dataset.value]).catch(notify);
      return;
    }
    if (e.target.id === "gitMessage" && e.key === "Enter" && (e.ctrlKey || e.metaKey) && e.keyCode !== 229) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) $("gitSubmit")?.querySelector("button:enabled")?.click();
      return;
    }
    const inputTarget = e.composedPath()[0];
    if (e.key === "F4" && !e.altKey && !e.ctrlKey && !e.metaKey && e.keyCode !== 229 &&
        w?.lastSearch?.response.items.length && !inputTarget.closest(
          "#bottom, .xterm, input, select, textarea:not(.inputarea), [contenteditable=true], .find-widget")) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) stepResult(e.shiftKey ? -1 : 1).catch(notify);
      return;
    }
    if (e.key === "F8" && !e.altKey && !e.ctrlKey && !e.metaKey && e.keyCode !== 229 &&
        !inputTarget.closest("#bottom, .xterm, input, select, textarea:not(.inputarea), [contenteditable=true], .find-widget")) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) stepBuildIssue(e.shiftKey ? -1 : 1).catch(notify);
      return;
    }
    if (e.key === "F5" && e.altKey && !e.ctrlKey && !e.metaKey && e.keyCode !== 229 &&
        (w?.file?.gutterHunks?.length || w?.file?.fullDiffActive) && !inputTarget.closest(
          "#bottom, .xterm, input, select, textarea:not(.inputarea), [contenteditable=true], .find-widget")) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        if (w.file.fullDiffActive) stepGitDiff(e.shiftKey ? -1 : 1);
        else stepGitChange(e.shiftKey ? -1 : 1);
      }
      return;
    }
    if (e.key === "Enter" && e.target.id === "line") {
      if (e.keyCode === 229) return;
      e.preventDefault();
      if (!e.repeat) send().catch(notify);
      return;
    }
    if (e.target.closest(".xterm") || e.metaKey || e.keyCode === 229) return;
    if (e.ctrlKey && !e.altKey && e.key === "Tab" && w?.tabs?.length > 1 &&
        !inputTarget.closest("input, select, textarea:not(.inputarea)")) {
      e.preventDefault();
      e.stopPropagation();
      const idx = w.tabs.indexOf(w.file);
      const next = (idx + (e.shiftKey ? -1 : 1) + w.tabs.length) % w.tabs.length;
      showFile(w.tabs[next]);
      return;
    }
    const key = e.key.toLowerCase();
    let a = "";
    if (e.ctrlKey && !e.altKey) {
      if (!e.shiftKey) {
        a = {
          s: "save",
          b: "toggle",
          o: "projects",
          p: "search",
          g: "gotoLine",
          w: w?.file && !inputTarget.closest("input, select, textarea:not(.inputarea)") ? "closeActiveTab" : "",
          "=": "fontUp",
          "+": "fontUp",
          "-": "fontDown",
          "0": "fontReset",
        }[key];
      } else if (w && !inputTarget.closest("input, select, textarea:not(.inputarea)")) {
        if (key === "f") a = "resumeSearch";
        if (key === "e" && w.file?.path) a = "reveal";
        if (key === "o" && w.file?.m && !w.file.problem && w.file.m.getLanguageId() !== "git-patch") a = "outline";
      }
    } else if (e.altKey && !e.shiftKey && !e.ctrlKey) {
      if (e.key === "ArrowLeft") a = "back";
      if (e.key === "ArrowRight") a = "forward";
      if (key === "z" && !inputTarget.closest("input, select, textarea:not(.inputarea)")) a = "wordWrap";
    }
    if (a) {
      e.preventDefault();
      e.stopPropagation();
      action(a).catch(notify);
    }
}
let pendingLogHeight = 0;
function setLogHeight(height, persist = true) {
  const split = $("gitRecent")?.parentElement;
  if (!split) return;
  const size = Math.min(Math.max(75, split.clientHeight - 138), Math.max(75, height));
  pendingLogHeight = size;
  document.body.style.setProperty("--git-log-height", size + "px");
  split.ownerDocument.body.style.setProperty("--git-log-height", size + "px");
  if (persist) put("gitLogHeight", size);
}
if (read("gitLogHeight", 0)) document.body.style.setProperty("--git-log-height", read("gitLogHeight", 0) + "px");
$("gitList").addEventListener("pointerdown", event => {
  const bar = event.target;
  if (bar.id !== "gitDivider" || event.button !== 0) return;
  bar.setPointerCapture(event.pointerId);
  bar.onpointermove = e => {
    if (bar.hasPointerCapture(e.pointerId))
      setLogHeight(bar.parentElement.getBoundingClientRect().bottom - e.clientY, false);
  };
  bar.onlostpointercapture = () => {
    bar.onpointermove = null;
    if (pendingLogHeight) put("gitLogHeight", pendingLogHeight);
  };
});
$("gitList").addEventListener("keydown", event => {
  if (event.target.id !== "gitDivider" || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  setLogHeight($("gitRecent").clientHeight + (event.key === "ArrowUp" ? 20 : -20));
});
const sideGrip = document.createElement("div");
sideGrip.className = "grip sidegrip";
$("sidebar").append(sideGrip);
if (read("--side",0)) document.body.style.setProperty("--side",read("--side",0)+"px");
let pendingSideWidth = 0, sideDragStart = null, sideDrawFrame = 0;
sideGrip.onpointerdown = e => {
  if (e.button !== 0) return;
  sideDragStart = { x: e.clientX, width: $("sidebar").getBoundingClientRect().width };
  sideGrip.setPointerCapture(e.pointerId);
};
sideGrip.onpointermove = e => {
  if (!sideGrip.hasPointerCapture(e.pointerId) || !sideDragStart) return;
  const host = $("sidebar").parentElement || $("workspaceShell");
  const rect = host.getBoundingClientRect();
  const delta = left ? e.clientX - sideDragStart.x : sideDragStart.x - e.clientX;
  const width = Math.min(rect.width * 0.45, Math.max(215, sideDragStart.width + delta));
  pendingSideWidth = width;
  document.body.style.setProperty("--side",width+"px");
  sideGrip.ownerDocument.body.style.setProperty("--side",width+"px");
  if (!sideDrawFrame) {
    sideDrawFrame = requestAnimationFrame(() => { sideDrawFrame = 0; dock.draw(); });
  }
};
sideGrip.onlostpointercapture = () => {
  sideDragStart = null;
  if (pendingSideWidth) put("--side", pendingSideWidth);
  dock.draw();
};
const gitSideGrip = document.createElement("div");
gitSideGrip.className = "grip sidegrip";
$("gitSideHost").append(gitSideGrip);
if (read("--git-side", 0)) document.body.style.setProperty("--git-side", read("--git-side", 0) + "px");
let pendingGitSideWidth = 0, gitSideDragStart = null, gitSideDrawFrame = 0;
gitSideGrip.onpointerdown = e => {
  if (e.button !== 0) return;
  gitSideDragStart = { x: e.clientX, width: $("gitSideHost").getBoundingClientRect().width };
  gitSideGrip.setPointerCapture(e.pointerId);
};
gitSideGrip.onpointermove = e => {
  if (!gitSideGrip.hasPointerCapture(e.pointerId) || !gitSideDragStart) return;
  const rect = $("workspaceShell").getBoundingClientRect();
  const isGitLeft = $("gitSideHost").dataset.side === "left";
  const delta = isGitLeft ? e.clientX - gitSideDragStart.x : gitSideDragStart.x - e.clientX;
  const width = Math.min(rect.width * 0.45, Math.max(215, gitSideDragStart.width + delta));
  pendingGitSideWidth = width;
  document.body.style.setProperty("--git-side", width + "px");
  if (!gitSideDrawFrame) {
    gitSideDrawFrame = requestAnimationFrame(() => { gitSideDrawFrame = 0; dock.draw(); });
  }
};
gitSideGrip.onlostpointercapture = () => {
  gitSideDragStart = null;
  if (pendingGitSideWidth) put("--git-side", pendingGitSideWidth);
  dock.draw();
};
// Keep only paths and cursor positions. Never persist models, diffs or draft text.
function storeWorkspace() {
  clearTimeout(workspaceTimer);
  if (!w) return;
  if (w.file?.path && ed.getModel() === w.file.m) w.file.cursor = ed.getPosition();
  const files = w.tabs.filter(f => !f.preview && validTabPath(f.path)).map(f => ({
    path: f.path, line: f.cursor?.lineNumber || 1, column: f.cursor?.column || 1,
    externalLink: f.externalLink,
  }));
  const resume = files.find(f => f.path === w.file?.path) ||
    files.find(f => f.path === w.resumePath) || files.at(-1);
  w.resumePath = resume?.path;
  lastProject = {host: w.host || "", root: w.root, name: project(w), files, resume};
  try {
    put("lastProject", lastProject);
  } catch {
    notify("无法保存工程和标签记录，请检查本机存储空间", true);
  }
}
function restoredTabs(saved) {
  const positive = n => Number.isSafeInteger(n) && n > 0 ? n : 1;
  const seen = new Set(), tabs = [];
  // Older versions recorded only the active file in resume.
  for (const item of Array.isArray(saved.files) ? saved.files : [saved.resume]) {
    const path = item?.path;
    if (!validTabPath(path) || seen.has(path)) continue;
    seen.add(path);
    tabs.push({
      path, title: base(path), lazy: true,
      cursor: {lineNumber: positive(item.line), column: positive(item.column)},
      externalLink: typeof item.externalLink === "string" ? item.externalLink : undefined,
    });
  }
  return tabs;
}
function finishExit() {
  cancelSerialReconnect(serial);
  storeWorkspace();
  dock.dispose();
  return invoke("quit");
}
window.requestExit = async () => {
  if (switchingBranch) return notify("正在切换分支，请稍后退出");
  if ([...workspaces.values()].some(x => x.gitWrite)) return notify("正在更新 Git，请稍后退出");
  const connected = await invoke("connected");
  if ([...workspaces.values()].some((x) => x.tabs.some((f) => f.busy)))
    return notify("文件正在保存，请稍后退出");
  const dirty = [...workspaces.values()].flatMap((x) =>
    x.tabs.filter((f) => f.dirty).map((f) => address(x) + " / " + f.path),
  );
  const liveShell = sessions.some(s => !s.closed);
  if (!dirty.length && !connected && !serial && !liveShell && !pendingSerial.size && !transfers.pending()) return finishExit();
  form(
    "退出工作台？",
    dirty.map((t) => cap("未保存 · " + t)).join("") +
      (transfers.pending() ? cap("退出会中断文件传输并清空队列。") : "") +
      (pendingSerial.size ? cap("串口正在连接或释放，退出会中断连接。") : "") +
      (sessions.some(s => !s.closed && s.status === "连接中") ? cap("终端正在连接，尚未发送的输入会丢失。") : "") +
      "<p>退出会丢弃未保存的修改，关闭终端和串口。独立构建会尝试继续运行。</p>",
    "确认退出",
    finishExit,
  );
};
const logs = Object.fromEntries(["build", "serial"].map(kind => [kind, createLogView(kind, {
  root: $(kind + "Pane"), btn, esc, icons: ICONS, project, address, jump, notify, invalidate: nextTabRequest,
  commands: kind === "serial" ? getSerialCommands : undefined,
  highlights: kind === "serial" ? () => serialHighlightMatcher : undefined,
  timestamps: kind === "serial" ? () => serialTimestampOn : undefined,
  autoReconnect: kind === "serial" ? () => serialAutoReconnectOn : undefined,
  formatBytes: fileSize,
  asideDefault: kind === "serial" ? read("serialAside", true) !== false : true,
})]));
logs.serial.setPorts([], read("serialPort", ""), read("serialBaud", "115200"));
$("serialPort")?.addEventListener("pointerdown", () => {
  if (!serial && !$("serialPort").value) refreshSerialPorts({ quiet: true });
});
$("serialBaud")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    connectSerialInline().catch(notify);
  }
});
const transfers = createTransfers({
  pane:$("transferPane"), api, btn, esc, icons:ICONS, form, dialog, invoke, Channel, fileSize, notify,
  badge:sceneBadge, current:() => w, projects, join:projectChildPath, base,
  tree:() => side === "tree" && $("list"),
  uploaded(host, dest) {
    if (host !== w?.host || (dest !== w.root && !dest.startsWith(w.root + "/"))) return;
    const path = dest.slice(w.root.length).replace(/^\//, "");
    w.ages.delete(path);
    if (w.expanded.has(path)) directory(path, true, w).catch(notify);
  },
});
const buildPanel = createBuildPanel({
  pane:$("buildPane"), api, btn, esc, icons:ICONS, form, download:transfers.download, fileSize,
  start:startBuild, stop:confirmStopBuild, current:() => w, active:() => active, busy:buildBusy,
});
// Monaco normally finds the active textarea by checking window focus. During
// a WebView2 window transition both documents can report focus simultaneously.
// A shadow root scopes its selection/IME handling to the editor's own document.
function floatEditor(doc) {
  loadEditorFont(doc);
  const host = doc.createElement("div");
  host.style.cssText = "position:absolute;inset:0";
  const root = host.attachShadow({mode:"open"});
  const sheet = doc.querySelector('link[rel="stylesheet"]').cloneNode();
  const theme = document.querySelector("style.monaco-colors");
  const copy = theme.cloneNode(true);
  const observer = new MutationObserver(() => copy.textContent = theme.textContent);
  observer.observe(theme, {childList:true, subtree:true, characterData:true});
  const parent = $("editor");
  parent.append(host);
  root.append(sheet, copy, editorHost);
  ed.layout();
  return () => {
    observer.disconnect();
    parent.append(editorHost);
    host.remove();
    // Drop any animation frame still queued on the closing popup window so
    // Monaco's View resumes scheduling paints on the main window.
    const view = ed._modelData?.view;
    if (view?._renderAnimationFrame) {
      view._renderAnimationFrame.dispose?.();
      view._renderAnimationFrame = null;
    }
    ed.layout();
    ed.render(true);
  };
}
let windowNumber = 1;
function attachWindow(win, id) {
  const doc = win.document;
  childDocs.add(doc);
  doc.body.inert = dialog.open;
  invoke("set_window_theme", { dark, ocean }).catch(() => {});
  doc.body.style.cssText = document.body.style.cssText;
  doc.addEventListener("click", dispatchClick);
  doc.addEventListener("auxclick", dispatchAuxClick);
  doc.addEventListener("keydown", dispatchKey, true);
  const unlisten = id === "git" || id === "source" ? gitPanel.listen(win) : null;
  const reg = id === "source" ? registerWindow(Object.assign(win,{vscodeWindowId:++windowNumber})) : null;
  const restoreEditor = id === "source" ? floatEditor(doc) : null;
  return () => {
    doc.removeEventListener("click", dispatchClick);
    doc.removeEventListener("auxclick", dispatchAuxClick);
    doc.removeEventListener("keydown", dispatchKey, true);
    unlisten?.();
    reg?.dispose();
    restoreEditor?.();
    childDocs.delete(doc);
  };
}
function layoutDialog() {
  const names = paneNames;
  const options = Object.entries(names).map(([id,title])=>'<option value="'+id+'">'+title+'</option>').join("");
  const targets = Object.keys(names).filter(id=>dock.visible(id)&&$(id==="shell"?"bottom":id+"Pane").ownerDocument===document);
  const existing = targets.map(id=>'<option value="'+id+'">'+names[id]+'</option>').join("");
  form("停靠与布局",
    "<p>从上方拖动入口或面板标题，靠边分屏，居中合并。双击标题放大或恢复。布局按工程和场景分别记录。</p>" +
    (targets.length ? '<div class="line"><select name="pane" aria-label="面板">'+options+
      '</select>放到<select name="target" aria-label="目标区域">'+existing+
      '</select><select name="direction" aria-label="停靠位置"><option value="right">右侧</option><option value="left">左侧</option><option value="bottom">下方</option><option value="top">上方</option><option value="center">标签组</option></select></div>' : "") +
    '<div class="line layoutActions">'+btn("resetLayout","恢复当前场景","RotateCcw")+fill+
    targets.map(id=>btn("floatPane",names[id],"ExternalLink","","独立窗口 · "+names[id],id)).join("")+"</div>" +
    "<small>界面使用小米 MiSans 字体</small>",
    targets.length ? "停靠" : "", d => {
      if (d.pane === d.target) throw Error("请选择另一个目标区域");
      if (d.pane === "git" && !w) throw Error("请先打开工程");
      dock.move(d.pane,d.target,d.direction);
    });
  const picker = dialog.querySelector("[name=pane]");
  if (picker) picker.value=targets[0]==="serial"?"source":"serial";
}
dock = createDock({
  icons: ICONS, button:btn, notify, attachWindow,
  shellZone(e, id) {
    const shell = $("workspaceShell");
    const sb = $("sidebar"), gh = $("gitSideHost"), gp = $("gitPane");
    if (!shell) return null;
    const sr = shell.getBoundingClientRect();
    const rel = (r) => ({ x: r.left - sr.left, y: r.top - sr.top, width: r.width, height: r.height });
    const inside = (r) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (id === "git") {
      if (sb && !sb.hidden && sb.parentElement === shell) {
        const r = sb.getBoundingClientRect();
        const inSidebar = e.clientY >= r.top - 4 && e.clientY <= innerHeight + 4 &&
          (left
            ? e.clientX >= -4 && e.clientX <= r.right + 5
            : e.clientX >= r.left - 5 && e.clientX <= innerWidth + 4);
        if (inSidebar) {
          const panelEl = $("panel");
          const pr = panelEl?.getBoundingClientRect();
          if (pr && pr.width > 0 && pr.height > 0 &&
              e.clientY >= pr.top && e.clientY <= pr.bottom + 4 &&
              e.clientX >= pr.left && e.clientX <= pr.right) {
            const heading = panelEl.querySelector(".fileHeading, .sidebarTabs");
            const hr = heading ? heading.getBoundingClientRect() : pr;
            const actionsLeft = panelEl.querySelector("button:not(.sidebarTab)")?.getBoundingClientRect().left ?? (pr.right - 6);
            const slotX = Math.min(hr.right + 4, Math.max(pr.left + 4, actionsLeft - 52));
            const slotW = Math.max(44, Math.min(72, actionsLeft - slotX - 4));
            if (e.clientX >= hr.left && e.clientX <= actionsLeft) {
              return {
                shell: true,
                kind: "git-in-files",
                preview: {
                  x: slotX - sr.left,
                  y: pr.top - sr.top + 3,
                  width: slotW,
                  height: Math.max(24, pr.height - 6),
                },
                label: "Git · 合并到「文件」栏标签",
              };
            }
          }
          const rx = (e.clientX - r.left) / Math.max(1, r.width);
          const box = rel(r);
          if (rx < 0.5) {
            return {
              shell: true,
              kind: left ? "git-left-outer" : "git-workspace-right",
              preview: { ...box, width: box.width / 2 },
              label: "Git · 放到「文件」左侧",
            };
          }
          return {
            shell: true,
            kind: left ? "git-left-inner" : "git-right-outer",
            preview: { ...box, x: box.x + box.width / 2, width: box.width / 2 },
            label: "Git · 放到「文件」右侧",
          };
        }
      }
      if (gh && !gh.hidden && inside(gh.getBoundingClientRect())) return { cancel: true };
      return null;
    }
    if (id === "files") {
      if (!inside(sr)) return null;
      const srcEl = $("sourcePane");
      const srcR = srcEl && !srcEl.hidden && srcEl.ownerDocument === document ? srcEl.getBoundingClientRect() : null;
      const gitEl = gp && !gp.hidden && gp.ownerDocument === document ? gp : gh && !gh.hidden ? gh : null;
      const gitR = gitEl ? gitEl.getBoundingClientRect() : null;
      const wSide = Math.min(sr.width * 0.32, Math.max(215, sb?.getBoundingClientRect().width || 248));
      // Allow dropping 文件 directly between 源码 and Git (either side)
      if (srcR && gitR) {
        const gitOnRight = gitR.left >= srcR.left + srcR.width / 2;
        if (gitOnRight) {
          const seamLeft = Math.max(srcR.left + srcR.width * 0.72, srcR.right - wSide * 0.75);
          const seamRight = gitR.left + gitR.width * 0.48;
          if (e.clientX >= seamLeft && e.clientX <= seamRight) {
            return {
              shell: true,
              kind: "files-between-source-and-right-git",
              preview: { x: Math.max(0, gitR.left - sr.left - wSide * 0.55), y: 0, width: wSide * 0.75, height: sr.height },
              label: "文件 · 放到「源码」和「Git」中间",
            };
          }
          if (e.clientX > seamRight && e.clientX <= sr.right + 4) {
            return {
              shell: true,
              kind: "files-right-of-right-git",
              preview: { x: sr.width - wSide * 0.75, y: 0, width: wSide * 0.75, height: sr.height },
              label: "文件 · 放到「Git」右侧",
            };
          }
        } else {
          const seamLeft = gitR.left + gitR.width * 0.52;
          const seamRight = Math.min(srcR.right - srcR.width * 0.72, srcR.left + wSide * 0.75);
          if (e.clientX >= seamLeft && e.clientX <= seamRight) {
            return {
              shell: true,
              kind: "files-between-left-git-and-source",
              preview: { x: Math.max(0, gitR.right - sr.left - wSide * 0.2), y: 0, width: wSide * 0.75, height: sr.height },
              label: "文件 · 放到「Git」和「源码」中间",
            };
          }
          if (e.clientX >= sr.left - 4 && e.clientX < seamLeft) {
            return {
              shell: true,
              kind: "files-left-of-left-git",
              preview: { x: 0, y: 0, width: wSide * 0.75, height: sr.height },
              label: "文件 · 放到「Git」左侧",
            };
          }
        }
      }
      const toLeft = e.clientX < sr.left + sr.width / 2;
      return {
        shell: true,
        kind: toLeft ? "files-left" : "files-right",
        preview: { x: toLeft ? 0 : sr.width - wSide, y: 0, width: wSide, height: sr.height },
        label: toLeft ? "文件 · 移到左侧" : "文件 · 移到右侧",
      };
    }
    return null;
  },
  shellDrop(id, dest) {
    if (dest?.toWorkspace || dest?.out) {
      if (id === "git" && gitDock !== "workspace") {
        gitDock = "workspace";
        put("gitDock", "workspace");
        displayedPanel = null;
        const gitEl = $("gitSidebar"), gitPane = $("gitPane");
        if (gitEl && gitPane && gitEl.parentElement !== gitPane) {
          saveGitScroll();
          displayedGit = null;
          gitPane.append(gitEl);
        }
      }
      return;
    }
    if (!dest?.shell) return;
    const setLeft = (nextLeft) => {
      if (left === nextLeft) return;
      left = nextLeft;
      put("left", left);
      setupTheme();
      syncShellOrder();
      if (!$("sidebar").hidden) renderSidebarHeader();
    };
    switch (dest.kind) {
      case "git-in-files":
        setGitDock("in-files", { tab: "git" });
        gitPanel.checkActive();
        break;
      case "git-right-outer":
        setGitDock("right-outer", { open: true });
        gitPanel.checkActive();
        break;
      case "git-left-outer":
        setGitDock("left-outer", { open: true });
        gitPanel.checkActive();
        break;
      case "git-left-inner":
        setGitDock("left-inner", { open: true });
        gitPanel.checkActive();
        break;
      case "git-workspace-right":
        setGitDock("workspace");
        dock.move("git", "source", "right");
        gitPanel.checkActive();
        break;
      case "files-between-source-and-right-git":
        setLeft(false);
        setGitDock("right-outer", { open: true });
        break;
      case "files-right-of-right-git":
        setLeft(false);
        if (gitDock === "right-outer") setGitDock("right-inner", { open: true });
        else {
          dock.draw();
          head();
        }
        break;
      case "files-between-left-git-and-source":
        setLeft(true);
        setGitDock("left-outer", { open: true });
        break;
      case "files-left-of-left-git":
        setLeft(true);
        if (gitDock === "left-outer") setGitDock("left-inner", { open: true });
        else {
          dock.draw();
          head();
        }
        break;
      case "files-left":
      case "files-right": {
        setLeft(dest.kind === "files-left");
        dock.draw();
        head();
        break;
      }
    }
  },
  beforeHide(pane) {
    const sb = $("sidebar");
    if (pane.dataset.pane === "git") saveGitScroll();
    if (sb.parentElement === pane || (pane.dataset.pane === "source" && sb.parentElement === $("workspaceShell"))) {
      savePanelScroll();
    }
  },
  canChange: () => !switchingBranch && !dialog.open,
  changed() {
    if (!pendingRead?.resuming) nextTabRequest();
    historySeq++;
    closeGitPopup();
    displayTool(false);
    head();
  }
});
dock.draw();
head();
home();
displayTool();
function startupProject() {
  return [lastProject, ...recent].find(t => typeof t?.root === "string" && t.root && typeof t.host === "string");
}
async function restoreWorkspace() {
  const target = startupProject();
  if (!target) return;
  // A tab navigation or a transient dialog doesn't supersede a project.
  // Only activating a workspace retires this startup request.
  const attempt = recentOpen = {next:null};
  home();
  try {
    const data = await readRoot(target);
    while (recentOpen === attempt && dialog.open)
      await new Promise(resolve => dialog.addEventListener("close", resolve, {once:true}));
    if (recentOpen === attempt && !w) openWorkspace(target, data, null, attempt.next);
  } catch (error) {
    if (recentOpen === attempt) notify("无法恢复上次工程 · " + (error?.message || error), true);
  } finally {
    if (recentOpen === attempt) {
      recentOpen = null;
      home();
    }
  }
}
async function resumeSource(x) {
  const path = x.resumePath;
  try {
    const opened = await openFile(path, {resuming:true});
    if (opened && w === x && x.file?.path === path && side === "tree" &&
        dock.visible("source") && !isGitShown() && !dialog.open)
      await revealPath(path);
  } catch (error) {
    if (w === x && !dialog.open) notify("工程已打开，点击标签可重试 · " + path + " · " + (error?.message || error));
  }
}
restoreWorkspace();
for (let t of tasks) if (t.code == null && !t.host) poll(t);
