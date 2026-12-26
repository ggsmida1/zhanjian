import { $, base, btn, cap, esc, fill, html, join, put, rowSelector } from "./dom.ts";
import { fileIcon } from "./file-icons.mjs";
import { api } from "./ipc.ts";

export function validTabPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    !/[\\\0\r\n]|^[a-z]:/i.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

export interface TreePanelDeps {
  dialog: HTMLDialogElement;
  directoryPage: number;
  getWorkspace: () => any;
  getSide: () => string;
  setSide: (s: string) => void;
  getGitDock: () => string;
  getSidebarTab: () => string;
  setSidebarTab: (t: string) => void;
  getTabSeq: () => number;
  nextTabRequest: () => number;
  bumpHistorySeq: () => number;
  getHistorySeq: () => number;
  getDock: () => any;
  getTransfers: () => any;
  getEditor: () => any;
  getFileMenu: () => HTMLElement | null;
  setFileMenu: (el: HTMLElement | null) => void;
  getDisplayedPanel: () => any;
  setDisplayedPanel: (v: any) => void;
  getDisplayedGit: () => any;
  project: (x: any) => string;
  saveWorkspaceSide: () => void;
  syncShellOrder: () => void;
  renderSidebarHeader: (force?: boolean) => void;
  updateGitBadge: (x: any) => void;
  head: () => void;
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
}

