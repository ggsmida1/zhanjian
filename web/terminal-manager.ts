import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { $, btn, bytes, esc, fill, patchKeyedList, rowSelector, uid } from "./dom.ts";
import { Channel, invoke, io } from "./ipc.ts";

// Keep a distinguishing parent when multiple shells share a directory name.
export function shellPath(path: string, peers: string[], depth: number): string {
  const parts = path.split("/");
  while (depth < parts.length) {
    const suffix = parts.slice(-depth).join("/");
    if (!peers.some((p) => p !== path && (p === suffix || p.endsWith("/" + suffix)))) break;
    depth++;
  }
  return depth >= parts.length ? path : (depth === 1 ? "" : "…/") + parts.slice(-depth).join("/");
}

const shellPrefix = (s: any) => s.no + (s.status ? " · " + s.status : "") + " · ";
export const shellTitle = (s: any) => "终端 " + shellPrefix(s) + s.desc;

export interface TerminalManagerDeps {
  dialog: HTMLDialogElement;
  sessions: any[];
  getShell: () => any;
  setShell: (s: any) => void;
  getWorkspace: () => any;
  getDock: () => any;
  getEditorFontSize: () => number;
  monoFont: string;
  terminalFont: string;
  ioTheme: () => Record<string, string>;
  identity: (x: { host: string; root: string }) => string;
  project: (x: any) => string;
  address: (x: any) => string;
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
  projects: () => any;
  tool: (next: string) => void;
  displayTool: (focusTerminal?: boolean) => void;
  showFile: (f: any) => void;
}

