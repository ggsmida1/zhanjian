import {
  defaultLayout,
  group,
  halves,
  leaf,
  place,
  remove,
  scenes,
  slotOf,
  split,
  toolPanes,
  validateLayout,
  zoneAt,
} from "./layout.mjs";

export const names = {
  source: "源码",
  files: "文件",
  git: "Git",
  shell: "终端",
  build: "编译",
  transfer: "传输",
  serial: "串口",
};
const symbols = {
  source: "FileCode2",
  files: "Folder",
  git: "GitGraph",
  shell: "Terminal",
  build: "Hammer",
  transfer: "ArrowLeftRight",
  serial: "Usb",
};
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
export function createDock({ icons, changed, canChange, attachWindow, notify, button, beforeHide, isHiddenPane, tabBadge }) {
  const area = document.getElementById("workspace"),
    shell = document.getElementById("workspaceShell") || area,
    chrome = document.getElementById("dockChrome");
  const hint = document.getElementById("dropHint"),
    nav = document.getElementById("tools");
  const elements = new Map([...area.querySelectorAll("[data-pane]")].map((el) => [el.dataset.pane, el]));
  const floats = new Map(),
    regions = new Map(),
    strips = new Map(),
    rememberedSlots = new Map();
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
        localStorage.setItem(storageKey(), JSON.stringify({ ...layouts, buildScene: true, unifiedPanels: true }));
      } catch {
        notify("无法保存布局，本次运行内仍然有效");
      }
    }
  }
  const visible = (id) => floats.has(id) || regions.has(id);
  const inTree = (id) => floats.has(id) || !!group(currentTree(), id);
  // Dividers resize the original tree even when some panes are floating or temporarily hidden.
  function currentTree(t = tree()) {
    if (zoom && !floats.has(zoom) && !isHiddenPane?.(zoom) && group(t, zoom)) return leaf(zoom);
    if (!floats.size && !isHiddenPane) return t;
    if (t.tabs) {
      const tabs = t.tabs.filter((id) => !floats.has(id) && !isHiddenPane?.(id));
      return tabs.length ? { tabs, active: tabs.includes(t.active) ? t.active : tabs[0] } : null;
    }
    const a = currentTree(t.a),
      b = currentTree(t.b);
    return a && b ? { ...t, a, b, original: t } : a || b;
  }
  function paneActions(id) {
    if (id === "git") return button("refresh", "", "RefreshCw", "dockControl", "刷新 Git");
    if (id === "files")
      return '<small class="ellipsis nameHint" role="status"></small>' + button("refresh", "", "RefreshCw", "dockControl", "刷新文件树");
    return "";
  }
  function strip(t) {
    const id = t.active;
    const header = node("div", "dockStrip");
    header.dataset.drag = id;
    const tabs = node("div", "dockTabs");
    tabs.innerHTML = t.tabs
      .map((k) => {
        const badgeInfo = tabBadge?.(k);
        const badge = badgeInfo?.label
          ? '<span class="dockTabBadge' + (badgeInfo.alert ? " bad" : "") + '">' + badgeInfo.label + "</span>"
          : "";
        return (
          '<button type="button" data-drag="' +
          k +
          '" data-dock="tab" aria-pressed="' +
          (k === id) +
          '" class="' +
          (k === id ? "on" : "") +
          '" title="拖动可调整顺序、合并或拆分，双击放大或恢复">' +
          icons[symbols[k]] +
          "<span>" +
          names[k] +
          "</span>" +
          badge +
          "</button>"
        );
      })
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
    strips.clear();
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
      const compact = !zoom && t.tabs.length === 1 && id === "source";
      const h = compact ? 0 : 32;
      if (h) {
        const header = add("tabs-" + t.tabs.join("-") + "-" + id + (zoom ? "-zoom" : ""), () => strip(t), {
          ...r,
          height: h,
        });
        strips.set(id, { el: header, group: t });
        if (!old.has(id)) header.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      regions.set(id, r);
      pane.hidden = false;
      pane.classList.toggle("solo", t === root && t.tabs.length === 1);
      pane.classList.toggle("headless", h === 0);
      box(pane, { ...r, y: r.y + h, height: Math.max(0, r.height - h) });
    }
    walk(root, { x: 0, y: 0, width: area.clientWidth, height: area.clientHeight }, "");
    for (const el of [...chrome.children]) if (!keep.has(el)) el.remove();
    for (const [id, pane] of elements) {
      if (!visible(id) && !pane.hidden) {
        beforeHide?.(pane);
        pane.hidden = true;
      }
    }
    area.classList.toggle("multiple", !!root && (!root.tabs || root.tabs.length > 1));
    area.classList.toggle("emptyDock", !root);
    for (const el of nav.querySelectorAll("[data-drag]")) {
      const id = el.dataset.drag;
      if (el.dataset.action !== "scene") {
        const open = visible(id) && scene !== id;
        const mergedHidden = !open && scene !== id && !!group(root, id);
        el.classList.toggle("on", open);
        el.classList.toggle("pinned", mergedHidden);
        el.setAttribute("aria-pressed", String(open));
      } else {
        el.classList.toggle("on", id === scene);
        el.classList.toggle("pinned", !toolPanes.includes(id) && visible(id) && id !== scene);
        el.setAttribute("aria-pressed", String(id === scene));
      }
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
  function migrateLegacySource() {
    let t = layouts.source || leaf("source");
    let legacyLeft = false;
    let legacyGitDock = "workspace";
    let legacyGitOpen = true;
    try {
      legacyLeft = JSON.parse(localStorage.getItem("left") || "false") === true;
      legacyGitDock = JSON.parse(localStorage.getItem("gitDock") || '"workspace"');
      legacyGitOpen = JSON.parse(localStorage.getItem("gitSideOpen") || "true") !== false;
    } catch {
      /* Ignore unreadable legacy preferences. */
    }
    if (!group(t, "files")) {
      t = place(t, "files", "source", legacyLeft ? "left" : "right", legacyLeft ? 0.22 : 0.78);
    }
    if (!group(t, "git")) {
      if (legacyGitDock === "in-files") {
        t = place(t, "git", "files", "center");
        const g = group(t, "files");
        if (g) g.active = "files";
      } else if (legacyGitOpen) {
        if (legacyGitDock === "right-outer" || legacyGitDock === "after-files") {
          t = place(t, "git", "files", "right", 0.5);
        } else if (legacyGitDock === "right-inner" || legacyGitDock === "before-files") {
          t = place(t, "git", "files", "left", 0.5);
        } else if (legacyGitDock === "left-outer") {
          t = place(t, "git", "files", "left", 0.5);
        } else if (legacyGitDock === "left-inner") {
          t = place(t, "git", "files", "right", 0.5);
        }
      }
    }
    return t;
  }
  function projectChanged(key) {
    cancel();
    closeWindows();
    rememberedSlots.clear();
    project = key;
    scene = "source";
    zoom = "";
    transient = null;
    layouts = {};
    try {
      const saved = key && JSON.parse(localStorage.getItem(storageKey()));
      for (const k of scenes) {
        if (k === "shell" && !saved?.unifiedPanels) continue;
        if (!validateLayout(saved?.[k])) continue;
        const savedLayout = saved.buildScene ? saved[k] : remove(saved[k], "build");
        if (savedLayout) layouts[k] = savedLayout;
      }
      if (saved && !saved.unifiedPanels) {
        layouts.source = migrateLegacySource(saved);
      }
    } catch {
      /* Damaged layout data must not block project startup. */
    }
    draw();
  }
  function splitRatio(id, target, where) {
    if ((id === "git" || id === "files") && target === "source" && (where === "left" || where === "right")) {
      const targetW = regions.get(target)?.width || area.clientWidth || 1000;
      const desired =
        id === "files"
          ? parseFloat(getComputedStyle(document.body).getPropertyValue("--side")) || 260
          : parseFloat(getComputedStyle(document.body).getPropertyValue("--git-side")) || 300;
      const frac = Math.min(0.36, Math.max(0.16, desired / Math.max(1, targetW)));
      return where === "left" ? frac : 1 - frac;
    }
    if (id === "shell" && target === "source" && where === "bottom") {
      const h = Number(localStorage.getItem("--height"));
      const targetH = regions.get(target)?.height || area.clientHeight || 600;
      return h ? Math.max(0.28, Math.min(0.84, 1 - h / Math.max(1, targetH))) : 0.66;
    }
    return 0.5;
  }
  function defaultToolPlacement(t, id) {
    const hasSource = !!group(t, "source");
    if (id === "shell") {
      return hasSource
        ? place(t, "shell", "source", "bottom", splitRatio("shell", "source", "bottom"))
        : split("y", t, leaf("shell"), 0.66);
    }
    if (id === "git") {
      const targetW = area.clientWidth || 1000;
      const gitW = parseFloat(getComputedStyle(document.body).getPropertyValue("--git-side")) || 300;
      const frac = Math.min(0.32, Math.max(0.2, gitW / Math.max(1, targetW)));
      return split("x", t, leaf("git"), 1 - frac);
    }
    // id === "files"
    return hasSource
      ? place(t, "files", "source", "right", splitRatio("files", "source", "right"))
      : split("x", t, leaf("files"), 0.78);
  }
  function openTool(id) {
    if (floats.has(id)) {
      dockBack(id, false);
    }
    if (zoom && zoom !== id) zoom = "";
    // The right-hand terminal button returns from the full scene to the source dock.
    if (scene === id || (scene !== "source" && !group(tree(), id))) {
      scene = "source";
      zoom = "";
      transient = null;
    }
    const t = tree();
    const g = group(t, id);
    if (g) {
      g.active = id;
      save(t);
      refresh();
      return;
    }
    const remembered = rememberedSlots.get(id);
    let next;
    if (remembered?.target && group(t, remembered.target)) {
      next = place(t, id, remembered.target, remembered.zone, remembered.ratio, remembered.insertIndex);
    } else {
      next = defaultToolPlacement(t, id);
    }
    save(next);
    refresh();
  }
  function select(id) {
    if (!scenes.includes(id) && toolPanes.includes(id)) {
      openTool(id);
      return;
    }
    if (floats.has(id)) dockBack(id, false);
    scene = scenes.includes(id) ? id : "source";
    zoom = "";
    transient = null;
    const t = tree(),
      g = group(t, scene);
    if (g) g.active = scene;
    else transient = split("x", leaf(scene), t);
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
      transient = null;
      group(base(), id).active = id;
    } else if (toolPanes.includes(id)) {
      openTool(id);
      return;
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
    if (zoom === id) zoom = "";
    if (floats.has(id)) dockBack(id, false);
    const cur = tree();
    const savedSlot = slotOf(cur, id);
    if (savedSlot) rememberedSlots.set(id, savedSlot);
    if (transient && !group(base(), id)) transient = null;
    else {
      const t = remove(cur, id);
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
  function move(id, target, where, insertIndex = -1) {
    if (floats.has(id)) dockBack(id, false);
    zoom = "";
    const t = place(tree(), id, target, where, splitRatio(id, target, where), insertIndex);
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
      if (!group(tree(), id)) {
        const next = defaultToolPlacement(tree(), id);
        save(next);
      } else {
        group(tree(), id).active = id;
      }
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
      pane.classList.remove("headless");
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
    if (e.clientX < -4 || e.clientY < -4 || e.clientX > innerWidth + 4 || e.clientY > innerHeight + 4) {
      return { out: true };
    }
    // 1. Check every visible .dockStrip header for exact tab-slot insertion & in-group tab reordering.
    for (const [, info] of strips) {
      const stripEl = info.el;
      const headR = stripEl.getBoundingClientRect();
      if (headR.width <= 0 || headR.height <= 0) continue;
      if (e.clientY < headR.top - 4 || e.clientY > headR.bottom + 4) continue;
      const actionsLeft = stripEl.querySelector(".dockControl")?.getBoundingClientRect().left ?? headR.right - 6;
      if (e.clientX < headR.left - 2 || e.clientX > headR.right + 2) continue;
      const tabBtns = [...stripEl.querySelectorAll('.dockTabs [data-dock="tab"]')];
      if (!tabBtns.length) continue;
      const rects = tabBtns.map((b) => b.getBoundingClientRect());
      let insertIndex = rects.length;
      for (let i = 0; i < rects.length; i++) {
        if (e.clientX < rects[i].left + rects[i].width / 2) {
          insertIndex = i;
          break;
        }
      }
      const tabs = info.group.tabs;
      const curIdx = dragId ? tabs.indexOf(dragId) : -1;
      if (curIdx !== -1) {
        if (tabs.length === 1) return null;
        if (insertIndex === curIdx || insertIndex === curIdx + 1) return null;
      }
      let preview;
      const slotH = Math.max(22, headR.height - 6);
      const slotY = headR.top - shellRect.top + 3;
      if (insertIndex === rects.length) {
        const lastR = rects[rects.length - 1];
        const slotX = Math.min(lastR.right + 4, Math.max(headR.left + 4, actionsLeft - 52));
        const slotW = Math.max(44, Math.min(72, actionsLeft - slotX - 4));
        preview = { x: slotX - shellRect.left, y: slotY, width: slotW, height: slotH };
      } else if (insertIndex === 0) {
        const firstR = rects[0];
        const slotW = Math.min(48, Math.max(28, Math.round(firstR.width * 0.55)));
        preview = { x: Math.max(headR.left + 2, firstR.left) - shellRect.left, y: slotY, width: slotW, height: slotH };
      } else {
        const leftR = rects[insertIndex - 1];
        const rightR = rects[insertIndex];
        const midX = (leftR.right + rightR.left) / 2;
        const slotW = 36;
        preview = { x: Math.max(headR.left + 2, midX - slotW / 2) - shellRect.left, y: slotY, width: slotW, height: slotH };
      }
      const label =
        curIdx !== -1
          ? names[dragId] + " · 调整标签顺序"
          : names[dragId] + " · 合并到「" + names[info.group.active] + "」标签栏";
      return { where: "center", target: info.group.active, insertIndex, preview, label };
    }
    // 2. Check pane bodies for edge splits and cross-group center merges.
    if (y >= 0 && y <= rect.height && (x < 0 || x > rect.width) && rect.width > 0) {
      x = Math.max(1, Math.min(rect.width - 1, x));
    }
    const ox = rect.left - shellRect.left,
      oy = rect.top - shellRect.top;
    const cur = currentTree();
    for (const [target, r] of regions) {
      if (r.width <= 0 || r.height <= 0) continue;
      const rx = (x - r.x) / r.width,
        ry = (y - r.y) / r.height;
      if (rx < 0 || rx > 1 || ry < 0 || ry > 1) continue;
      const g = group(cur, target);
      if (dragId && g?.tabs.includes(dragId) && g.tabs.length === 1) return null;
      const where = zoneAt(rx, ry);
      if (where === "center" && dragId && g?.tabs.includes(dragId)) return null;
      const preview = { x: r.x + ox, y: r.y + oy, width: r.width, height: r.height };
      if (where === "left" || where === "right") {
        const ratio = dragId ? splitRatio(dragId, target, where) : 0.5;
        const frac = where === "left" ? ratio : 1 - ratio;
        preview.width = Math.round(r.width * frac);
        if (where === "right") preview.x += r.width - preview.width;
      } else if (where !== "center") {
        const ratio = dragId ? splitRatio(dragId, target, where) : 0.5;
        const frac = where === "top" ? ratio : 1 - ratio;
        preview.height = Math.round(r.height * frac);
        if (where === "bottom") preview.y += r.height - preview.height;
      }
      return { where, target, insertIndex: -1, preview };
    }
    return null;
  }
  function start(e) {
    if (e.button !== 0 || !e.isPrimary || gesture || !canChange()) return;
    const el = e.target?.closest?.(".dockDivider,[data-drag]");
    if (!el || e.target?.closest?.(".dockControl") || (!nav.contains(el) && !chrome.contains(el))) return;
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
    if (dest?.out) pop(id, e.screenX, e.screenY);
    else if (dest) move(id, dest.target, dest.where, dest.insertIndex ?? -1);
  }
  nav.addEventListener("pointerdown", start);
  chrome.addEventListener("pointerdown", start);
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
  const navButton = (id, a, cls = "sceneButton", label = names[id]) =>
    button(
      a,
      label,
      id === "git" ? "GitBranch" : symbols[id],
      cls,
      label + (a !== "scene" ? " · 点击展开/收起，拖动到任意面板合并或分屏"
        : id === "shell" ? " · 打开终端工作区，复用当前工程会话" : " · 拖动到面板边缘分屏，中央合并"),
      id,
    ).replace("<button ", '<button data-drag="' + id + '" ');
  nav.innerHTML =
    navButton("source", "scene") +
    navButton("build", "scene") +
    navButton("transfer", "scene") +
    '<div class="scenePair">' +
    navButton("serial", "scene") +
    button("serial", "", "PanelBottom", "quick", "快速连接或在下方显示串口") +
    "</div>" +
    navButton("shell", "scene") +
    '<span class="grow"></span>' +
    '<div class="toolToggles" role="group" aria-label="自由面板开关">' +
    navButton("files", "panelToggle", "toolToggle") +
    navButton("git", "panelToggle", "toolToggle") +
    navButton("shell", "shell", "toolToggle") +
    "</div>";
  return {
    select,
    openTool,
    show,
    hide,
    maximize,
    move,
    pop,
    visible,
    inTree,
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
      scene = scenes.includes(s?.scene) ? s.scene : "source";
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
      rememberedSlots.clear();
      closeWindows();
      save(null);
      refresh();
    },
    dispose: closeWindows,
  };
}
