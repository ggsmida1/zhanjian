import {
  defaultLayout,
  group,
  halves,
  leaf,
  place,
  remove,
  scenes,
  split,
  validateLayout,
  zoneAt,
} from "./layout.mjs";

export const names = { source: "源码", git: "Git", build: "编译", transfer: "传输", serial: "串口", shell: "终端" };
const symbols = { source: "FileCode2", git: "GitGraph", build: "Hammer", transfer: "ArrowLeftRight", serial: "Usb", shell: "Terminal" };
const zoneNames = { left: "左侧", right: "右侧", top: "上方", bottom: "下方", center: "合并为标签" };
const box = (element, r) =>
  Object.assign(element.style, {
    left: r.x + "px",
    top: r.y + "px",
    width: r.width + "px",
    height: r.height + "px",
  });
const node = (tag, cls) => Object.assign(document.createElement(tag), { className: cls });

// Panes are long-lived DOM nodes. Only split handles and tab strips are rebuilt.
export function createDock({ icons, changed, canChange, attachWindow, notify, button, beforeHide, shellZone, shellDrop, isPinned }) {
  const area = document.getElementById("workspace"),
    shell = document.getElementById("workspaceShell") || area,
    chrome = document.getElementById("dockChrome");
  const hint = document.getElementById("dropHint"),
    nav = document.getElementById("tools");
  const elements = new Map([...area.querySelectorAll("[data-pane]")].map((el) => [el.dataset.pane, el]));
  const floats = new Map(),
    regions = new Map();
  let project = "",
    scene = "source",
    layouts = {},
    zoom = "",
    transient = null;
  let gesture, skipClick, timer;
  const storageKey = () => "dock.v1." + project;
  const base = () => (layouts[scene] ??= defaultLayout(scene));
  const tree = () => transient || base();
  const opening = new Map();
  function save(t) {
    transient = null;
    if (t) layouts[scene] = t;
    else delete layouts[scene];
    if (project) {
      try {
        localStorage.setItem(storageKey(), JSON.stringify({...layouts, buildScene: true}));
      } catch {
        notify("无法保存布局，本次运行内仍然有效");
      }
    }
  }
  const visible = (id) => floats.has(id) || regions.has(id);
  // Dividers resize the original tree even when some panes are floating.
  function currentTree(t = tree()) {
    if (zoom && !floats.has(zoom) && group(t, zoom)) return leaf(zoom);
    if (!floats.size) return t;
    if (t.tabs) {
      const tabs = t.tabs.filter((id) => !floats.has(id));
      return tabs.length ? { tabs, active: tabs.includes(t.active) ? t.active : tabs[0] } : null;
    }
    const a = currentTree(t.a),
      b = currentTree(t.b);
    return a && b ? { ...t, a, b, original: t } : a || b;
  }
  function paneActions(id) {
    return id === "git" ? button("refresh", "", "RefreshCw", "dockControl", "刷新 Git") : "";
  }
  function strip(t) {
    const id = t.active;
    const header = node("div", "dockStrip");
    header.dataset.drag = id;
    const tabs = node("div", "dockTabs");
    tabs.innerHTML = t.tabs
      .map(
        (k) =>
          '<button type="button" data-drag="' +
          k +
          '" data-dock="tab" aria-pressed="' +
          (k === id) +
          '" class="' +
          (k === id ? "on" : "") +
          '" title="拖动停靠，双击放大或恢复">' +
          icons[symbols[k]] +
          names[k] +
          "</button>",
      )
      .join("");
    header.append(tabs);
    header.insertAdjacentHTML("beforeend", paneActions(id));
    for (const [act, icon, label] of [
      ["out", "ExternalLink", "独立窗口"],
      ["zoom", zoom ? "Minimize2" : "Maximize2", zoom ? "恢复大小" : "最大化"],
      ["close", "X", "隐藏面板"],
    ]) {
      const b = node("button", "dockControl");
      b.type = "button";
      b.dataset.dock = act;
      b.title = label;
      b.setAttribute("aria-label", label + " · " + names[id]);
      if (act === "zoom") b.setAttribute("aria-pressed", String(Boolean(zoom)));
      b.innerHTML = icons[icon];
      header.append(b);
    }
    return header;
  }
  function draw() {
    const root = currentTree();
    const old = new Set(regions.keys());
    regions.clear();
    const keep = new Set();
    function add(key, make, rect) {
      let el = chrome.querySelector('[data-part="' + key + '"]');
      if (!el) {
        el = make();
        el.dataset.part = key;
        chrome.append(el);
      }
      keep.add(el);
      box(el, rect);
      return el;
    }
    function walk(t, r, path) {
      if (!t) return;
      if (!t.tabs) {
        const [a, middle, b] = halves(r, t.axis, t.ratio);
        const handle = add("split" + path, () => node("div", "dockDivider"), middle);
        handle.axis = t.axis;
        handle.rect = r;
        handle.split = t.original || t;
        handle.dataset.axis = t.axis;
        handle.tabIndex = 0;
        handle.setAttribute("role", "separator");
        handle.setAttribute("aria-label", "调整分屏比例");
        handle.setAttribute("aria-valuenow", Math.round(t.ratio * 100));
        handle.setAttribute("aria-orientation", t.axis === "x" ? "vertical" : "horizontal");
        walk(t.a, a, path + "a");
        walk(t.b, b, path + "b");
        return;
      }
      const id = t.active,
        pane = elements.get(id);
      const compact = !zoom && t === root && t.tabs.length === 1 && id === "source";
      const h = compact ? 0 : 30;
      if (h) {
        const header = add("tabs-" + t.tabs.join("-") + "-" + id + (zoom ? "-zoom" : ""), () => strip(t), {
          ...r,
          height: h,
        });
        if (!old.has(id)) header.querySelector(".on").scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      regions.set(id, r);
      pane.hidden = false;
      pane.classList.toggle("solo", t === root && t.tabs.length === 1);
      box(pane, { ...r, y: r.y + h, height: Math.max(0, r.height - h) });
    }
    walk(root, { x: 0, y: 0, width: area.clientWidth, height: area.clientHeight }, "");
    for (const el of [...chrome.children]) if (!keep.has(el)) el.remove();
    for (const [id, pane] of elements) if (!visible(id) && !pane.hidden) {
      beforeHide?.(pane);
      pane.hidden = true;
    }
    area.classList.toggle("multiple", !!root && (!root.tabs || root.tabs.length > 1));
    area.classList.toggle("emptyDock", !root);
    for (const el of nav.querySelectorAll("[data-drag]")) {
      const id = el.dataset.drag;
      el.classList.toggle("on", id === scene);
      el.classList.toggle("pinned", (visible(id) || !!isPinned?.(id)) && id !== scene);
      el.setAttribute("aria-pressed", String(id === scene));
    }
  }
  function refresh() {
    draw();
    changed();
  }
  function cancel() {
    if (dragFrame) {
      cancelAnimationFrame(dragFrame);
      dragFrame = 0;
    }
    if (gesture?.el.hasPointerCapture(gesture.pointer)) gesture.el.releasePointerCapture(gesture.pointer);
    gesture = null;
    hint.hidden = true;
    document.body.classList.remove("draggingPane");
  }
  function projectChanged(key) {
    cancel();
    closeWindows();
    project = key;
    scene = "source";
    zoom = "";
    transient = null;
    layouts = {};
    try {
      const saved = key && JSON.parse(localStorage.getItem(storageKey()));
      for (const k of scenes) {
        // Older layouts may still contain the retired terminal's build slot.
        if (!validateLayout(saved?.[k])) continue;
        const savedLayout = saved.buildScene ? saved[k] : remove(saved[k], "build");
        if (savedLayout) layouts[k] = savedLayout;
      }
    } catch {
      /* Damaged layout data must not block project startup. */
    }
    draw();
  }
  function select(id) {
    if (floats.has(id)) dockBack(id, false);
    scene = id;
    zoom = "";
    transient = null;
    const t = tree(),
      g = group(t, id);
    if (g) g.active = id;
    else transient = split("x", leaf(id), t);
    refresh();
  }
  function show(id, quick = false) {
    if (floats.has(id)) {
      floats.get(id).win.focus();
      refresh();
      return;
    }
    if (zoom !== id) zoom = "";
    const t = tree(),
      g = group(t, id);
    if (g) g.active = id;
    else if (group(base(), id)) {
      // A temporary hide (such as revealing a file) leaves its saved slot intact.
      transient = null;
      group(base(), id).active = id;
    } else if (quick) {
      const h = Number(localStorage.getItem("--height"));
      const ratio = h ? Math.max(0.28, Math.min(0.84, 1 - h / Math.max(1, area.clientHeight))) : 0.64;
      transient = split("y", base(), leaf(id), ratio);
    } else {
      select(id);
      return;
    }
    refresh();
  }
  function hide(id, temporary = false) {
    zoom = "";
    if (floats.has(id)) dockBack(id, false);
    if (transient && !group(base(), id)) transient = null;
    else {
      const t = remove(tree(), id);
      if (!t) {
        if (!temporary) save(null);
        scene = "source";
        transient = id === "source" ? null : remove(base(), id);
      } else if (temporary) transient = t;
      else save(t);
    }
    refresh();
  }
  function maximize(id) {
    zoom = zoom === id ? "" : id;
    refresh();
  }
  function splitRatio(id, target, where) {
    if (id === "git" && (where === "left" || where === "right")) {
      const targetW = regions.size <= 2 && regions.has(id)
        ? area.clientWidth
        : regions.get(target)?.width || area.clientWidth || 1000;
      const gitW = parseFloat(getComputedStyle(document.body).getPropertyValue("--git-side")) || 300;
      const frac = Math.min(0.34, Math.max(0.16, gitW / Math.max(1, targetW)));
      return where === "left" ? frac : 1 - frac;
    }
    return 0.5;
  }
  function move(id, target, where) {
    if (floats.has(id)) dockBack(id, false);
    zoom = "";
    const t = place(tree(), id, target, where, splitRatio(id, target, where));
    save(t);
    refresh();
  }
  function dockBack(id, update = true) {
    const info = floats.get(id);
    if (!info) return;
    floats.delete(id);
    const pane = elements.get(id);
    area.insertBefore(pane, chrome);
    info.cleanup?.();
    if (!info.win.closed) info.win.close();
    if (update) {
      zoom = "";
      if (!group(tree(), id)) transient = split("x", tree(), leaf(id));
      group(tree(), id).active = id;
      refresh();
    }
  }
  function pop(id, x = window.screenX + 80, y = window.screenY + 80) {
    if (floats.has(id)) {
      floats.get(id).win.focus();
      return;
    }
    if (opening.has(id)) return;
    const features = "popup,width=800,height=560,left=" + Math.round(x - 100) + ",top=" + Math.round(y - 20);
    const win = window.open("floating.html", "_blank", features);
    if (!win) {
      notify("独立窗口未能打开，原面板已保留");
      return;
    }
    opening.set(id, win);
    let tries = 0;
    const start = () => {
      if (opening.get(id) !== win) return;
      if (win.closed) {
        opening.delete(id);
        return;
      }
      let ready = false;
      try {
        ready =
          win.location.pathname === "/floating.html" &&
          win.document.body &&
          win.document.readyState === "complete";
      } catch {
        /* Wait for the WebView2 navigation to finish. */
      }
      if (!ready) {
        if (++tries < 150) {
          setTimeout(start, 40);
          return;
        }
        opening.delete(id);
        win.close();
        notify("独立窗口加载失败，原面板已保留");
        return;
      }
      opening.delete(id);
      const info = { win };
      floats.set(id, info);
      const doc = win.document,
        pane = elements.get(id);
      doc.title = names[id] + " · Workbench";
      doc.body.className = "floating " + document.body.className.replace(/\bdraggingPane\b/g, "").trim();
      const top = node("div", "dockStrip floatTitle");
      top.innerHTML =
        icons[symbols[id]] +
        names[id] +
        '<span class="grow"></span>' +
        paneActions(id) +
        button("dockBack", "收回主窗口", "PanelBottom");
      top.querySelector('[data-action="dockBack"]').onclick = (e) => {
        e.stopPropagation();
        dockBack(id);
      };
      doc.body.append(top, pane);
      pane.hidden = false;
      pane.classList.add("solo");
      try {
        info.cleanup = attachWindow(win, id);
      } catch (error) {
        dockBack(id);
        notify("无法打开独立窗口 · " + error.message);
        return;
      }
      win.addEventListener("pagehide", () => dockBack(id), { once: true });
      if (!timer)
        timer = setInterval(() => {
          for (const [key, info] of floats) if (info.win.closed) dockBack(key);
          if (!floats.size) {
            clearInterval(timer);
            timer = null;
          }
        }, 350);
      zoom = "";
      refresh();
    };
    setTimeout(start, 20);
  }
  function closeWindows() {
    for (const win of opening.values()) if (!win.closed) win.close();
    opening.clear();
    for (const id of [...floats.keys()]) dockBack(id, false);
  }
  function zone(e, dragId = gesture?.id) {
    const rect = area.getBoundingClientRect(),
      shellRect = shell.getBoundingClientRect();
    let x = e.clientX - rect.left,
      y = e.clientY - rect.top;
    if (e.clientX < -4 || e.clientY < -4 || e.clientX > innerWidth + 4 || e.clientY > innerHeight + 4)
      return dragId === "files" ? null : { out: true };
    const custom = shellZone?.(e, dragId);
    if (custom) return custom.cancel ? null : custom;
    if (dragId === "files") return null;
    // When the cursor slides slightly onto the outer file sidebar beside the
    // docking area, snap cleanly to the adjacent workspace edge instead of
    // dropping the preview or covering the folder panel.
    if (y >= 0 && y <= rect.height && (x < 0 || x > rect.width) && rect.width > 0) {
      x = Math.max(1, Math.min(rect.width - 1, x));
    }
    const ox = rect.left - shellRect.left,
      oy = rect.top - shellRect.top;
    for (const [target, r] of regions) {
      if (r.width <= 0 || r.height <= 0) continue;
      const rx = (x - r.x) / r.width,
        ry = (y - r.y) / r.height;
      if (rx < 0 || rx > 1 || ry < 0 || ry > 1) continue;
      if (dragId && target === dragId && group(tree(), target)?.tabs.length === 1) return null;
      const where = zoneAt(rx, ry),
        preview = { x: r.x + ox, y: r.y + oy, width: r.width, height: r.height };
      if (where === "left" || where === "right") {
        const ratio = dragId ? splitRatio(dragId, target, where) : 0.5;
        const frac = where === "left" ? ratio : 1 - ratio;
        preview.width = Math.round(r.width * frac);
        if (where === "right") preview.x += r.width - preview.width;
      } else if (where !== "center") {
        preview.height /= 2;
        if (where === "bottom") preview.y += preview.height;
      }
      return { where, target, preview };
    }
    return null;
  }
  function start(e) {
    if (e.button !== 0 || !e.isPrimary || gesture || !canChange()) return;
    const el = e.target?.closest?.(".dockDivider,[data-drag]");
    if (!el || e.target?.closest?.(".dockControl") || (!nav.contains(el) && !chrome.contains(el) && !shell.contains(el))) return;
    skipClick = null;
    gesture = { el, pointer: e.pointerId, id: el.dataset.drag, x: e.clientX, y: e.clientY };
    el.setPointerCapture(e.pointerId);
  }
  let dragFrame = 0;
  function drag(e) {
    if (!gesture || gesture.pointer !== e.pointerId) return;
    const { el, id, x, y } = gesture;
    if (!id) {
      const rect = area.getBoundingClientRect(),
        h = el.axis === "x";
      const span = h ? el.rect.width : el.rect.height;
      if (span <= 0) return;
      const pos = h ? e.clientX - rect.left - el.rect.x : e.clientY - rect.top - el.rect.y;
      el.split.ratio = Math.max(0.08, Math.min(0.92, pos / span));
      if (!dragFrame) {
        dragFrame = requestAnimationFrame(() => {
          dragFrame = 0;
          draw();
        });
      }
      return;
    }
    if (!gesture.moving) {
      if (Math.hypot(e.clientX - x, e.clientY - y) < 6) return;
      gesture.moving = true;
      document.body.classList.add("draggingPane");
    }
    const dest = zone(e, id);
    hint.hidden = !dest;
    if (!dest) return;
    box(hint, dest.preview || { x: 0, y: 0, width: shell.clientWidth, height: 46 });
    const label = dest.label
      ? dest.label
      : dest.out
        ? names[id] + " · 拖出为独立窗口"
        : dest.where === "center"
          ? names[id] + " · 与「" + names[dest.target] + "」合并为标签"
          : names[id] + " · 放到「" + names[dest.target] + "」" + zoneNames[dest.where];
    hint.textContent = "";
    hint.setAttribute("aria-label", label);
  }
  function persistSize(el) {
    if (transient && el.split === transient && transient.axis === "y") {
      localStorage.setItem("--height", String(Math.round(area.clientHeight * (1 - el.split.ratio))));
    } else save(tree());
  }
  function end(e) {
    if (!gesture || gesture.pointer !== e.pointerId) return;
    const { el, id, moving } = gesture;
    cancel();
    if (!canChange()) return;
    if (!id) {
      if (dragFrame) {
        cancelAnimationFrame(dragFrame);
        dragFrame = 0;
        draw();
      }
      persistSize(el);
      return;
    }
    if (!moving) return;
    skipClick = e.pointerId;
    setTimeout(() => (skipClick = null), 0);
    const dest = zone(e, id);
    if (dest?.shell) shellDrop?.(id, dest);
    else if (dest?.out) {
      if (id !== "files") {
        shellDrop?.(id, { out: true });
        pop(id, e.screenX, e.screenY);
      }
    } else if (dest) {
      shellDrop?.(id, { toWorkspace: true, target: dest.target, where: dest.where });
      move(id, dest.target, dest.where);
    }
  }
  nav.addEventListener("pointerdown", start);
  chrome.addEventListener("pointerdown", start);
  shell.addEventListener("pointerdown", start);
  document.addEventListener("pointermove", drag, true);
  document.addEventListener("pointerup", end, true);
  document.addEventListener("pointercancel", cancel, true);
  window.addEventListener("blur", cancel);
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && gesture) cancel();
    },
    true,
  );
  document.addEventListener(
    "click",
    (e) => {
      if (skipClick != null && e.detail) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      const b = e.target?.closest?.("[data-dock]");
      if (!b || !canChange()) return;
      e.stopPropagation();
      const id = b.closest("[data-drag]").dataset.drag;
      switch (b.dataset.dock) {
        case "zoom":
          maximize(id);
          break;
        case "close":
          hide(id);
          break;
        case "out":
          pop(id);
          break;
        case "tab": {
          const t = tree(),
            g = group(t, id);
          if (g && g.active !== id) {
            g.active = id;
            save(t);
            refresh();
          }
          break;
        }
      }
    },
    true,
  );
  chrome.ondblclick = (e) => {
    const divider = e.target?.closest?.(".dockDivider");
    if (divider?.split && canChange()) {
      divider.split.ratio = 0.5;
      persistSize(divider);
      draw();
      return;
    }
    const title = e.target?.closest?.(".dockStrip");
    if (!title || e.target?.closest?.(".dockControl") || !canChange()) return;
    maximize(title.dataset.drag);
  };
  chrome.addEventListener(
    "wheel",
    (e) => {
      const stripTabs = e.target?.closest?.(".dockTabs");
      if (!stripTabs || stripTabs.scrollWidth <= stripTabs.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        stripTabs.scrollLeft += e.deltaY;
      }
    },
    { passive: false },
  );
  chrome.onkeydown = (e) => {
    const el = e.target;
    if (!el.split || !canChange()) return;
    const d = el.axis === "x" ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 };
    if (!d[e.key]) return;
    e.preventDefault();
    el.split.ratio = Math.min(0.92, Math.max(0.08, el.split.ratio + d[e.key] * 0.04));
    persistSize(el);
    draw();
  };
  new ResizeObserver(draw).observe(area);
  const navButton = (id, a, label = names[id]) =>
    button(a, label, id === "git" ? "GitBranch" : symbols[id], "sceneButton", label + " · 拖动到面板边缘分屏，中央合并", id).replace(
      "<button ",
      '<button data-drag="' + id + '" ',
    );
  nav.innerHTML =
    navButton("source", "scene") +
    navButton("git", "scene") +
    navButton("shell", "shell") +
    navButton("build", "scene") +
    navButton("transfer", "scene") +
    '<div class="scenePair">' +
    navButton("serial", "scene") +
    button("serial", "", "PanelBottom", "quick", "快速连接或在下方显示串口") +
    "</div>" +
    '<span class="grow"></span>';
  return {
    select,
    show,
    hide,
    maximize,
    move,
    pop,
    visible,
    floating: (id) => floats.has(id),
    projectChanged,
    draw,
    get scene() {
      return scene;
    },
    get zoom() {
      return zoom;
    },
    temporary: (id) => !!transient && !group(base(), id) && !floats.has(id),
    snapshot: () => ({
      scene,
      zoom,
      active: [...regions.keys()],
      transient: transient && structuredClone(transient),
    }),
    restore(s) {
      scene = s?.scene || "source";
      zoom = s?.zoom || "";
      transient = s?.transient || null;
      for (const id of s?.active || []) {
        const g = group(tree(), id);
        if (g) g.active = id;
      }
      draw();
    },
    reset() {
      zoom = "";
      transient = null;
      closeWindows();
      save(null);
      refresh();
    },
    dispose: closeWindows,
  };
}
