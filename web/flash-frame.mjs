// Keep the grip and resize handles outside the native HWND. The saved geometry
// is in CSS pixels; only IPC converts the final content rectangle to device pixels.
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
const minWidth = 246;
const minHeight = 136;

export function createFlashFrame(space, icons, changed) {
  const frame = space.querySelector(".flashFrame");
  const host = frame.querySelector(".flashHost");
  const title = document.createElement("div");
  title.className = "flashGrip";
  title.innerHTML =
    '<div class="flashMove" tabindex="0" data-edge="move" title="拖动窗口 · 双击铺满或还原 · 方向键移动，Shift + 方向键调整大小">' +
    icons.GripHorizontal +
    '<span class="ellipsis"></span><small></small></div>' +
    '<button type="button" title="恢复默认大小和位置" aria-label="恢复默认大小和位置">' +
    icons.RotateCcw +
    '</button><button type="button"></button>';
  frame.prepend(title);
  const [reset, expand] = title.querySelectorAll("button");
  const move = title.querySelector(".flashMove");
  for (const edge of ["n", "ne", "e", "se", "s", "sw", "w", "nw"]) {
    const handle = document.createElement("div");
    handle.className = "flashEdge";
    handle.dataset.edge = edge;
    frame.append(handle);
  }
  let id = "",
    fixed,
    saved = {},
    box,
    drag;
  const key = (toolId = id) => "flash.window.v1." + toolId;
  function read(toolId) {
    try {
      return JSON.parse(localStorage.getItem(key(toolId)));
    } catch {
      return null;
    }
  }
  const size = () => ({ width: space.clientWidth, height: space.clientHeight });
  function layout() {
    if (!id) return;
    const { width: w, height: h } = size();
    if (!w || !h) return;
    const margin = parseFloat(getComputedStyle(frame).paddingBottom);
    const naturalW = fixed ? Math.ceil(fixed[0] / devicePixelRatio) + 2 * margin : Math.round(w * 0.9);
    const naturalH = fixed
      ? Math.ceil(fixed[1] / devicePixelRatio) + title.offsetHeight + margin
      : Math.round(h * 0.9);
    const custom = saved.full ? { width: w, height: h, x: 0, y: 0 } : saved;
    const width = clamp(custom.width ?? naturalW, Math.min(minWidth, w), w);
    const height = clamp(custom.height ?? naturalH, Math.min(minHeight, h), h);
    const x = clamp(custom.x ?? Math.round((w - width) / 2), 0, w - width);
    const y = clamp(custom.y ?? Math.round((h - height) / 2), 0, h - height);
    box = { x, y, width, height };
    Object.assign(frame.style, { left: x + "px", top: y + "px", width: width + "px", height: height + "px" });
    title.querySelector("small").textContent = width + " × " + height;
    frame.classList.toggle("full", !!saved.full);
    const label = saved.full ? "还原窗口" : "铺满面板";
    if (expand.title !== label) {
      expand.title = label;
      expand.setAttribute("aria-label", label);
      expand.innerHTML = saved.full ? icons.Minimize2 : icons.Maximize2;
    }
    changed();
  }
  function store() {
    try {
      localStorage.setItem(key(), JSON.stringify(saved));
    } catch {
      /* Retain current geometry in memory. */
    }
  }
  function set(tool, size) {
    if (id !== tool?.id) {
      cancel();
      id = tool?.id || "";
      frame.classList.toggle("active", !!id);
      saved = {};
      frame.removeAttribute("style");
      host.scrollTop = host.scrollLeft = 0;
      if (!id) return;
      const data = read(id);
      if (data) {
        for (const k of ["x", "y", "width", "height"]) if (Number.isFinite(data[k])) saved[k] = data[k];
        saved.full = data.full === true;
      }
      move.querySelector("span").textContent = tool.name;
    }
    fixed = size;
    layout();
  }
  function command(op) {
    if (!id) return;
    cancel();
    if (op === "Full") saved = { ...saved, full: !saved.full };
    else if (op === "Center") saved = { width: saved.width, height: saved.height };
    else if (op === "Reset") {
      saved = {};
      host.scrollTop = host.scrollLeft = 0;
    }
    layout();
    store();
  }
  function adjust(start, edge, dx, dy) {
    const { width: w, height: h } = size();
    let { x, y, width, height } = start;
    if (edge === "move") {
      x += dx;
      y += dy;
    } else {
      if (edge.includes("w")) {
        const d = clamp(dx, -x, Math.max(0, width - minWidth));
        x += d;
        width -= d;
      }
      if (edge.includes("n")) {
        const d = clamp(dy, -y, Math.max(0, height - minHeight));
        y += d;
        height -= d;
      }
      if (edge.includes("e")) width = Math.min(width + dx, w - x);
      if (edge.includes("s")) height = Math.min(height + dy, h - y);
    }
    saved = { x, y, width, height };
    layout();
    saved = { ...box };
  }
  function finish() {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.node.hasPointerCapture(d.pointer)) d.node.releasePointerCapture(d.pointer);
    frame.classList.remove("adjusting");
  }
  function cancel() {
    if (!drag) return;
    saved = drag.original;
    finish();
    layout();
  }
  frame.addEventListener("pointerdown", (e) => {
    const node = e.target.closest("[data-edge]");
    if (!node || !id || e.button !== 0 || saved.full || !e.isPrimary || drag) return;
    node.setPointerCapture(e.pointerId);
    drag = {
      node,
      pointer: e.pointerId,
      edge: node.dataset.edge,
      original: saved,
      start: box,
      x: e.clientX,
      y: e.clientY,
    };
    frame.classList.add("adjusting");
  });
  frame.addEventListener("pointermove", (e) => {
    if (e.pointerId !== drag?.pointer) return;
    adjust(drag.start, drag.edge, Math.round(e.clientX - drag.x), Math.round(e.clientY - drag.y));
  });
  frame.addEventListener("pointerup", (e) => {
    if (e.pointerId !== drag?.pointer) return;
    finish();
    store();
  });
  for (const event of ["lostpointercapture", "pointercancel"]) frame.addEventListener(event, cancel);
  window.addEventListener("blur", cancel);
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && drag) {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    },
    true,
  );
  move.onkeydown = (e) => {
    if (e.key === "Enter") return command("Full");
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!dir || saved.full) return;
    e.preventDefault();
    adjust(box, e.shiftKey ? "se" : "move", dir[0] * 10, dir[1] * 10);
    store();
  };
  reset.onclick = () => command("Reset");
  move.ondblclick = expand.onclick = () => command("Full");
  new ResizeObserver(layout).observe(space);
  window.addEventListener("resize", layout);
  return { set, command, full: (toolId) => (toolId === id ? !!saved.full : read(toolId)?.full === true) };
}
