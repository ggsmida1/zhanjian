import { $, base, btn, esc, fill, item, uid } from "./dom.ts";
import { directQuery, fileQuery } from "./diagnostic.mjs";
import { fileIcon } from "./file-icons.mjs";
import { api, invoke } from "./ipc.ts";

export function matchOffsets(text: string, term: string): { left: number; right: number } | null {
  const folded = text.toLowerCase();
  const query = term.toLowerCase();
  const at = folded.indexOf(query);
  if (at < 0) return null;
  let left = at;
  let right = at + query.length;
  // Map both edges back to the original UTF-16 offsets when folding expands a letter.
  if (folded.length !== text.length) {
    let offset = 0;
    let index = 0;
    for (const c of text) {
      const next = offset + c.toLowerCase().length;
      if (offset <= at && at < next) left = index;
      index += c.length;
      if (next >= at + query.length) {
        right = index;
        break;
      }
      offset = next;
    }
  }
  return { left, right };
}

export function previewMatch(text: string, term: string): string {
  const hit = matchOffsets(text, term);
  if (!hit) return esc(text);
  const { left, right } = hit;
  const prefix = Array.from(text.slice(0, left));
  const before = prefix.length <= 24 ? prefix.join("") : "…" + prefix.slice(-12).join("");
  return esc(before) + "<mark>" + esc(text.slice(left, right)) + "</mark>" + esc(text.slice(right));
}

export interface SearchControllerDeps {
  dialog: HTMLDialogElement;
  workspaces: Map<string, any>;
  directReads: Map<string, any>;
  getWorkspace: () => any;
  getPendingRead: () => any;
  getSelectedText?: () => string;
  clearFormHandler: () => void;
  setResultToast: () => void;
  project: (x: any) => string;
  address: (x: any) => string;
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
  projects: () => any;
  openFile: (path: string, opts?: Record<string, any>) => Promise<any>;
  readChoice: (
    reads: Map<string, any>,
    x: any,
    path: string,
    current: () => boolean,
    options?: Record<string, any>,
  ) => Promise<any>;
  action: (a: string, v?: string, trigger?: any) => Promise<any>;
}

const SEARCH_WORKSPACE_LIMIT = 12;

