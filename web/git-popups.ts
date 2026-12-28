import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import { $, base, cap, esc, fill, item } from "./dom.ts";
import { matchAncestor } from "./git.mjs";
import { hunkHeader, newSideStart, sourceRanges } from "./git-gutter.mjs";
import { api } from "./ipc.ts";
import { extractOutline } from "./outline.mjs";

export function gitOverviewColors(): { added: string; deleted: string } {
  const css = getComputedStyle(document.body);
  return {
    added: css.getPropertyValue("--git-add-edge").trim() || "#52d889",
    deleted: css.getPropertyValue("--git-del-edge").trim() || "#ff6d7a",
  };
}

// A commit can contain multiple patches with independent line numbering.
export function patchTarget(
  model: monaco.editor.ITextModel,
  cursor: number,
  block: { hunk: number; end: number } | null = null,
): { line: number; expected: string | null } | null {
  let line = 0;
  let first = true;
  let lastTarget: { line: number; expected: string | null } | null = null;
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
      const candidate: { line: number; expected: string | null } = {
        line,
        expected: sign === "-" ? null : text.slice(1),
      };
      if (changed) lastTarget = candidate;
      if (selected) {
        if (sign === "-") {
          let next = i + 1;
          while (next <= totalLines && /^[-\\]/.test(model.getLineContent(next))) next++;
          if (next <= totalLines && model.getLineContent(next).startsWith("+")) {
            candidate.expected = model.getLineContent(next).slice(1);
          }
        }
        return candidate;
      }
      if (sign !== "-") line++;
    }
  }
  return lastTarget;
}

export interface GitPopupsDeps {
  ed: monaco.editor.IStandaloneCodeEditor;
  getActiveEditor: () => monaco.editor.IStandaloneCodeEditor;
  workspaces: Map<string, any>;
  getWorkspace: () => any;
  getGitPanel: () => any;
  isGitShown: () => boolean;
  isSwitchingBranch: () => boolean;
  setSwitchingBranch: (v: boolean) => void;
  nextTabRequest: () => number;
  project: (x: any) => string;
  renderCrumb: (f: any) => void;
  rememberFile: () => void;
  footer: () => void;
  directory: (path: string, force?: boolean, x?: any) => Promise<any>;
  openFile: (path: string, opts?: Record<string, any>) => Promise<any>;
  closeTab: (i: number, discard?: boolean) => void;
  showFile: (f: any) => void;
  notify: (e: unknown, background?: boolean) => void;
}

