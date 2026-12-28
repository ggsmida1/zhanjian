import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import { $, base, btn, cap, esc, fill, item, put } from "./dom.ts";
import { commitDiffFiles, commitSources, matchAncestor } from "./git.mjs";
import { patchTarget } from "./git-popups.ts";
import { api } from "./ipc.ts";

export function uniqueSourceLine(model: monaco.editor.ITextModel, expected: string): number {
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

export interface GitViewsDeps {
  ed: monaco.editor.IStandaloneCodeEditor;
  getDiffEd: () => monaco.editor.IStandaloneDiffEditor | null;
  getWorkspace: () => any;
  getTabSeq: () => number;
  nextTabRequest: () => number;
  getDock: () => any;
  getGitFullDiff: () => boolean;
  setGitFullDiff: (v: boolean) => void;
  langForPath: (path: string) => string;
  project: (x: any) => string;
  openGitPopup: (
    x: any,
    g: any,
    button: HTMLElement | null,
    placeholder: string,
    file?: any,
    restoreFocus?: (() => void) | null,
  ) => any;
  pickCommitFile: (f: any) => void;
  setSourceGutter: (f: any, diff: string, options?: { relaxed?: boolean } | null) => void;
  syncSourceGutter: (x: any, f: any, r?: any) => Promise<void>;
  disposeFullDiff: (f: any) => void;
  forgetFile: (f: any) => void;
  renderCrumb: (f: any) => void;
  rememberFile: () => void;
  openFile: (path: string, opts?: Record<string, any>) => Promise<any>;
  showFile: (f: any) => void;
  head: () => void;
  footer: () => void;
  notify: (e: unknown, background?: boolean) => void;
}

export function createGitViews(deps: GitViewsDeps) {
  const {
    ed,
    getDiffEd,
    getWorkspace,
    getTabSeq,
    nextTabRequest,
    getDock,
    getGitFullDiff,
    setGitFullDiff,
    langForPath,
    project,
    openGitPopup,
    pickCommitFile,
    setSourceGutter,
    syncSourceGutter,
    disposeFullDiff,
    forgetFile,
    renderCrumb,
    rememberFile,
    openFile,
    showFile,
    head,
    footer,
    notify,
  } = deps;

  async function resolveFileRepo(
    x: any,
    filePath: string,
  ): Promise<{ repoPath: string; relFile: string }> {
    const known = x.git?.repos?.length
      ? new Set<string>(x.git.repos.map((r: any) => r.path))
      : null;
    let repoPath: string | null = known ? matchAncestor(known, filePath) : null;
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

  function buildCommitDiffOpts(
    repoPath: string,
    commitId: string,
    text: string,
    preferredRelFile: string | null = null,
  ): any {
    const files = commitDiffFiles(text, repoPath);
    if (!files.length) return null;
    let index = 0;
    if (preferredRelFile) {
      const hit = files.findIndex(
        (b: any) => b.relPath === preferredRelFile || b.oldRel === preferredRelFile,
      );
      if (hit >= 0) index = hit;
    }
    const cur = files[index];
    return {
      kind: "commit",
      repo: repoPath,
      commit: commitId,
      files,
      index,
      name: cur.relPath || "",
      old: cur.oldRel || "",
      deleted: !!cur.deleted,
      path: cur.path || cur.displayPath || cur.relPath || cur.oldRel || "",
    };
  }

  function extractBlockPatch(
    model: monaco.editor.ITextModel,
    block: { hunk?: number; end?: number } | null,
  ): string {
    if (!block?.hunk) return model.getValue();
    const end = Math.min(block.end || model.getLineCount(), model.getLineCount());
    const lines: string[] = [];
    for (let i = block.hunk; i <= end; i++) lines.push(model.getLineContent(i));
    return lines.join("\n");
  }

  async function openFileCommit(
    x: any,
    repoPath: string,
    commitId: string,
    relFile: string | null = null,
  ): Promise<void> {
    const seq = nextTabRequest();
    const label =
      commitId.slice(0, 8) +
      " · " +
      (relFile ? base(relFile) : repoPath === "." ? project(x) : repoPath);
    const payload = relFile ? { commit: commitId, file: relFile } : { commit: commitId };
    const text = await api(x, "show", repoPath, payload);
    if (x !== getWorkspace() || seq !== getTabSeq()) return;
    const diffOpts = buildCommitDiffOpts(repoPath, commitId, text, relFile);
    preview(
      x,
      label,
      text,
      seq,
      x.git,
      repoPath,
      commitSources(text, repoPath),
      { commit: commitId },
      false,
      diffOpts,
    );
  }

  async function openFileHistory(x: any, f: any, button: HTMLElement | null): Promise<void> {
    if (!x || !f?.path || f.repo || f.problem || f.externalLink) return;
    const pop = openGitPopup(x, x.git, button, "筛选本文件提交历史", f);
    if (!pop) return;
    const { input, list, hint, valid } = pop;
    hint.classList.add("info");
    hint.textContent = "正在读取文件提交历史…";
    let repoPath = "";
    let relFile = "";
    let rows: string[][] = [];
    let more = false;
    let tip = "";
    let loadingMore = false;
    function render() {
      if (!valid()) return;
      const term = input.value.trim().toLowerCase();
      const visible = rows.filter((r) => !term || r.join(" ").toLowerCase().includes(term));
      list.innerHTML =
        visible
          .map((r) =>
            item(
              "fileHistoryCommit",
              r[3] || "(无提交说明)",
              r[0].slice(0, 8) + " · " + r[1] + " · " + r[2],
              "History",
              JSON.stringify([repoPath, r[0], relFile]),
            ),
          )
          .join("") +
          (more && !term
            ? btn("fileHistoryMore", loadingMore ? "正在加载…" : "加载更多历史", "ChevronDown", "row")
            : "") || cap(rows.length ? "没有匹配的提交" : "该文件尚无提交记录");
      const moreBtn = list.querySelector('[data-action="fileHistoryMore"]') as HTMLButtonElement | null;
      if (moreBtn) {
        moreBtn.disabled = loadingMore;
        moreBtn.onclick = async (e) => {
          e.stopPropagation();
          if (loadingMore || !more || !valid()) return;
          loadingMore = true;
          render();
          try {
            const next = await api<string[]>(x, "history", repoPath, {
              file: relFile,
              limit: 41,
              skip: rows.length,
              tip,
            });
            if (!valid()) return;
            more = next.length > 40;
            rows = rows.concat(
              next.slice(0, 40).map((s) => {
                const cols = s.split("\t");
                return [cols[0], cols[1], cols[2], cols.slice(3).join(" ")];
              }),
            );
            hint.classList.add("info");
            hint.textContent = relFile + " · 已加载 " + rows.length + " 条提交";
          } catch (err: any) {
            if (valid()) {
              hint.classList.remove("info");
              hint.textContent = "加载失败 · " + (err?.message || err);
            }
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
      const raw = await api<string[]>(x, "history", repoPath, { file: relFile, limit: 41 });
      if (!valid()) return;
      more = raw.length > 40;
      rows = raw.slice(0, 40).map((s) => {
        const cols = s.split("\t");
        return [cols[0], cols[1], cols[2], cols.slice(3).join(" ")];
      });
      tip = rows[0]?.[0] || "";
      hint.textContent =
        relFile +
        " · " +
        (rows.length ? "共 " + rows.length + (more ? "+" : "") + " 条提交" : "尚无提交记录");
      render();
    } catch (err: any) {
      if (valid()) {
        hint.classList.remove("info");
        hint.textContent = String(err?.message || err);
        list.innerHTML = cap("无法读取文件提交历史");
      }
    }
  }

  function clearBlameDecorations(f: any): void {
    if (f?.m && !f.m.isDisposed?.() && f.blameIds?.length) {
      f.blameIds = f.m.deltaDecorations(f.blameIds, []);
    }
  }

  function renderBlame(f: any): void {
    const bar = $("blameBar");
    if (!bar) return;
    if (!f || !f.blameOn || !f.m || f.problem || f !== getWorkspace()?.file) {
      clearBlameDecorations(f);
      bar.hidden = true;
      bar.innerHTML = "";
      return;
    }
    bar.hidden = false;
    if (f.blameLoading) {
      clearBlameDecorations(f);
      bar.innerHTML =
        ICONS.GitGraph +
        "<span>正在加载 Git Blame 归责信息…</span>" +
        fill +
        btn("closeBlame", "", "X", "", "关闭 Blame");
      return;
    }
    if (!f.blame || !f.blame.lines?.length) {
      clearBlameDecorations(f);
      bar.innerHTML =
        ICONS.GitGraph +
        "<span>当前文件暂无 Git Blame 数据</span>" +
        fill +
        btn("closeBlame", "", "X", "", "关闭 Blame");
      return;
    }
    const line = ed.getPosition()?.lineNumber || 1;
    const idx = f.blame.lines[line - 1];
    const entry = idx != null ? f.blame.commits[idx] : null;
    if (!entry) {
      clearBlameDecorations(f);
      bar.innerHTML =
        ICONS.GitGraph +
        "<span>第 " +
        line +
        " 行 · 尚未提交或超出基线范围</span>" +
        fill +
        btn("closeBlame", "", "X", "", "关闭 Blame");
      return;
    }
    const [hash, author, date, summary] = entry;
    const short = hash.slice(0, 8);
    const shortSummary = summary && summary.length > 60 ? summary.slice(0, 59) + "…" : summary;
    const inlineText =
      "   · " +
      (author || "未知作者") +
      " · " +
      (date || "") +
      (shortSummary ? " · " + shortSummary : "");
    if (f.m.isDisposed?.()) return;
    const safeLine = Math.max(1, Math.min(line, f.m.getLineCount()));
    const maxCol = f.m.getLineMaxColumn(safeLine);
    f.blameIds = f.m.deltaDecorations(f.blameIds || [], [
      {
        range: new monaco.Range(safeLine, maxCol, safeLine, maxCol),
        options: {
          showIfCollapsed: true,
          after: { content: inlineText, inlineClassName: "blameInline" },
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      },
    ]);
    bar.innerHTML =
      ICONS.GitGraph +
      btn(
        "blameCommit",
        short,
        "",
        "blameHash",
        "查看提交 " + short + " 详情",
        JSON.stringify([f.blame.repoPath, hash, f.blame.relFile]),
      ) +
      '<span class="blameAuthor ellipsis" title="' +
      esc((author || "未知作者") + (date ? " · " + date : "")) +
      '">' +
      esc((author || "未知作者") + (date ? " · " + date : "")) +
      "</span>" +
      '<span class="blameSummary ellipsis" title="' +
      esc(summary || "") +
      '">' +
      esc(summary || "(无提交说明)") +
      "</span>" +
      fill +
      (f.dirty ? '<span class="blameNote">有未保存修改</span>' : "") +
      btn("closeBlame", "", "X", "", "关闭 Blame");
  }

  async function loadFileBlame(x: any, f: any): Promise<void> {
    const seq = (f.blameSeq = (f.blameSeq || 0) + 1);
    f.blameLoading = true;
    if (x === getWorkspace() && x.file === f) {
      renderCrumb(f);
      renderBlame(f);
    }
    try {
      const { repoPath, relFile } = await resolveFileRepo(x, f.path);
      const data = await api(x, "blame", repoPath, { file: relFile });
      if (f.blameSeq !== seq || !f.blameOn) return;
      f.blame = { ...data, repoPath, relFile, hash: f.hash };
    } catch (err: any) {
      if (f.blameSeq !== seq) return;
      f.blameOn = false;
      notify(err?.message || String(err));
    } finally {
      if (f.blameSeq === seq) {
        f.blameLoading = false;
        if (x === getWorkspace() && x.file === f) {
          renderCrumb(f);
          renderBlame(f);
        }
      }
    }
  }

  async function toggleFileBlame(x: any, f: any): Promise<void> {
    if (!x || !f?.path || f.repo || f.problem || f.externalLink) return;
    if (f.blameOn) {
      f.blameSeq = (f.blameSeq || 0) + 1;
      f.blameOn = false;
      f.blameLoading = false;
      clearBlameDecorations(f);
      renderCrumb(f);
      renderBlame(f);
      if (x === getWorkspace() && x.file === f && !f.problem) ed.focus();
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

  async function gitSource(f: any, picked: any = null): Promise<void> {
    const w = getWorkspace();
    const diffEd = getDiffEd();
    const inFullDiff = !!(f.fullDiffActive && diffEd);
    const cursor = inFullDiff
      ? diffEd!.getModifiedEditor().getPosition()?.lineNumber || 1
      : ed.getPosition()!.lineNumber;
    const { files, blocks, staged } = f.source;
    let block = picked;
    if (files && !block) {
      if (inFullDiff && f.diffOpts?.kind === "commit") {
        const active = f.diffOpts.files?.[f.diffOpts.index];
        if (active?.deleted || !active?.path) {
          notify("该文件在此提交中已删除，工作区无对应源码");
          return;
        }
        block = active;
      } else {
        block = blocks.find(
          (b: any) => b.stat === cursor || (cursor >= b.start && cursor <= b.end),
        );
        if (block && !block.path) {
          notify("此项没有可跳转的文本源码");
          return;
        }
        if (!block && files.length > 1) {
          pickCommitFile(f);
          return;
        }
        block ??= files[0];
      }
    }
    const path = block?.path || f.source.path;
    const target = inFullDiff
      ? {
          line: cursor,
          expected: f.fullDiff?.modified
            ? f.fullDiff.modified.getLineContent(
                Math.min(cursor, f.fullDiff.modified.getLineCount()),
              )
            : null,
        }
      : patchTarget(f.m, cursor, block);
    const existing = w.tabs.find((tab: any) => tab.path === path);
    try {
      const opened = await openFile(path, { track: true });
      if (!opened || getWorkspace().file?.path !== path || !target) return;
    } catch (error: any) {
      if (!files) throw error;
      notify(
        "当前工作区无法打开 " +
          path +
          "，文件可能已移动或删除。\n" +
          (error?.message || error),
      );
      return;
    }
    const curW = getWorkspace();
    let { line, expected } = target;
    const model = curW.file?.m;
    if (!model) return;
    if (existing?.dirty || existing?.busy) {
      notify("已打开现有草稿，保留原光标位置");
      return;
    }
    if (!files && !staged) {
      curW.file.gutter = {
        mode: "worktree",
        repo: f.repo,
        name: f.gitMark.name,
        version: f.source.version,
      };
      setSourceGutter(curW.file, f.m.getValue());
      syncSourceGutter(curW, curW.file);
    } else if (!files && staged) {
      curW.file.gutter = {
        mode: "staged",
        repo: f.repo,
        name: f.gitMark?.name || "",
        label: "已暂存",
      };
      setSourceGutter(curW.file, f.m.getValue(), { relaxed: true });
    } else if (files && block) {
      const blockPatch = extractBlockPatch(f.m, block);
      const shortId = f.gitMark?.commit ? f.gitMark.commit.slice(0, 8) : "提交";
      curW.file.gutter = {
        mode: "commit",
        repo: f.repo,
        name: block.relPath || "",
        commit: f.gitMark?.commit || "",
        label: shortId,
      };
      setSourceGutter(curW.file, blockPatch, { relaxed: true });
    }
    if (
      expected !== null &&
      (line > model.getLineCount() || model.getLineContent(line) !== expected)
    ) {
      if (!files) {
        notify(
          staged
            ? "工作区与暂存区内容不同，已打开文件，请核对位置"
            : "源码与差异内容不同，请刷新后核对位置",
        );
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

  function stepGitDiff(step: number): void {
    const diffEd = getDiffEd();
    if (!getWorkspace()?.file?.fullDiffActive || !diffEd) return;
    diffEd.goToDiff(step < 0 ? "previous" : "next");
    diffEd.getModifiedEditor().focus();
    footer();
  }

  async function loadFullDiff(x: any, f: any, targetLine = 0): Promise<void> {
    if (!x || !f?.diffOpts) return;
    const opts = f.diffOpts;
    if (!f.fullDiff) {
      if (f.fullDiffLoading) return;
      const seq = ++f.fullDiffSeq || (f.fullDiffSeq = 1);
      f.fullDiffLoading = true;
      if (getWorkspace() === x && x.file === f) renderCrumb(f);
      try {
        const isCommit = opts.kind === "commit";
        const data = isCommit
          ? await api(x, "show", opts.repo, {
              commit: opts.commit,
              file: opts.name || undefined,
              old: opts.old || undefined,
              deleted: opts.deleted || undefined,
              full: true,
            })
          : await api(x, "diff", opts.repo, {
              stage: opts.stage,
              name: opts.name,
              old: opts.old,
              state: opts.state,
              full: true,
            });
        if (x !== getWorkspace() || !x.tabs.includes(f) || f.fullDiffSeq !== seq) return;
        const lang = langForPath(opts.path);
        const shortId = isCommit ? opts.commit.slice(0, 8) : "";
        f.fullDiff = {
          original: monaco.editor.createModel(String(data?.original ?? ""), lang),
          modified: monaco.editor.createModel(String(data?.modified ?? ""), lang),
          originalLabel:
            data?.originalLabel || (isCommit ? shortId + "^" : opts.stage ? "HEAD" : "暂存区"),
          modifiedLabel:
            data?.modifiedLabel || (isCommit ? shortId : opts.stage ? "暂存区" : "工作区"),
        };
      } finally {
        if (f.fullDiffSeq === seq) {
          f.fullDiffLoading = false;
          if (getWorkspace() === x && x.file === f && !f.fullDiff) renderCrumb(f);
        }
      }
    }
    if (f.m?.isDisposed?.()) return;
    f.fullDiffActive = true;
    const curW = getWorkspace();
    if (curW === x && curW.file === f) {
      showFile(f);
      const mod = getDiffEd()!.getModifiedEditor();
      const activeBlock = opts.kind === "commit" ? opts.files?.[opts.index] : null;
      const firstHunkLine = targetLine || patchTarget(f.m, 1, activeBlock)?.line || 1;
      const pos = f.fullDiff.modified.validatePosition({ lineNumber: firstHunkLine, column: 1 });
      mod.setPosition(pos);
      mod.revealPositionInCenter(pos);
      mod.focus();
      footer();
    }
  }

  async function switchCommitDiffFile(x: any, f: any, nextIndex: number): Promise<void> {
    const opts = f?.diffOpts;
    if (!x || !opts || opts.kind !== "commit") return;
    const entry = opts.files?.[nextIndex];
    if (!entry || nextIndex === opts.index) return;
    opts.index = nextIndex;
    opts.name = entry.relPath || "";
    opts.old = entry.oldRel || "";
    opts.deleted = !!entry.deleted;
    opts.path = entry.path || entry.displayPath || entry.relPath || entry.oldRel || "";
    disposeFullDiff(f);
    f.fullDiffView = null;
    f.fullDiffLoading = false;
    try {
      await loadFullDiff(x, f);
    } catch (err: any) {
      f.fullDiffActive = false;
      if (getWorkspace() === x && x.file === f) {
        showFile(f);
        if (entry.hunk || entry.start) {
          const pos = f.m.validatePosition({ lineNumber: entry.hunk || entry.start, column: 1 });
          ed.setPosition(pos);
          ed.revealPositionInCenter(pos);
        }
        notify("该文件无法全文对比，已切回传统差异：" + (err?.message || err));
      }
    }
  }

  async function toggleFullDiff(): Promise<void> {
    const w = getWorkspace();
    const f = w?.file;
    if (!f?.diffOpts || f.fullDiffLoading) return;
    if (f.fullDiffActive) {
      setGitFullDiff(false);
      put("gitFullDiff", false);
      f.fullDiffActive = false;
      showFile(f);
      if (f.diffOpts.kind === "commit") {
        const active = f.diffOpts.files?.[f.diffOpts.index];
        if (active && (active.hunk || active.start)) {
          const pos = f.m.validatePosition({ lineNumber: active.hunk || active.start, column: 1 });
          ed.setPosition(pos);
          ed.revealPositionInCenter(pos);
        }
      }
      ed.focus();
      return;
    }
    setGitFullDiff(true);
    put("gitFullDiff", true);
    const cursor = ed.getPosition()?.lineNumber || 1;
    let activeBlock: any = null;
    if (f.diffOpts.kind === "commit" && f.diffOpts.files?.length) {
      const idx = f.diffOpts.files.findIndex(
        (b: any) => b.stat === cursor || (cursor >= b.start && cursor <= b.end),
      );
      if (idx >= 0 && idx !== f.diffOpts.index) {
        const entry = f.diffOpts.files[idx];
        f.diffOpts.index = idx;
        f.diffOpts.name = entry.relPath || "";
        f.diffOpts.old = entry.oldRel || "";
        f.diffOpts.deleted = !!entry.deleted;
        f.diffOpts.path = entry.path || entry.displayPath || entry.relPath || entry.oldRel || "";
        disposeFullDiff(f);
        f.fullDiffView = null;
      }
      activeBlock = f.diffOpts.files[f.diffOpts.index];
    }
    const targetLine = patchTarget(f.m, cursor, activeBlock)?.line || 0;
    try {
      await loadFullDiff(w, f, targetLine);
    } catch (err: any) {
      setGitFullDiff(false);
      put("gitFullDiff", false);
      f.fullDiffActive = false;
      notify("无法打开全文对比：" + (err?.message || err));
    }
  }

  function preview(
    x: any,
    title: string,
    text: string,
    seq: number,
    g: any,
    repo: string,
    source: any = null,
    gitMark: any = null,
    unverified = false,
    diffOpts: any = null,
  ): any {
    const w = getWorkspace();
    if (x !== w || seq !== getTabSeq() || x.git !== g) return;
    if (w.file?.path) rememberFile();
    // Only the disposable read-only Git tab can share its model. setValue
    // clears its previous decorations and undo history, unlike an edit.
    const index = x.tabs.findIndex(
      (t: any) => t.preview && !t.path && t.ro && t.m?.getLanguageId() === "git-patch",
    );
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
    const dock = getDock();
    if (!dock.visible("source")) dock.show("source");
    showFile(f);
    if (model) {
      ed.setPosition({ lineNumber: 1, column: 1 });
      ed.setScrollPosition({ scrollLeft: 0, scrollTop: 0 });
    }
    if (diffOpts && getGitFullDiff() && !unverified) {
      loadFullDiff(x, f).catch((err: any) => {
        const curW = getWorkspace();
        if (curW === x && curW.file === f) {
          notify("全文对比加载失败，已保留差异片段：" + (err?.message || err));
        }
      });
    }
    return f;
  }

  return {
    resolveFileRepo,
    buildCommitDiffOpts,
    openFileCommit,
    openFileHistory,
    clearBlameDecorations,
    renderBlame,
    loadFileBlame,
    toggleFileBlame,
    gitSource,
    stepGitDiff,
    loadFullDiff,
    switchCommitDiffFile,
    toggleFullDiff,
    preview,
  };
}