export function createSearchController(deps: SearchControllerDeps) {
  const {
    dialog,
    workspaces,
    directReads,
    getWorkspace,
    getPendingRead,
    getSelectedText,
    clearFormHandler,
    setResultToast,
    project,
    address,
    form,
    notify,
    projects,
    openFile,
    readChoice,
    action,
  } = deps;

  // Only one host scan at a time. Re-check intent after any earlier scan finishes.
  let activeSearch: any = null;
  let searchAccess = 0;

  function cancelActiveSearch(): void {
    const job = activeSearch;
    if (!job || job.cancelled) return;
    job.cancelled = true;
    clearTimeout(job.timer);
    // The scan still owns its slot until its worker returns, even if cancellation fails.
    invoke("api", { q: { op: "cancelSearch", searchId: job.id } }).catch(() => {
      if (activeSearch === job && job.state.isConnected && dialog.open) {
        job.state.textContent = "取消请求未送达，等待上次搜索结束…";
      }
    });
  }

  dialog.addEventListener("close", () => {
    // A queued close may run after a new dialog has opened.
    if (dialog.open) return;
    cancelActiveSearch();
    const results = $("results") as any;
    if (results) {
      // Removing the input on close can move Chromium's selection away from
      // the focused editor. Release only the result data and rendered rows.
      clearFormHandler();
      results.snapshot = null;
      results.replaceChildren();
      $("queries")?.replaceChildren();
    }
  });

  async function openResult(
    snapshot: any,
    index: number,
    preview: boolean,
    notice = "",
  ): Promise<any> {
    const w = getWorkspace();
    w.searchAccess = ++searchAccess;
    const [path, line] = snapshot.response.items[index];
    const location = snapshot.location;
    const result = {
      term: snapshot.content ? snapshot.term : "",
      notice,
      location,
      position: { id: snapshot.id, index },
    };
    try {
      const opened = await openFile(path, {
        line: location?.line ?? line,
        column: location?.column,
        track: true,
        preview,
        result,
      });
      // A notice also occupies a tab. F4 must advance past it.
      if (opened !== undefined) snapshot.selected = index;
      return opened;
    } catch (error) {
      // An actual failure is skippable. Superseded reads return without opening.
      snapshot.selected = index;
      throw error;
    }
  }

  async function stepResult(delta: number): Promise<any> {
    const w = getWorkspace();
    const snapshot = w?.lastSearch;
    const items = snapshot?.response.items;
    if (!items?.length) return;
    const pending = getPendingRead()?.position;
    const index = (pending?.id === snapshot.id ? pending.index : snapshot.selected) + delta;
    if (index < 0 || index >= items.length) {
      notify(index < 0 ? "已到首个搜索结果" : "已到最后一个搜索结果");
      setResultToast();
      return;
    }
    return openResult(snapshot, index, true, "上次搜索 · " + (index + 1) + " / " + items.length);
  }

  // Navigation and open tabs may retain many workspaces. Limit cached result
  // bodies separately without holding extra references to released workspaces.
  function rememberSearch(x: any, snapshot: any): void {
    x.searchAccess = ++searchAccess;
    if (!x.lastSearch) {
      const cached = [...workspaces.values()].filter((y) => y.lastSearch);
      if (cached.length >= SEARCH_WORKSPACE_LIMIT) {
        const oldest = cached.reduce((a, b) => (a.searchAccess < b.searchAccess ? a : b));
        oldest.lastSearch = null;
        oldest.recentSearches = [];
      }
    }
    const others = (x.recentSearches || []).filter(
      (s: any) =>
        s.term !== snapshot.term || s.scope !== snapshot.scope || s.content !== snapshot.content,
    );
    x.recentSearches = [snapshot, ...others.slice(0, 3)];
    x.lastSearch = snapshot;
  }

  function search(scope = "", resume = false): any {
    const x = getWorkspace();
    if (!x) return projects();
    const previous = resume && x.lastSearch;
    if (previous) {
      x.searchAccess = ++searchAccess;
      scope = previous.scope;
    }
    let generation = 0;
    let selected = -1;
    let refreshing: any = null;
    form(
      "查找 · " + project(x),
      '<div id=searchHeader><div class=line><small class=ellipsis title="' +
        esc(address(x)) +
        '">' +
        esc(address(x)) +
        "</small>" +
        fill +
        btn("resumeSearch", "上次结果", "History", "", "恢复本工程上次搜索结果 Ctrl+Shift+F") +
        btn("recentSearches", "最近搜索", "ChevronDown", "", "查看本工程最近搜索 Alt+↓") +
        "</div>" +
        '<div id=queries role=group aria-label="本次运行中的最近搜索" hidden></div></div>' +
        (scope
          ? '<div class=line id=scope><span class=ellipsis title="' +
            esc(scope) +
            '">仅搜索　' +
            esc(scope) +
            "</span>" +
            fill +
            btn("clearScope", "整个工程", "X", "", "取消目录限制，搜索整个工程") +
            "</div>"
          : "") +
        '<div class=line><select name=type aria-label="搜索类型" style="width:162px;flex:none"><option value=name>文件名或路径</option><option value=body>内容</option></select>' +
        '<input name=term aria-label="搜索关键词" role=combobox aria-controls=results aria-expanded=false autocomplete=off spellcheck=false placeholder="输入关键词后回车" required></div>' +
        "<small>跳过 .git、.repo、out、target、node_modules、__pycache__ 和链接。内容限 4 MiB 内 UTF-8 文本。最多 200 条，扫描限时 10 秒。</small>" +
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
        const current = () =>
          token === generation && box.isConnected && dialog.open && x === getWorkspace();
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
          const job: any = {
            id,
            state,
            done: request.then(finished, finished),
            cancelled: false,
            timer: undefined,
          };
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
          const index = hit
            ? r.items.findIndex(([path, line]: [string, number]) => path === hit[0] && line === hit[1])
            : -1;
          rememberSearch(x, {
            id: Symbol(),
            term: d.term,
            content,
            scope,
            response: r,
            selected: Math.max(0, index),
            location: (query as any).line
              ? { line: (query as any).line, column: (query as any).column }
              : null,
          });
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
    const box = $("results") as any;
    const state = $("searchState")!;
    const input = dialog.querySelector<HTMLInputElement>("[name=term]")!;
    const resumeButton = dialog.querySelector<HTMLElement>("[data-action=resumeSearch]")!;
    const submit = dialog.querySelector<HTMLButtonElement>("[type=submit]")!;
    resumeButton.hidden = !x.lastSearch;
    const recents = dialog.querySelector<HTMLElement>("[data-action=recentSearches]")!;
    const queries = $("queries")!;
    recents.setAttribute("aria-controls", "queries");

    function hideQueries(): void {
      queries.hidden = true;
      queries.replaceChildren();
      recents.hidden = !(x.recentSearches?.length > 1);
      recents.setAttribute("aria-expanded", "false");
    }
    hideQueries();

    recents.onclick = () => {
      if (!queries.hidden) {
        hideQueries();
        input.focus();
        return;
      }
      // Opening history supersedes a pending scan or direct open. Preserve the
      // text and any completed results so Esc can return to the same query.
      if (submit.disabled || direct.disabled) {
        const before = refreshing;
        changed();
        if (before) render(before, true);
      }
      const entries = x.recentSearches;
      if (!entries?.length) return;
      queries.innerHTML = entries
        .map((s: any, i: number) =>
          item(
            "restoreSearch",
            s.term,
            (s.content ? "内容" : "文件名或路径") +
              " · " +
              (s.scope || "整个工程") +
              " · " +
              s.response.items.length +
              " 条" +
              (s.response.partial ? " · 未完成" : ""),
            "History",
            i,
          ),
        )
        .join("");
      for (const [i, row] of Array.from(queries.children).entries()) {
        const btnRow = row as HTMLElement;
        btnRow.title = entries[i].term + " · " + (entries[i].scope || "整个工程");
        btnRow.onclick = () => {
          if (getWorkspace() !== x || !dialog.open || !btnRow.isConnected || queries.hidden) return;
          rememberSearch(x, entries[i]);
          search("", true);
        };
      }
      queries.hidden = false;
      recents.setAttribute("aria-expanded", "true");
      (queries.firstElementChild as HTMLElement | null)?.focus();
    };

    $("searchHeader")!.onkeydown = (e: KeyboardEvent) => {
      if (queries.hidden) return;
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement;
      const i = Number(target.closest("button")?.dataset.value);
      if (
        e.key === "Escape" ||
        (e.key === "Tab" && !e.shiftKey && target === queries.lastElementChild)
      ) {
        hideQueries();
        input.focus();
      } else if (queries.contains(target) && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const rows = queries.children;
        (rows[(i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length] as HTMLElement).focus();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };

    $("searchHeader")!.addEventListener("focusout", (e: FocusEvent) => {
      const related = e.relatedTarget as Node | null;
      if (!queries.hidden && !queries.contains(related) && related !== recents) hideQueries();
    });

    const direct = document.createElement("button");
    direct.type = "button";
    direct.className = "dialogActionBtn";
    direct.dataset.action = "directFile";
    direct.textContent = "按路径打开　Alt+回车";
    direct.title = "按完整路径打开文件，无需搜索。限定目录时可输入相对该目录的路径";
    submit.parentElement!.prepend(direct);
    direct.onclick = async () => {
      if (direct.disabled || direct.hidden || getWorkspace() !== x || !dialog.open) return;
      input.focus();
      let target: any;
      try {
        target = directQuery(input.value, x.root, scope);
      } catch (error) {
        notify(error);
        return;
      }
      reset();
      submit.disabled = false;
      direct.disabled = true;
      const token = generation;
      const current = () =>
        token === generation && box.isConnected && dialog.open && x === getWorkspace();
      const { path, line, column } = target;
      state.textContent = "正在打开 · " + path;
      let loaded: any;
      try {
        // Preserve an existing draft. A new read only commits while this exact
        // dialog and query are current, even if Esc is followed by another Ctrl+P.
        if (!x.tabs.some((f: any) => f.path === path && !f.lazy)) {
          loaded = x.host
            ? await readChoice(directReads, x, path, current, { exactPath: true, scope })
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
      await openFile(path, { line, column, track: true, loaded, result: { location: !!line } }).catch(
        notify,
      );
    };

    function render(snapshot: any, restored: boolean, missing = false): void {
      refreshing = null;
      hideQueries();
      const { term, content, response: r, location } = snapshot;
      const destination = location ? " · " + location.line + ":" + location.column : "";
      resumeButton.hidden = true;
      submit.textContent = "重新搜索";
      const notes: string[] = [];
      if (r.partial) {
        if (r.reason === "timeout") notes.push("搜索超时，请缩小范围重试");
        if (r.reason === "limit") notes.push("达到结果上限");
        if (r.skipped) notes.push(r.skipped + " 个路径不可读");
        if (!notes.length) notes.push("搜索未完成");
      }
      const count = r.items.length
        ? r.items.length + " 个结果"
        : r.partial
          ? "已查范围内暂无匹配"
          : "未找到匹配项";
      if (restored) notes.unshift("上次结果 · 文件可能已变化");
      if (missing)
        notes.unshift(
          r.items.length ? "原选中项不在本次结果中，已选首项" : "原选中项不在本次结果中",
        );
      state.textContent =
        [...notes, count].join(" · ") +
        (r.items.length
          ? "　↑↓ 选择　回车打开　Ctrl+回车预览　打开后 F4 下一条，Shift+F4 上一条"
          : "");
      box.innerHTML = r.items
        .map(
          ([path, line, snippet]: [string, number, string], i: number) =>
            '<button type=button class=row role=option aria-selected=false tabindex=-1 id="hit' +
            i +
            '" data-action=result data-value="' +
            i +
            '" title="' +
            esc(path) +
            '">' +
            fileIcon(base(path)) +
            "<span class=double><strong>" +
            esc(base(path)) +
            (content ? " · " + line : destination) +
            "</strong>" +
            (content ? "<code>" + previewMatch(snippet, term) + "</code>" : "") +
            "<small>" +
            esc(path) +
            "</small></span></button>",
        )
        .join("");
      box.scrollTop = 0;
      box.snapshot = snapshot;
      if (r.items.length) select(snapshot.selected);
    }

    function reset(): void {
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
      $("message")!.textContent = "";
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }

    function select(index: number): void {
      if (!box.children.length) return;
      index = Math.max(0, Math.min(box.children.length - 1, index));
      const previous = box.children[selected];
      previous?.classList.remove("on");
      previous?.setAttribute("aria-selected", "false");
      selected = index;
      if (box.snapshot) box.snapshot.selected = index;
      const row = box.children[index];
      if (!row) return;
      row.classList.add("on");
      row.setAttribute("aria-selected", "true");
      input.setAttribute("aria-expanded", "true");
      input.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    }

    const changed = () => {
      reset();
      dialog.querySelector<HTMLButtonElement>("[type=submit]")!.disabled = false;
    };
    input.oninput = changed;
    const searchType = dialog.querySelector<HTMLSelectElement>("[name=type]")!;
    function updateHint(): void {
      direct.hidden = searchType.value !== "name";
      input.placeholder =
        searchType.value === "body"
          ? "输入关键词后回车"
          : "输入文件名或路径，如 src/main.c:42:5";
    }
    searchType.onchange = () => {
      changed();
      updateHint();
    };
    if (scope) {
      $("scope")!.querySelector<HTMLElement>("button")!.onclick = () => {
        scope = "";
        $("scope")!.remove();
        changed();
        input.focus();
      };
    }
    input.onkeydown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (
        !recents.hidden &&
        e.key === "ArrowDown" &&
        e.altKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.metaKey
      ) {
        e.preventDefault();
        if (!e.repeat) recents.click();
        return;
      }
      if (
        e.key === "Enter" &&
        e.altKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.metaKey &&
        !direct.hidden
      ) {
        e.preventDefault();
        if (!e.repeat) direct.click();
        return;
      }
      if (selected < 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        select(
          Math.max(0, Math.min(box.children.length - 1, selected + (e.key === "ArrowDown" ? 1 : -1))),
        );
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (e.ctrlKey) action("previewResult", String(selected)).catch(notify);
        else (box.children[selected] as HTMLElement).click();
      }
    };
    const pickedSelection = (getSelectedText?.() || "").trim();
    if (pickedSelection && (!previous || (resume && pickedSelection !== previous.term))) {
      input.value = pickedSelection;
      searchType.value = "body";
    } else if (previous) {
      input.value = previous.term;
      searchType.value = previous.content ? "body" : "name";
      render(previous, true);
    } else if (resume) searchType.value = "body";
    updateHint();
    input.focus();
    if (pickedSelection && input.value === pickedSelection) input.select();
  }

  return {
    cancelActiveSearch,
    openResult,
    stepResult,
    rememberSearch,
    search,
  };
}
