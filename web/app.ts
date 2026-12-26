import { bufferLog } from "./log.mjs";
import { fileIcon } from "./file-icons.mjs";
import { createLogView } from "./log-view.mjs";
import { createBuildPanel } from "./build-panel.mjs";
import { createTransfers } from "./transfer.mjs";
import { createDock, names as paneNames } from "./docking.mjs";
import { registerWindow } from "monaco-editor/esm/vs/base/browser/dom.js";
import { createGitPanel, matchAncestor, commitSources } from "./git.mjs";
import { hunkHeader } from "./git-gutter.mjs";
import { BSP_HIGHLIGHT_PRESETS } from "./serial-format.mjs";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import { CommonFindController } from "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import "@xterm/xterm/css/xterm.css";
import "./ui.css";
import "./docking.css";
import {
  $, base, btn, bytes, cap, childDocs, esc, field, fileSize, fill, hide, html,
  item, join, nameHint, nameKeys, put, read, rowSelector, uid,
} from "./dom.ts";
import { api, Channel, invoke, io, perfBuckets, recordPerf, summarizePerf } from "./ipc.ts";
import {
  applyWorkbenchTheme, langForPath as resolveLangForPath, loadEditorFont as loadFont,
  patchDecorations, registerWorkbenchLanguages,
} from "./editor-theme.ts";
import { createDiagnostics } from "./diagnostics-modal.ts";
import { createProjectPicker, projectChildPath, projectParentPath } from "./project-menu.ts";
import { createSearchController, matchOffsets, previewMatch } from "./search-panel.ts";
import { createBuildController } from "./build-manager.ts";
import { createTerminalManager } from "./terminal-manager.ts";
import { createSerialManager } from "./serial-manager.ts";
import { createGitPopups, patchTarget } from "./git-popups.ts";
window.MonacoEnvironment = { getWorker: () => new Worker("worker.js") };
const langForPath = (p) => resolveLangForPath(p, base);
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
  projectPicker.clearPicker();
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
registerWorkbenchLanguages();
function setupTheme() {
  applyWorkbenchTheme(dark, ocean, left, childDocs);
}
setupTheme();
const monoFont = getComputedStyle(document.body).getPropertyValue("--mono-font").trim();
const terminalFont = getComputedStyle(document.body).getPropertyValue("--terminal-font").trim();
const loadEditorFont = (doc) => loadFont(doc, monoFont);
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
const diagnostics = createDiagnostics({
  dialog,
  workspaces,
  getWorkspace: () => w,
  getRecent: () => recent,
  getBack: () => back,
  setBack: (list) => { back = list; },
  getForward: () => forward,
  setForward: (list) => { forward = list; },
  getSessions: () => sessions,
  getTasks: () => tasks,
  getSerial: () => serial,
  getPendingTransfers: () => transfers.pending(),
  identity,
  stopGit: (x, g) => gitPanel.stop(x, g),
  cancelExpansions: (x) => cancelExpansions(x),
  disposeFullDiff,
  head,
  form,
  notify,
});
const { hasOpenFiles, reclaimIdleMemory, openDiagnostics, releaseIdleProjects } = diagnostics;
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
const directoryPage = 250;
const projectPicker = createProjectPicker({
  dialog,
  directoryPage,
  getWorkspace: () => w,
  getRecent: () => recent,
  form,
  notify,
  enter,
  nextTabRequest,
});
const {
  openForm,
  sshAliases,
  browseHost,
  closeProjectMenu,
  loadProjectMenu,
  projectLocation,
  projects,
} = projectPicker;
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
let switchingBranch = false;
const gitPopups = createGitPopups({
  ed,
  workspaces,
  getWorkspace: () => w,
  getGitPanel: () => gitPanel,
  isGitShown: () => isGitShown(),
  isSwitchingBranch: () => switchingBranch,
  setSwitchingBranch: (v) => { switchingBranch = v; },
  nextTabRequest,
  project,
  renderCrumb,
  rememberFile,
  footer,
  directory,
  openFile,
  closeTab,
  showFile,
  notify,
});
const {
  gitHunkLabel,
  setSourceGutter,
  refreshSourceGutters,
  stepGitChange,
  syncSourceGutter,
  closeGitPopup,
  openGitPopup,
  openOutline,
  pickCommitFile,
  refreshCheckoutTree,
  pickRepo,
  pickBranch,
} = gitPopups;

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
const searchCtrl = createSearchController({
  dialog,
  workspaces,
  directReads,
  getWorkspace: () => w,
  getPendingRead: () => pendingRead,
  clearFormHandler: () => { formHandler = null; },
  setResultToast: () => { resultToast = toastTimer; },
  project,
  address,
  form,
  notify,
  projects,
  openFile,
  readChoice,
  action,
});
const { cancelActiveSearch, openResult, stepResult, rememberSearch, search } = searchCtrl;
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
    gitPopups.getGitPopup()?.updateHint?.();
    const button = $("status").querySelector('[data-action="git"]');
    if (!button) return;
    lastFooterKey = "";
    button.title = status;
    button.setAttribute("aria-label", status);
    button.querySelector("span").textContent = status;
  },
});
function append(t, text, flush = false) {
  const trimmed = t.trimmed;
  bufferLog(t, text, flush);
  logs[t.serial ? "serial" : "build"].append(t, !trimmed && t.trimmed);
}
const buildCtrl = createBuildController({
  dialog,
  workspaces,
  tasks,
  getWorkspace: () => w,
  getActive: () => active,
  setActive: (t) => { active = t; },
  getTabSeq: () => tabSeq,
  nextTabRequest,
  identity,
  project,
  address,
  getDock: () => dock,
  getBuildLog: () => logs.build,
  getBuildPanel: () => buildPanel,
  appendLog: append,
  updateTaskBadge,
  form,
  notify,
  projects,
  tool,
  switchTo,
  enter,
  rememberFile,
  openFile,
  head,
});
const {
  persist,
  projectTasks,
  buildBusy,
  startBuild,
  build,
  cleanProjectBuilds,
  confirmStopBuild,
  stopBuild,
  poll,
  jump,
  stepBuildIssue,
} = buildCtrl;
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
const terminalMgr = createTerminalManager({
  dialog,
  sessions,
  getShell: () => shell,
  setShell: (s) => { shell = s; },
  getWorkspace: () => w,
  getDock: () => dock,
  getEditorFontSize: () => editorFontSize,
  monoFont,
  terminalFont,
  ioTheme: () => ioTheme(),
  identity,
  project,
  address,
  form,
  notify,
  projects,
  tool,
  displayTool,
  showFile,
});
const {
  shellLabel,
  shellStatus,
  bar,
  endShell,
  projectShell,
  disposeShell,
  newShell,
  revealSession,
} = terminalMgr;

