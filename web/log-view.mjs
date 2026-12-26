import { diagnostic } from "./diagnostic.mjs";
import { exportLog } from "./log.mjs";
import { highlightHtml } from "./serial-format.mjs";

// One controller per output pane. Event handlers close over the actual view,
// never over a global "current" panel that another click could change.
export function createLogView(
  kind,
  { root, btn, esc, icons, project, address, jump, notify, invalidate, commands, highlights, timestamps, autoReconnect, formatBytes, asideDefault = true },
) {
  const serial = kind === "serial";
  const content = document.createElement("div");
  content.className = "logContent";
  root.prepend(content);
  const cmd = (action, label, icon, title = label) => btn(action, label, icon, "", title, kind);
  content.innerHTML =
    '<div class="logMain"><div class="logBar line">' +
    (serial
      ? '<div class="serialQuick line">' +
        '<select id="serialPort" aria-label="串口端口"></select>' +
        btn("serialRefreshPorts", "", "RefreshCw", "", "刷新串口列表") +
        '<input id="serialBaud" list="serialBauds" aria-label="波特率" placeholder="115200" spellcheck="false">' +
        '<datalist id="serialBauds">' +
        ["115200", "921600", "1500000", "460800", "230400", "57600", "38400", "9600"]
          .map((b) => '<option value="' + b + '"></option>')
          .join("") +
        "</datalist>" +
        btn("serialQuickConnect", "连接", "Plug", "primary", "直接连接所选串口") +
        "</div>"
      : "") +
    '<span class="logState ellipsis"></span>' +
    (serial
      ? btn("serialReconnect", "重连", "Plug", "primary", "重新连接当前串口") +
        cmd("unplug", "断开", "Unplug")
      : cmd("poll", "重连", "RefreshCw") +
        btn("stopBuild", "停止", "Square", "bad", "停止当前编译任务", kind) +
        cmd("build", "", "Plus", "自定义命令") +
        cmd("bspRepeat", "再次运行", "RotateCcw")) +
    '<small class="bad logTrim" role="status">日志已截断</small><span class="grow"></span>' +
    (serial
      ? '<div class="serialFilterWrap">' +
        '<input class="logFilter" id="serialFilter" aria-label="过滤日志" placeholder="筛选日志" spellcheck="false">' +
        btn("clearSerialFilter", "", "X", "serialFilterClear", "清除筛选，返回终端") +
        "</div>"
      : '<div class="serialFilterWrap">' +
        '<input class="logFilter" id="' +
        kind +
        'Filter" aria-label="过滤日志" placeholder="筛选日志" spellcheck="false">' +
        btn("clearBuildFilter", "", "X", "serialFilterClear", "清除筛选") +
        "</div>") +
    cmd("pause", "", "Pause", "暂停跟随") +
    (serial
      ? btn("serialAutoReconnect", "", "RotateCcw", "", "掉线自动重连") +
        btn("serialRecord", "", "Save", "", "实时录制原始串口日志到本地文件") +
        btn("serialTimestamp", "", "Clock", "", "为新接收的串口行添加主机时间戳") +
        btn("serialHighlights", "", "Palette", "", "配置串口关键词高亮规则") +
        btn("serialLock", "", "Unlock", "", "锁定为只读，防止误输入") +
        btn("serialClear", "", "Eraser", "", "清空终端显示（保留导出缓冲）") +
        btn("serialBar", "", "Send", "", "展开底部命令栏")
      : "") +
    cmd("export", "", "Download", "导出日志") +
    (serial ? btn("serialAside", "", "PanelRight", "", "展开/收起右侧面板") : "") +
    "</div>" +
    (serial ? '<div class="serialTerm" hidden></div>' : "") +
    '<div class="logOutput" tabindex="0"></div><div class="logEmpty"></div>' +
    (serial ? "" : '<div class="issueList" hidden></div><div class="firstIssue"></div>') +
    "</div>" +
    (serial
      ? '<div class="logAside serialAside">' +
        '<div class="serialCmdSection">' +
        '<div class="line logTitle">' +
        icons.Terminal +
        '快捷指令<span class="grow"></span>' +
        btn("addSerialCmd", "", "Plus", "", "添加快捷指令") +
        "</div>" +
        '<div class="serialCmdList"></div>' +
        "</div>" +
        '<div class="serialNoteSection">' +
        '<div class="line logTitle">' +
        icons.ScrollText +
        '临时记事<span class="grow"></span>' +
        btn("copySerialScratch", "", "Copy", "", "复制全部内容") +
        btn("clearSerialScratch", "", "Trash2", "", "清空记事") +
        "</div>" +
        '<textarea id="serialScratch" class="serialScratch" spellcheck="false" aria-label="临时日志记事本" placeholder="在左侧划选文字或三击选中整行，直接拖到这里暂存；也可直接编辑备注"></textarea>' +
        "</div>" +
        "</div>"
      : '<div class="logAside"><div class="line logTitle">' +
        icons.History +
        '任务记录<span class="grow"></span>' +
        btn("cleanBuilds", "", "Trash2", "", "清理当前工程已结束的旧构建日志") +
        '</div><div class="logItems"></div></div>');
  const find = (selector) => content.querySelector(selector);
  const button = (name) => find('[data-action="' + name + '"]');
  const output = find(".logOutput"),
    termHost = find(".serialTerm"),
    aside = find(".logAside"),
    bar = find(".logBar"),
    input = find(".logFilter"),
    filterWrap = find(".serialFilterWrap"),
    state = find(".logState"),
    quickBox = find(".serialQuick"),
    portSelect = find("#serialPort"),
    baudInput = find("#serialBaud"),
    noteSection = find(".serialNoteSection"),
    scratch = find("#serialScratch");
  const empty = find(".logEmpty"),
    items = find(".logItems"),
    issueList = find(".issueList"),
    issue = find(".firstIssue");
  let showBar = false,
    issuesOpen = false,
    issuesErrorsOnly = false,
    asideOpen = serial ? !!asideDefault : true,
    connectingQuick = false;
  if (serial) {
    find(".logMain").append(root.querySelector("#send"));
    aside.hidden = !asideOpen;
  }
  let target = null,
    entries = [],
    carryLine = "",
    entriesVersion = 0,
    lastDrawKey = "",
    filterTarget = null,
    filterTerm = "",
    filterCursor = 0,
    filterTrimSeq = -1,
    follow = true,
    frame = null,
    elapsedTimer = 0,
    tasks = [],
    shown = false;
  function formatDuration(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    if (sec < 60) return sec + "s";
    const m = Math.floor(sec / 60),
      s = sec % 60;
    const p2 = (v) => (v < 10 ? "0" + v : String(v));
    if (m < 60) return p2(m) + ":" + p2(s);
    return Math.floor(m / 60) + "h " + p2(m % 60) + "m " + p2(s) + "s";
  }
  function syncElapsedTimer() {
    if (serial) return;
    const need = shown && tasks.some((t) => !t.stored && !t.finished && !t.error && t.started);
    if (need && !elapsedTimer) {
      elapsedTimer = setInterval(() => {
        if (!shown) return syncElapsedTimer();
        update();
      }, 1000);
    } else if (!need && elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = 0;
    }
  }
  const remembered = new WeakMap();
  const filtering = () => !!(serial && input.value);
  function label(el, title) {
    el.title = title;
    el.setAttribute("aria-label", title);
  }
  function fitTerm() {
    if (!serial || !target?.fit || !shown || filtering()) return;
    if (termHost.clientWidth > 0 && termHost.clientHeight > 0) target.fit.fit();
  }
  function setPorts(portList, preferredPort = "", preferredBaud = "", labels = {}) {
    if (!serial || !portSelect) return;
    const prev = portSelect.value;
    const ports = Array.isArray(portList) ? portList : [];
    const map = labels && typeof labels === "object" ? labels : {};
    portSelect.innerHTML = ports.length
      ? ports
          .map((p) => {
            const desc = map[p];
            const text = desc ? p + " · " + desc : p;
            return '<option value="' + esc(p) + '">' + esc(text) + "</option>";
          })
          .join("")
      : '<option value="">无可用端口</option>';
    portSelect.disabled = !ports.length;
    if (ports.includes(prev)) portSelect.value = prev;
    else if (preferredPort && ports.includes(preferredPort)) portSelect.value = preferredPort;
    else if (ports.length) portSelect.value = ports[0];
    if (baudInput && !baudInput.value && preferredBaud) baudInput.value = String(preferredBaud);
    const connectBtn = button("serialQuickConnect");
    if (connectBtn) connectBtn.disabled = connectingQuick || !ports.length;
  }
  function setConnecting(busy) {
    if (!serial) return;
    connectingQuick = !!busy;
    const connectBtn = button("serialQuickConnect");
    if (connectBtn) {
      connectBtn.disabled = connectingQuick || !portSelect?.value;
      const span = connectBtn.querySelector("span");
      if (span) span.textContent = connectingQuick ? "连接中…" : "连接";
    }
  }
  function quickSelection() {
    return {
      port: portSelect?.value || "",
      baud: Number((baudInput?.value || "115200").trim()),
    };
  }
  function appendScratch(text) {
    if (!scratch) return false;
    const clean = String(text ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n+$/, "");
    if (!clean) return false;
    if (!asideOpen) toggleAside(true);
    const cur = scratch.value;
    scratch.value = cur ? (cur.endsWith("\n") ? cur : cur + "\n") + clean : clean;
    scratch.scrollTop = scratch.scrollHeight;
    scratch.classList.remove("dropFlash");
    void scratch.offsetWidth;
    scratch.classList.add("dropFlash");
    return true;
  }
  function clearFilter(focusTerminal = true) {
    input.value = "";
    if (!serial) {
      output.scrollTop = 0;
      update();
      sync();
      input.focus();
      return;
    }
    update();
    fitTerm();
    const win = root.ownerDocument.defaultView;
    win?.requestAnimationFrame(() => fitTerm());
    if (focusTerminal && target?.term) target.term.focus();
  }
  function renderCommands() {
    if (!serial) return;
    const host = find(".serialCmdList");
    if (!host) return;
    const list = commands ? commands() : [];
    const disabled = !target || target.closed || target.closing || target.closeFailed;
    host.innerHTML = list.length
      ? list
          .map(
            (s, i) =>
              '<div class="serialCmdRow">' +
              btn("runSerial", s, "Terminal", "row", "点击直接发送 · " + s, s) +
              btn("fillSerial", "", "Send", "serialCmdIcon", "填入命令栏 · " + s, s) +
              btn("delSerialCmd", "", "Trash2", "serialCmdIcon", "删除快捷指令 · " + s, String(i)) +
              "</div>",
          )
          .join("")
      : '<div class="caption">暂无快捷指令，点右上角 + 添加</div>';
    for (const b of host.querySelectorAll('[data-action="runSerial"],[data-action="fillSerial"]'))
      b.disabled = disabled;
  }
  function list() {
    if (serial) {
      const disabled = !target || target.closed || target.closing || target.closeFailed;
      const host = find(".serialCmdList");
      if (host) {
        for (const b of host.querySelectorAll('[data-action="runSerial"],[data-action="fillSerial"]'))
          b.disabled = disabled;
      }
      return;
    }
    if (!tasks.length && items.querySelector(".caption")) return;
    if (
      items.children.length !== tasks.length ||
      tasks.some((t, i) => items.children[i]?.dataset?.value !== t.id)
    ) {
      items.innerHTML =
        tasks.map((t) => btn("task", project(t), "Hammer", "row taskRow", address(t), t.id)).join("") ||
        '<div class="caption">暂无编译任务</div>';
    }
    tasks.forEach((t, i) => {
      const row = items.children[i];
      row.classList.toggle("on", t === target);
      if (t === target) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
      row.classList.toggle("failed", t.state === "失败");
      const elapsed = t.ended && t.started
        ? " · " + formatDuration(Math.max(1000, t.ended - t.started))
        : !t.stored && !t.finished && !t.error && t.started
          ? " · " + formatDuration(Date.now() - t.started)
          : "";
      const suffix = t.state + elapsed + " · " + t.time;
      if (row.dataset.state !== suffix) {
        const text = row.querySelector("span");
        text.innerHTML = esc(t.label || project(t)) + "<small>" + esc(suffix) + "</small>";
        row.title = t.spec ? t.spec.folder + " · " + t.label : address(t);
        row.setAttribute("aria-label", (t.label || project(t)) + " · " + suffix);
        row.dataset.state = suffix;
      }
    });
  }
  function update() {
    const t = target;
    const isFiltering = filtering();
    list();
    syncElapsedTimer();
    const buildElapsed =
      t && !serial && t.started
        ? t.ended
          ? " · 耗时 " + formatDuration(Math.max(1000, t.ended - t.started))
          : !t.stored && !t.finished && !t.error
            ? " · 已运行 " + formatDuration(Date.now() - t.started)
            : ""
        : "";
    const rxText =
      t && serial && t.rxBytes > 0
        ? "　RX " + (formatBytes ? formatBytes(t.rxBytes) : t.rxBytes + " B")
        : "";
    state.textContent = !t
      ? serial
        ? ""
        : "编译"
      : serial
        ? t.port +
          " · " +
          t.name +
          "　" +
          t.baud +
          (t.closeFailed
            ? "　请重试断开"
            : t.reconnecting
              ? "　重连中…"
              : t.autoWaiting
                ? "　等待自动重连…"
                : t.closed
                  ? "　已断开"
                  : t.locked
                    ? "　只读"
                    : "") +
          (t.recordPath ? (t.closed ? "　● 录制待恢复" : "　● 录制中") : "") +
          rxText
        : (t.label || project(t)) +
          " · " +
          t.state +
          (t.code != null && !t.stopped ? " (" + t.code + ")" : "") +
          buildElapsed +
          " · " +
          t.time;
    state.title = t && !serial ? t.error || address(t) + " · " + t.time : state.textContent;
    if (serial) {
      const sendBar = root.querySelector("#send");
      sendBar.hidden = !t || !showBar;
      quickBox.hidden = !!t;
      state.hidden = !t;
      button("unplug").hidden = !t;
      const reconnect = button("serialReconnect");
      reconnect.hidden = !t || !t.closed || !!t.closing || !!t.closeFailed;
      reconnect.disabled = !!t?.reconnecting;
      if (t) {
        termHost.hidden = isFiltering;
        output.hidden = !isFiltering;
      } else {
        termHost.hidden = true;
        output.hidden = true;
      }
      filterWrap.hidden = !t;
      button("clearSerialFilter").hidden = !isFiltering;
      const autoBtn = button("serialAutoReconnect");
      if (autoBtn) {
        autoBtn.hidden = !t;
        const autoOn = !!autoReconnect?.();
        autoBtn.classList.toggle("on", autoOn);
        autoBtn.setAttribute("aria-pressed", String(autoOn));
        label(autoBtn, autoOn ? "已开启串口掉线自动重连，点击关闭" : "开启串口掉线自动重连");
      }
      const recBtn = button("serialRecord");
      if (recBtn) {
        recBtn.hidden = !t;
        const recOn = !!t?.recordPath;
        recBtn.classList.toggle("on", recOn);
        recBtn.setAttribute("aria-pressed", String(recOn));
        label(recBtn, recOn ? "正在实时录制到 " + t.recordPath + "，点击停止" : "实时录制原始串口日志到本地 .log 文件（不限行数）");
      }
      const tsBtn = button("serialTimestamp");
      if (tsBtn) {
        tsBtn.hidden = !t;
        const tsOn = !!timestamps?.();
        tsBtn.classList.toggle("on", tsOn);
        tsBtn.setAttribute("aria-pressed", String(tsOn));
        label(tsBtn, tsOn ? "已开启接收时间戳，点击关闭" : "开启串口接收时间戳");
      }
      const hlBtn = button("serialHighlights");
      if (hlBtn) {
        hlBtn.hidden = !t;
        const hlCount = highlights?.()?.rules?.length || 0;
        hlBtn.classList.toggle("on", hlCount > 0);
        label(hlBtn, hlCount ? "串口关键词高亮（已启用 " + hlCount + " 条规则）" : "配置串口关键词高亮规则");
      }
      const lock = button("serialLock");
      lock.hidden = !t;
      const locked = !!t?.locked;
      lock.classList.toggle("on", locked);
      lock.setAttribute("aria-pressed", String(locked));
      lock.innerHTML = icons[locked ? "Lock" : "Unlock"];
      label(lock, locked ? "串口已锁定为只读，点击解锁" : "锁定为只读，防止误输入");
      button("serialClear").hidden = !t;
      const barBtn = button("serialBar");
      barBtn.hidden = !t;
      barBtn.classList.toggle("on", showBar);
      barBtn.setAttribute("aria-pressed", String(showBar));
      label(barBtn, showBar ? "收起底部命令栏" : "展开底部命令栏（可选换行符）");
      const asideBtn = button("serialAside");
      asideBtn.classList.toggle("on", asideOpen);
      asideBtn.setAttribute("aria-pressed", String(asideOpen));
      aside.hidden = !asideOpen;
      termHost.classList.toggle("serialLocked", locked);
    } else {
      button("bspRepeat").hidden = !t?.spec || t.code == null;
      const cleanBtn = button("cleanBuilds");
      if (cleanBtn) cleanBtn.hidden = !tasks.some((item) => (item.finished || (item.stored && item.code != null)) && !item.busy);
      const listAll = t?.issues || [];
      const errCount = listAll.filter((x) => x.error).length;
      const warnCount = listAll.length - errCount;
      const sig = (t?.id || "") + ":" + (t?.first || "") + ":" + listAll.length + ":" + Number(issuesOpen) + ":" + Number(issuesErrorsOnly);
      issue.hidden = !t?.first && !listAll.length;
      if (!issue.hidden && issue.dataset.sig !== sig) {
        issue.dataset.sig = sig;
        const summaryLabel = errCount && warnCount
          ? `${errCount} 错 / ${warnCount} 警`
          : errCount
            ? `${errCount} 错`
            : `${warnCount} 警`;
        issue.innerHTML =
          '<div class="line issueBar">' +
          (t?.first ? btn("first", "首错 · " + t.first, "ArrowUpRight", "row bad grow", t.first) : '<span class="grow"></span>') +
          (listAll.length
            ? btn("toggleIssues", "全部问题 (" + summaryLabel + ")", "TriangleAlert", issuesOpen ? "on" : "", "展开或收起全部编译报错与警告")
                .replace("<button ", '<button aria-expanded="' + Boolean(issuesOpen) + '" ')
            : "") +
          "</div>";
      }
      if (issueList) {
        issueList.hidden = !issuesOpen || !listAll.length;
        if (!issueList.hidden && issueList.dataset.sig !== sig) {
          issueList.dataset.sig = sig;
          const filterErr = issuesErrorsOnly && errCount > 0 && warnCount > 0;
          const visibleIssues = [];
          for (let idx = 0; idx < listAll.length; idx++) {
            const x = listAll[idx];
            if (!filterErr || x.error) visibleIssues.push({ x, idx });
          }
          issueList.innerHTML =
            '<div class="line issueHead"><strong>编译诊断（' + visibleIssues.length + ' / ' + listAll.length + '）</strong><span class="grow"></span>' +
            (errCount && warnCount
              ? btn("filterIssues", filterErr ? "仅看错误" : "全部", "ListFilter", filterErr ? "on" : "", "切换仅显示错误或全部诊断")
                  .replace("<button ", '<button aria-pressed="' + Boolean(filterErr) + '" ')
              : "") +
            btn("toggleIssues", "", "X", "", "收起诊断列表") +
            '</div><div class="issueRows">' +
            visibleIssues.map(({ x, idx }) => {
              const display = x.line.includes(x.path) ? x.line : x.path + ":" + x.row + "  " + x.line;
              return (
                '<button type="button" class="row issueRow ' + (x.error ? "bad" : "warn") +
                '" data-issue-index="' + idx + '" title="' + esc(x.line) + '">' +
                '<span class="issueTag">' + (x.error ? "ERR" : "WARN") + '</span>' +
                '<span class="ellipsis grow">' + esc(display) + "</span></button>"
              );
            }).join("") +
            "</div>";
        }
      }
      const stopBtn = button("stopBuild");
      const canStop =
        !!t &&
        !t.finished &&
        !t.stored &&
        t.code == null &&
        (t.stopping || ["启动中", "运行中", "补读中", "正在停止"].includes(t.state));
      if (!canStop && stopBtn.ownerDocument.activeElement === stopBtn) input.focus();
      stopBtn.hidden = !canStop;
      stopBtn.disabled = !!t?.stopping;
      stopBtn.querySelector("span").textContent = t?.stopping ? "停止中…" : "停止";
      label(stopBtn, t?.stopping ? "正在停止当前编译任务" : "停止当前编译任务");
      const retry = button("poll");
      if (!t?.error && retry.ownerDocument.activeElement === retry) input.focus();
      retry.hidden = !t?.error && !t?.stored && t?.state !== "状态未知";
      retry.querySelector("span").textContent = t?.stored ? "读取日志" : "重连";
      label(retry, t?.error || "读取已保存的任务日志");
    }
    find(".logTrim").hidden = !t?.trimmed;
    label(button("export"), t?.trimmed ? "仅导出保留的日志" : "另存当前缓冲区");
    const pause = button("pause"),
      title = follow ? "暂停跟随" : "恢复跟随";
    if (pause.title !== title) {
      label(pause, title);
      pause.innerHTML = icons[follow ? "Pause" : "Play"];
    }
    pause.classList.toggle("on", !follow);
    pause.setAttribute("aria-pressed", String(!follow));
    pause.hidden = !t || t.stored || (serial && !isFiltering);
    if (!serial) {
      filterWrap.hidden = !t || t.stored;
      button("clearBuildFilter").hidden = !input.value;
    }
    button("export").hidden = !t || t.stored;
    const focus = bar.ownerDocument.activeElement;
    if (bar.contains(focus)) focus.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  function draw(force = false) {
    if (!target || !shown || (serial && !filtering())) return;
    const total = entries.length + (carryLine ? 1 : 0);
    const first = Math.max(0, Math.floor(output.scrollTop / 22) - 8);
    const end = Math.min(total, first + Math.ceil(output.clientHeight / 22) + 20);
    const matcher = serial ? highlights?.() : null;
    const matcherKey = matcher ? matcher.rules.map((r) => r.color + ":" + r.keyword).join("|") : "";
    const filterText = input.value;
    const key = `${first}:${end}:${total}:${entriesVersion}:${matcherKey}:${total === 0 ? filterText : ""}`;
    if (!force && key === lastDrawKey) return;
    lastDrawKey = key;
    if (total === 0 && filterText) {
      output.innerHTML =
        '<div class="logFilterEmpty">未找到匹配「' + esc(filterText) + "」的日志行</div>";
      return;
    }
    const parts = [];
    for (let i = first; i < end; i++) {
      const s = i < entries.length ? entries[i] : carryLine;
      const diag = !serial ? diagnostic(s) : null;
      parts.push(
        "<div " +
          (diag
            ? 'class="' + (diag.error ? "hit" : "hit hitWarn") + '" data-row="' + i + '"'
            : serial && /\b(?:error|panic|fatal)\b/i.test(s)
              ? 'class="logError"'
              : serial && /\bwarn(?:ing)?\b/i.test(s)
                ? 'class="logWarning"'
                : "") +
          ">" +
          (matcher ? highlightHtml(s, matcher, esc) : esc(s)) +
          "</div>",
      );
    }
    output.innerHTML =
      '<div style="height:' +
      total * 22 +
      "px;padding-top:" +
      first * 22 +
      'px">' +
      parts.join("") +
      "</div>";
  }
  function sync() {
    if (!target || !shown || (serial && !filtering())) return;
    const text = input.value.toLowerCase();
    const trimSeq = target.trimSeq || 0;
    if (text) {
      if (
        filterTarget === target &&
        filterTerm === text &&
        filterTrimSeq === trimSeq &&
        target.lines.length >= filterCursor
      ) {
        for (let i = filterCursor; i < target.lines.length; i++) {
          const line = target.lines[i];
          if (line.toLowerCase().includes(text)) entries.push(line);
        }
        filterCursor = target.lines.length;
      } else {
        entries = [];
        for (let i = 0; i < target.lines.length; i++) {
          const line = target.lines[i];
          if (line.toLowerCase().includes(text)) entries.push(line);
        }
        filterTarget = target;
        filterTerm = text;
        filterTrimSeq = trimSeq;
        filterCursor = target.lines.length;
      }
      carryLine = target.carry && target.carry.toLowerCase().includes(text) ? target.carry : "";
    } else {
      filterTarget = null;
      filterTerm = "";
      filterCursor = 0;
      filterTrimSeq = -1;
      entries = follow ? target.lines : target.lines.slice();
      carryLine = target.carry || "";
    }
    entriesVersion++;
    const total = entries.length + (carryLine ? 1 : 0);
    if (follow) {
      const maxTop = Math.max(0, total * 22 - output.clientHeight);
      if (output.scrollTop !== maxTop) output.scrollTop = maxTop;
    }
    draw(true);
  }
  function toggleBar(force) {
    if (!serial) return false;
    showBar = typeof force === "boolean" ? force : !showBar;
    update();
    fitTerm();
    return showBar;
  }
  function toggleAside(force) {
    if (!serial) return false;
    asideOpen = typeof force === "boolean" ? force : !asideOpen;
    update();
    fitTerm();
    return asideOpen;
  }
  function resetConnection() {
    if (!serial) return;
    showBar = false;
  }
  function bind(t, visible, allTasks) {
    tasks = allTasks;
    const changed = target !== t,
      becameVisible = !shown && visible;
    shown = visible;
    if (changed) {
      if (target) remembered.set(target, { filter: input.value, follow, scroll: output.scrollTop });
      target = t;
      const old = t && remembered.get(t);
      input.value = old?.filter || "";
      follow = old?.follow ?? true;
      entries = [];
      carryLine = "";
      lastDrawKey = "";
      filterTarget = null;
      filterTerm = "";
      filterCursor = 0;
      filterTrimSeq = -1;
      output.replaceChildren();
      if (old) output.dataset.restore = String(old.scroll);
      else delete output.dataset.restore;
      if (serial) renderCommands();
    }
    if (!visible) {
      syncElapsedTimer();
      return;
    }
    const isFiltering = filtering();
    if (serial) {
      termHost.hidden = !t || isFiltering;
      output.hidden = !t || !isFiltering;
    } else {
      output.hidden = !t;
    }
    empty.hidden = !!t;
    if (!t && !empty.childElementCount)
      empty.innerHTML = serial
        ? icons.Usb +
          "<h2>连接本机串口</h2><p>在上方直接选择端口和波特率点击「连接」，连接后可直接在画面输入。</p>" +
          btn("ports", "弹窗选择", "Usb")
        : icons.Hammer +
          "<h2>编译输出</h2><p>选择编译目标，或从任务记录查看日志。</p>" +
          btn("build", "自定义命令", "Terminal");
    bar.hidden = !serial && !t;
    update();
    if (changed || becameVisible) {
      if (!serial || isFiltering) {
        sync();
        if (!follow && output.dataset.restore) {
          output.scrollTop = Number(output.dataset.restore);
          draw();
        }
        delete output.dataset.restore;
      } else {
        fitTerm();
      }
    }
  }
  function pause() {
    follow = !follow;
    if (follow) sync();
    else if (entries === target?.lines) entries = entries.slice();
    update();
  }
  function download() {
    if (!target) return;
    const urlApi = root.ownerDocument.defaultView?.URL || URL;
    const a = root.ownerDocument.createElement("a");
    a.href = urlApi.createObjectURL(new Blob([exportLog(target)], { type: "text/plain" }));
    a.download = (target.trimmed ? "log-partial-" : "log-") + Date.now() + ".txt";
    a.click();
    setTimeout(() => urlApi.revokeObjectURL(a.href), 5000);
  }
  output.addEventListener("scroll", () => draw(false));
  output.addEventListener("wheel", (e) => {
    if (e.deltaY < 0 && follow) pause();
  });
  output.onclick = (e) => {
    if (root.ownerDocument.getSelection()?.toString()) return;
    const row = e.target?.closest?.("[data-row]");
    if (row && target) {
      const idx = +row.dataset.row;
      const line = idx < entries.length ? entries[idx] : carryLine;
      if (line) jump(line, target).catch(notify);
    }
  };
  if (issueList) {
    issueList.onclick = (e) => {
      const row = e.target?.closest?.("[data-issue-index]");
      if (row && target?.issues) {
        const idx = +row.dataset.issueIndex;
        const item = target.issues[idx];
        if (item) {
          const errs = target.issues.filter((x) => x.error);
          const filterErr = issuesErrorsOnly && errs.length > 0 && errs.length < target.issues.length;
          target.issueCursor = filterErr ? errs.indexOf(item) : idx;
          jump(item.line, target).catch(notify);
        }
      }
    };
  }
  input.oninput = () => {
    update();
    if (serial && !input.value) {
      fitTerm();
      const win = root.ownerDocument.defaultView;
      win?.requestAnimationFrame(() => fitTerm());
      return;
    }
    output.scrollTop = 0;
    sync();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && input.value && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      clearFilter(true);
    }
  });
  root.addEventListener("focusin", (e) => {
    if (e.target?.closest?.("#send,.logFilter,.serialTerm,.serialQuick,.serialScratch")) invalidate();
  });
  if (serial && noteSection && scratch) {
    const setDrop = (on) => scratch.classList.toggle("dropActive", on);
    noteSection.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types?.includes("text/plain")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDrop(true);
    });
    noteSection.addEventListener("dragleave", (e) => {
      if (!noteSection.contains(e.relatedTarget)) setDrop(false);
    });
    noteSection.addEventListener("drop", (e) => {
      const text = e.dataTransfer?.getData("text/plain");
      if (!text) return;
      e.preventDefault();
      setDrop(false);
      appendScratch(text);
    });
    noteSection.ownerDocument.addEventListener("dragend", () => setDrop(false));
  }
  new ResizeObserver(() => {
    if (shown && target) {
      draw();
      if (follow) output.scrollTop = output.scrollHeight;
    }
  }).observe(output);
  if (termHost) {
    new ResizeObserver(() => fitTerm()).observe(termHost);
    renderCommands();
  }
  return {
    bind,
    pause,
    download,
    termHost,
    noteSection,
    scratch,
    appendScratch,
    clearFilter,
    isFiltering: filtering,
    toggleBar,
    toggleAside,
    renderCommands,
    setPorts,
    setConnecting,
    quickSelection,
    resetConnection,
    fit: fitTerm,
    status(t) {
      if (shown && (target === t || !serial)) update();
    },
    toggleIssues() {
      if (serial) return;
      issuesOpen = !issuesOpen;
      update();
    },
    toggleIssuesFilter() {
      if (serial) return;
      issuesErrorsOnly = !issuesErrorsOnly;
      if (target) target.issueCursor = null;
      update();
    },
    issuesFilter: () => issuesErrorsOnly,
    redraw() {
      if (shown && target && (!serial || filtering())) draw(true);
      if (shown && target) update();
    },
    append(t, trim) {
      if (!shown || target !== t) return;
      if (trim) update();
      if (serial && !filtering()) return;
      const win = root.ownerDocument.defaultView;
      if (follow && win && frame !== win) {
        frame = win;
        win.requestAnimationFrame(() => {
          if (frame !== win) return;
          frame = null;
          if (follow && shown && (!serial || filtering())) sync();
        });
      }
    },
  };
}
