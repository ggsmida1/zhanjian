import { bufferLog, exportLog } from "./log.mjs";
import { diagnostic as diag, fileQuery, directQuery } from "./diagnostic.mjs";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import "monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution.js";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution.js";
import "monaco-editor/esm/vs/basic-languages/shell/shell.contribution.js";
import "monaco-editor/esm/vs/basic-languages/java/java.contribution.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import { CommonFindController } from "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./ui.css";
declare const ICONS: Record<string, string>;
window.MonacoEnvironment = { getWorker: () => new Worker("worker.js") };
const { invoke, Channel } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id),
  html = (id, s) => ($(id).innerHTML = s),
  hide = (id, bool) => ($(id).hidden = bool),
  esc = (x) =>
    String(x ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;"),
  btn = (a, t = "", i = "", css = "", title = t, value = "") =>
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
    "</button>",
  fill = "<div class=grow></div>",
  base = (p) =>
    p
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || p,
  join = (a, b) => (a && a !== "." ? a + "/" + b : b),
  item = (a, t, d, i, v) =>
    '<button class=row type=button data-action="' +
    a +
    '" data-value="' +
    esc(v) +
    '">' +
    (ICONS[i] || "") +
    "<span class=double><strong>" +
    esc(t) +
    "</strong><small>" +
    esc(d) +
    "</small></span></button>",
  cap = (s) => "<div class=caption>" + esc(s) + "</div>",
  uid = () => crypto.randomUUID(),
  read = (k, def) => JSON.parse(localStorage.getItem(k) || "null") ?? def,
  put = (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  api = (w, op, path = "", more = {}) =>
    invoke("api", { q: { host: w.host, root: w.root, op, path, ...more } }),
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
  nextTabRequest(); // A dialog supersedes pending file navigation even after dismissal.
  cancelActiveSearch();
  picker = null;
  formHandler = fn;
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
  if (!dialog.open) dialog.showModal();
  dialog.querySelector("input,textarea,select")?.focus();
}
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
  workspaces = new Map(),
  w = null,
  side = "tree",
  mode = "",
  big = false,
  back = [],
  forward = [],
  dark = read("dark", false),
  left = read("left", false),
  tabSeq = 0,
  historySeq = 0;
let tasks = read("tasks", []).map((t) => ({
    ...t,
    state: t.code == null ? "待核实" : t.state,
    lines: [],
    offset: 0,
    carry: "",
    decoder: new TextDecoder(),
  })),
  active = tasks[0],
  serial = null,
  shell = null,
  sessions = [],
  follow = true,
  filter = "",
  display = [],
  logTarget = null;
const identity = (x) => JSON.stringify([x.host, x.root]),
  address = (x) => (x.host || "本机") + "  /  " + x.root,
  project = (x) => x.name || base(x.root);
function setupTheme() {
  document.body.classList.toggle("dark", dark);
  document.body.classList.toggle("left", left);
  monaco.editor.defineTheme("desk", {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": dark ? "#191f27" : "#fcfcfb",
      "editor.lineHighlightBackground": dark ? "#232d39" : "#eff3f5",
      "editor.lineHighlightBorder": "#00000000",
    },
  });
  monaco.editor.setTheme("desk");
}
setupTheme();
const ed = monaco.editor.create($("editor"), {
  model: null,
  theme: "desk",
  automaticLayout: true,
  fontSize: 15,
  lineHeight: 25,
  fontFamily: "Consolas, Microsoft YaHei, monospace",
  padding: { top: 10 },
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: "all",
  lineNumbersMinChars: 4,
  wordWrap: "off",
  fixedOverflowWidgets: true,
  links: false,
  unicodeHighlight: { ambiguousCharacters: false },
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
});
function home() {
  html(
    "welcome",
    "<article><span class=accent>" +
      ICONS.Layers +
      "　" +
      (w ? "工程已打开" : "开发工作台　 /　0.2.20") +
      "</span><h1>" +
      esc(w ? project(w) : "打开工作目录") +
      "</h1><p>" +
      esc(
        w ? address(w) : "从本机目录开始，或通过 SSH 打开 Linux 上的源码树。",
      ) +
      "</p><div id=hero>" +
      (w
        ? item("search", "查找源码", "按文件名或内容搜索", "Search", "") +
          item("newShell", "新建终端", w.host || "PowerShell", "Terminal", "")
        : item("local", "本地目录", "Windows · Python 3", "Laptop", "") +
          item("remote", "远程工程", "Linux · OpenSSH", "Server", "")) +
      "</div>" +
      (recent.length
        ? "<hr>" +
          cap("最近的工程") +
          recent
            .map((x, i) =>
              item(
                "recent",
                project(x),
                address(x),
                x.host ? "Server" : "Folder",
                i,
              ),
            )
            .join("")
        : "") +
      "<hr><p><kbd>Ctrl O</kbd>　打开工程　　 <kbd>Ctrl P</kbd>　搜索　　 <kbd>Ctrl B</kbd>　侧栏</p></article>",
  );
}
// Keep the same controls mounted while a background task starts or polls.
function updateTaskBadge() {
  const t = tasks.find(t => t.state === "失败" && !t.seen) || tasks[0];
  const button = $("top").querySelector('[data-action="task"]');
  button.hidden = !t;
  if (!t) return;
  const failed = t.state === "失败";
  button.className = failed ? "bad" : "on";
  button.dataset.value = t.id;
  button.title = address(t);
  button.setAttribute("aria-label", button.title);
  const text = project(t) + " · " + t.state;
  if (button.textContent !== text)
    button.innerHTML = ICONS[failed ? "CircleAlert" : "Clock"] + '<span class="ellipsis">' + esc(text) + '</span>';
}
function head() {
  html(
    "top",
    ICONS.Layers +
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
      btn("task") +
      btn("tasks", "", "ListFilter", "", "任务记录") +
      btn("search", "", "Search", "", "搜索 Ctrl+P · 上次结果 Ctrl+Shift+F · 下一条 F4 · 上一条 Shift+F4") +
      btn("theme", "", dark ? "Sun" : "Moon", "", "主题") +
      btn(
        "toggle",
        "",
        left ? "PanelLeft" : "PanelRight",
        side && w ? "on" : "",
        "侧栏 Ctrl+B",
      ),
  );
  updateTaskBadge();
  footer();
}
let pendingRead = null, recentOpen = null;
function cancelRecentOpen() {
  if (!recentOpen) return;
  if (recentOpen.toast === toastTimer) $("toast").textContent = "";
  recentOpen = null;
}
function clearReadStatus(seq) {
  if (pendingRead?.seq !== seq) return;
  clearTimeout(pendingRead.timer);
  pendingRead = null;
  $("readStatus")?.remove();
}
function nextTabRequest() {
  cancelRecentOpen();
  clearReadStatus(tabSeq);
  return ++tabSeq;
}
function watchRead(seq, x, path, position = null) {
  const timer = setTimeout(() => {
    if (pendingRead?.seq !== seq) return;
    const status = document.createElement("span");
    status.id = "readStatus";
    status.className = "ellipsis";
    status.setAttribute("role", "status");
    status.title = address(x) + " / " + path;
    status.textContent = "正在读取 · " + base(path) + (x.host ? " · " + x.host : "");
    pendingRead.element = status;
    $("status").querySelector(".grow").before(status);
  }, 800);
  pendingRead = {seq, timer, position};
}
function footer() {
  let p = ed.getPosition();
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
      (p ? "　行 " + p.lineNumber + "，列 " + p.column + "　 UTF-8　" : "") +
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
ed.onDidChangeCursorPosition(footer);
// A new input target wins over pending reads, previews and navigation.
$("bottom").addEventListener("focusin", (event) => {
  if (mode === "shell" || event.target.closest("#send, #filter")) nextTabRequest();
});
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
    if (e.target.closest(".find-widget")) nextTabRequest();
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
    ICONS.FileCode2 + '<span class="ellipsis">' + esc(f.title) + '</span>' +
    (f.dirty ? '<span class="dirtyMark"> •</span>' : '') +
    (parent ? '<span class="tabParent ellipsis">' + esc(parent) + '</span>' : '') +
    '</button>';
}
function tabs() {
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
  document
    .querySelector(".tab.on")
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function clearStaleSelection() {
  // Old offsets can select unrelated text. Keep the primary caret and scroll.
  const selections = ed.getSelections();
  if (selections.length > 1 || !selections[0].isEmpty()) ed.setPosition(ed.getPosition());
}
function showFile(f, line = 0, column = 1, result = null) {
  nextTabRequest();
  if (resultToast && toastTimer === resultToast) $("toast").textContent = "";
  resultToast = null;
  if (w.file && ed.getModel() === w.file.m) w.file.view = ed.saveViewState();
  w.file = f;
  syncTreeSelection();
  tabs();
  hide("welcome", !!f);
  hide("editor", !f);
  ed.setModel(f?.m || null);
  html(
    "crumb",
    f
      ? '<span class=ellipsis title="' +
          esc(f.path) +
          '">' +
          esc(
            project(w) + "　/　" + (f.path || f.title).split("/").join("　/　"),
          ) +
          "</span>" +
          fill +
          (f.path ? starButton(f.path) + btn("copyPath", "", "Copy", "", "复制文件路径") +
            btn("reveal", "", "LocateFixed", "", "在文件树中定位 Ctrl+Shift+E") : "") +
          (f.ro ? "只读" : btn("reload", "", "RefreshCw", "", "重新读取文件"))
      : esc(address(w)),
  );
  if (!f) {
    home();
    return;
  }
  ed.updateOptions({ readOnly: f.ro, wordWrap: f.wrapSearch ? "on" : "off" });
  ed.layout();
  if (f.view) ed.restoreViewState(f.view);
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
  ed.focus();
  footer();
}
function remember(stack = back, navigating = false) {
  if (w) {
    if (w.file) w.file.view = ed.saveViewState();
    const droppedProjects = !navigating && forward.some(entry => entry.w !== w);
    if (!navigating) forward.length = 0;
    stack.push({
      w,
      file: w.file,
      mode,
      side,
      big,
      active,
      shellId: shell?.id,
      view: w.file?.view,
      wrapSearch: w.file?.wrapSearch,
      searchPosition: w.file?.searchPosition,
      modelId: w.file?.m.id,
      version: w.file?.m.getAlternativeVersionId(),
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
function releaseIdleProjects() {
  const keep = new Set([...back, ...forward].map(entry => entry.w));
  for (const target of recent) keep.add(workspaces.get(identity(target)));
  for (const [key, x] of workspaces) {
    if (x === w || keep.has(x) || hasOpenFiles(x)) continue;
    // A preview-only project has no remaining route back to its models.
    x.git = null;
    for (const f of x.tabs) f.m.dispose();
    workspaces.delete(key);
  }
}
function switchTo(x, save = true) {
  historySeq++;
  opening++;
  if (w && w !== x) cancelExpansions(w);
  if (w && save && x !== w) remember();
  w = x;
  releaseIdleProjects();
  side = w.side ?? "tree";
  mode = "";
  big = false;
  displayTool();
  head();
  showFile(w.file);
}
let opening = 0;
async function enter(target, stale = () => false) {
  const seq = ++opening,
    origin = dialog.open ? dialog.querySelector("form") : null;
  const data = await api(target, "ls", "", target.host ? {limit: directoryPage} : {});
  if (stale() || seq !== opening || (origin && (!dialog.open || !origin.isConnected)))
    return false;
  const c = {
    host: target.host,
    root: data.root,
    name: target.name || base(data.root),
  };
  const k = identity(c);
  let x = workspaces.get(k);
  if (!x) {
    x = {
      ...c,
      tabs: [],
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
  switchTo(x);
  return true;
}
let picker = null;
function openForm(remote) {
  if (!remote)
    return form(
      "打开本地工程",
      field("root", "工程根目录", "E:\\projects") +
        btn("browse", "浏览目录", "Folder") +
        "<small>使用 PATH 中的 python.exe。</small>",
      "打开",
      (d) => enter({ host: "", root: d.root.trim() }),
    );
  form(
    "打开 SSH 工程",
    '<div id=aliases class=aliasGroup></div><div class=line><input id=host name=host required placeholder="SSH 别名或 user@host" aria-label="SSH 主机">' +
      btn("connectHost", "连接", "Server", "on") +
      "</div><div id=picker></div><small>使用系统 OpenSSH 免交互登录。↑ ↓ 选择目录，→ 进入，← 返回上级。</small>",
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
  invoke("api", { q: { op: "aliases" } })
    .then((names) => {
      if (state !== picker || !$("aliases")) return;
      const all = [
        ...new Set([...recent.map((x) => x.host).filter(Boolean), ...names]),
      ];
      html(
        "aliases",
        all.map((x) => btn("alias", x, "Server", "", x, x)).join(""),
      );
    })
    .catch((e) => { if (state === picker && dialog.open) notify(e); });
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
      try {
        try {
          data = await readPage({anchor, revision});
        } catch (e) {
          if (stale()) return;
          if (!revision || !String(e).includes("目录已变化")) throw e;
          data = await readPage({anchor});
        }
      } catch (e) {
        if (stale()) return;
        if (!String(e).includes("找不到指定目录项")) throw e;
        missing = true;
        data = await readPage();
      }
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
        btn("useFolder", "打开当前目录", "FolderOpen", "primary") +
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
// A refresh can replace the pressed row and move its neighbours before mouseup.
// Recover only that lost click, on the same file and within its original bounds.
let treePress;
$("list").addEventListener("pointerdown", e => {
  const row = e.target.closest('[data-action=file], [data-action=previewFile]');
  treePress = row && e.button === 0 && e.isPrimary && {
    row, rect: row.getBoundingClientRect(), id: e.pointerId, project: w,
  };
});
function clearTreePress() { treePress = null; }
window.addEventListener("blur", clearTreePress);
document.addEventListener("pointercancel", clearTreePress, true);
document.addEventListener("keydown", clearTreePress, true);
$("list").addEventListener("wheel", clearTreePress, {passive: true});
document.addEventListener("pointerup", e => {
  const press = treePress;
  if (!press || e.pointerId !== press.id) return;
  clearTreePress();
  const {row, rect, project} = press;
  if (row.isConnected || w !== project || side !== "tree" || dialog.open || !$("list").contains(e.target) ||
      e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom) return;
  $("list").querySelector(rowSelector(row.dataset.action, row.dataset.value))?.click();
}, true);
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
        e.target !== document.activeElement || !e.target.matches(selector)) return;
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
function projects() {
  const known = new Set(recent.map(identity));
  const older = [...workspaces].filter(([key, x]) => !known.has(key) && hasOpenFiles(x));
  function label(x) {
    const tabs = workspaces.get(identity(x))?.tabs || [];
    const dirty = tabs.filter(f => f.dirty).length;
    return project(x) + (dirty ? " · " + dirty + " 个未保存" : "") +
      (tabs.some(f => f.busy) ? " · 保存中" : "");
  }
  form(
    "切换工程",
    "<div class=line>" +
      btn("local", "本地目录", "Laptop") +
      btn("remote", "SSH 工程", "Server") +
      "</div>" +
      (older.length ? cap("其他已打开的工程") +
        older.map(([key, x]) => item("resumeProject", label(x), address(x), "Folder", key)).join("") +
        cap("最近的工程") : "") +
      recent
        .map((x, i) => item("recent", label(x), address(x), "Folder", i))
        .join(""),
  );
}
// Keep only the latest unsent choice per host. Explicit opens stay independent
// of previews, so rapid stepping cannot delay a pinned choice in the UI.
const previewReads = new Map(), fileReads = new Map(), directReads = new Map();
function readChoice(reads, x, path, current, scope = undefined, queuedAt = performance.now()) {
  const active = reads.get(x.host);
  if (active) {
    active.next?.resolve(null);
    active.next = null;
    if (active.x === x && active.path === path && active.scope === scope && !active.stale) return active.promise;
    return new Promise((resolve) => { active.next = { x, path, current, scope, queuedAt, resolve }; });
  }
  const queueWaitMs = Math.floor(performance.now() - queuedAt);
  if (queueWaitMs >= 25000) return Promise.reject(new Error("文件读取超时，请重试"));
  const job = { x, path, scope, next: null };
  // An empty scope still requires the direct-path checks at the project root.
  const options = reads === directReads ? {queueWaitMs, exactPath: true, scope} : {queueWaitMs};
  job.promise = api(x, "read", path, options).finally(() => {
    reads.delete(x.host);
    const next = job.next;
    if (!next) return;
    next.resolve(next.x === w && next.current()
      ? readChoice(reads, next.x, next.path, next.current, next.scope, next.queuedAt) : null);
  });
  reads.set(x.host, job);
  return job.promise;
}
async function openFile(path, {
  line = 0, column = 1, force = false, track = false, preview = false, loaded = null, result = null,
} = {}) {
  const x = w,
    seq = nextTabRequest();
  let f = x.tabs.find((a) => a.path === path);
  if (force && f?.busy) throw Error("正在保存，请稍后重新读取");
  if (f && force && f.dirty)
    throw Error("有未保存修改，请先复制草稿或放弃修改后再打开");
  const previous = f;
  if (!f || force) {
    let data = loaded;
    if (!data) {
      watchRead(seq, x, path, result?.position);
      try {
        data = x.host && !force
          ? await readChoice(preview ? previewReads : fileReads, x, path, () => seq === tabSeq) : await api(x, "read", path);
      } catch (error) {
        if (x === w && seq === tabSeq) throw error;
        return;
      } finally {
        clearReadStatus(seq);
      }
    }
    if (x !== w || seq !== tabSeq) return;
    if (f && (!x.tabs.includes(f) || f.m.isDisposed())) return;
    if (f?.busy || f?.dirty) throw Error("文件正在编辑，已取消重新读取");
    let txt = data.text,
      cr = txt.includes("\r\n"),
      mixed = cr && txt.replaceAll("\r\n", "").includes("\n");
    const lang =
      {
        c: "cpp",
        cc: "cpp",
        h: "cpp",
        cpp: "cpp",
        hpp: "cpp",
        dts: "cpp",
        dtsi: "cpp",
        java: "java",
        py: "python",
        sh: "shell",
        ts: "typescript",
      }[path.split(".").pop()] || "plaintext";
    let m = monaco.editor.createModel(txt, lang);
    f = {
      path,
      title: base(path),
      m,
      hash: data.hash,
      ro: data.readonly || data.link || mixed || /\r(?!\n)/.test(txt),
      saved: m.getAlternativeVersionId(),
      preview: previous ? previous.preview : preview,
    };
    if (previous) {
      if (previous.hash === f.hash) {
        f.wrapSearch = previous.wrapSearch;
        f.searchPosition = previous.searchPosition;
      }
      f.view = ed.getModel() === previous.m ? ed.saveViewState() : previous.view;
      x.tabs.splice(x.tabs.indexOf(previous), 1, f);
      for (const entry of [...back, ...forward]) if (entry.file === previous) entry.file = f;
      previous.m.dispose();
    }
    m.onDidChangeContent(() => {
      const dirty = m.getAlternativeVersionId() !== f.saved;
      if (dirty === !!f.dirty) return;
      f.dirty = dirty;
      if (dirty) f.preview = false;
      if (w === x) {
        tabs();
        footer();
      }
    });
  }
  if (track && (x.file || !preview) && (x.file !== f || line)) rememberFile();
  if (!previous) {
    const replace = preview && x.tabs.find(t => t.path && t.preview && !t.dirty && !t.busy);
    if (replace) {
      x.tabs.splice(x.tabs.indexOf(replace), 1, f);
      // Keep only a path and editor position. Re-read on history navigation.
      for (const entry of [...back, ...forward]) {
        if (entry.file !== replace) continue;
        entry.previewPath = replace.path;
        entry.file = null;
      }
      replace.m.dispose();
    } else x.tabs.push(f);
    for (const entry of [...back, ...forward]) {
      if (entry.w === x && entry.previewPath === path) {
        delete entry.previewPath;
        entry.file = f;
      }
    }
  } else if (!preview && !force) f.preview = false;
  if (big) {
    big = false;
    displayTool();
  }
  showFile(f, line, column, result);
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
      f.saved = next.version;
      f.dirty = f.m.getAlternativeVersionId() !== f.saved;
      if (x === w) {
        tabs();
        footer();
      }
      x.git = null;
    }
    notify((f.dirty ? "已保存上一版，仍有未保存修改 · " : "已保存 · ") + source, true);
  } catch (e) {
    notify("保存失败 · " + source + "\n" + String(e?.message || e), true);
  } finally {
    if (wrote && x === w) {
      if (side === "git") scan();
      else footer();
    }
    f.pending = null;
    f.writing = null;
    f.busy = false;
  }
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
  if (w.file === f) {
    showFile(w.tabs[i] || w.tabs.at(-1));
  } else ed.focus();
  f.m.dispose();
  tabs();
  head();
}
function forgetFile(f) {
  back = back.filter((entry) => entry.file !== f);
  forward = forward.filter((entry) => entry.file !== f);
}
function preview(x, title, text, seq, g) {
  if (x !== w || seq !== tabSeq || x.git !== g) return;
  const f = {
    title,
    ro: true,
    preview: true,
    m: monaco.editor.createModel(text || "没有可显示的文本差异", "plaintext"),
  };
  // Git snapshots cannot be recreated by reading a source file.
  const index = x.tabs.findIndex(t => t.preview && !t.path);
  if (index >= 0) {
    const [previous] = x.tabs.splice(index, 1, f);
    forgetFile(previous);
    previous.m.dispose();
    head();
  } else x.tabs.push(f);
  showFile(f);
}
const directoryPage = 250;
function favoriteKey() {
  return "favorites:" + identity(w);
}
function validFavoritePath(path) {
  return typeof path === "string" && !/[\\\0\r\n]|^[a-z]:/i.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}
function favorites() {
  const seen = new Set();
  try {
    const list = read(favoriteKey(), []);
    if (!Array.isArray(list)) return [];
    return list.filter(entry => {
      const path = entry?.path;
      if (typeof entry?.folder !== "boolean" || !validFavoritePath(path) || seen.has(path)) return false;
      seen.add(path);
      return true;
    });
  } catch { return []; }
}
function starButton(path) {
  const saved = favorites().some(f => f.path === path);
  const label = saved ? "取消收藏" : "收藏文件";
  return btn("starFile", "", "Star", saved ? "starred" : "", label + " · " + path, path);
}
function changeFavorite(path, folder, remove = false) {
  if (!validFavoritePath(path)) return notify("无法收藏此路径");
  const list = favorites(), next = list.filter(f => f.path !== path);
  const adding = !remove && next.length === list.length;
  if (adding) next.unshift({path, folder});
  try {
    if (next.length) put(favoriteKey(), next);
    else localStorage.removeItem(favoriteKey());
  } catch { return notify("本机存储不可用，收藏未更改"); }
  const star = $("crumb").querySelector('[data-action=starFile]');
  if (star && w.file?.path === path) {
    const focused = document.activeElement === star;
    star.outerHTML = starButton(path);
    if (focused) $("crumb").querySelector('[data-action=starFile]').focus();
  }
  if (remove) return showFavorites(list.findIndex(entry => entry.path === path));
  if (dialog.open) dialog.close();
  notify((adding ? "已收藏 · " : "已取消收藏 · ") + path);
}
function showFavorites(index = 0) {
  const list = favorites();
  form("常用路径", '<small class="wrap">' + esc(address(w)) + '</small>' +
    (list.length ? '<div class="favoriteList">' + list.map(({path, folder}) =>
      '<div class="line">' + item("goFavorite", base(path), path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "工程根目录", folder ? "Folder" : "FileCode2", path) +
      btn("removeFavorite", "", "X", "", "移除收藏 · " + path, path) + '</div>').join("") + '</div>' :
      cap("还没有收藏。点击文件路径旁的星标，或右键点击文件树中的目录来收藏。")));
  const buttons = dialog.querySelectorAll('[data-action=goFavorite]');
  (buttons[Math.min(index, buttons.length - 1)] ?? dialog.querySelector('[data-action=cancel]')).focus();
}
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
    btn("starFolder", favorites().some(f => f.path === path) ? "取消收藏" : "收藏目录", "Star", "row", "收藏切换 · " + path, path) +
    folderActions(path, true));
  dialog.querySelector('[data-action=starFolder]').focus();
}
$("list").addEventListener("contextmenu", e => {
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
        ICONS[d ? (opened ? "FolderOpen" : "Folder") : "FileCode2"] +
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
let displayedPanel = null;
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
      button.querySelector("svg:nth-child(2)").outerHTML = ICONS[expanded ? "FolderOpen" : "Folder"];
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
function panel(pageFocus = null, change = null) {
  const list = $("list"), previous = displayedPanel;
  let focused;
  if (previous && list.clientHeight) {
    previous.top = list.scrollTop;
    if (previous.paging) previous.anchor = pageAnchor(list, previous);
    if (side === "tree" && list.contains(document.activeElement)) {
      const { action, value } = document.activeElement.dataset;
      if (action) focused = rowSelector(action, value);
      if (focused && pageFocus?.button === focused) focused = pageFocus.target;
    }
  }
  displayedPanel = null;
  if (w) w.side = side;
  document.querySelector("aside").hidden = !w || !side || big;
  if (!w || !side) return;
  w.positions ??= {};
  displayedPanel = w.positions[side] ??= { top: 0 };
  if (previous !== displayedPanel) html(
    "panel",
    btn("tree", "文件", "Folder", side === "tree" ? "on" : "") +
      btn("git", "Git", "GitBranch", side === "git" ? "on" : "") +
      (side === "tree" ? nameHint : fill) +
      btn("refresh", "", "RefreshCw", "", "刷新") +
      btn("toggle", "", "X", "", "收起"),
  );
  const top = displayedPanel.top;
  const warning = w.pending.has("") && w.pages.get("")?.loading == null ? cap("正在读取…") : w.errors.has("")
    ? btn("retryDirectory", "根目录刷新失败，显示缓存 · 重试", "RefreshCw", "bad row", w.errors.get(""), "")
    : "";
  if (!change || previous !== displayedPanel || updateBranch(list, change) === false)
    html("list", side === "tree" ? '<div class="line treeHeading">' + cap(project(w)) + fill +
    btn("favorites", "", "Star", "", "常用路径 Ctrl+Shift+O") + '</div>' + warning + tree() : gitView());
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
function copyPath({ host, root, file }) {
  const relative = file.path;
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
async function revealPath(path, folder = false, fromFavorites = false) {
  const x = w, request = nextTabRequest(), token = ++historySeq;
  const stale = () => request !== tabSeq || token !== historySeq || w !== x || side !== "tree";
  side = "tree";
  if (big) {
    big = false;
    displayTool(false);
  } else panel();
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
    if (pos < 0) return notify(fromFavorites ? "收藏目录已变化，无法定位 · " + path : folder ? "目录已变化，请刷新 Git 面板" : "文件路径已变化，无法定位 · " + path);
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
  if (fromFavorites) target?.focus({preventScroll:true});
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
    if (opened) snapshot.selected = index;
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
      if (!x.tabs.some(f => f.path === path)) {
        loaded = x.host ? await readChoice(directReads, x, path, current, scope)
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
      '" data-action=result data-value="' + i + '" title="' + esc(path) + '">' + ICONS.FileCode2 +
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
function gitView() {
  let g = w.git;
  if (!g) return cap("点击刷新以扫描仓库");
  if (g.history)
    return (
      btn("changes", "返回改动", "ArrowLeft", "row") +
      cap(g.history.repo + " · 最近提交") +
      (!g.history.rows.length ? cap("尚无提交") : "") +
      g.history.rows
        .map((r, i) =>
          item(
            "commit",
            r.slice(3).join(" "),
            r[0].slice(0, 8) + " · " + r[1] + " " + r[2],
            "History",
            i,
          ),
        )
        .join("")
    );
  return (
    cap(g.status) +
    cap(g.scope || "") +
    (g.busy ? btn("stopGit", "停止追加查询", "X", "row") : "") +
    g.repos
      .map(
        (r, i) =>
          "<hr><div class=line>" +
          btn(
            "history",
            r.path === "." ? project(w) : r.path,
            "History",
            "grow",
            "提交历史 · " + r.path,
            i,
          ) +
          (r.error
            ? btn("retry", "重试", "RotateCcw", "bad", r.error, i)
            : "<small>" +
              esc(
                r.items
                  ? r.items.length + " 项"
                  : g.stopped
                    ? "未查完"
                    : "等待中",
              ) +
              "</small>") +
          "</div>" +
          (r.error ? cap(r.error) : "") +
          (r.items || [])
            .map((a, j) => {
              let key = i + "," + j,
                s = a.state;
              return (
                "<div class=line>" +
                btn(
                  "changed",
                  s + "　" + base(a.name),
                  "",
                  "grow",
                  a.name,
                  key,
                ) +
                (s[0] !== " " && s[0] !== "?"
                  ? btn("stage", "暂存区", "", "", "查看已暂存差异", key)
                  : "") +
                (s[1] !== " " && s[1] !== "?"
                  ? btn("work", "工作区", "", "", "查看未暂存差异", key)
                  : "") +
                "</div>"
              );
            })
            .join(""),
      )
      .join("")
  );
}
async function scan() {
  const x = w,
    g = (x.git = { repos: [], status: "发现仓库…", busy: true });
  panel();
  footer();
  try {
    const data = await api(x, "repos");
    if (x.git !== g) return;
    g.scope = data.scope;
    const current = x.file?.path || "";
    g.repos = data.dirs
      .sort(
        (a, b) =>
          Number(current.startsWith(b + "/")) -
          Number(current.startsWith(a + "/")),
      )
      .map((path) => ({ path }));
    g.status = "已查 0/" + g.repos.length + (g.stopped ? " · 已停止" : "");
    if (w === x && side === "git") panel();
    let i = 0;
    async function worker() {
      while (x.git === g && g.busy && !g.stopped && i < g.repos.length)
        await query(x, g, g.repos[i++]);
    }
    await Promise.all([worker(), worker(), worker()]);
    if (x.git !== g) return;
    g.busy = false;
    if (!g.repos.length) g.status = "未识别 Git 仓库";
  } catch (e) {
    g.status = "发现失败 · " + e;
    g.busy = false;
  }
  if (x === w) {
    panel();
    footer();
  }
}
async function query(x, g, r) {
  r.items = null;
  r.error = "";
  try {
    r.items = await api(x, "status", r.path);
  } catch (e) {
    r.error = String(e);
  }
  if (x.git !== g) return;
  let done = g.repos.filter((t) => t.items),
    bad = g.repos.filter((t) => t.error).length;
  g.status =
    done.reduce((a, b) => a + b.items.length, 0) +
    " 项 · 已查 " +
    done.length +
    "/" +
    g.repos.length +
    (bad ? " · 失败 " + bad : "") +
    (g.stopped ? " · 已停止" : "");
  if (x === w) {
    if (side === "git") panel();
    footer();
  }
}
function persist() {
  put(
    "tasks",
    tasks.map(({ host, root, id, name, state, code, time, seen }) => ({
      host,
      root,
      id,
      name,
      state,
      code,
      time,
      seen,
    })),
  );
}
function build() {
  if (!w) return projects();
  const x = w;
  form(
    "启动编译",
    "<p>" +
      esc(address(x)) +
      "<br>" +
      (x.host ? "独立 bash -lc" : "本地 PowerShell") +
      ' · 先保存改动。关闭输出不会终止任务。</p><textarea name=command rows=5 required placeholder="输入完整构建命令，包括所需的环境初始化"></textarea>',
    "在 " + project(x) + " 运行",
    async (d) => {
      if (!d.command.trim()) return false;
      if (x.tabs.some((f) => f.busy)) throw Error("文件正在保存，请稍后编译");
      if (x.tabs.some((f) => f.dirty))
        throw Error("当前工程有未保存文件，请先保存");
      const origin = dialog.querySelector("form");
      const id = await api(x, "start", "", { command: d.command });
      let t = {
        host: x.host,
        root: x.root,
        name: x.name,
        id,
        time: new Date().toLocaleString(),
        lines: [],
        decoder: new TextDecoder(),
        offset: 0,
        carry: "",
        state: "启动中",
      };
      tasks.unshift(t);
      persist();
      // A dismissed launch still belongs in task history, without switching panels.
      if (dialog.open && origin.isConnected && w === x) {
        active = t;
        tool("build");
      }
      updateTaskBadge();
      poll(t);
    },
  );
}
function append(t, text, flush = false) {
  const trimmed = t.trimmed;
  bufferLog(t, text, flush);
  if (!trimmed && t.trimmed && logTarget === t) updateLogBar();
  if (logTarget === t && follow && !t.frame)
    t.frame = requestAnimationFrame(() => {
      t.frame = 0;
      if (logTarget === t && follow) relog();
    });
}
async function poll(t) {
  if (t.busy || t.finished) return;
  t.busy = true;
  clearTimeout(t.timer);
  let delay = 2000;
  try {
    const d = await api(t, "poll", "", { id: t.id, offset: t.offset });
    t.offset = d.offset;
    t.finished = !d.more && d.code != null;
    append(
      t,
      t.decoder.decode(bytes(d.chunk), { stream: !t.finished }),
      t.finished,
    );
    t.code = d.code;
    t.state = d.more
      ? "补读中"
      : d.code == null
        ? d.active
          ? "运行中"
          : "状态未知"
        : d.code === 0
          ? "成功"
          : "失败";
    t.error = "";
    delay = d.more ? 50 : 2000;
  } catch (e) {
    t.state = "状态未知";
    t.error = String(e);
    delay = 0;
  }
  t.busy = false;
  persist();
  updateTaskBadge();
  if (mode === "build" && active === t) updateLogBar();
  if (!t.finished && delay) t.timer = setTimeout(() => poll(t), delay);
}
async function jump(line) {
  let m = diag(line);
  if (!m) return;
  const t = active;
  let path = m.path.replaceAll("\\", "/"),
    root = t.root.replaceAll("\\", "/").replace(/\/$/, "");
  if (path.startsWith(root + "/")) path = path.slice(root.length + 1);
  let x = workspaces.get(identity(t));
  if (!x || x !== w) {
    if (x) switchTo(x);
    else if (!(await enter(t))) return;
  } else rememberFile();
  if (!(await openFile(path, { line: m.line, column: m.column }))) return;
  mode = "";
  displayTool();
  head();
  notify("显示当前工作树 · " + path + " 第 " + m.line + " 行");
}
function tool(next) {
  mode = next;
  big = false;
  filter = "";
  follow = true;
  displayTool();
}
const ioTheme = () => ({
  background: dark ? "#191f27" : "#fcfcfb",
  foreground: dark ? "#e1e8ef" : "#26323d",
  cursor: dark ? "#84e0ca" : "#096b5d",
  selectionBackground: dark ? "#40615e" : "#bbdad6",
});
function displayTool(focusTerminal = true) {
  hide("upper", !!mode && big);
  hide("bottom", !mode);
  panel();
  html(
    "tools",
    btn("shell", "终端", "Terminal", mode === "shell" ? "on" : "") +
      btn("serial", "串口", "Usb", mode === "serial" ? "on" : "") +
      btn("build", "编译", "Hammer", mode === "build" ? "on" : "") +
      fill +
      btn("tasks", "任务记录", "Clock"),
  );
  const term = mode === "shell";
  hide("terms", !term);
  hide("log", term);
  hide("send", mode !== "serial" || !serial);
  for (let s of sessions) s.el.hidden = s !== shell;
  logTarget = mode === "serial" ? serial : mode === "build" ? active : null;
  if (mode) {
    bar();
    if (term && shell) {
      if (shell.key === identity(w) && !shell.closed) w.lastShellId = shell.id;
      shell.fit.fit();
      if (focusTerminal) shell.term.focus();
    } else relog();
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
  if (mode !== "shell" || s.removed) return;
  // Keep the original button and its keyboard focus when a background session exits.
  const tab = $("bar").querySelector('[data-action="session"][data-value="' + sessions.indexOf(s) + '"]');
  if (!tab) return;
  tab.title = shellTitle(s);
  tab.setAttribute("aria-label", tab.title);
  tab.querySelector("span").textContent = shellLabel(s);
  revealSession();
}
function bar() {
  let b =
    mode === "shell"
      ? sessions
          .map((s, i) =>
            btn(
              "session",
              shellLabel(s),
              "Terminal",
              s === shell ? "on" : "",
              shellTitle(s),
              i,
            ),
          )
          .join("") +
        btn("newShell", "", "Plus", "", "新终端") +
        (shell ? btn("endShell", "", "Unplug", "", "结束当前会话") : "")
      : mode === "serial"
        ? serial
          ? '<strong id="logState"></strong>' + btn("unplug", "断开", "Unplug")
          : btn("ports", "连接设备", "Usb")
        : active
          ? '<span id="logState" class="ellipsis"></span>' +
            btn("first", "首错", "ArrowUpRight", "bad") +
            btn("build", "", "Plus", "", "新任务") + btn("poll", "重连", "RefreshCw", "bad")
          : "";
  if (logTarget) {
    b += '<small id="logTrim" role="status" class="bad">日志已截断</small>' + fill +
      '<input aria-label="过滤日志" id=filter placeholder="筛选日志" value="' + esc(filter) + '">' +
      btn("pause") + btn("export", "", "Download");
  } else b += fill;
  html(
    "bar",
    b +
      btn("zoom", "", big ? "Minimize2" : "Maximize2", "", "放大 / 恢复") +
      btn("hide", "", "X", "", "隐藏面板"),
  );
  if (mode === "shell") revealSession();
  else if (logTarget) updateLogBar();
}
// Polling and disconnects must keep the actual filter and buttons alive, even
// while a modal temporarily owns focus. This also preserves IME and selection.
function updateLogBar() {
  const t = logTarget;
  if (!t) return;
  const button = action => $("bar").querySelector('[data-action="' + action + '"]');
  const label = (el, title) => {
    el.title = title;
    el.setAttribute("aria-label", title);
  };
  const state = $("logState");
  if (t.serial) {
    state.textContent = t.port + " · " + t.name + "　" + t.baud + (t.closeFailed ? "　请重试断开" : t.closed ? "　已断开" : "");
  } else {
    state.title = t.error || address(t);
    state.textContent = project(t) + " · " + t.time + " · " + t.state + (t.code != null ? " (" + t.code + ")" : "");
    button("first").hidden = !t.first;
    const retry = button("poll");
    if (!t.error && document.activeElement === retry) $("filter").focus();
    retry.hidden = !t.error;
    if (t.error) label(retry, t.error);
  }
  hide("logTrim", !t.trimmed);
  label(button("export"), t.trimmed ? "仅导出保留的日志" : "另存当前缓冲区");
  const pause = button("pause"), title = follow ? "暂停跟随" : "恢复跟随";
  if (pause.title !== title) {
    label(pause, title);
    pause.innerHTML = ICONS[follow ? "Pause" : "Play"];
  }
  if ($("bar").contains(document.activeElement))
    document.activeElement.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function relog() {
  const t = logTarget;
  display = t
    ? filter
      ? t.lines.filter((s) => s.toLowerCase().includes(filter.toLowerCase()))
      : t.lines
    : [];
  if (t?.carry && (!filter || t.carry.toLowerCase().includes(filter.toLowerCase())))
    display = display.concat(t.carry);
  draw();
  if (follow) {
    $("log").scrollTop = $("log").scrollHeight;
    draw();
  }
}
function draw() {
  const el = $("log"),
    start = Math.max(0, Math.floor(el.scrollTop / 22) - 8);
  const a = display.slice(start, start + Math.ceil(el.clientHeight / 22) + 20);
  el.innerHTML =
    '<div style="height:' +
    display.length * 22 +
    "px;padding-top:" +
    start * 22 +
    'px">' +
    a
      .map(
        (s, j) =>
          "<div " +
          (mode === "build" && diag(s)
            ? 'class=hit data-action="jump" data-value="' + (j + start) + '"'
            : "") +
          ">" +
          esc(s) +
          "</div>",
      )
      .join("") +
    "</div>";
}
$("log").addEventListener("scroll", draw);
$("log").addEventListener("wheel", (e) => {
  if (e.deltaY < 0 && follow) {
    follow = false;
    updateLogBar();
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "filter") {
    filter = e.target.value;
    relog();
  }
});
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
  const x = w,
    term = new Terminal({
      fontSize: 14,
      fontFamily: "Consolas,monospace",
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
  const live = () => !s.closed && !s.closing && !s.removed;
  const report = (e) => { if (live()) notify(e, true); };
  let ready;
  let writes = new Promise((resolve) => { ready = resolve; });
  term.onData((text) => {
    if (!live()) return;
    const epoch = s.inputEpoch;
    writes = writes.then(() => {
      if (live() && epoch === s.inputEpoch) return io(id, "write", { text });
    }).catch(e => {
      // A missing prefix can change a command. Discard its queued tail, including Enter.
      if (!live() || epoch !== s.inputEpoch) return;
      s.inputEpoch++;
      notify("终端 " + s.no + " 输入失败，已取消待发输入，请核对命令行。" + (e?.message || e), true);
    });
  });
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
    if (mode === "shell" && shell === s) fit.fit();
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
        id = uid(),
        dec = new TextDecoder();
      const s = {
        id,
        ch,
        lines: [],
        carry: "",
        serial: true,
        port: d.port,
        baud: Number(d.baud),
        key: w ? identity(w) : "",
        name: w ? project(w) : "本机",
      };
      ch.onmessage = (data) => {
        if (!data) {
          append(s, dec.decode(), true);
          s.closed = true;
          if (serial === s) {
            notify("串口已断开，历史数据仍可导出", true);
            if (logTarget === s) updateLogBar();
          }
          return;
        }
        append(s, dec.decode(bytes(data), { stream: true }));
      };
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
      serial = s;
      // Keep the draft, selection and line ending for this connection only.
      html(
        "send",
        "<small>" +
          esc(serial.port) +
          " · " +
          esc(serial.name) +
          '</small><input class=grow id=line placeholder="输入串口文本"><select id=eol style="width:90px"><option>CRLF</option><option>LF</option><option>CR</option><option>无</option></select>' +
          btn("send", "发送", "Send"),
      );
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
document.addEventListener("input", (event) => {
  if (event.target.id === "line") serialDraft++;
});
async function send() {
  if (serial?.closeFailed) throw Error("串口状态未确认，请重试断开");
  if (!serial || serial.closed || serial.closing) throw Error("串口未连接");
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
    if (s.sending) throw Error("上一条仍在发送，请稍后重试");
    s.sending = true;
    try {
      await io(s.id, "write", { text: data });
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
  const target = bar.contains(document.activeElement) ? document.activeElement : bar.querySelector('[data-action="session"].on');
  target?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
new ResizeObserver(() => {
  if (mode === "shell" && shell) {
    shell.fit.fit();
    revealSession();
  }
  else if (mode) draw();
}).observe($("bottom"));
async function action(a, v = "") {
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
  if (a === "retryDirectory") return v ? directory(v, true) : action("refresh");
  if (a === "cancel") return dialog.close();
  if (a === "browse") {
    const input = dialog.querySelector("[name=root]");
    const path = await invoke("api", { q: { op: "browse" } });
    if (path && dialog.open && input?.isConnected) input.value = path;
    return;
  }
  if (["recent", "local", "remote", "result", "previewResult", "task"].includes(a))
    dialog.close();
  if (a === "projects") return projects();
  if (a === "local" || a === "remote") return openForm(a === "remote");
  if (a === "resumeProject") {
    const x = workspaces.get(v);
    if (x) {
      dialog.close();
      switchTo(x);
    }
    return;
  }
  if (a === "recent") {
    const target = recent[+v];
    const known = workspaces.get(identity(target));
    if (known) {
      opening++;
      switchTo(known);
      return;
    }
    // The picker has closed. Later editor actions can supersede this slow listing.
    if (recentOpen?.target === target) return;
    nextTabRequest();
    notify("正在打开 " + project(target) + " …");
    const job = recentOpen = {target, toast: toastTimer};
    try {
      await enter(target, () => recentOpen !== job);
    } catch (error) {
      if (recentOpen === job) notify("无法打开 " + address(target) + " · " + (error?.message || error));
    } finally {
      if (recentOpen === job) cancelRecentOpen();
    }
    return;
  }
  if (w && a === "favorites") return showFavorites();
  if (w && (a === "starFile" || a === "starFolder" || a === "removeFavorite"))
    return changeFavorite(v, a === "starFolder", a === "removeFavorite");
  if (w && a === "goFavorite") {
    const entry = favorites().find(f => f.path === v);
    if (!entry) return showFavorites();
    dialog.close();
    return entry.folder ? revealPath(v, true, true) : openFile(v, {track:true});
  }
  if ((a === "findIn" || a === "shellIn") && dialog.open) dialog.close();
  if (a === "findIn") return search(v);
  if (a === "search") return search();
  if (a === "resumeSearch") return search("", true);
  if (a === "result" || a === "previewResult") {
    const snapshot = $("results").snapshot;
    if (!snapshot || snapshot !== w.lastSearch) return;
    return openResult(snapshot, Number(v), a === "previewResult");
  }
  if (a === "theme") {
    dark = !dark;
    put("dark", dark);
    setupTheme();
    for (let s of sessions) s.term.options.theme = ioTheme();
    head();
    return;
  }
  if (a === "dock") {
    left = !left;
    put("left", left);
    setupTheme();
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
        data = await api(b.w, "read", b.previewPath);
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
    mode = b.mode === "shell" && !shell ? "" : b.mode;
    big = !!mode && b.big;
    if (b.previewPath) {
      await openFile(b.previewPath, { preview: true, loaded: data });
    } else if (b.file && w.tabs.includes(b.file)) {
      showFile(b.file);
    }
    const f = w.file;
    if (b.view && f && (f === b.file || (b.previewPath && f.path === b.previewPath))) {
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
    displayTool(big || !w.file);
    head();
    return;
  }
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
        s.closing = true;
        try {
          await io(s.id, "close");
        } catch (error) {
          s.closeFailed = true;
          if (logTarget === s) updateLogBar();
          throw error;
        } finally {
          s.closing = false;
        }
        if (serial !== s) return;
        serial = null;
        html("send", "");
        if (mode === "serial") tool("");
        head();
      },
    );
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
        : "<p>尚未启动编译。打开工程后，从下方的「编译」输入命令。</p>",
    );
  if (a === "task") {
    active = tasks.find((t) => t.id === v);
    active.seen = true;
    tool("build");
    poll(active);
    head();
    return;
  }
  if (a === "poll") {
    notify(active.error);
    return poll(active);
  }
  if (a === "first") return jump(active.first);
  if (a === "jump") return jump(display[+v]);
  if (a === "hide") return tool("");
  if (a === "zoom") {
    big = !big;
    displayTool();
    return;
  }
  if (a === "pause") {
    follow = !follow;
    if (follow) relog();
    updateLogBar();
    return;
  }
  if (a === "export") {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([exportLog(logTarget)], {
        type: "text/plain",
      }),
    );
    a.download = (logTarget.trimmed ? "log-partial-" : "log-") + Date.now() + ".txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return;
  }
  if (!w) return projects();
  if (a === "toggle" || a === "tree" || a === "git") {
    historySeq++;
    side = a === "toggle" ? (side ? "" : "tree") : a;
    if (big) {
      big = false;
      displayTool(false);
    } else panel();
    head();
    if (side === "git" && !w.git) await scan();
    return;
  }
  if (a === "refresh") {
    if (side === "git") return w.git?.busy ? undefined : scan();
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
  if (a === "copyPath" && w.file?.path) return copyPath(w);
  if (a === "reveal" && w.file?.path) return revealPath(w.file.path);
  if (a === "dir") {
    historySeq++;
    return directory(v);
  }
  if (a === "previewFile") return openFile(v, { track: true, preview: true });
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
  if (a === "file") return openFile(v);
  if (a === "tab") return showFile(w.tabs[+v]);
  if (a === "untab") return closeTab(+v);
  if (a === "save") return save();
  if (a === "reload") return openFile(w.file.path, { force: true });
  if (a === "build") return build();
  if (a === "shellIn") return newShell(v);
  if (a === "newShell") return newShell();
  if (a === "shell") {
    shell = projectShell();
    return shell ? tool("shell") : newShell();
  }
  if (a === "session") {
    shell = sessions[+v];
    return tool("shell");
  }
  if (a === "endShell") {
    const s = shell;
    if (!s || s.removed) return;
    if (s.closing) return notify("终端正在关闭，请稍候");
    return form(
      "结束终端会话？",
      "<p>" + esc(s.desc) + "<br>前台程序可能被中断。</p>",
      "结束会话",
      async () => {
        if (s.closing || s.removed) return false;
        const confirmation = dialog.querySelector("form");
        // Confirming termination invalidates even input queued before startup.
        s.inputEpoch++;
        s.closing = io(s.id, "close");
        try {
          await s.closing;
        } finally {
          s.closing = null;
        }
        const index = disposeShell(s);
        if (index < 0) return;
        if (shell !== s) {
          // A late close must not replace the button the user is about to activate.
          if (mode === "shell") {
            $("bar").querySelector(rowSelector("session", index))?.remove();
            $("bar").querySelectorAll('[data-action="session"]').forEach((tab, i) => {
              tab.dataset.value = String(i);
              tab.querySelector("span").textContent = shellLabel(sessions[i]);
            });
            revealSession();
          }
          return;
        }
        shell = null;
        if (mode !== "shell") return;
        // Release the modal before focusing a sibling. If dismissed meanwhile,
        // keep the user's new focus and don't automatically select a terminal.
        if (s.key === identity(w) && dialog.open && confirmation.isConnected) {
          dialog.close();
          shell = projectShell();
        }
        tool(shell ? "shell" : "");
      },
    );
  }
  let x = w,
    g = x.git;
  if (a === "stopGit") {
    g.stopped = true;
    g.busy = false;
    g.status += " · 已停止";
    panel();
  }
  if (a === "retry") return query(x, g, g.repos[+v]);
  if (a === "changes") {
    historySeq++;
    g.history = null;
    panel();
  }
  if (a === "history") {
    const repo = g.repos[+v].path;
    const token = ++historySeq;
    const rows = await api(x, "history", repo);
    if (token !== historySeq || w !== x || x.git !== g || side !== "git")
      return;
    g.history = { repo, rows: rows.map((line) => line.split("\t")) };
    panel();
  }
  if (a === "commit") {
    let h = g.history,
      id = h.rows[+v][0];
    const seq = nextTabRequest();
    preview(
      x,
      id.slice(0, 8) + " · " + h.repo,
      await api(x, "show", h.repo, { commit: id }),
      seq,
      g,
    );
  }
  if (["changed", "work", "stage"].includes(a)) {
    const [i, j] = v.split(","),
      r = g.repos[i],
      a1 = r.items[j];
    if (a === "changed" && a1.name.endsWith("/")) {
      return revealPath(join(r.path, a1.name.slice(0, -1)), true);
    }
    if (a === "changed" && !a1.state.includes("D"))
      return openFile(join(r.path, a1.name));
    const seq = nextTabRequest(),
      stage = a === "stage" || (a === "changed" && a1.state === "D ");
    preview(
      x,
      (stage ? "已暂存 · " : "未暂存 · ") + join(r.path, a1.name),
      await api(x, "diff", r.path, {
        stage,
        name: a1.name,
        old: a1.old,
        state: a1.state,
      }),
      seq,
      g,
    );
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-action]");
  if (b) action(b.dataset.action, b.dataset.value).catch(notify);
});
document.addEventListener(
  "keydown",
  (e) => {
    if (dialog.open || e.isComposing) return;
    if (e.key === "F4" && !e.altKey && !e.ctrlKey && !e.metaKey && e.keyCode !== 229 &&
        w?.lastSearch?.response.items.length && !e.target.closest(
          "#bottom, .xterm, input, select, textarea:not(.inputarea), [contenteditable=true], .find-widget")) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) stepResult(e.shiftKey ? -1 : 1).catch(notify);
      return;
    }
    if (e.key === "Enter" && e.target.id === "line") {
      if (e.keyCode === 229) return;
      e.preventDefault();
      if (!e.repeat) send().catch(notify);
      return;
    }
    if (e.target.closest(".xterm") || e.metaKey || e.keyCode === 229) return;
    const key = e.key.toLowerCase();
    let a = "";
    if (e.ctrlKey && !e.altKey) {
      if (!e.shiftKey) {
        a = { s: "save", b: "toggle", o: "projects", p: "search" }[key];
      } else if (w && !e.target.closest("input, select, textarea:not(.inputarea)")) {
        if (key === "f") a = "resumeSearch";
        if (key === "o") a = "favorites";
        if (key === "e" && w.file?.path) a = "reveal";
      }
    } else if (e.altKey && !e.shiftKey && !e.ctrlKey) {
      if (e.key === "ArrowLeft") a = "back";
      if (e.key === "ArrowRight") a = "forward";
    }
    if (a) {
      e.preventDefault();
      e.stopPropagation();
      action(a).catch(notify);
    }
  },
  true,
);
for (let [parent, prop, cls] of [
  ["aside", "--side", "sidegrip"],
  ["#bottom", "--height", "heightgrip"],
]) {
  let el = document.createElement("div");
  el.className = "grip " + cls;
  document.querySelector(parent).append(el);
  const apply = (n) => document.body.style.setProperty(prop, n + "px");
  if (read(prop, 0)) apply(read(prop, 0));
  el.onpointerdown = (e) => {
    el.setPointerCapture(e.pointerId);
  };
  el.onpointermove = (e) => {
    if (el.hasPointerCapture(e.pointerId)) {
      const width = cls === "sidegrip";
      let n = width
        ? left
          ? e.clientX
          : innerWidth - e.clientX
        : innerHeight - e.clientY - 27;
      n = Math.min(
        width ? innerWidth * 0.52 : innerHeight * 0.72,
        Math.max(width ? 215 : 120, n),
      );
      apply(n);
      put(prop, n);
    }
  };
}
window.requestExit = async () => {
  const connected = await invoke("connected");
  if ([...workspaces.values()].some((x) => x.tabs.some((f) => f.busy)))
    return notify("文件正在保存，请稍后退出");
  const dirty = [...workspaces.values()].flatMap((x) =>
    x.tabs.filter((f) => f.dirty).map((f) => address(x) + " / " + f.path),
  );
  const liveShell = sessions.some(s => !s.closed);
  if (!dirty.length && !connected && !serial && !liveShell && !pendingSerial.size) return invoke("quit");
  form(
    "退出工作台？",
    dirty.map((t) => cap("未保存 · " + t)).join("") +
      (pendingSerial.size ? cap("串口正在连接或释放，退出会中断连接。") : "") +
      (sessions.some(s => !s.closed && s.status === "连接中") ? cap("终端正在连接，尚未发送的输入会丢失。") : "") +
      "<p>退出会丢弃未保存的修改，关闭终端和串口。独立构建会尝试继续运行。</p>",
    "确认退出",
    () => invoke("quit"),
  );
};
head();
home();
displayTool();
for (let t of tasks) if (t.code == null && !t.host) poll(t);