export function createGitPopups(deps: GitPopupsDeps) {
  const {
    ed,
    getActiveEditor,
    workspaces,
    getWorkspace,
    getGitPanel,
    isGitShown,
    isSwitchingBranch,
    setSwitchingBranch,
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
  } = deps;

  // The popup lives outside the scrolling list. Keep the anchor and the originating
  // scan together so a late response cannot open a menu on another repository.
  let gitPopup: any = null;

  function gitHunkLabel(f: any): string {
    const hunks = f?.gutterHunks;
    if (!hunks?.length) return "";
    const line = ed.getPosition()?.lineNumber || 0;
    const idx = hunks.findIndex((h: any) => line >= h.line && line <= h.end);
    const count = (idx >= 0 ? idx + 1 + "/" : "") + hunks.length + " 处修改";
    const tag = f?.gutter?.label;
    return tag ? tag + " · " + count : count;
  }

  function setSourceGutter(f: any, diff: string, options: { relaxed?: boolean } | null = null): void {
    const marks: monaco.editor.IModelDeltaDecoration[] = [];
    const hunks: Array<{ line: number; end: number; added: number; deleted: number }> = [];
    const model = f.m;
    const stickiness = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;
    const colors = gitOverviewColors();
    const lanes = monaco.editor.OverviewRulerLane;
    const prevCount = f.gutterHunks?.length || 0;
    const mode = f.gutter?.mode;
    const tag = f.gutter?.label || "";
    const addPrefix = mode === "commit" ? "提交 " + tag + " 新增 " : mode === "staged" ? "暂存区新增 " : "工作区新增 ";
    const delPrefix = mode === "commit" ? "提交 " + tag + " 删除 " : mode === "staged" ? "暂存区删除 " : "此处删除 ";
    for (const { line, added, deleted } of sourceRanges(diff, model, options)) {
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
            linesDecorationsTooltip: addPrefix + added + " 行",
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
            linesDecorationsTooltip: delPrefix + deleted + " 行",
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
    f.gutterOptions = marks.length ? options : null;
    f.gutterHunks = hunks;
    if (getWorkspace()?.file === f && (prevCount !== hunks.length || hunks.length > 0)) {
      renderCrumb(f);
    }
  }

  function clearSourceGutter(f: any): void {
    if (!f) return;
    f.gutter = null;
    f.gutterOptions = null;
    if (f.m && !f.m.isDisposed?.()) setSourceGutter(f, "");
    if (getWorkspace()?.file === f) renderCrumb(f);
  }

  function refreshSourceGutters(): void {
    for (const x of workspaces.values()) {
      for (const f of x.tabs) {
        if (f.gutterDiff && f.m && !f.m.isDisposed()) {
          setSourceGutter(f, f.gutterDiff, f.gutterOptions || null);
        }
      }
    }
  }

  function stepGitChange(step: number): void {
    const f = getWorkspace()?.file;
    const hunks = f?.gutterHunks;
    if (!f?.m || !hunks?.length) return;
    const cur = ed.getPosition()?.lineNumber || 1;
    let idx = hunks.findIndex((h: any) => cur >= h.line && cur <= h.end);
    if (idx >= 0) {
      idx = (idx + step + hunks.length) % hunks.length;
    } else if (step > 0) {
      idx = hunks.findIndex((h: any) => h.line > cur);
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
  async function syncSourceGutter(
    x: any,
    f: any,
    r: any = x.git?.repos.find((repo: any) => repo.path === f.gutter?.repo),
  ): Promise<void> {
    const state = f.gutter;
    if (!state || state.mode === "commit" || state.mode === "staged") return;
    const g = x.git;
    if (!r || r.path !== state.repo || g.stopped || r.loading || x.gitWrite || f.busy) return;
    if (r.error || r.warning) return setSourceGutter(f, "");
    if (!r.done || state.version === r.statusVersion) return;
    setSourceGutter(f, "");
    if (f.dirty) return;
    const file = r.items.find((a: any) => a.name === state.name);
    const version = r.statusVersion;
    state.version = version;
    if (!file || !/[MRTC]/.test(file.state[1]) || file.state.includes("U")) return;
    const opts = { stage: false, name: file.name, old: file.old, state: file.state };
    const saved = f.saved;
    try {
      const diff = await g.reads.diff(r.path, opts, () =>
        api(x, "diff", r.path, { ...opts, prefetch: true }),
      ).fresh;
      if (
        x.git !== g ||
        g.stopped ||
        f.m.isDisposed() ||
        state !== f.gutter ||
        state.version !== version ||
        r.statusVersion !== version ||
        f.saved !== saved
      )
        return;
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

  function closeGitPopup(restore = false): void {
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

  function openGitPopup(
    x: any,
    g: any,
    button: HTMLElement | null,
    placeholder: string,
    file: any = null,
    restoreFocus: (() => void) | null = null,
  ): any {
    if (!button || (!file && x.gitWrite)) return;
    if (gitPopup?.button === button) return closeGitPopup(true);
    closeGitPopup();
    nextTabRequest();
    const doc = button.ownerDocument;
    const win = doc.defaultView!;
    const { innerWidth, innerHeight } = win;
    const box = doc.createElement("div");
    const controller = new AbortController();
    const { signal } = controller;
    const rect = button.getBoundingClientRect();
    box.id = "gitPopup";
    box.innerHTML =
      "<label>" +
      ICONS.Search +
      '<input type="search" aria-label="' +
      esc(placeholder) +
      '" placeholder="' +
      esc(placeholder) +
      '" spellcheck="false"></label>' +
      '<div class="gitHint"></div><div class="gitChoices"></div><div class="gitConfirm"></div>';
    doc.body.append(box);
    box.style.left =
      Math.max(6, Math.min(rect.right - box.offsetWidth, innerWidth - box.offsetWidth - 6)) + "px";
    const above = rect.bottom > innerHeight * 0.6 && rect.top > innerHeight - rect.bottom;
    if (above) {
      const bottom = Math.max(6, Math.min(innerHeight - 6, innerHeight - rect.top + 4));
      box.style.bottom = bottom + "px";
      box.style.maxHeight = Math.max(140, innerHeight - bottom - 8) + "px";
    } else {
      const top = Math.max(6, Math.min(innerHeight - 146, rect.bottom + 4));
      box.style.top = top + "px";
      box.style.maxHeight = Math.max(140, innerHeight - top - 8) + "px";
    }
    button.setAttribute("aria-expanded", "true");
    const input = box.querySelector<HTMLInputElement>("input")!;
    const list = box.querySelector<HTMLElement>(".gitChoices")!;
    const hint = box.querySelector<HTMLElement>(".gitHint")!;
    const confirm = box.querySelector<HTMLElement>(".gitConfirm")!;
    const valid = () =>
      !signal.aborted &&
      button.isConnected &&
      getWorkspace() === x &&
      (file ? x.file === file : x.git === g && isGitShown());
    gitPopup = { button, box, controller, restoreFocus };
    const dismiss = (e: Event) => {
      const target = e.target as Node | null;
      if (target && !box.contains(target) && !button.contains(target)) closeGitPopup();
    };
    doc.addEventListener("pointerdown", dismiss, { capture: true, signal });
    doc.addEventListener("focusin", dismiss, { signal });
    win.addEventListener("resize", () => closeGitPopup(), { signal });
    win.addEventListener("blur", () => closeGitPopup(), { signal });
    doc.addEventListener(
      "scroll",
      (e: Event) => {
        const target = e.target as Node | null;
        if (target && target !== doc && target.contains(button)) closeGitPopup();
      },
      { capture: true, signal },
    );
    box.onkeydown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeGitPopup(true);
        return;
      }
      const entries = [...list.querySelectorAll<HTMLElement>("button:enabled")];
      if (e.key === "Enter" && e.target === input) {
        e.preventDefault();
        const chosen = !input.value.trim()
          ? list.querySelector<HTMLElement>("button.chosen:enabled")
          : null;
        (chosen || entries[0])?.click();
      }
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const pos = entries.indexOf(doc.activeElement as HTMLElement);
      const next = pos + (e.key === "ArrowDown" ? 1 : -1);
      (pos < 0 && next < 0 ? entries.at(-1) : entries[next] || input)?.focus();
    };
    input.focus({ preventScroll: true });
    return { box, list, hint, input, confirm, valid };
  }

  function openOutline(x: any, f: any, button: HTMLElement | null): void {
    const model = f?.fullDiffActive && f.fullDiff?.modified ? f.fullDiff.modified : f?.m;
    if (!x || !model || f.problem || model.getLanguageId() === "git-patch") return;
    const pop = openGitPopup(
      x,
      x.git,
      button,
      "筛选函数 / 结构体 / DTS 节点…",
      f,
      () => getActiveEditor().focus(),
    );
    if (!pop) return;
    const { input, list, hint } = pop;
    const pathHint = f.source?.path || f.path || f.title || "";
    const symbols = extractOutline(model.getValue(), pathHint);
    const cursorLine = getActiveEditor().getPosition()?.lineNumber || 1;
    hint.classList.add("info");
    hint.textContent = symbols.length
      ? base(pathHint) + " · 共 " + symbols.length + " 个符号（回车跳转）"
      : "当前文件未识别到函数、结构体或节点";
    function render() {
      const term = input.value.trim().toLowerCase();
      const visible = symbols.filter(
        (s: any) =>
          !term || s.name.toLowerCase().includes(term) || s.kind.toLowerCase().includes(term),
      );
      let activeIdx = -1;
      for (let i = 0; i < visible.length; i++) {
        if (visible[i].line <= cursorLine) activeIdx = i;
      }
      const highlightIdx = term ? 0 : activeIdx;
      const shown = visible.slice(0, 300);
      list.innerHTML =
        shown
          .map((s: any, i: number) =>
            item(
              "outlineJump",
              s.name,
              s.kind + (s.detail ? " · " + s.detail : "") + " · 第 " + s.line + " 行",
              "ListFilter",
              String(s.line),
              i === highlightIdx ? "chosen" : "",
            ),
          )
          .join("") +
          (visible.length > shown.length
            ? cap(
                "仅显示前 " + shown.length + " 项（共 " + visible.length + " 项），请输入关键词筛选",
              )
            : "") || cap(symbols.length ? "没有匹配的符号" : "暂无可跳转的大纲项");
      if (!term) list.querySelector(".chosen")?.scrollIntoView({ block: "nearest" });
      list.querySelector(".chosen")?.setAttribute("aria-current", "true");
    }
    input.oninput = render;
    render();
  }

  function pickCommitFile(f: any): void {
    const w = getWorkspace();
    const pop = openGitPopup(
      w,
      w.git,
      $("crumb")!.querySelector<HTMLElement>('[data-action="gitSource"]'),
      "查找本次提交中的源码",
      f,
    );
    if (!pop) return;
    const { input, list } = pop;
    function render() {
      const term = input.value.trim().toLowerCase();
      list.innerHTML =
        f.source.files
          .map(({ path }: { path: string }, i: number) => {
            if (!path.toLowerCase().includes(term)) return "";
            return item("commitFile", base(path), path, "FileCode2", i);
          })
          .join("") || cap("没有匹配的源码文件");
    }
    input.oninput = render;
    render();
  }

  function pickCommitDiffFile(f: any): void {
    const w = getWorkspace();
    const files = f?.diffOpts?.files;
    if (!files?.length) return;
    const pop = openGitPopup(
      w,
      w.git,
      $("crumb")!.querySelector<HTMLElement>('[data-action="switchCommitFile"]'),
      "切换本次提交中的文件",
      f,
      () => getActiveEditor().focus(),
    );
    if (!pop) return;
    const { input, list } = pop;
    function render() {
      const term = input.value.trim().toLowerCase();
      list.innerHTML =
        files
          .map((entry: any, i: number) => {
            const fullPath = entry.path || entry.displayPath || entry.relPath || entry.oldRel || "";
            if (!fullPath.toLowerCase().includes(term)) return "";
            const sub = entry.deleted ? fullPath + " · 已删除" : fullPath;
            return item(
              "chooseCommitDiffFile",
              base(fullPath),
              sub,
              i === f.diffOpts.index ? "Check" : "FileDiff",
              i,
              i === f.diffOpts.index ? "chosen" : "",
            );
          })
          .join("") || cap("没有匹配的文件");
      list.querySelector(".chosen")?.setAttribute("aria-current", "true");
    }
    input.oninput = render;
    render();
  }

  async function refreshCheckoutTree(
    x: any,
    belongs: (path: string, folder?: boolean) => boolean,
  ): Promise<void> {
    // Invalidate reads started on the previous branch, including collapsed
    // folders whose cached listings would otherwise be reused for 30 seconds.
    for (const cache of [x.pending, x.ages, x.dirs, x.pages, x.errors]) {
      for (const path of cache.keys()) {
        if (belongs(path, true)) cache.delete(path);
      }
    }
    const visible = [...x.expanded].filter((path: string) => belongs(path, true));
    for (const path of visible.sort((a: string, b: string) => a.length - b.length)) {
      if (!x.expanded.has(path) || x.dirs.has(path)) continue;
      await directory(path, true, x);
    }
  }

  function pickRepo(x: any, g: any): void {
    const pop = openGitPopup(
      x,
      g,
      $("gitList")!.querySelector<HTMLElement>('[data-action="repoPicker"]'),
      "查找仓库或分支",
    );
    if (!pop) return;
    const { list, input } = pop;
    function render() {
      const q = input.value.trim().toLowerCase();
      list.innerHTML =
        g.repos
          .filter((r: any) => (r.path + " " + (r.branch || "")).toLowerCase().includes(q))
          .map((r: any, idx: number) => {
            const name = r.path === "." ? project(x) : r.path;
            const status = r.error
              ? "查询失败"
              : r.warning
                ? "不完整"
                : !r.done
                  ? "未查完"
                  : r.items.length + " 项";
            return item(
              "chooseRepo",
              name,
              (r.branch || "未读取分支") + " · " + status,
              g.selected === r ? "Check" : "FolderGit2",
              r.index,
              (q ? idx === 0 : g.selected === r) ? "chosen" : "",
            );
          })
          .join("") || cap("没有匹配的仓库");
      list.querySelector(".chosen")?.setAttribute("aria-current", "true");
    }
    input.oninput = render;
    render();
  }

  async function pickBranch(x: any, g: any, r: any): Promise<void> {
    if (!r || !isGitShown()) return;
    const repos = new Set<string>(g.repos.map((repo: any) => repo.path));
    const belongs = (path: string, folder = false) =>
      typeof path === "string" && matchAncestor(repos, path, folder) === r.path;
    const blocked = () => {
      const dirty = x.tabs.filter((f: any) => belongs(f.path) && (f.dirty || f.busy));
      if (dirty.length) {
        return (
          "先保存或关闭此仓库中未保存的文件 · " + dirty.map((f: any) => f.path).join("、")
        );
      }
      if (x.unconfirmedGit?.has(r.path)) return "请先核对上次 Git 写入的结果";
      if (r.items?.length) return "工作区有未提交的改动，处理后才能切换。";
      if (!r.done || r.checkingFile) return "工作区尚未查完，暂时只能查看分支。";
      return "";
    };
    const button = $("repo-" + r.index)?.querySelector<HTMLElement>(".gitBranch") || null;
    const pop = openGitPopup(x, g, button, "查找分支");
    if (!pop) return;
    const { list, input, hint, confirm, valid } = pop;
    list.innerHTML = cap("正在读取分支…");
    let listing: any;
    try {
      listing = await g.reads.branches(r.path, r.branch, () =>
        api(x, "branches", r.path, { interactive: true }),
      );
    } catch (err: any) {
      if (valid()) list.innerHTML = cap("读取失败 · " + (err?.message || err));
      return;
    }
    if (!valid()) return;
    const { branches, current, tracking = [] } = listing;
    gitPopup.updateHint = () => {
      if (valid()) hint.textContent = blocked();
    };
    gitPopup.updateHint();
    const options = [...branches, ...tracking];
    function render() {
      const q = input.value.toLowerCase().trim();
      confirm.replaceChildren();
      let local = "";
      let remote = "";
      let firstMatch = true;
      for (const [i, b] of options.entries()) {
        const label = b.ref ? b.ref.slice("refs/remotes/".length) : b.name;
        if (!label.toLowerCase().includes(q)) continue;
        const on = !b.ref && b.name === current;
        const isChosen = q ? firstMatch : on;
        firstMatch = false;
        const row =
          '<button type="button" class="row' +
          (on ? " on" : "") +
          (isChosen ? " chosen" : "") +
          '"' +
          (on ? ' aria-current="true"' : "") +
          ' title="' +
          esc(label) +
          '" data-branch="' +
          i +
          '"><span class="branchMark">' +
          (on ? ICONS.Check : "") +
          '</span><span class="ellipsis">' +
          esc(label) +
          "</span>" +
          (on ? "<small>当前</small>" : b.ref ? ICONS.ChevronRight : "") +
          "</button>";
        if (b.ref) remote += row;
        else local += row;
      }
      list.innerHTML =
        (local ? cap("本地分支") + local : "") +
        (remote ? cap("已获取的远程分支") + remote : "") +
        (!local && !remote && q ? cap("没有匹配的分支") : "") +
        (!q && !tracking.length && !branches.some((b: any) => b.name !== current)
          ? cap("没有其他可切换的分支。可在终端运行 git fetch 后再打开列表。")
          : "");
    }
    input.oninput = render;
    list.onclick = (event: MouseEvent) => {
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-branch]");
      if (!row || !valid()) return;
      const target = options[+(row.dataset.branch || 0)];
      if (!target.ref && target.name === current) return closeGitPopup(true);
      hint.textContent = blocked();
      if (hint.textContent) return;
      if (!target.ref) return checkout(target).catch(notify);
      confirm.innerHTML =
        "<p>创建本地分支 <b>" +
        esc(target.name) +
        "</b> 并跟踪 " +
        esc(target.ref.slice("refs/remotes/".length)) +
        '。</p><div class="line">' +
        fill +
        '<button type="button">取消</button><button type="button" class="primary">创建并切换</button></div>';
      const [cancel, accept] = confirm.querySelectorAll("button") as NodeListOf<HTMLButtonElement>;
      cancel.onclick = () => {
        confirm.replaceChildren();
        input.focus();
      };
      accept.onclick = () => checkout(target).catch(notify);
      accept.focus();
    };
    render();
    async function checkout(target: any) {
      if (!valid() || isSwitchingBranch() || x.gitWrite) return;
      hint.textContent = blocked();
      if (hint.textContent) return;
      setSwitchingBranch(true);
      closeGitPopup();
      ed.updateOptions({ readOnly: true });
      notify("正在切换到 " + target.name);
      try {
        const result = await api(x, "switch", r.path, {
          branch: target.name,
          remoteRef: target.ref,
          interactive: true,
        });
        if (getWorkspace() !== x || x.git !== g) return;
        const previous = x.file;
        refreshCheckoutTree(x, belongs).catch((error) => notify(error, true));
        for (const file of x.tabs.filter((f: any) => f.repo === r.path)) {
          closeTab(x.tabs.indexOf(file), true);
        }
        const unavailable: string[] = [];
        for (const file of x.tabs.filter((f: any) => !f.lazy && belongs(f.path))) {
          try {
            await openFile(file.path, { force: true });
          } catch {
            if (x.tabs.includes(file) && !file.dirty && !file.busy) {
              unavailable.push(file.path);
              closeTab(x.tabs.indexOf(file), true);
            }
          }
        }
        const active = previous?.path
          ? x.tabs.find((f: any) => f.path === previous.path)
          : previous;
        if (active && x.tabs.includes(active) && active !== x.file) showFile(active);
        getGitPanel().scan(x);
        notify(
          (result.changed ? "已切换到分支 · " : "已在分支 · ") +
            result.branch +
            (unavailable.length ? " · 已关闭无法重新读取的文件 " + unavailable.join("、") : ""),
          true,
        );
      } catch (error) {
        if (x.git === g && getWorkspace() === x) getGitPanel().scan(x);
        throw error;
      } finally {
        setSwitchingBranch(false);
        ed.updateOptions({ readOnly: !!getWorkspace()?.file?.ro });
      }
    }
  }

  return {
    getGitPopup: () => gitPopup,
    gitHunkLabel,
    setSourceGutter,
    clearSourceGutter,
    refreshSourceGutters,
    stepGitChange,
    syncSourceGutter,
    closeGitPopup,
    openGitPopup,
    openOutline,
    pickCommitFile,
    pickCommitDiffFile,
    refreshCheckoutTree,
    pickRepo,
    pickBranch,
  };
}
