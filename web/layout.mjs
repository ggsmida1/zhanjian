// A layout contains pane names and geometry only. Sessions and models never live here.
export const scenes = ["source", "build", "transfer", "flash", "serial", "shell"];
export const toolPanes = ["files", "git", "shell"];
export const panes = ["source", "files", "git", "shell", "build", "transfer", "flash", "serial"];
export const zones = ["left", "right", "top", "bottom", "center"];
export const leaf = (id) => ({ tabs: [id], active: id });
export const split = (axis, a, b, ratio = 0.5) => ({ axis, a, b, ratio });
export const defaultLayout = (scene) =>
  scene === "source"
    ? split("x", leaf("source"), leaf("files"), 0.78)
    : scene === "git"
      ? split("x", leaf("source"), leaf("git"), 0.72)
      : leaf(scene);

export function validateLayout(tree) {
  const seen = new Set();
  function valid(t, depth) {
    if (!t || depth >= panes.length || typeof t !== "object") return false;
    if ("tabs" in t) {
      if (!Array.isArray(t.tabs)) return false;
      if (!t.tabs.includes(t.active) || t.tabs.length > panes.length) return false;
      return t.tabs.every((id) => {
        if (!panes.includes(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }
    return (
      !("original" in t) &&
      ["x", "y"].includes(t.axis) &&
      Number.isFinite(t.ratio) &&
      t.ratio > 0 &&
      t.ratio < 1 &&
      valid(t.a, depth + 1) &&
      valid(t.b, depth + 1)
    );
  }
  return valid(tree, 0);
}
export function group(t, id) {
  if (!t) return null;
  if (t.tabs) return t.tabs.includes(id) ? t : null;
  return group(t.a, id) || group(t.b, id);
}
export function remove(t, id) {
  if (!t) return null;
  if (t.tabs) {
    const tabs = t.tabs.filter((x) => x !== id);
    return tabs.length ? { tabs, active: t.active === id ? tabs[0] : t.active } : null;
  }
  const a = remove(t.a, id),
    b = remove(t.b, id);
  return a && b ? split(t.axis, a, b, t.ratio) : a || b;
}
function firstPane(t) {
  if (!t) return null;
  return t.tabs ? t.tabs[0] : firstPane(t.a) || firstPane(t.b);
}
export function slotOf(tree, id) {
  if (!tree) return null;
  const g = group(tree, id);
  if (!g) return null;
  if (g.tabs.length > 1) {
    const idx = g.tabs.indexOf(id);
    const target = g.tabs[idx > 0 ? idx - 1 : 1];
    return { target, zone: "center", ratio: 0.5, insertIndex: idx };
  }
  function findParent(t) {
    if (!t || t.tabs) return null;
    if (t.a.tabs && t.a.tabs.length === 1 && t.a.tabs[0] === id) {
      const target = firstPane(t.b);
      return target ? { target, zone: t.axis === "x" ? "left" : "top", ratio: t.ratio, insertIndex: -1 } : null;
    }
    if (t.b.tabs && t.b.tabs.length === 1 && t.b.tabs[0] === id) {
      const target = firstPane(t.a);
      return target ? { target, zone: t.axis === "x" ? "right" : "bottom", ratio: t.ratio, insertIndex: -1 } : null;
    }
    return findParent(t.a) || findParent(t.b);
  }
  return findParent(tree);
}
export function place(tree, id, target, zone, ratio = 0.5, insertIndex = -1) {
  if (!panes.includes(id) || !zones.includes(zone)) return tree;
  if (!tree) return leaf(id);
  const dest = group(tree, target);
  if (!dest) return tree;
  if (zone === "center" && dest.tabs.includes(id)) {
    const fromIdx = dest.tabs.indexOf(id);
    if (insertIndex < 0) {
      if (dest.active === id) return tree;
      const activate = (t) =>
        t.tabs ? (t === dest ? { tabs: [...t.tabs], active: id } : t) : split(t.axis, activate(t.a), activate(t.b), t.ratio);
      return activate(tree);
    }
    const nextTabs = dest.tabs.filter((x) => x !== id);
    const toIdx = Math.min(dest.tabs.length, insertIndex);
    const adjusted = toIdx > fromIdx ? toIdx - 1 : toIdx;
    nextTabs.splice(Math.max(0, Math.min(nextTabs.length, adjusted)), 0, id);
    const replaceGroup = (t) =>
      t.tabs ? (t === dest ? { tabs: nextTabs, active: id } : t) : split(t.axis, replaceGroup(t.a), replaceGroup(t.b), t.ratio);
    return replaceGroup(tree);
  }
  if (target === id) {
    target = dest.tabs.find((x) => x !== id);
    if (!target) return tree;
  }
  const root = remove(tree, id);
  const insert = (t) => {
    if (!t.tabs) return split(t.axis, insert(t.a), insert(t.b), t.ratio);
    if (!t.tabs.includes(target)) return t;
    if (zone === "center") {
      const nextTabs = [...t.tabs];
      const idx = insertIndex < 0 ? nextTabs.length : Math.max(0, Math.min(nextTabs.length, insertIndex));
      nextTabs.splice(idx, 0, id);
      return { tabs: nextTabs, active: id };
    }
    const first = zone === "left" || zone === "top";
    const axis = zone === "left" || zone === "right" ? "x" : "y";
    return split(axis, first ? leaf(id) : t, first ? t : leaf(id), ratio);
  };
  return insert(root);
}
export function zoneAt(x, y) {
  const edges = [x, 1 - x, y, 1 - y];
  const d = Math.min(...edges);
  return d > 0.27 ? "center" : zones[edges.indexOf(d)];
}
export function halves(rect, axis, fraction) {
  const dim = axis === "x" ? "width" : "height";
  const len = Math.max(0, rect[dim] - 6);
  const min = Math.min(len / 2, axis === "x" ? 215 : 125);
  const n = Math.round(Math.max(min, Math.min(len - min, len * fraction)));
  return [
    { ...rect, [dim]: n },
    { ...rect, [axis]: rect[axis] + n, [dim]: 6 },
    { ...rect, [axis]: rect[axis] + n + 6, [dim]: len - n },
  ];
}

// Match the renderer's divider widths and minimum sizes, including nested splits.
export function paneRect(tree, id, rect) {
  if (!tree || tree.tabs) return tree?.tabs.includes(id) ? rect : null;
  const [a, , b] = halves(rect, tree.axis, tree.ratio);
  return paneRect(tree.a, id, a) || paneRect(tree.b, id, b);
}
