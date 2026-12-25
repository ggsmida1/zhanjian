// A layout contains pane names and geometry only. Sessions and models never live here.
export const scenes = ["source", "git", "shell", "build", "transfer", "serial"];
export const panes = [...scenes];
export const zones = ["left", "right", "top", "bottom", "center"];
export const leaf = (id) => ({ tabs: [id], active: id });
export const split = (axis, a, b, ratio = 0.5) => ({ axis, a, b, ratio });
export const defaultLayout = (scene) =>
  scene === "git" ? split("x", leaf("source"), leaf("git"), 0.72) : leaf(scene);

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
export function place(tree, id, target, zone, ratio = 0.5) {
  if (!panes.includes(id) || !zones.includes(zone)) return tree;
  if (!tree) return leaf(id);
  const dest = group(tree, target);
  if (!dest) return tree;
  if (target === id) {
    target = dest.tabs.find((x) => x !== id);
    if (!target) return tree;
  }
  const root = remove(tree, id);
  const insert = (t) => {
    if (!t.tabs) return split(t.axis, insert(t.a), insert(t.b), t.ratio);
    if (!t.tabs.includes(target)) return t;
    if (zone === "center") return { tabs: [...t.tabs, id], active: id };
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