export function createTreePanel(deps: TreePanelDeps) {
  const {
    dialog,
    directoryPage,
    getWorkspace,
    getSide,
    setSide,
    getGitDock,
    getSidebarTab,
    setSidebarTab,
    getTabSeq,
    nextTabRequest,
    bumpHistorySeq,
    getHistorySeq,
    getDock,
    getTransfers,
    getEditor,
    getFileMenu,
    setFileMenu,
    getDisplayedPanel,
    setDisplayedPanel,
    getDisplayedGit,
    project,
    saveWorkspaceSide,
    syncShellOrder,
    renderSidebarHeader,
    updateGitBadge,
    head,
    form,
    notify,
  } = deps;

  // The SSH worker reads one directory at a time per host. Keep waiting opens
  // here so a collapse can withdraw them before crossing IPC. Never abort a
  // running read: a quick reopen can share its promise and cache the result.
  const treeQueues = new Map<string, Set<any>>();

  function showFileMenu(e: MouseEvent, path: string | undefined): void {
    if (!path || dialog.open) return;
    e.preventDefault();
    nextTabRequest();
    const target = e.target as HTMLElement;
    const doc = target.ownerDocument;
    const win = doc.defaultView!;
    const menu = doc.createElement("div");
    setFileMenu(menu);
    menu.className = "fileMenu";
    menu.popover = "auto";
    menu.innerHTML =
      btn("copyPath", "复制文件路径", "Copy", "row", "复制文件路径", path) +
      btn("reveal", "在文件树中定位", "LocateFixed", "row", "在文件树中定位 Ctrl+Shift+E", path) +
      getTransfers().menu(path);
    menu.addEventListener("click", () => menu.hidePopover());
    menu.addEventListener("beforetoggle", (event: any) => {
      if (event.newState === "closed") {
        if (getFileMenu() === menu) setFileMenu(null);
        queueMicrotask(() => menu.remove());
      }
    });
    doc.body.append(menu);
    menu.showPopover();
    menu.style.left = Math.max(6, Math.min(e.clientX, win.innerWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top = Math.max(6, Math.min(e.clientY, win.innerHeight - menu.offsetHeight - 6)) + "px";
    (menu.firstElementChild as HTMLElement | null)?.focus({ preventScroll: true });
  }

  function folderActions(path: string, menu = false): string {
    const w = getWorkspace();
    const button = (action: string, label: string, icon: string) =>
      btn(action, menu ? label : "", icon, menu ? "row" : "findIn", label + " · " + path, path);
    const excluded = /(^|\/)(?:out|target|node_modules|__pycache__)(\/|$)/.test(
      w.host ? path : path.toLowerCase(),
    );
    return (
      (excluded ? "" : button("findIn", "在此目录搜索", "Search")) +
      button("shellIn", "在此目录新建终端", "Terminal")
    );
  }

  function folderMenu(row: HTMLElement): void {
    const path = row.dataset.value || "";
    form(
      "目录操作",
      '<div class="wrap">' +
        esc(path) +
        "</div>" +
        folderActions(path, true) +
        getTransfers().menu(path, true),
    );
    dialog.querySelector<HTMLElement>("form button")?.focus();
  }

  function treeBranch(path: string, depth: number): string {
    const w = getWorkspace();
    const loading = w.pending.has(path) && w.pages.get(path)?.loading == null;
    const warning = w.errors.has(path)
      ? btn(
          "retryDirectory",
          w.dirs.has(path) ? "读取失败，显示缓存 · 重试" : "读取失败 · 重试",
          "RefreshCw",
          "bad row",
          w.errors.get(path),
          path,
        )
      : "";
    return (
      (loading ? cap("正在读取…") : "") +
      warning +
      (w.dirs.get(path)?.length === 0 && !w.pending.has(path) ? cap("空目录") : "") +
      tree(path, depth)
    );
  }

  function tree(folder = "", depth = 0, start = 0): string {
    const w = getWorkspace();
    const entries = w.dirs.get(folder) || [];
    const page = w.pages.get(folder);
    const limit = page ? entries.length : w.visible.get(folder) || directoryPage;
    const gap = (gapStart: number, end: number, previous = false) => {
      if (gapStart >= end) return "";
      const loading = page.loading === (previous ? end - directoryPage : gapStart);
      const label =
        (loading ? "正在读取…" : previous ? "向前加载" : "继续加载") +
        " · 还有 " +
        (end - gapStart) +
        " 项";
      const middle = !previous && end < page.total;
      return btn(
        previous ? "previousFiles" : middle ? "fillGap" : "moreFiles",
        label,
        previous ? "ChevronUp" : "ChevronDown",
        "row",
        label,
        middle ? JSON.stringify([folder, gapStart]) : folder,
      );
    };
    const rows = entries
      .slice(start, limit)
      .map(([n, d]: [string, boolean], i: number) => {
        const index = start + i;
        const path = join(folder, n);
        const opened = w.expanded.has(path);
        const gRange = page?.gaps.get(index);
        return (
          (gRange ? gap(gRange[0], gRange[1], !index) : "") +
          "<div class=folderRow>" +
          '<button type=button class="row ' +
          (!d && path === w.file?.path ? "on" : "") +
          '" data-action="' +
          (d ? "dir" : "file") +
          '" data-value="' +
          esc(path) +
          '"' +
          (!d && path === w.file?.path ? ' aria-current="true"' : "") +
          ' title="' +
          esc(path) +
          '" style="padding-left:' +
          ((depth <= 6 ? depth * 14 : 84 + Math.min(depth - 6, 8) * 6) + (d ? 3 : 25)) +
          'px" ' +
          (d ? 'aria-expanded="' + opened + '" aria-busy="' + w.pending.has(path) + '"' : "") +
          ">" +
          (d ? ICONS[opened ? "ChevronDown" : "ChevronRight"] : "") +
          fileIcon(n, d, opened) +
          "<span class=ellipsis>" +
          esc(n) +
          "</span></button>" +
          (d ? folderActions(path) : btn("previewFile", "", "Eye", "findIn", "预览 · " + path, path)) +
          "</div>" +
          (d
            ? '<div class="treeChildren">' + (opened ? treeBranch(path, depth + 1) : "") + "</div>"
            : "")
        );
      })
      .join("");
    if (page) return rows + gap(page.end, page.total);
    if (entries.length <= limit) return rows;
    const label = "继续显示 · 还有 " + (entries.length - limit) + " 项";
    return rows + btn("moreFiles", label, "ChevronDown", "row", label, folder);
  }

  // Opening, previewing or switching files only changes selection. Keep the
  // mounted rows and scroll position even when the active path is collapsed.
  function syncTreeSelection(): void {
    const w = getWorkspace();
    if (getSide() !== "tree" || getDisplayedPanel() !== w.positions?.tree) return;
    const list = $("list")!;
    const path = w.file?.path;
    const current = list.querySelector<HTMLElement>(".row.on");
    if (current?.dataset.value === path) return;
    current?.classList.remove("on");
    current?.removeAttribute("aria-current");
    if (path) {
      const next = list.querySelector<HTMLElement>(rowSelector("file", path));
      next?.classList.add("on");
      next?.setAttribute("aria-current", "true");
    }
  }

  // During a page request the user can scroll or leave this tree. Save a row
  // from the last visible frame, including its offset inside the viewport.
  function pageAnchor(list: HTMLElement, position: any): { selector: string; y: number } | undefined {
    const view = list.getBoundingClientRect();
    const rows = list.querySelectorAll<HTMLElement>('[data-action="file"], [data-action="dir"]');
    let low = 0;
    let high = rows.length;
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
      return {
        selector: rowSelector(row.dataset.action || "", row.dataset.value || ""),
        y: rect.top - view.top,
      };
    }
    return undefined;
  }

  // Directory reads need not replace a sibling's rows or the panel toolbar.
  // In a contiguous append only the tail button changes, including while busy.
  function updateBranch(list: HTMLElement, { path, append }: { path: string; append?: number | null }): boolean | void {
    const w = getWorkspace();
    const button = path ? list.querySelector<HTMLElement>(rowSelector("dir", path)) : null;
    if (path && !button) return;
    const depth = path ? path.split("/").length : 0;
    if (button) {
      const expanded = w.expanded.has(path);
      button.setAttribute("aria-busy", String(w.pending.has(path)));
      if (button.getAttribute("aria-expanded") !== String(expanded)) {
        button.setAttribute("aria-expanded", String(expanded));
        const chevron = button.querySelector("svg");
        if (chevron) chevron.outerHTML = ICONS[expanded ? "ChevronDown" : "ChevronRight"];
        const iconEl = button.querySelector(".fileIcon");
        if (iconEl) iconEl.outerHTML = fileIcon(base(path), true, expanded);
      }
    }
    const children = button ? (button.parentElement!.nextElementSibling as HTMLElement) : list;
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

  function savePanelScroll(): void {
    const list = $("list");
    const previous = getDisplayedPanel();
    if (!previous || !list || !list.clientHeight) return;
    previous.top = list.scrollTop;
    if (previous.paging) previous.anchor = pageAnchor(list, previous);
  }

  function saveGitScroll(): void {
    const list = $("gitList");
    const previous = getDisplayedGit();
    if (!previous || !list || !list.clientHeight) return;
    previous.top = list.scrollTop;
    const logRows = $("gitLogRows");
    if (previous.gitRepo && logRows) {
      previous.gitRepo.logTop = logRows.scrollTop;
      const upper = list.querySelector(".gitUpper");
      if (upper) previous.gitRepo.upperTop = upper.scrollTop;
    }
  }

  function panel(pageFocus: { button: string; target: string } | null = null, change: any = null): void {
    savePanelScroll();
    const w = getWorkspace();
    const list = $("list")!;
    const previous = getDisplayedPanel();
    let focused: string | undefined;
    if (previous && list.clientHeight) {
      const activeEl = list.ownerDocument.activeElement as HTMLElement | null;
      if (getSide() === "tree" && activeEl && list.contains(activeEl)) {
        const { action, value } = activeEl.dataset;
        if (action && value !== undefined) focused = rowSelector(action, value);
        if (focused && pageFocus?.button === focused) focused = pageFocus.target;
      }
    }
    setDisplayedPanel(null);
    saveWorkspaceSide();
    syncShellOrder();
    const sidebarEl = $("sidebar")!;
    const dock = getDock();
    const showSidebar = !!w && getSide() === "tree" && (dock.visible("git") || dock.visible("source"));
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
    const currentPanel = (w.positions.tree ??= { top: 0 });
    setDisplayedPanel(currentPanel);
    renderSidebarHeader();
    const showTreeList = getGitDock() !== "in-files" || getSidebarTab() === "tree";
    list.hidden = !showTreeList;
    if (getGitDock() === "in-files") {
      const gitSidebar = $("gitSidebar");
      if (gitSidebar) gitSidebar.hidden = showTreeList;
    }
    updateGitBadge(w);
    if (!showTreeList) return;
    const top = currentPanel.top;
    const warning =
      w.pending.has("") && w.pages.get("")?.loading == null
        ? cap("正在读取…")
        : w.errors.has("")
          ? btn(
              "retryDirectory",
              w.dirs.has("") ? "根目录刷新失败，显示缓存 · 重试" : "根目录读取失败 · 重试",
              "RefreshCw",
              "bad row",
              w.errors.get(""),
              "",
            )
          : "";
    if (!change || previous !== currentPanel || updateBranch(list, change) === false) {
      html(
        "list",
        '<div class="line treeHeading">' +
          cap(project(w)) +
          fill +
          (w.host ? btn("transferPick", "", "Upload", "", "上传到工程根目录") : "") +
          "</div>" +
          warning +
          tree(),
      );
    }
    list.scrollTop = top;
    const anchor = currentPanel.anchor;
    if (anchor && list.clientHeight) {
      const row = list.querySelector(anchor.selector);
      if (row) {
        list.scrollTop +=
          row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.y;
      }
      currentPanel.anchor = null;
    }
    if (previous === currentPanel && focused) {
      list.querySelector<HTMLElement>(focused)?.focus({ preventScroll: true });
    }
  }

  function cacheDirectory(x: any, path: string, data: any): void {
    let items = data.items;
    const { revision, offset, total } = data;
    if (revision && total > items.length) {
      const old = x.pages.get(path);
      const chunks = old?.revision === revision ? old.chunks : new Map();
      chunks.set(offset, items);
      const gaps = new Map();
      let end = 0;
      items = [];
      for (const start of [...chunks.keys()].sort((a: number, b: number) => a - b)) {
        if (start > end) gaps.set(items.length, [end, start]);
        const rows = chunks.get(start);
        items.push(...rows);
        end = start + rows.length;
      }
      x.pages.set(path, { revision, total, chunks, gaps, end });
    } else x.pages.delete(path);
    const prefix = path ? path + "/" : "";
    const children = new Set(
      items.filter(([, dir]: [string, boolean]) => dir).map(([name]: [string]) => name),
    );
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

  function queueExpansion(x: any, path: string, readFn: (queueWaitMs: number) => Promise<any>): Promise<any> {
    const host = x.host;
    const queuedAt = performance.now();
    let queue = treeQueues.get(host);
    if (!queue) treeQueues.set(host, (queue = new Set()));
    // Same limit as the worker: one active and 32 waiting.
    if (queue.size >= 33) return Promise.reject("目录请求过多，请稍后重试");
    return new Promise((resolve, reject) => {
      const job: any = {
        x,
        path,
        waiting: true,
        async start() {
          job.waiting = false;
          clearTimeout(timer);
          try {
            const queueWaitMs = Math.floor(performance.now() - queuedAt);
            if (queueWaitMs >= 25000) throw new Error("目录查询超时，请重试");
            resolve(await readFn(queueWaitMs));
          } catch (e) {
            reject(e);
          } finally {
            queue!.delete(job);
            if (queue!.size) queue!.values().next().value.start();
            else treeQueues.delete(host);
          }
        },
        cancel(error: unknown = null) {
          clearTimeout(timer);
          queue!.delete(job);
          if (error) reject(error);
          else resolve(null);
        },
      };
      const timer = setTimeout(() => job.cancel("目录查询超时，请重试"), 25000);
      queue!.add(job);
      if (queue!.size === 1) job.start();
    });
  }

  function cancelExpansions(x: any, path?: string): void {
    for (const job of treeQueues.get(x.host) || []) {
      if (
        job.waiting &&
        job.x === x &&
        (!path || job.path === path || job.path.startsWith(path + "/"))
      ) {
        x.expanded.delete(job.path);
        x.pending.delete(job.path);
        job.cancel();
      }
    }
  }

  async function directory(
    path: string,
    force = false,
    x: any = getWorkspace(),
    options: Record<string, any> = {},
    pager: { action: string; value: string } | null = null,
  ): Promise<any> {
    if (!force && x.expanded.has(path)) {
      x.expanded.delete(path);
      cancelExpansions(x, path);
      panel(null, { path });
      return;
    }
    if (!force) x.expanded.add(path);
    let pageFocus: { button: string; target: string } | null = null;
    let append: number | null =
      pager?.action === "moreFiles" && !x.errors.has(path) ? x.dirs.get(path).length : null;
    const redraw = () => {
      if (getWorkspace() === x && getSide() === "tree") panel(pageFocus, { path, append });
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
    const readDir = (queueWaitMs = 0) =>
      api(x, "ls", path, x.host ? { limit: directoryPage, ...options, queueWaitMs } : {});
    const pending = (
      x.host && !force && !options.anchor ? queueExpansion(x, path, readDir) : readDir()
    )
      .then((data) => {
        if (x.pending.get(path) !== pending) return;
        if (append != null && (data.offset !== options.offset || data.revision !== options.revision)) {
          append = null;
        }
        cacheDirectory(x, path, data);
        if (pager && data.items.length) {
          const [name, dir] = data.items.at(pager.action === "previousFiles" ? -1 : 0);
          pageFocus = {
            button: rowSelector(pager.action, pager.value),
            target: rowSelector(dir ? "dir" : "file", join(path, name)),
          };
        }
        x.ages.set(path, Date.now());
      })
      .catch((e) => {
        if (x.pending.get(path) !== pending) return;
        append = null;
        x.errors.set(path, String(e));
        if (getWorkspace() === x) notify(e);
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

  function copyPath({ host, root }: { host: string; root: string }, relative: string): void {
    const absolute =
      !host && /^(?:[a-z]:|[\\/]{2})/i.test(root)
        ? join(root.replace(/[\\/]+$/, ""), relative).replaceAll("/", "\\")
        : root.replace(/\/+$/, "") + "/" + relative;
    const paths: Array<[string, string]> = [
      ["工程相对路径", relative],
      ["绝对路径", absolute],
    ];
    form(
      "复制文件路径",
      '<div class="line">' +
        (host ? ICONS.Server : ICONS.Laptop) +
        '<span class="wrap">' +
        esc(host || "本机") +
        "</span></div>" +
        paths
          .map(
            ([label], i) =>
              '<div class="copyChoice"><div class=line><label for="copyValue' +
              i +
              '">' +
              label +
              "</label>" +
              fill +
              '<button type="button" class="dialogActionBtn" aria-label="复制' +
              label +
              '">' +
              ICONS.Copy +
              '复制</button></div><textarea readonly rows="2" id="copyValue' +
              i +
              '"></textarea></div>',
          )
          .join(""),
    );
    const buttons = dialog.querySelectorAll<HTMLButtonElement>(".copyChoice button");
    buttons.forEach((button, i) => {
      const [label, value] = paths[i];
      const fieldEl = $<HTMLTextAreaElement>("copyValue" + i)!;
      fieldEl.value = value;
      button.onclick = async () => {
        buttons.forEach((b) => (b.disabled = true));
        try {
          await navigator.clipboard.writeText(value);
          if (!dialog.open || !fieldEl.isConnected) return;
          dialog.close();
          notify("已复制" + label);
        } catch {
          if (!dialog.open || !fieldEl.isConnected) return;
          fieldEl.focus();
          fieldEl.select();
          notify("无法写入剪贴板，已选中" + label + "，请按 Ctrl+C 复制");
        } finally {
          buttons.forEach((b) => (b.disabled = false));
        }
      };
    });
    buttons[0]?.focus();
  }

  async function revealPath(path: string, folder = false): Promise<void> {
    const dock = getDock();
    if (!dock.visible("source")) dock.show("source");
    if (getGitDock() === "in-files") {
      setSidebarTab("tree");
      put("sidebarTab", "tree");
      dock.draw();
    }
    if (dock.visible("git") && !dock.floating("git")) dock.hide("git", true);
    const x = getWorkspace();
    const request = nextTabRequest();
    const token = bumpHistorySeq();
    const stale = () =>
      request !== getTabSeq() ||
      token !== getHistorySeq() ||
      getWorkspace() !== x ||
      getSide() !== "tree";
    setSide("tree");
    panel();
    head();
    if (!folder) getEditor().focus();
    let prefix = "";
    const parts = path.split("/");
    for (const [i, part] of parts.entries()) {
      const dir = folder || i < parts.length - 1;
      const index = () =>
        (x.dirs.get(prefix) || []).findIndex(([name, d]: [string, boolean]) => !!d === dir && name === part);
      if (x.pending.has(prefix)) await x.pending.get(prefix);
      if (stale() || !x.expanded.has(prefix)) return;
      if (index() < 0 || x.errors.has(prefix)) await directory(prefix, true, x, { anchor: part });
      if (stale() || x.errors.has(prefix) || !x.expanded.has(prefix)) return;
      const pos = index();
      if (pos < 0) {
        notify(folder ? "目录已变化，请刷新 Git 面板" : "文件路径已变化，无法定位 · " + path);
        return;
      }
      if (pos >= (x.visible.get(prefix) || directoryPage)) {
        x.visible.set(prefix, directoryPage * Math.ceil((pos + 1) / directoryPage));
      }
      prefix = join(prefix, part);
      if (dir) {
        if (!x.expanded.has(prefix)) {
          await directory(prefix, false, x, parts[i + 1] ? { anchor: parts[i + 1] } : {});
        } else if (x.pending.has(prefix)) {
          await x.pending.get(prefix);
        }
        if (stale() || !x.expanded.has(prefix) || x.errors.has(prefix)) return;
      }
    }
    panel();
    const kind = folder ? "dir" : "file";
    const target = $("list")!.querySelector(rowSelector(kind, path));
    target?.scrollIntoView({ block: "center", inline: "nearest" });
  }

  return {
    showFileMenu,
    folderActions,
    folderMenu,
    treeBranch,
    tree,
    syncTreeSelection,
    pageAnchor,
    updateBranch,
    savePanelScroll,
    saveGitScroll,
    panel,
    cacheDirectory,
    queueExpansion,
    cancelExpansions,
    directory,
    copyPath,
    revealPath,
  };
}