const serialMgr = createSerialManager({
  dialog,
  getSerial: () => serial,
  setSerial: (s) => { serial = s; },
  getWorkspace: () => w,
  getDock: () => dock,
  getSerialLog: () => logs.serial,
  getTabSeq: () => tabSeq,
  getEditorFontSize: () => editorFontSize,
  monoFont,
  terminalFont,
  ioTheme: () => ioTheme(),
  identity,
  project,
  appendLog: append,
  sceneBadge,
  form,
  notify,
  tool,
  head,
  showFile,
});
const {
  pendingSerial,
  refreshSerialPorts,
  renderSerialSendBar,
  echoSerialTx,
  connectSerialInline,
  getSerialCommands,
  saveSerialCommands,
  focusSerialSoon,
  disposeSerialTerm,
  cancelSerialReconnect,
  scheduleSerialReconnect,
  toggleSerialRecord,
  setSerialHighlights,
  attachSerialChannel,
  enqueueSerial,
  writeSerialRaw,
  pasteSerial,
  mountSerialTerm,
  reconnectSerial,
  ports,
  send,
} = serialMgr;

new ResizeObserver(() => {
  if (dock?.visible("shell") && shell) {
    shell.fit.fit();
    revealSession();
  }
}).observe($("bottom"));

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
    const pickerState = projectPicker.getPicker();
    if (pickerState) pickerState.current = null;
    return browseHost("~");
  }
  if (a === "browseDir") return browseHost(v);
  if (a === "goDir") return browseHost($("jumpPath").value.trim());
  if (a === "folderPage") return browseHost(projectPicker.getPicker().current.root, "page", Number(v));
  if (a === "refreshFolders") return browseHost(projectPicker.getPicker().current.root, "refresh");
  if (a === "useFolder") return browseHost(projectPicker.getPicker().current.root, "open");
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
  const activeProjectMenu = projectPicker.getProjectMenu();
  if (a === "projectLocation" && activeProjectMenu)
    return projectLocation(activeProjectMenu, activeProjectMenu.host === "" ? null : "");
  if (a === "projectHost" && activeProjectMenu) return projectLocation(activeProjectMenu, v);
  if (a === "projectDir" || a === "projectMenuRefresh" || a === "projectBrowse" || a === "projectMenuPage") {
    const state = activeProjectMenu;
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
    const next = !serialMgr.getAutoReconnectOn();
    serialMgr.setAutoReconnectOn(next);
    if (serial) logs.serial.status(serial);
    notify(next ? "已开启串口掉线自动重连" : "已关闭串口掉线自动重连");
    return;
  }
  if (a === "serialRecord") return toggleSerialRecord();
  if (a === "serialTimestamp") {
    const next = !serialMgr.getTimestampOn();
    serialMgr.setTimestampOn(next);
    logs.serial.redraw();
    notify(next ? "已开启串口接收时间戳" : "已关闭串口接收时间戳");
    return;
  }
  if (a === "serialHighlights") {
    const initial = serialMgr.getHighlightRules().map((r) => r.color + ":" + r.keyword).join("\n");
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
        const count = serialMgr.getHighlightRules().length;
        notify(count ? "已启用 " + count + " 条串口高亮规则" : "已清空串口高亮规则");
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
    serialMgr.bumpSerialDraft();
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
    if (projectPicker.getProjectMenu() && e.key === "Escape") {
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
  highlights: kind === "serial" ? () => serialMgr.getHighlightMatcher() : undefined,
  timestamps: kind === "serial" ? () => serialMgr.getTimestampOn() : undefined,
  autoReconnect: kind === "serial" ? () => serialMgr.getAutoReconnectOn() : undefined,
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
