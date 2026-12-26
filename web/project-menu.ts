import { $, base, btn, cap, esc, field, html, join, nameHint, nameKeys, rowSelector } from "./dom.ts";
import { api, invoke } from "./ipc.ts";

export function projectParentPath(path: string): string {
  // A Windows drive or UNC share is a root, not a folder under "C:" or "\\server".
  if (/^[A-Za-z]:[\\/]$/.test(path) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(path)) return path;
  const sep = path.startsWith("/") || !path.includes("\\") ? "/" : "\\";
  const dir = path.replace(sep === "/" ? /\/+$/ : /\\+$/, "");
  const at = dir.lastIndexOf(sep);
  if (at < 0) return path;
  if (at === 0 || (at === 2 && /^[A-Za-z]:/.test(dir))) return dir.slice(0, at + 1);
  return dir.slice(0, at);
}

export function projectChildPath(parent: string, name: string): string {
  const sep = parent.startsWith("/") || !parent.includes("\\") ? "/" : "\\";
  return parent + (parent.endsWith(sep) ? "" : sep) + name;
}

export interface ProjectPickerDeps {
  dialog: HTMLDialogElement;
  directoryPage: number;
  getWorkspace: () => any;
  getRecent: () => any[];
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
  enter: (target: { host: string; root: string }, stale?: () => boolean) => Promise<boolean>;
  nextTabRequest: () => number;
}