export function createTerminalManager(deps: TerminalManagerDeps) {
  const {
    dialog,
    sessions,
    getShell,
    setShell,
    getWorkspace,
    getDock,
    getEditorFontSize,
    monoFont,
    terminalFont,
    ioTheme,
    identity,
    project,
    address,
    form,
    notify,
    projects,
    tool,
    displayTool,
    showFile,
  } = deps;

  let shellCount = 0;

  function shellLabel(s: any): string {
    const w = getWorkspace();
    const here = !!w && s.key === identity(w);
    const peers = sessions.filter((t) => t.key === s.key);
    const dir = s.cwd && shellPath(s.cwd, peers.map((t) => t.cwd), here ? 1 : 2);
    const root = here
      ? s.name
      : "其他工程 · " +
        s.host +
        " " +
        shellPath(
          s.root,
          sessions.filter((t) => t.host === s.host).map((t) => t.root),
          2,
        );
    return shellPrefix(s) + root + (dir ? " · " + dir : "");
  }

  function revealSession(): void {
    const barEl = $("bar");
    if (!barEl) return;
    const target = barEl.contains(barEl.ownerDocument.activeElement)
      ? (barEl.ownerDocument.activeElement as HTMLElement)
      : barEl.querySelector<HTMLElement>('[data-action="session"].on');
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function shellStatus(s: any, status: string): void {
    s.status = status;
    if (!getDock().visible("shell") || s.removed) return;
    // Keep the original button and its keyboard focus when a background session exits.
    const tab = $("bar")?.querySelector<HTMLElement>(
      '[data-action="session"][data-value="' + sessions.indexOf(s) + '"]',
    );
    if (!tab) return;
    tab.title = shellTitle(s);
    tab.setAttribute("aria-label", tab.title);
    const label = tab.querySelector("span");
    if (label) label.textContent = shellLabel(s);
    revealSession();
  }

  function makeTrailingControls(barEl: HTMLElement, shell: any): HTMLElement[] {
    const doc = barEl.ownerDocument;
    const nodes: HTMLElement[] = [];
    let newBtn = barEl.querySelector<HTMLElement>(':scope > [data-action="newShell"]');
    const wantText = shell ? "" : "新建终端";
    if (!newBtn || (newBtn.textContent || "") !== wantText) {
      const tmp = doc.createElement("div");
      tmp.innerHTML = btn("newShell", wantText, "Plus", "", "新终端");
      newBtn = tmp.firstElementChild as HTMLElement;
    }
    nodes.push(newBtn);
    if (shell) {
      let spacer = barEl.querySelector<HTMLElement>(":scope > .grow");
      if (!spacer) {
        spacer = doc.createElement("div");
        spacer.className = "grow";
      }
      let clearBtn = barEl.querySelector<HTMLElement>(':scope > [data-action="clearShell"]');
      if (!clearBtn) {
        const tmp = doc.createElement("div");
        tmp.innerHTML = btn("clearShell", "", "Eraser", "", "清空当前终端显示");
        clearBtn = tmp.firstElementChild as HTMLElement;
      }
      nodes.push(spacer, clearBtn);
    }
    return nodes;
  }

  function updateSessionTab(node: HTMLElement, s: any, i: number, currentShell: any): void {
    const openBtn = node.querySelector<HTMLButtonElement>('[data-action="session"]')!;
    openBtn.dataset.value = String(i);
    openBtn.classList.toggle("on", s === currentShell);
    if (s === currentShell) openBtn.setAttribute("aria-current", "true");
    else openBtn.removeAttribute("aria-current");
    const title = shellTitle(s);
    openBtn.title = title;
    openBtn.setAttribute("aria-label", title);
    const span = openBtn.querySelector("span");
    if (span) span.textContent = shellLabel(s);
  }

  function createSessionTab(doc: Document, s: any, i: number, currentShell: any): HTMLElement {
    const title = esc("关闭终端 " + s.no + " · " + s.desc + "（前台程序可能中断）");
    const wrap = doc.createElement("div");
    wrap.className = "sessionTab";
    wrap.innerHTML =
      btn("session", shellLabel(s), "Terminal", s === currentShell ? "on" : "", shellTitle(s), i) +
      '<button type="button" tabindex="-1" data-action="endShell" data-value="' +
      s.id +
      '" title="' +
      title +
      '" aria-label="' +
      title +
      '">' +
      ICONS.X +
      "</button>";
    if (s === currentShell) {
      wrap.querySelector<HTMLElement>('[data-action="session"]')?.setAttribute("aria-current", "true");
    }
    return wrap;
  }

  function bar(): void {
    const barEl = $("bar");
    if (!barEl) return;
    const currentShell = getShell();
    // Keyed DOM update keeps existing session tab buttons & keyboard focus intact.
    patchKeyedList(
      barEl,
      sessions,
      (s) => s.id,
      (s, i) => createSessionTab(barEl.ownerDocument, s, i, currentShell),
      (node, s, i) => updateSessionTab(node, s, i, currentShell),
      makeTrailingControls(barEl, currentShell),
    );
    revealSession();
  }

  function disposeShell(s: any): number {
    const index = sessions.indexOf(s);
    if (index < 0) return -1;
    s.removed = true;
    s.closed = true;
    clearTimeout(s.resizeTimer);
    s.resizeTimer = null;
    sessions.splice(index, 1);
    // xterm 5.5 does not register its screen DPR monitor for disposal.
    // Recheck this private compatibility hook when upgrading xterm.
    s.term._core?._coreBrowserService?._screenDprMonitor?.dispose?.();
    s.ch.onmessage = () => {};
    s.term.dispose();
    s.el.remove();
    return index;
  }

  function projectShell(): any {
    const w = getWorkspace();
    if (!w) return null;
    const key = identity(w);
    const usable = (s: any) => s.key === key && !s.closed && !s.closing;
    return sessions.find((s) => s.id === w.lastShellId && usable(s)) ?? sessions.findLast(usable);
  }

  async function endShell(s: any): Promise<void> {
    if (!s || s.removed || s.closing) return;
    // Invalidate pending input, including commands typed before registration.
    s.inputEpoch++;
    s.closing = io(s.id, "close");
    try {
      await s.closing;
    } catch (error: any) {
      notify("终端 " + s.no + " 关闭失败 · " + (error?.message || error), true);
      return;
    } finally {
      s.closing = null;
    }
    const barEl = $("bar")!;
    const tab = barEl.querySelector(rowSelector("endShell", s.id))?.closest(".sessionTab");
    const focus = barEl.ownerDocument.activeElement;
    const refocus = !dialog.open && (tab?.contains(focus) || s.el.contains(focus));
    const index = disposeShell(s);
    if (index < 0) return;
    if (getShell() !== s) {
      // Preserve the other buttons and their focus even if their indices change.
      if (getDock().visible("shell")) {
        tab?.remove();
        barEl.querySelectorAll<HTMLElement>('[data-action="session"]').forEach((button, i) => {
          button.dataset.value = String(i);
          const span = button.querySelector("span");
          if (span) span.textContent = shellLabel(sessions[i]);
        });
        revealSession();
        if (refocus) getShell()?.term.focus();
      }
      return;
    }
    tab?.remove();
    setShell(null);
    if (!getDock().visible("shell")) return;
    const w = getWorkspace();
    if (w && s.key === identity(w)) setShell(projectShell());
    if (getShell()) displayTool(refocus);
    else tool("");
  }

  async function newShell(cwd = ""): Promise<any> {
    const x = getWorkspace();
    if (!x) return projects();
    const termsEl = $("terms")!;
    const fonts = termsEl.ownerDocument.fonts;
    const termSize = Math.max(11, getEditorFontSize() - 1);
    const readyFont = fonts.check(termSize + "px " + terminalFont);
    const term = new Terminal({
      fontSize: termSize,
      fontFamily: readyFont ? terminalFont : monoFont,
      scrollback: 10000,
      minimumContrastRatio: 4.5,
      windowsPty: { backend: "conpty" },
      theme: ioTheme(),
    });
    const fit = new FitAddon();
    const el = termsEl.ownerDocument.createElement("div");
    const id = uid();
    const ch = new Channel<string>();
    const s: any = {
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
    for (const previous of sessions.filter(
      (t) => t.retryable && !t.closing && t.key === s.key && t.cwd === cwd,
    )) {
      disposeShell(previous);
    }
    sessions.push(s);
    setShell(s);
    termsEl.append(el);
    term.loadAddon(fit);
    term.open(el);
    tool("shell");
    // Updating fontFamily after decoding makes xterm measure the real cell width.
    if (!readyFont) {
      fonts
        .load(termSize + "px " + terminalFont)
        .then(() => {
          if (s.removed) return;
          term.options.fontFamily = terminalFont;
          if (getDock().visible("shell") && getShell() === s) fit.fit();
        })
        .catch(console.warn);
    }
    const live = () => !s.closed && !s.closing && !s.removed;
    const report = (e: unknown) => {
      if (live()) notify(e, true);
    };
    let ready!: () => void;
    let writes: Promise<any> = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const sendShellText = (text: string) => {
      if (!live() || !text) return;
      const epoch = s.inputEpoch;
      writes = writes
        .then(() => {
          if (live() && epoch === s.inputEpoch) return io(id, "write", { text });
        })
        .catch((e: any) => {
          // A missing prefix can change a command. Discard its queued tail, including Enter.
          if (!live() || epoch !== s.inputEpoch) return;
          s.inputEpoch++;
          notify(
            "终端 " + s.no + " 输入失败，已取消待发输入，请核对命令行。" + (e?.message || e),
            true,
          );
        });
    };
    const shellClip = () => el.ownerDocument.defaultView?.navigator.clipboard || navigator.clipboard;
    const confirmOrSendShellText = (text: string) => {
      if (!live() || !text) return;
      const lines = text
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .split("\n")
        .filter((l) => l.length > 0);
      if (lines.length > 1 && !dialog.open) {
        const preview = lines.slice(0, 4).join("\n") + (lines.length > 4 ? "\n…" : "");
        form(
          "粘贴多行文本到终端？",
          "<p>即将向终端 " +
            s.no +
            "（" +
            esc(s.host) +
            "）连续发送 " +
            lines.length +
            " 行内容：</p><pre>" +
            esc(preview) +
            "</pre>",
          "确认发送",
          () => {
            sendShellText(text);
          },
        );
        dialog.addEventListener(
          "close",
          () => {
            if (!s.removed && getShell() === s && getDock().visible("shell")) {
              queueMicrotask(() => term.focus());
            }
          },
          { once: true },
        );
        return;
      }
      sendShellText(text);
    };
    const pasteToShell = async () => {
      if (!live()) return;
      try {
        const text = await shellClip()?.readText?.();
        if (!text || !live()) return;
        confirmOrSendShellText(text);
      } catch {
        notify("无法读取剪贴板，请使用快捷键粘贴");
      }
    };
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const w = getWorkspace();
      const target = e.target as HTMLElement | null;
      if (
        e.ctrlKey &&
        !e.altKey &&
        e.key === "Tab" &&
        !dialog.open &&
        w?.tabs?.length > 1 &&
        !target?.closest("input, select, textarea:not(.inputarea):not(.xterm-helper-textarea)")
      ) {
        e.preventDefault();
        e.stopPropagation();
        const idx = w.tabs.indexOf(w.file);
        const next = (idx + (e.shiftKey ? -1 : 1) + w.tabs.length) % w.tabs.length;
        showFile(w.tabs[next]);
        return false;
      }
      const key = e.key.toLowerCase();
      if ((e.ctrlKey && e.shiftKey && key === "c") || (e.ctrlKey && e.key === "Insert")) {
        e.preventDefault();
        e.stopPropagation();
        if (term.hasSelection()) {
          shellClip()?.writeText?.(term.getSelection()).catch(() => {});
        }
        return false;
      }
      if ((e.ctrlKey && e.shiftKey && key === "v") || (e.shiftKey && e.key === "Insert")) {
        e.preventDefault();
        e.stopPropagation();
        pasteToShell();
        return false;
      }
      return true;
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (term.hasSelection()) {
        shellClip()?.writeText?.(term.getSelection()).catch(() => {});
        term.clearSelection();
        notify("已复制选中文本");
      } else {
        pasteToShell();
      }
    });
    term.onData((data) => {
      const multiline = data.length > 1 && /[\r\n]/.test(data.slice(0, -1));
      if (multiline) confirmOrSendShellText(data);
      else sendShellText(data);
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
      // Fit to the real pane dimensions before starting ConPTY / SSH so readline
      // does not begin at a mismatched 80x24 width.
      if (getDock().visible("shell") && getShell() === s) fit.fit();
      let sentCols = term.cols;
      let sentRows = term.rows;
      await invoke("connect", {
        q: { id, host: x.host, root: x.root, cwd, cols: sentCols, rows: sentRows },
        ch,
      });
      // A close sent before registration can miss the session. Wait for its
      // outcome before cleaning up a late registration or resuming a failed close.
      if (s.closing) await s.closing.catch(() => {});
      if (s.removed) return io(id, "close").catch((e) => notify(e, true));
      if (s.closed) return;
      emptyStartup = false;
      shellStatus(s, "");
      if (getDock().visible("shell") && getShell() === s) fit.fit();
      // Debounce PTY resize notifications while dragging dividers to prevent SIGWINCH storms.
      const sendResize = (cols: number, rows: number) => {
        if (!live() || (cols === sentCols && rows === sentRows)) return;
        sentCols = cols;
        sentRows = rows;
        return io(id, "resize", { cols, rows }).catch(report);
      };
      term.onResize(({ cols, rows }) => {
        clearTimeout(s.resizeTimer);
        s.resizeTimer = setTimeout(() => {
          s.resizeTimer = null;
          sendResize(cols, rows);
        }, 80);
      });
      if (sentCols !== term.cols || sentRows !== term.rows) await sendResize(term.cols, term.rows);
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

  return {
    shellLabel,
    shellStatus,
    bar,
    endShell,
    projectShell,
    disposeShell,
    newShell,
    revealSession,
  };
}
