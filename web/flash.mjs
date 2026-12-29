import "./flash.css";

// Geometry and selection are UI state. Only the native registry can start a registered program.
export function createFlash({ pane, btn, esc, icons, form, dialog, invoke, notify, uid }) {
  pane.innerHTML =
    '<div class="flashBar"><div class="flashTabs" aria-label="烧录工具"></div>' +
    btn("flashAdd", "", "Plus", "", "添加烧录工具") +
    '<div class="flashActions"></div></div><div class="flashHost"></div>';
  const tabs = pane.querySelector(".flashTabs");
  const actions = pane.querySelector(".flashActions");
  const host = pane.querySelector(".flashHost");
  let tools = [],
    live = {},
    selected = "",
    project = "",
    visible = false,
    loaded = false;
  let loading = false,
    pending = false,
    scheduled = false,
    dirty = false,
    timer,
    lastView = "",
    error = "";
  const request = (op, fields = {}) => invoke("flash", { q: { op, ...fields } });
  const current = () => tools.find((t) => t.id === selected);
  const running = () => Object.keys(live).length > 0;
  const key = () => "flash.active." + project;
  const icon = (t) => (t?.icon ? '<img draggable="false" alt="" src="' + esc(t.icon) + '">' : icons.Cpu);
  const command = (a, label, glyph, title, id) => btn("flash" + a, label, glyph, "", title, id);
  function choose(id, remember = true) {
    selected = tools.find((t) => t.id === id)?.id || tools[0]?.id || "";
    if (remember) {
      try {
        localStorage.setItem(key(), selected);
      } catch {
        notify("无法保存当前工程的工具选择");
      }
    }
    render();
    schedule();
  }

  function render() {
    const t = current(),
      r = live[selected];
    const stamp = JSON.stringify([selected, live, loaded, error]);
    if (stamp === lastView) return;
    lastView = stamp;
    const scroll = tabs.scrollLeft;
    tabs.innerHTML = tools
      .map(
        (item) =>
          '<button type="button" data-action="flashSelect" data-value="' +
          esc(item.id) +
          '" title="' +
          esc(item.name + " · " + item.path + " · 右键管理") +
          '" aria-pressed="' +
          (item === t) +
          '" class="flashTab' +
          (item === t ? " on" : "") +
          '">' +
          icon(item) +
          '<span class="ellipsis">' +
          esc(item.name) +
          "</span>" +
          (live[item.id] ? '<i aria-label="运行中"></i>' : "") +
          "</button>",
      )
      .join("");
    tabs.scrollLeft = scroll;
    tabs.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    actions.innerHTML = t
      ? (r
          ? r.mode === "external"
            ? command("Embed", "收回", "PanelBottom", "收回工作台", t.id)
            : command("Detach", "独立窗口", "ExternalLink", "转到独立窗口", t.id)
          : command("Start", "启动", "Play", "启动工具", t.id)) + command("Menu", "", "Settings", "管理工具", t.id)
      : "";
    host.classList.toggle("native", r?.mode === "embedded");
    if (r?.mode === "embedded") {
      host.innerHTML = '<div class="flashCanvas" aria-hidden="true"></div>';
      sizeCanvas();
      schedule();
      return;
    }
    const title = error || (!loaded ? "正在读取工具…" : !t ? "添加烧录工具" : t.name);
    let detail = "",
      button = "",
      sub = "";
    if (error) button = command("Reload", "重新读取", "RefreshCw", "重新读取工具列表");
    else if (loaded && !t) {
      detail = "选择本机的 QFIL、RKDevTool 或其他 .exe 程序";
      button = command("Add", "添加工具", "Plus", "添加烧录工具");
    } else if (t) {
      detail = t.path;
      sub =
        r?.warning ||
        (r?.mode === "starting"
          ? "正在等待工具主窗口…"
          : r
            ? "正在独立窗口中运行"
            : t.external
              ? "独立窗口"
              : "内嵌窗口");
      if (!r || r.mode === "external")
        button = command(
          "Start",
          r ? "显示窗口" : "启动 " + t.name,
          r ? "ExternalLink" : "Play",
          r ? "显示窗口" : "启动 " + t.name,
          t.id,
        );
    }
    host.innerHTML =
      '<div class="flashIntro"><div class="flashIcon">' +
      icon(t) +
      "</div><h2>" +
      esc(title) +
      '</h2><div class="flashPath">' +
      esc(detail) +
      "</div><small>" +
      esc(sub) +
      "</small>" +
      button +
      "</div>";
  }

  function sizeCanvas() {
    const size = live[selected]?.fixed;
    const canvas = host.querySelector(".flashCanvas");
    if (size && canvas) {
      canvas.style.width = Math.ceil(size[0] / devicePixelRatio) + "px";
      canvas.style.height = Math.ceil(size[1] / devicePixelRatio) + "px";
    }
  }
  // Native child windows paint above WebView2, so yield to menus, modal dialogs and dock previews.
  function rectangle() {
    if (
      !visible ||
      document.hidden ||
      dialog.open ||
      document.querySelector("#projectMenu") ||
      document.body.classList.contains("draggingPane") ||
      !live[selected]
    )
      return null;
    sizeCanvas();
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const px = (n) => Math.round(n * window.devicePixelRatio);
    return {
      x: px(r.left),
      y: px(r.top),
      width: px(host.clientWidth),
      height: px(host.clientHeight),
      left: px(host.scrollLeft),
      top: px(host.scrollTop),
    };
  }
  let queue = Promise.resolve();
  function runtime(op, fields) {
    const run = queue.then(async () => {
      const data = await request(op, op === "sync" ? { id: selected, rect: rectangle() } : fields);
      const before = live;
      live = data;
      for (const t of tools) if (before[t.id] && !live[t.id]) notify(t.name + " 已退出", true);
      render();
      clearTimeout(timer);
      if (running()) {
        const starting = Object.values(live).some((s) => s.mode === "starting");
        timer = setTimeout(schedule, starting ? 280 : 1200);
      }
    });
    queue = run.catch(() => {});
    return run;
  }
  function schedule() {
    if (!loaded || !running()) return;
    if (scheduled) {
      dirty = true;
      return;
    }
    scheduled = true;
    requestAnimationFrame(async () => {
      dirty = false;
      try {
        await runtime("sync");
      } catch (e) {
        notify(e, true);
      } finally {
        scheduled = false;
        if (dirty) schedule();
      }
    });
  }
  async function load() {
    if (loading) return;
    loading = true;
    error = "";
    render();
    try {
      tools = await request("list");
      loaded = true;
      choose(localStorage.getItem(key()), false);
      await runtime("sync");
    } catch (e) {
      error = String(e);
      loaded = false;
      render();
    } finally {
      loading = false;
    }
  }
  function bind(nextProject, show) {
    visible = show;
    if (nextProject !== project) {
      project = nextProject;
      if (loaded) choose(localStorage.getItem(key()), false);
    }
    if (visible && !loaded && !error) load();
    schedule();
  }
  new ResizeObserver(schedule).observe(host);
  host.addEventListener("scroll", schedule);
  const observer = new MutationObserver(schedule);
  observer.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  observer.observe(document.body, { attributes: true, attributeFilter: ["class"], childList: true });
  observer.observe(pane, { attributes: true, attributeFilter: ["style", "hidden"] });
  window.addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", schedule);

  async function save(next, id) {
    tools = await request("save", { tools: next.map(({ icon, ...fields }) => fields) });
    lastView = "";
    choose(id);
  }
  function edit(t) {
    if (t && live[t.id]) return notify("请先退出该工具，再修改配置");
    form(
      t ? "编辑烧录工具" : "添加烧录工具",
      '<label>程序路径<div class="line"><input name="path" readonly placeholder="选择本机 .exe 程序" value="' +
        esc(t?.path) +
        '">' +
        command("Pick", "浏览", "FolderOpen", "浏览本机程序") +
        "</div></label>" +
        '<label>工具名称<input name="name" maxlength="60" required value="' +
        esc(t?.name) +
        '"></label>' +
        '<label>启动参数（可选）<input name="args" autocomplete="off" spellcheck="false" maxlength="4096" value="' +
        esc(t?.args) +
        '"></label><label>运行方式<select name="mode"><option value="embed">内嵌窗口</option>' +
        '<option value="external"' +
        (t?.external ? " selected" : "") +
        ">独立窗口</option></select></label>" +
        "<small>只添加可信程序。启动参数会原样传给工具，保存不会启动程序。</small>",
      t ? "保存" : "添加",
      async (data) => {
        if (!data.path || !data.name.trim()) throw Error("请选择程序并填写名称");
        const entry = {
          id: t?.id || uid(),
          name: data.name.trim(),
          path: data.path,
          args: data.args,
          external: data.mode === "external",
        };
        await save(t ? tools.map((x) => (x === t ? entry : x)) : [...tools, entry], entry.id);
      },
    );
  }
  function menu(t) {
    const r = live[t.id];
    const item = (a, label, glyph) => command(a, label, glyph, label, t.id);
    form(
      t.name,
      '<div class="flashPath">' +
        esc(t.path) +
        '</div><div class="flashMenu">' +
        (r
          ? (r.mode === "external"
              ? item("Embed", "收回工作台", "PanelBottom")
              : item("Detach", "独立窗口", "ExternalLink")) +
            item("Restart", "重启工具", "RotateCcw") +
            item("Close", "退出工具", "X")
          : item("Start", "启动工具", "Play") +
            item("Edit", "编辑配置", "Settings") +
            item("Remove", "移除工具", "Trash2")) +
        "</div>",
    );
  }
  async function change(op, fields) {
    if (pending) return;
    pending = true;
    try {
      await runtime(op, fields);
      await runtime("sync");
    } finally {
      pending = false;
    }
  }
  async function detach(id = selected) {
    if (!live[id]) {
      notify("请先启动工具");
      return;
    }
    if (live[id].mode === "external") return change("start", { id });
    return change("mode", { id, external: true });
  }
  function close(t, restart) {
    form(
      restart ? "重启工具？" : "退出工具？",
      "<p>请确认 " + esc(t.name) + " 没有正在烧录。工作台只请求正常退出，不会强制结束进程。</p>",
      restart ? "确认重启" : "确认退出工具",
      async () => {
        if (pending) return false;
        pending = true;
        try {
          const confirmForm = dialog.querySelector("form");
          await runtime("close", { id: t.id });
          await runtime("sync");
          if (!restart) return;
          for (let i = 0; i < 24 && live[t.id]; i++) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            await runtime("sync");
          }
          if (live[t.id]) throw Error("工具尚未退出，已取消重启");
          if (dialog.open && confirmForm?.isConnected && selected === t.id) {
            await runtime("start", { id: t.id });
            await runtime("sync");
          }
        } finally {
          pending = false;
        }
      },
    );
  }
  async function action(a, id) {
    if (a === "flashReload") return load();
    if (!loaded || pending) return;
    if (a === "flashPick") {
      const origin = dialog.querySelector("form");
      const path = await request("pick");
      if (!path || !origin?.isConnected || !dialog.open) return;
      origin.elements.path.value = path;
      if (!origin.elements.name.value.trim())
        origin.elements.name.value = path
          .split(/[\\/]/)
          .pop()
          .replace(/\.exe$/i, "");
      return;
    }
    if (a === "flashAdd") return edit(null);
    const t = tools.find((x) => x.id === id);
    if (!t) return;
    if (a === "flashMenu") return menu(t);
    if (a === "flashEdit") return edit(t);
    if (a === "flashRemove")
      return form("移除工具？", "<p>仅移除 " + esc(t.name) + " 的配置，不删除程序。</p>", "移除", () =>
        save(
          tools.filter((x) => x !== t),
          selected,
        ),
      );
    if (dialog.open) dialog.close();
    choose(id);
    if (a === "flashClose" || a === "flashRestart") return close(t, a === "flashRestart");
    if (a === "flashDetach") return detach(id);
    if (a === "flashEmbed") return change("mode", { id, external: false });
    if (a === "flashStart" || a === "flashSelect") {
      if (!live[id] || live[id].mode === "external") return change("start", { id });
    }
  }
  tabs.oncontextmenu = (e) => {
    const b = e.target.closest(".flashTab");
    if (!b || pending) return;
    e.preventDefault();
    menu(tools.find((t) => t.id === b.dataset.value));
  };
  tabs.onwheel = (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      tabs.scrollLeft += e.deltaY;
    }
  };
  // Pointer capture works in Tauri even when native file drag/drop owns HTML drag events.
  let drag,
    suppress = false;
  function clearDrag() {
    drag?.el.classList.remove("moving");
    tabs.querySelector(".insert")?.classList.remove("insert");
    tabs.classList.remove("append");
    drag = null;
  }
  tabs.onpointerdown = (e) => {
    const el = e.target.closest(".flashTab");
    if (!el || e.button !== 0 || pending) return;
    suppress = false;
    drag = { el, x: e.clientX };
    el.setPointerCapture(e.pointerId);
  };
  tabs.onpointermove = (e) => {
    if (!drag || (!suppress && Math.abs(e.clientX - drag.x) < 6)) return;
    suppress = true;
    drag.el.classList.add("moving");
    const rest = [...tabs.children].filter((b) => b !== drag.el);
    drag.before = rest.find((b) => {
      const r = b.getBoundingClientRect();
      return e.clientX < r.left + r.width / 2;
    });
    for (const b of tabs.children) b.classList.toggle("insert", b === drag.before);
    tabs.classList.toggle("append", !drag.before);
  };
  tabs.onpointerup = (e) => {
    if (!drag || !suppress) return clearDrag();
    const item = tools.find((t) => t.id === drag.el.dataset.value);
    const rest = tools.filter((t) => t !== item);
    const index = drag.before ? rest.findIndex((t) => t.id === drag.before.dataset.value) : rest.length;
    clearDrag();
    if (e.clientY < tabs.getBoundingClientRect().top - 20 || e.clientY > tabs.getBoundingClientRect().bottom + 20)
      return;
    rest.splice(index, 0, item);
    save(rest, selected).catch(notify);
  };
  tabs.onpointercancel = clearDrag;
  tabs.onlostpointercapture = clearDrag;
  tabs.addEventListener(
    "click",
    (e) => {
      if (suppress && e.detail) {
        e.stopPropagation();
        suppress = false;
      }
    },
    true,
  );
  window.addEventListener("blur", clearDrag);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") clearDrag();
  });
  // A WebView reload does not restart the native registry. Reconcile its hidden
  // sessions even when the restored layout starts in the source scene.
  if (performance.getEntriesByType("navigation")[0]?.type === "reload") load();
  return { bind, action, detach, running, busy: () => pending };
}