export function createProjectPicker(deps: ProjectPickerDeps) {
  const { dialog, directoryPage, getWorkspace, getRecent, form, notify, enter, nextTabRequest } =
    deps;

  let picker: any = null;
  let projectMenu: any = null;

  dialog.addEventListener("close", () => {
    if (!dialog.open) {
      picker = null;
    }
  });

  async function sshAliases(): Promise<string[]> {
    const names = await invoke<string[]>("api", { q: { op: "aliases" } });
    return [...new Set([...getRecent().map((x) => x.host).filter(Boolean), ...names])];
  }

  function openForm(remote: boolean, preset: { host?: string; root?: string } | null = null): void {
    if (!remote) {
      form(
        "打开文件夹",
        field("root", "文件夹路径", "E:\\projects", preset?.root || "") +
          '<div class="line">' +
          btn("browse", "浏览目录", "Folder", "dialogActionBtn") +
          btn("remote", "显示远程", "Server", "dialogActionBtn") +
          "</div>",
        "打开",
        (d) => enter({ host: "", root: d.root.trim() }),
      );
      return;
    }
    form(
      "打开文件夹",
      '<div id=aliases class=aliasGroup></div><div id=hostRow class=line><input id=host name=host required placeholder="SSH 别名或 user@host" aria-label="SSH 主机">' +
        btn("connectHost", "连接", "Server", "on") +
        "</div><div id=picker></div>",
      "",
      null,
    );
    $("message")!.setAttribute("role", "status");
    const state: any = (picker = { seq: 0, host: "", current: null, loading: null, positions: new Map() });
    const reset = () => {
      state.seq++;
      state.loading = null;
      state.current = null;
      state.positions.clear();
      html("picker", "");
      $("message")!.textContent = "";
    };
    const hostInput = $<HTMLInputElement>("host")!;
    hostInput.oninput = reset;
    hostInput.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        browseHost("~");
      }
    };
    if (preset?.host) {
      hostInput.value = preset.host;
      $("hostRow")!.hidden = true;
      $("aliases")!.hidden = true;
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
      .catch((e) => {
        if (state === picker && dialog.open) notify(e);
      });
  }

  // One Tab stop for the page. Browsing a row never opens the project itself.
  function folderKeys(
    list: HTMLElement,
    initial: HTMLElement | null,
    parent: string,
    moveFocus: boolean,
  ): void {
    nameKeys(list);
    const rows = list.querySelectorAll<HTMLElement>("button");
    for (const row of rows) row.tabIndex = row === initial ? 0 : -1;
    let selected = initial;
    list.addEventListener("focusin", ({ target }) => {
      const el = target as HTMLElement | null;
      if (!el || el === selected || !el.matches("button")) return;
      if (selected) selected.tabIndex = -1;
      selected = el;
      selected.tabIndex = 0;
    });
    list.onkeydown = (e) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey
      )
        return;
      const row = e.target as HTMLElement;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const nextPath = e.key === "ArrowLeft" ? parent : row.dataset.value || "";
        if (!e.repeat && nextPath) browseHost(nextPath);
        return;
      }
      const next: Record<string, Element | null | undefined> = {
        ArrowDown: row.nextElementSibling,
        ArrowUp: row.previousElementSibling,
        Home: rows[0],
        End: rows[rows.length - 1],
      };
      if (!Object.hasOwn(next, e.key)) return;
      e.preventDefault();
      (next[e.key] as HTMLElement | null | undefined)?.focus();
    };
    if (moveFocus) {
      const target = initial || $("jumpPath")!;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }
  }

  async function browseHost(path: string, mode = "browse", offset = 0): Promise<void> {
    const state = picker;
    const host = $<HTMLInputElement>("host")!.value.trim();
    if (!host) {
      notify("选择或输入一个 SSH 主机");
      return;
    }
    if (!path) {
      notify("请填写远程目录，或点击主目录");
      return;
    }
    const key = JSON.stringify([host, path, mode, offset]);
    if (state.loading === key) return;
    state.loading = key;
    const seq = ++state.seq;
    if (host !== state.host || path === "~") {
      state.current = null;
      state.positions.clear();
    }
    state.host = host;
    $("message")!.textContent = "";
    const current = state.current;
    const stale = () => state !== picker || state.seq !== seq || !dialog.open;
    const folders = $("folders");
    const scroll = folders?.scrollTop ?? 0;
    const focus = document.activeElement as HTMLElement | null;
    const canFocus = () =>
      document.activeElement === document.body ||
      (document.activeElement === focus &&
        !!focus?.matches("[data-action=alias], [data-action=connectHost], #host"));
    const previous = mode !== "browse" ? Array.from($("picker")!.childNodes) : [];
    const restore = () => {
      $("picker")!.replaceChildren(...previous);
      if (folders) folders.scrollTop = scroll;
      if (document.activeElement === document.body && focus?.isConnected) {
        focus.focus({ preventScroll: true });
      }
    };
    // Remember only the row within its parent, never the directory contents.
    const child = current && folders?.querySelector<HTMLElement>(rowSelector("browseDir", path));
    if (child && folders) {
      state.positions.delete(current.root);
      state.positions.set(current.root, {
        anchor: path.slice(path.lastIndexOf("/") + 1),
        revision: current.revision,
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
      const readPage = (options: Record<string, unknown> = {}) =>
        api(target, "ls", "", {
          limit: directoryPage,
          dirsOnly: true,
          ...options,
        });
      let data: any;
      let missing = false;
      if (position) {
        const { anchor, revision } = position;
        data = await readPage({ anchor, revision, fallback: true });
        missing = !!data.anchorMissing;
      } else {
        data = await readPage(mode === "page" ? { offset, revision: current.revision } : {});
      }
      if (stale()) return;
      state.current = data;
      const dirs = data.items.filter((x: [string, boolean]) => x[1]);
      const start = data.offset ?? 0;
      const end = start + dirs.length;
      const total = data.total ?? dirs.length;
      const count =
        total > directoryPage ? start + 1 + "–" + end + " / " + total : total + " 个子目录";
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
            .map(([n]: [string]) =>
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
          btn("local", "显示本地", "Laptop", "dialogActionBtn") +
          btn("useFolder", "确定", "Check", "primary") +
          "</div>",
      );
      const list = $("folders")!;
      const row =
        position &&
        list.querySelector<HTMLElement>(
          rowSelector("browseDir", join(data.root === "/" ? "" : data.root, position.anchor)),
        );
      if (position) state.positions.delete(path);
      if (missing) notify("原子目录已移走或更名，已返回第一页。");
      if (row) {
        list.scrollTop =
          row.getBoundingClientRect().top - list.getBoundingClientRect().top - position.y;
      }
      folderKeys(list, row || list.querySelector("button"), parent, canFocus());
      const jumpPath = $<HTMLInputElement>("jumpPath")!;
      jumpPath.onkeydown = (e) => {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          browseHost((e.target as HTMLInputElement).value.trim());
        }
      };
      jumpPath.oninput = () => {
        const changed = jumpPath.value !== data.root;
        for (const button of $("picker")!.querySelectorAll<HTMLButtonElement>(
          "[data-action=useFolder],[data-action=folderPage],[data-action=refreshFolders]",
        )) {
          button.disabled = changed;
        }
      };
    } catch (e) {
      if (stale()) return;
      if (previous.length) restore();
      else {
        html(
          "picker",
          "<div class=line>" +
            btn("browseDir", "重试", "RefreshCw", "dialogActionBtn", "重试", path) +
            (current
              ? btn("browseDir", "回到上个目录", "ArrowLeft", "dialogActionBtn", "返回", current.root)
              : "") +
            "</div>",
        );
      }
      if (!previous.length && canFocus()) $("picker")!.querySelector<HTMLElement>("button")?.focus();
      notify(
        String(e).includes("Permission denied") && !String(e).includes("Errno 13")
          ? "SSH 登录失败，请选正确的主机别名并检查免交互登录。"
          : e,
      );
    } finally {
      if (state.seq === seq) state.loading = null;
    }
  }

  function closeProjectMenu(restore = false): void {
    const state = projectMenu;
    if (!state) return;
    projectMenu = null;
    clearTimeout(state.timer);
    state.controller.abort();
    state.box.remove();
    state.button.setAttribute("aria-expanded", "false");
    if (restore && state.button.isConnected) state.button.focus({ preventScroll: true });
  }

  function positionProjectMenu(state: any): void {
    const rect = state.button.getBoundingClientRect();
    const box = state.box;
    box.style.left = Math.max(8, Math.min(rect.left, innerWidth - box.offsetWidth - 8)) + "px";
    box.style.top = rect.bottom + 5 + "px";
    box.style.maxHeight = Math.max(120, innerHeight - rect.bottom - 16) + "px";
  }

  function renderProjectMenu(state: any, data: any): void {
    const w = getWorkspace();
    const { root, items, offset = 0, total = items.length } = data;
    const parent = projectParentPath(root);
    const rows = items
      .filter(([, dir]: [string, boolean]) => dir)
      .map(([name]: [string]) => {
        const path = projectChildPath(root, name);
        const selected = state.host === w.host && path === w.root;
        return btn(
          "projectBrowse",
          name,
          selected ? "FolderOpen" : "Folder",
          "projectChoice projectMenuRow" + (selected ? " on" : ""),
          "浏览 " + path,
          path,
          "ChevronRight",
        );
      });
    const end = offset + rows.length;
    state.content.innerHTML =
      '<div class="projectMenuRows">' +
      (parent !== root ? btn("projectBrowse", "..", "ArrowLeft", "projectChoice", "上一级", parent) : "") +
      (rows.join("") || cap("没有子目录")) +
      "</div>" +
      (total > directoryPage
        ? '<div class="projectMenuFoot">' +
          (offset ? btn("projectMenuPage", "", "ArrowLeft", "", "上一页", offset - directoryPage) : "") +
          '<small class="grow">' +
          (offset + 1) +
          "–" +
          end +
          " / " +
          total +
          "</small>" +
          (end < total ? btn("projectMenuPage", "", "ArrowRight", "", "下一页", end) : "") +
          "</div>"
        : "");
    const current = state.content.querySelector(".projectChoice.on");
    current?.setAttribute("aria-current", "true");
    current?.scrollIntoView({ block: "nearest" });
  }

  async function loadProjectMenu(
    state: any,
    root: string,
    { offset = 0, open = false, anchor, typing = false }: { offset?: number; open?: boolean; anchor?: string; typing?: boolean } = {},
  ): Promise<void> {
    const w = getWorkspace();
    clearTimeout(state.timer);
    if (state.host === null) {
      if (!root) {
        state.input.focus();
        return;
      }
      return projectLocation(state, root);
    }
    if (open && state.opening === root) return;
    state.opening = open ? root : null;
    const seq = ++state.seq;
    const stale = () => projectMenu !== state || state.seq !== seq || getWorkspace() !== state.workspace;
    const { host, input, content } = state;
    if (!root) {
      content.innerHTML = cap("请输入文件夹路径");
      return;
    }
    if (open && host === w.host && root === w.root) {
      closeProjectMenu(true);
      return;
    }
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
      const readPage = (options: Record<string, unknown> = {}) =>
        api({ host, root }, "ls", "", { limit: directoryPage, dirsOnly: true, ...options });
      const data = await readPage(
        offset ? { offset, revision: state.revision } : anchor ? { anchor, fallback: true } : {},
      );
      if (stale()) return;
      state.revision = data.revision;
      state.root = data.root;
      if (!typing) {
        input.value = data.root;
        input.scrollLeft = input.scrollWidth;
      }
      renderProjectMenu(state, data);
    } catch (error: any) {
      if (stale()) return;
      content.innerHTML =
        '<div class="projectMenuError">' +
        esc(error?.message || error) +
        "</div>" +
        btn(open ? "projectDir" : "projectMenuRefresh", "重试", "RefreshCw", "dialogActionBtn", "重试", root);
    } finally {
      if (seq === state.seq) state.opening = null;
    }
  }

  // Keep the directory list, path entry and host selection under the same button.
  async function projectLocation(state: any, host: string | null): Promise<void> {
    const w = getWorkspace();
    clearTimeout(state.timer);
    const seq = ++state.seq;
    if (state.host != null && state.root) state.paths.set(state.host, state.root);
    state.host = host;
    state.root = null;
    state.opening = null;
    const choosingHost = host === null;
    const prompt = choosingHost ? "SSH 别名或 user@host" : "工程目录";
    state.box.querySelector(".projectMenuHead").innerHTML =
      (!choosingHost && host !== w.host
        ? '<small class="projectHost ellipsis">' + esc(host || "本机") + "</small>"
        : "") +
      '<input id="projectPath" aria-label="' +
      prompt +
      '" placeholder="' +
      prompt +
      '" spellcheck="false" autocomplete="off">' +
      (choosingHost ? "" : btn("projectMenuRefresh", "", "RefreshCw", "", "读取路径下的目录")) +
      btn(
        "projectDir",
        choosingHost ? "连接" : "确定",
        "",
        "primary",
        choosingHost ? "连接" : "打开当前路径",
      ) +
      btn("projectLocation", host === "" ? "显示远程" : "显示本地", "", "dialogActionBtn");
    const input = (state.input = $<HTMLInputElement>("projectPath")!);
    input.focus({ preventScroll: true });
    if (choosingHost) {
      state.content.innerHTML = "";
      try {
        const aliases = await sshAliases();
        if (projectMenu !== state || seq !== state.seq) return;
        state.content.innerHTML =
          '<div class="projectMenuRows">' +
          (aliases.length
            ? aliases
                .map((name) => btn("projectHost", name, "Server", "projectChoice", name, name))
                .join("")
            : cap("未发现 SSH 主机别名，可直接输入 user@host 后按回车连接")) +
          "</div>";
      } catch (error: any) {
        if (projectMenu === state && seq === state.seq) {
          state.content.innerHTML = cap(error?.message || error);
        }
      }
      return;
    }
    input.title = (host || "本机") + " · 输入路径后按回车浏览，点击确定打开";
    input.oninput = (event: Event) => {
      ++state.seq;
      state.opening = null;
      clearTimeout(state.timer);
      state.content.innerHTML = "";
      if (!(event as InputEvent).isComposing) {
        state.timer = setTimeout(
          () => loadProjectMenu(state, input.value.trim(), { typing: true }),
          400,
        );
      }
    };
    const root = state.paths.get(host) || "~";
    const anchor =
      host === w.host && root !== w.root && root === projectParentPath(w.root)
        ? base(w.root)
        : undefined;
    return loadProjectMenu(state, root, { anchor });
  }

  function projectMenuKeys(event: KeyboardEvent, state: any): void {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const { input, content } = state;
    const target = event.target as HTMLElement;
    const key = event.key;
    if (target === input && key === "Enter") {
      event.preventDefault();
      if (!event.repeat) loadProjectMenu(state, input.value.trim());
      return;
    }
    if (target !== input && !target.matches(".projectChoice")) return;
    const rows = [...(content.querySelectorAll(".projectChoice") as NodeListOf<HTMLElement>)];
    const index = rows.indexOf(target);
    let next: HTMLElement | undefined;
    if (key === "ArrowDown") next = rows[index + 1];
    else if (key === "ArrowUp") next = index < 0 ? rows.at(-1) : rows[index - 1] || input;
    else if (target === input) return;
    else if (key === "Home") next = rows[0];
    else if (key === "End") next = rows.at(-1);
    else if (key === "Enter" && target.matches(".projectMenuRow")) {
      if (!event.repeat) loadProjectMenu(state, target.dataset.value || "", { open: true });
    } else if (state.host !== null && (key === "ArrowLeft" || key === "ArrowRight")) {
      if (!event.repeat) {
        if (key === "ArrowLeft") {
          if (state.root) loadProjectMenu(state, projectParentPath(state.root));
        } else if (target.matches(".projectMenuRow") && target.dataset.value) {
          loadProjectMenu(state, target.dataset.value);
        }
      }
    } else return;
    event.preventDefault();
    next?.focus();
  }

  function projects(): Promise<void> | void {
    const w = getWorkspace();
    const button = $("top")!.querySelector<HTMLElement>('[data-action="projects"]');
    if (!w || !button) return openForm(false);
    if (projectMenu) return closeProjectMenu(true);
    nextTabRequest();
    const box = document.createElement("div");
    box.id = "projectMenu";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "切换工程目录");
    box.innerHTML =
      '<div class="projectMenuHead"></div><div class="projectMenuContent" aria-live="polite"></div>';
    document.body.append(box);
    const root = projectParentPath(w.root);
    const state = (projectMenu = {
      button,
      box,
      workspace: w,
      paths: new Map([[w.host, root]]),
      seq: 0,
      controller: new AbortController(),
      content: box.querySelector(".projectMenuContent"),
    });
    button.setAttribute("aria-expanded", "true");
    positionProjectMenu(state);
    const { signal } = state.controller;
    const dismiss = (event: Event) => {
      const target = event.target as Node | null;
      if (target && !box.contains(target) && !button.contains(target)) closeProjectMenu();
    };
    document.addEventListener("pointerdown", dismiss, { capture: true, signal });
    document.addEventListener("focusin", dismiss, { signal });
    window.addEventListener("resize", () => positionProjectMenu(state), { signal });
    box.onkeydown = (event) => projectMenuKeys(event, state);
    return projectLocation(state, w.host);
  }

  return {
    getPicker: () => picker,
    clearPicker: () => {
      picker = null;
    },
    getProjectMenu: () => projectMenu,
    openForm,
    sshAliases,
    browseHost,
    closeProjectMenu,
    loadProjectMenu,
    projectLocation,
    projects,
  };
}
