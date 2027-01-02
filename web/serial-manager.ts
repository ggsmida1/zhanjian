import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { $, btn, bytes, esc, field, html, put, read, uid } from "./dom.ts";
import { Channel, invoke, io } from "./ipc.ts";
import { buildMatcher, createSerialFormatter, normalizeRules } from "./serial-format.mjs";

const DEFAULT_SERIAL_COMMANDS = [
  "dmesg | grep -i camera",
  "ls /dev/video*",
  "uname -a",
  "getprop ro.product.board",
];

export interface SerialManagerDeps {
  dialog: HTMLDialogElement;
  getSerial: () => any;
  setSerial: (s: any) => void;
  getWorkspace: () => any;
  getDock: () => any;
  getSerialLog: () => any;
  getTabSeq: () => number;
  getEditorFontSize: () => number;
  monoFont: string;
  terminalFont: string;
  ioTheme: () => Record<string, string>;
  identity: (x: { host: string; root: string }) => string;
  project: (x: any) => string;
  appendLog: (t: any, text: string, flush?: boolean) => void;
  sceneBadge: (id: string, value: string | number, alert?: boolean) => void;
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
  tool: (next: string) => void;
  head: () => void;
  showFile: (f: any) => void;
}

export function createSerialManager(deps: SerialManagerDeps) {
  const {
    dialog,
    getSerial,
    setSerial,
    getWorkspace,
    getDock,
    getSerialLog,
    getTabSeq,
    getEditorFontSize,
    monoFont,
    terminalFont,
    ioTheme,
    identity,
    project,
    appendLog,
    sceneBadge,
    form,
    notify,
    tool,
    head,
    showFile,
  } = deps;

  let portRequest = 0;
  let serialPortsBusy = false;
  let serialConnecting = false;
  let serialDraft = 0;
  const serialSendHistory: string[] = [];
  let serialHistoryPos = -1;
  let serialHistoryDraft = "";
  let serialEchoOn = read<boolean>("serialEcho", false) === true;
  let serialTimestampOn = read<boolean>("serialTimestamp", false) === true;
  let serialAutoReconnectOn = read<boolean>("serialAutoReconnect", false) === true;
  let serialHighlightRules: any[] = normalizeRules(read<any[]>("serialHighlights", []));
  let serialHighlightMatcher = buildMatcher(serialHighlightRules);
  const pendingSerial = new Map<string, Promise<any>>();

  const sendBar = $("send");
  sendBar?.addEventListener("keydown", (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (e.key === "Enter" && e.repeat && target?.closest('[data-action="send"]')) {
      e.preventDefault();
      return;
    }
    if (
      target?.id === "line" &&
      !e.isComposing &&
      e.keyCode !== 229 &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      (e.key === "ArrowUp" || e.key === "ArrowDown")
    ) {
      if (!serialSendHistory.length) return;
      const inp = target as HTMLInputElement;
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (serialHistoryPos < 0) {
          serialHistoryDraft = inp.value;
          serialHistoryPos = serialSendHistory.length - 1;
        } else if (serialHistoryPos > 0) {
          serialHistoryPos--;
        }
        inp.value = serialSendHistory[serialHistoryPos];
        inp.setSelectionRange(inp.value.length, inp.value.length);
      } else if (serialHistoryPos >= 0) {
        e.preventDefault();
        if (serialHistoryPos < serialSendHistory.length - 1) {
          serialHistoryPos++;
          inp.value = serialSendHistory[serialHistoryPos];
        } else {
          serialHistoryPos = -1;
          inp.value = serialHistoryDraft;
        }
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    }
  });
  sendBar?.addEventListener("input", (event: Event) => {
    if ((event.target as HTMLElement | null)?.id === "line") {
      serialDraft++;
      serialHistoryPos = -1;
    }
  });
  sendBar?.addEventListener("change", (event: Event) => {
    const target = event.target as HTMLInputElement | null;
    if (target?.id === "serialEcho") {
      serialEchoOn = !!target.checked;
      put("serialEcho", serialEchoOn);
    }
  });

  async function refreshSerialPorts({ quiet = true } = {}): Promise<void> {
    if (serialPortsBusy || getSerial()) return;
    serialPortsBusy = true;
    try {
      const [list, labels] = await Promise.all([
        io("", "ports"),
        io("", "portLabels").catch(() => ({})),
      ]);
      if (!getSerial()) {
        getSerialLog().setPorts(
          list,
          read("serialPort", ""),
          read("serialBaud", "115200"),
          labels || {},
        );
      }
    } catch (e) {
      if (!quiet) notify(e, true);
    } finally {
      serialPortsBusy = false;
    }
  }

  function renderSerialSendBar(s: any): void {
    html(
      "send",
      "<small>" +
        esc(s.port) +
        " · " +
        esc(s.name) +
        '</small><input class=grow id=line aria-label="串口发送文本" placeholder="输入整行串口文本"><select id=eol aria-label="换行符" style="width:90px"><option>CRLF</option><option>LF</option><option>CR</option><option>无</option></select>' +
        '<label class="serialEcho" title="本地回显已发送指令（适合 U-Boot 或无远程回显的原始串口）"><input type="checkbox" id="serialEcho"' +
        (serialEchoOn ? " checked" : "") +
        ">回显</label>" +
        btn("send", "发送", "Send"),
    );
  }

  function echoSerialTx(s: any, text: string): void {
    if (!serialEchoOn || !s || !text) return;
    const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");
    if (!clean) return;
    s.term?.writeln("\r\n\x1b[36m[TX] " + clean.replace(/\n/g, "\r\n[TX] ") + "\x1b[0m");
    appendLog(s, "[TX] " + clean + "\n");
  }

  function getSerialCommands(): string[] {
    const saved = read<unknown>("serialCommands", null);
    return Array.isArray(saved)
      ? saved.filter((s: unknown): s is string => typeof s === "string" && !!s.trim())
      : DEFAULT_SERIAL_COMMANDS;
  }

  function saveSerialCommands(list: string[]): void {
    put("serialCommands", list);
    getSerialLog().renderCommands();
  }

  function focusSerialSoon(s: any): void {
    const focus = () => {
      if (
        getSerial() === s &&
        !dialog.open &&
        getDock().visible("serial") &&
        !getSerialLog().isFiltering()
      ) {
        s.term?.focus();
      }
    };
    if (dialog.open) dialog.addEventListener("close", () => queueMicrotask(focus), { once: true });
    else focus();
  }

  function disposeSerialTerm(s: any): void {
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

  function cancelSerialReconnect(s: any): void {
    if (!s) return;
    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = 0;
    }
    s.autoWaiting = false;
  }

  function scheduleSerialReconnect(s: any, delay = 1500): void {
    if (
      !s ||
      getSerial() !== s ||
      !s.closed ||
      s.closing ||
      s.closeFailed ||
      s.reconnecting ||
      !serialAutoReconnectOn
    )
      return;
    cancelSerialReconnect(s);
    s.autoWaiting = true;
    getSerialLog().status(s);
    s.reconnectTimer = setTimeout(async () => {
      s.reconnectTimer = 0;
      if (
        getSerial() !== s ||
        !s.closed ||
        s.closing ||
        s.closeFailed ||
        s.reconnecting ||
        !serialAutoReconnectOn
      ) {
        s.autoWaiting = false;
        if (getSerial() === s) getSerialLog().status(s);
        return;
      }
      try {
        const list = await io("", "ports").catch(() => []);
        if (
          getSerial() !== s ||
          !s.closed ||
          s.closing ||
          s.reconnecting ||
          !serialAutoReconnectOn
        )
          return;
        if (Array.isArray(list) && list.includes(s.port)) {
          const ok = await reconnectSerial({ silent: true });
          if (ok) return;
        }
      } catch {}
      if (
        getSerial() === s &&
        s.closed &&
        !s.closing &&
        !s.closeFailed &&
        !s.reconnecting &&
        serialAutoReconnectOn
      ) {
        scheduleSerialReconnect(s, Math.min(4000, Math.round(delay * 1.4)));
      } else {
        s.autoWaiting = false;
        if (getSerial() === s) getSerialLog().status(s);
      }
    }, delay);
  }

  async function toggleSerialRecord(): Promise<void> {
    const s = getSerial();
    if (!s || s.closing || s.closeFailed || s.pickingRecord) return;
    if (s.recordPath) {
      const prev = s.recordPath;
      s.recordPath = "";
      try {
        if (!s.closed) await io(s.id, "recordStop");
      } catch (e: any) {
        notify("停止录制失败 · " + (e?.message || e), true);
      }
      getSerialLog().status(s);
      notify("已停止录制：" + prev);
      return;
    }
    if (s.closed) {
      notify("串口已断开，重连后可开始录制", true);
      return;
    }
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
    const defaultName = "serial-" + s.port.replace(/[^\w.-]+/g, "_") + "-" + stamp + ".log";
    s.pickingRecord = true;
    let picked = "";
    try {
      picked = await invoke<string>("api", { q: { op: "pickSaveLog", name: defaultName } });
    } finally {
      s.pickingRecord = false;
    }
    if (!picked || getSerial() !== s || s.closed || s.closing) return;
    await io(s.id, "recordStart", { path: picked, append: false });
    if (getSerial() !== s || s.closed || s.closing) {
      io(s.id, "recordStop").catch(() => {});
      return;
    }
    s.recordPath = picked;
    getSerialLog().status(s);
    notify("已开始实时落盘录制：" + picked);
  }

  function setSerialHighlights(rules: any[]): void {
    serialHighlightRules = normalizeRules(rules);
    serialHighlightMatcher = buildMatcher(serialHighlightRules);
    put("serialHighlights", serialHighlightRules);
    getSerial()?.formatter?.setRules(serialHighlightRules);
    getSerialLog().redraw();
  }

  function attachSerialChannel(s: any, ch: any): void {
    s.ch = ch;
    s.dec = new TextDecoder();
    s.formatter = createSerialFormatter({
      timestamps: serialTimestampOn,
      rules: serialHighlightRules,
    } as any);
    ch.onmessage = (data: string) => {
      if (s.ch !== ch) return;
      if (!data) {
        appendLog(s, s.dec.decode(), true);
        s.closed = true;
        s.inputEpoch++;
        s.term?.writeln(
          serialAutoReconnectOn
            ? "\r\n\x1b[33m[串口已断开 · 正在等待端口恢复自动重连…]\x1b[0m"
            : "\r\n\x1b[33m[串口已断开 · 可点顶部「重连」恢复连接]\x1b[0m",
        );
        if (getSerial() === s) {
          notify(
            serialAutoReconnectOn
              ? "串口已断开，正在等待端口恢复自动重连"
              : "串口已断开，历史数据仍可导出",
            true,
          );
          getSerialLog().status(s);
          sceneBadge("serial", "!", true);
          if (serialAutoReconnectOn) scheduleSerialReconnect(s, 1200);
        }
        return;
      }
      const raw = bytes(data);
      s.rxBytes = (s.rxBytes || 0) + raw.byteLength;
      const now = Date.now();
      if (getSerial() === s && now - (s.rxStamp || 0) >= 500) {
        s.rxStamp = now;
        getSerialLog().status(s);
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
      appendLog(s, decoded);
    };
  }

  function enqueueSerial(s: any, text: string): void {
    const live = () =>
      getSerial() === s && !s.closed && !s.closing && !s.closeFailed && !s.reconnecting;
    if (!live()) return;
    const epoch = s.inputEpoch;
    s.writes = s.writes
      .then(() => {
        if (live() && epoch === s.inputEpoch) return io(s.id, "write", { text });
      })
      .catch((e: any) => {
        if (!live() || epoch !== s.inputEpoch) return;
        s.inputEpoch++;
        notify("串口发送失败，已取消待发输入。" + (e?.message || e), true);
      });
  }

  function writeSerialRaw(
    s: any,
    text: string,
    { confirmMultiline = false, onSent }: { confirmMultiline?: boolean; onSent?: () => void } = {},
  ): any {
    if (!s || !text) return;
    if (s.closeFailed) return notify("串口状态未确认，请重试断开", true);
    if (s.closed || s.closing || s.reconnecting) return notify("串口未连接", true);
    if (s.locked) return notify("串口已锁定为只读，点击顶部锁图标解锁");
    const w = getWorkspace();
    const currentKey = w ? identity(w) : "";
    const proceed = () => {
      if (getSerial() !== s || s.closed || s.closing || s.closeFailed || s.locked) return;
      const normalized = confirmMultiline
        ? text.replace(/\r\n/g, "\r").replace(/\n/g, "\r")
        : text;
      const nonEmptyLines = confirmMultiline
        ? normalized.split("\r").filter((line) => line.length > 0)
        : [];
      if (confirmMultiline && nonEmptyLines.length > 1) {
        if (dialog.open) return;
        const preview =
          nonEmptyLines.slice(0, 4).join("\n") + (nonEmptyLines.length > 4 ? "\n…" : "");
        form(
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
            onSent?.();
          },
        );
        focusSerialSoon(s);
        return;
      }
      enqueueSerial(s, normalized);
      onSent?.();
    };
    if (w && s.key !== currentKey && s.confirmedKey !== currentKey) {
      if (dialog.open) return;
      form(
        "跨工程串口输入",
        "<p>当前串口关联 " + esc(s.name + " · " + s.port) + "，确认在当前工程向该设备输入？</p>",
        "允许输入",
        () => {
          s.confirmedKey = currentKey;
          proceed();
        },
      );
      focusSerialSoon(s);
      return;
    }
    proceed();
  }

  function serialClip(s: any): Clipboard | undefined {
    return s?.el?.ownerDocument.defaultView?.navigator.clipboard || navigator.clipboard;
  }

  async function pasteSerial(s: any): Promise<void> {
    if (!s || s.closed || s.closing || s.closeFailed) return;
    if (s.locked) {
      notify("串口已锁定为只读，点击顶部锁图标解锁");
      return;
    }
    try {
      const text = await serialClip(s)?.readText?.();
      if (text) writeSerialRaw(s, text, { confirmMultiline: true });
    } catch {
      notify("无法读取剪贴板，请使用快捷键粘贴");
    }
  }

  function mountSerialTerm(s: any): void {
    const serialLog = getSerialLog();
    const host = serialLog.termHost;
    const fonts = host.ownerDocument.fonts;
    const termSize = Math.max(11, getEditorFontSize() - 1);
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
    const doc: Document = host.ownerDocument;
    const el = doc.createElement("div");
    const bottomBtn = doc.createElement("button");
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
    if (!readyFont) {
      fonts
        .load(termSize + "px " + terminalFont)
        .then(() => {
          if (getSerial() !== s || !s.term) return;
          term.options.fontFamily = terminalFont;
          getSerialLog().fit();
        })
        .catch(console.warn);
    }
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
          serialClip(s)?.writeText?.(term.getSelection()).catch(() => {});
        }
        return false;
      }
      if ((e.ctrlKey && e.shiftKey && key === "v") || (e.shiftKey && e.key === "Insert")) {
        e.preventDefault();
        e.stopPropagation();
        pasteSerial(s);
        return false;
      }
      return true;
    });
    el.addEventListener(
      "mousedown",
      (e: MouseEvent) => {
        // Allow dragging an existing selection (e.g. double-clicked word or triple-clicked line)
        // straight into the bottom-right scratchpad notepad.
        if (e.button !== 0 || e.detail !== 1 || !term.hasSelection()) return;
        const screen = el.querySelector(".xterm-screen");
        const pos = term.getSelectionPosition();
        if (!screen || !pos) return;
        const rect = screen.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const col = Math.max(
          0,
          Math.min(term.cols - 1, Math.floor(((e.clientX - rect.left) / rect.width) * term.cols)),
        );
        const row = Math.max(
          0,
          Math.min(term.rows - 1, Math.floor(((e.clientY - rect.top) / rect.height) * term.rows)),
        );
        const bufRow = term.buffer.active.viewportY + row;
        const afterStart = bufRow > pos.start.y || (bufRow === pos.start.y && col >= pos.start.x);
        const beforeEnd = bufRow < pos.end.y || (bufRow === pos.end.y && col <= pos.end.x);
        if (!afterStart || !beforeEnd) return;
        const selected = term.getSelection();
        if (!selected) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        const doc = el.ownerDocument;
        const win = doc.defaultView!;
        const startX = e.clientX;
        const startY = e.clientY;
        let dragging = false;
        let ghost: HTMLElement | null = null;
        const finish = (dropEvent: MouseEvent | null, cancelled = false) => {
          win.removeEventListener("mousemove", move, true);
          win.removeEventListener("mouseup", up, true);
          win.removeEventListener("keydown", key, true);
          win.removeEventListener("blur", cancel, true);
          ghost?.remove();
          ghost = null;
          getSerialLog().scratch?.classList.remove("dropActive");
          if (dragging && !cancelled && dropEvent) {
            const hit = doc.elementFromPoint(dropEvent.clientX, dropEvent.clientY);
            if (hit?.closest("#serialPane .serialNoteSection, #serialScratch")) {
              getSerialLog().appendScratch(selected);
            }
          } else if (!dragging && !cancelled) {
            term.clearSelection();
            term.focus();
          }
        };
        const cancel = () => finish(null, true);
        const move = (ev: MouseEvent) => {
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
          if (!ghost) return;
          ghost.style.left = Math.max(6, Math.min(ev.clientX + 12, win.innerWidth - ghost.offsetWidth - 8)) + "px";
          ghost.style.top = Math.max(6, Math.min(ev.clientY + 12, win.innerHeight - ghost.offsetHeight - 8)) + "px";
          const hit = doc.elementFromPoint(ev.clientX, ev.clientY);
          getSerialLog().scratch?.classList.toggle(
            "dropActive",
            !!hit?.closest("#serialPane .serialNoteSection, #serialScratch"),
          );
        };
        const up = (ev: MouseEvent) => finish(ev, false);
        const key = (ev: KeyboardEvent) => {
          if (ev.key === "Escape") {
            ev.preventDefault();
            finish(null, true);
          }
        };
        win.addEventListener("mousemove", move, true);
        win.addEventListener("mouseup", up, true);
        win.addEventListener("keydown", key, true);
        win.addEventListener("blur", cancel, true);
      },
      true,
    );
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (term.hasSelection()) {
        serialClip(s)?.writeText?.(term.getSelection()).catch(() => {});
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

  async function connectSerialInline(): Promise<void> {
    if (getSerial() || serialConnecting) return;
    const { port, baud } = getSerialLog().quickSelection();
    if (!port) {
      await refreshSerialPorts({ quiet: false });
      notify("未发现可用串口，请插入设备后刷新", true);
      return;
    }
    if (!Number.isFinite(baud) || baud <= 0) {
      notify("请输入有效的波特率", true);
      return;
    }
    serialConnecting = true;
    const w = getWorkspace();
    const ch = new Channel<string>();
    const id = uid();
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
    getSerialLog().setConnecting(true);
    const connecting = (async () => {
      if (previous) await previous.catch(() => {});
      if (getSerial()) return false;
      await invoke("connect", { q: { id, port: s.port, baud: s.baud }, ch });
      if (!getSerial()) return true;
      await io(id, "close").catch((e) => notify(e, true));
      return false;
    })();
    pendingSerial.set(s.port, connecting);
    try {
      if (!(await connecting)) return;
    } catch (e: any) {
      notify("串口连接失败 · " + (e?.message || e), true);
      return;
    } finally {
      if (pendingSerial.get(s.port) === connecting) pendingSerial.delete(s.port);
      serialConnecting = false;
      getSerialLog().setConnecting(false);
    }
    put("serialPort", s.port);
    put("serialBaud", String(s.baud));
    setSerial(s);
    getSerialLog().resetConnection();
    mountSerialTerm(s);
    renderSerialSendBar(s);
    tool("serial");
    head();
  }

  async function reconnectSerial({ silent = false } = {}): Promise<boolean> {
    const s = getSerial();
    if (!s || !s.closed || s.closing || s.closeFailed || s.reconnecting) return false;
    cancelSerialReconnect(s);
    const previous = pendingSerial.get(s.port);
    s.reconnecting = true;
    getSerialLog().status(s);
    const id = uid();
    const ch = new Channel<string>();
    const earlyMessages: string[] = [];
    ch.onmessage = (data) => earlyMessages.push(data);
    const task = (async () => {
      if (previous) await previous.catch(() => {});
      if (getSerial() !== s || s.closing) return false;
      await invoke("connect", { q: { id, port: s.port, baud: s.baud }, ch });
      if (getSerial() === s && !s.closing) return true;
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
      for (const msg of earlyMessages) ch.onmessage?.(msg);
      if (s.recordPath && !s.closed && !s.closing) {
        await io(s.id, "recordStart", { path: s.recordPath, append: true }).catch((e: any) => {
          s.recordPath = "";
          notify("重连后恢复录制失败 · " + (e?.message || e), true);
        });
      }
      if (!s.closed && getDock().visible("serial") && !getSerialLog().isFiltering()) {
        s.term?.focus();
      }
      return !s.closed;
    } catch (e: any) {
      if (!silent) notify("串口重连失败 · " + (e?.message || e), true);
      return false;
    } finally {
      if (pendingSerial.get(s.port) === task) pendingSerial.delete(s.port);
      s.reconnecting = false;
      if (getSerial() === s) getSerialLog().status(s);
    }
  }

  async function ports(): Promise<void> {
    const token = ++portRequest;
    const tab = getTabSeq();
    const origin = dialog.querySelector("form");
    const current = () =>
      token === portRequest &&
      tab === getTabSeq() &&
      !getSerial() &&
      !dialog.open &&
      origin === dialog.querySelector("form");
    let list: string[];
    let labels: Record<string, string> = {};
    try {
      const res = await Promise.all([
        io("", "ports"),
        io("", "portLabels").catch(() => ({})),
      ]);
      list = res[0];
      labels = res[1] && typeof res[1] === "object" ? res[1] : {};
    } catch (e) {
      if (current()) throw e;
      return;
    }
    if (!current()) return;
    const w = getWorkspace();
    const savedPort = read("serialPort", "");
    const savedBaud = read("serialBaud", "115200") || "115200";
    form(
      "连接本机串口",
      "<p>8N1 · UTF-8　手动关联 " +
        esc(w ? project(w) : "本机") +
        "</p><label>端口<select name=port required" +
        (!list.length ? " disabled" : "") +
        ">" +
        (list.length
          ? list
              .map((p) => {
                const desc = labels[p];
                const text = desc ? p + " · " + desc : p;
                return (
                  '<option value="' +
                  esc(p) +
                  '"' +
                  (p === savedPort ? " selected" : "") +
                  ">" +
                  esc(text) +
                  "</option>"
                );
              })
              .join("")
          : '<option value="">无可用端口</option>') +
        "</select></label>" +
        (!list.length ? "<small>未发现可用端口，请插入设备后重新打开。</small>" : "") +
        field("baud", "波特率", "", String(savedBaud)),
      "连接",
      async (d) => {
        const baud = Number(String(d.baud || "").trim());
        if (!d.port) throw Error("未发现可用端口");
        if (!Number.isFinite(baud) || baud <= 0) throw Error("请输入有效的波特率");
        const curW = getWorkspace();
        const ch = new Channel<string>();
        const id = uid();
        const s = {
          id,
          ch,
          lines: [],
          carry: "",
          earlyBytes: [],
          serial: true,
          port: d.port,
          baud,
          key: curW ? identity(curW) : "",
          name: curW ? project(curW) : "本机",
          inputEpoch: 0,
          writes: Promise.resolve(),
          locked: false,
          confirmedKey: "",
        };
        attachSerialChannel(s, ch);
        const formEl = dialog.querySelector("form")!;
        // A dismissed connection may still own this port. Wait only for this
        // port and skip any intervening forms that have since been dismissed.
        const isStillCurrent = () => formEl.isConnected && dialog.open && !getSerial();
        const previous = pendingSerial.get(s.port);
        const connecting = (async () => {
          if (previous) {
            notify("正在等待上一次连接释放串口…");
            await previous.catch(() => {});
            if (!isStillCurrent()) return false;
            $("message")!.textContent = "";
          }
          await invoke("connect", { q: { id, port: s.port, baud: s.baud }, ch });
          if (isStillCurrent()) return true;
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
        setSerial(s);
        getSerialLog().resetConnection();
        mountSerialTerm(s);
        // Keep the draft, selection and line ending for this connection only.
        renderSerialSendBar(s);
        tool("serial");
        head();
      },
    );
    if (!list.length) {
      const submitBtn = dialog.querySelector<HTMLButtonElement>("[type=submit]");
      if (submitBtn) submitBtn.disabled = true;
    }
  }

  async function send(): Promise<any> {
    const s = getSerial();
    if (s?.closeFailed) throw Error("串口状态未确认，请重试断开");
    if (!s || s.closed || s.closing) throw Error("串口未连接");
    if (s.locked) throw Error("串口已锁定为只读，请先解锁");
    // Do not create a second confirmation holding a copy of an in-flight draft.
    if (s.sending) throw Error("上一条仍在发送，请稍后重试");
    const input = $<HTMLInputElement>("line")!;
    const draft = serialDraft;
    const value = input.value;
    const eolVal = $<HTMLSelectElement>("eol")!.value;
    const data = value + ({ CRLF: "\r\n", LF: "\n", CR: "\r", 无: "" }[eolVal] ?? "");
    if (!data) return;
    const act = async () => {
      if (getSerial() !== s || s.closed || s.closing || s.closeFailed) throw Error("串口未连接");
      if (s.locked) throw Error("串口已锁定为只读，请先解锁");
      if (s.sending) throw Error("上一条仍在发送，请稍后重试");
      s.sending = true;
      try {
        await io(s.id, "write", { text: data });
        if (value.trim()) {
          if (serialSendHistory.at(-1) !== value) {
            serialSendHistory.push(value);
            if (serialSendHistory.length > 50) serialSendHistory.shift();
          }
          serialHistoryPos = -1;
          serialHistoryDraft = "";
        }
        echoSerialTx(s, value);
        if (getSerial() === s && draft === serialDraft && input.value === value) input.value = "";
      } finally {
        s.sending = false;
      }
    };
    const w = getWorkspace();
    if (w && s.key !== identity(w)) {
      form(
        "跨工程发送",
        "<p>发送到 " + esc(s.name + " · " + s.port) + "，确认目标设备正确？</p>",
        "确认发送",
        act,
      );
      dialog.addEventListener(
        "close",
        () => {
          if (!dialog.open && input.isConnected && getSerial() === s && getDock().visible("serial")) {
            queueMicrotask(() => input.focus());
          }
        },
        { once: true },
      );
      return;
    }
    await act().catch((e) => notify(e, true));
  }

  return {
    pendingSerial,
    bumpSerialDraft: () => {
      serialDraft++;
    },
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
    getTimestampOn: () => serialTimestampOn,
    setTimestampOn: (on: boolean) => {
      serialTimestampOn = on;
      put("serialTimestamp", serialTimestampOn);
      getSerial()?.formatter?.setTimestamps(serialTimestampOn);
    },
    getAutoReconnectOn: () => serialAutoReconnectOn,
    setAutoReconnectOn: (on: boolean) => {
      serialAutoReconnectOn = on;
      put("serialAutoReconnect", serialAutoReconnectOn);
      const s = getSerial();
      if (!serialAutoReconnectOn && s) {
        cancelSerialReconnect(s);
        getSerialLog().status(s);
      } else if (serialAutoReconnectOn && s?.closed && !s.closing && !s.closeFailed) {
        scheduleSerialReconnect(s, 300);
      }
    },
    getHighlightRules: () => serialHighlightRules,
    getHighlightMatcher: () => serialHighlightMatcher,
  };
}
