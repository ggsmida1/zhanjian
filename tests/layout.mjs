import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultLayout,
  panes,
  zones,
  group,
  halves,
  leaf,
  paneRect,
  place,
  remove,
  split,
  validateLayout,
  zoneAt,
} from "../web/layout.mjs";

test("dock beside source and split just the right-hand side", () => {
  const tree = place(leaf("source"), "serial", "source", "right");
  tree.ratio = 0.62;
  const nested = place(tree, "build", "serial", "bottom");
  assert.deepEqual(nested, split("x", leaf("source"), split("y", leaf("serial"), leaf("build")), 0.62));
  assert.deepEqual(remove(nested, "build"), tree);
  const combined = place(nested, "build", "serial", "center");
  assert.deepEqual(group(combined, "serial"), { tabs: ["serial", "build"], active: "build" });
  assert.deepEqual(place(combined, "build", "build", "bottom"), nested);
  assert.deepEqual(remove(remove(combined, "serial"), "build"), leaf("source"));
  assert.deepEqual(remove(leaf("source"), "source"), null);
});

test("all docking targets keep every pane unique and leave prior trees intact", () => {
  let t = defaultLayout("git");
  for (const id of panes) if (!group(t, id)) t = place(t, id, "source", "bottom");
  for (const zone of zones)
    for (const target of panes)
      for (const pane of panes) {
        const before = structuredClone(t);
        const result = place(t, pane, target, zone);
        assert.deepEqual(t, before);
        assert.ok(validateLayout(result));
        for (const id of panes) assert.ok(group(result, id));
        t = result;
      }
});

test("reject broken or duplicate panes and invalid saved dimensions", () => {
  const source = leaf("source"),
    serial = leaf("serial");
  for (const t of [
    null,
    {},
    leaf("unknown"),
    { tabs: ["build"], active: "serial" },
    { tabs: ["source", "source"], active: "source" },
    split("x", source, source),
    split("z", source, serial),
    split("y", source, serial, 0),
    split("x", source, serial, NaN),
    split("y", source, serial, 1.1),
    split("x", source, serial, "0.5"),
  ]) {
    assert.equal(validateLayout(t), false);
  }
});

test("edge hit-testing and nested rectangles respect the parent origin", () => {
  assert.deepEqual(
    [
      [0, 0.5],
      [0.99, 0.5],
      [0.5, 0.1],
      [0.5, 0.99],
      [0.5, 0.5],
    ].map(([x, y]) => zoneAt(x, y)),
    zones,
  );
  const r = { x: 300, y: 125, width: 604, height: 358 };
  for (const axis of ["x", "y"]) {
    const length = axis === "x" ? "width" : "height";
    const [a, h, b] = halves(r, axis, 0.99);
    assert.equal(a[axis], r[axis]);
    assert.equal(a[axis] + a[length], h[axis]);
    assert.equal(h[axis] + 6, b[axis]);
    assert.equal(b[axis] + b[length], r[axis] + r[length]);
    assert.equal(b[length], axis === "x" ? 215 : 125);
  }
});

test("dock preview collapses the previous split and respects nested minimum sizes", () => {
  const root = split("x", defaultLayout("source"), leaf("git"), 0.72);
  const next = place(root, "git", "files", "right");
  const bounds = { x: 8, y: 5, width: 1010, height: 640 };
  const files = halves(bounds, "x", 0.78)[2];
  assert.deepEqual(paneRect(next, "git", bounds), halves(files, "x", 0.5)[2]);
  assert.deepEqual(paneRect(next, "source", bounds), halves(bounds, "x", 0.78)[0]);
  assert.equal(paneRect(next, "shell", bounds), null);
});

test("tab insertion respects exact slot order and in-group drag reorders freely", async () => {
  const { slotOf } = await import("../web/layout.mjs");
  // [source | files] -> add git right of files -> [source | [files | git]]
  let t = defaultLayout("source");
  t = place(t, "git", "files", "right");
  // Drop files AFTER git (insertIndex = 1) -> [git, files] (not forced to [files, git]!)
  t = place(t, "files", "git", "center", 0.5, 1);
  assert.deepEqual(group(t, "git"), { tabs: ["git", "files"], active: "files" });
  // Drag shell BETWEEN git and files (insertIndex = 1) -> [git, shell, files]
  t = place(t, "shell", "git", "center", 0.5, 1);
  assert.deepEqual(group(t, "git"), { tabs: ["git", "shell", "files"], active: "shell" });
  // Reorder within same group: drag git (index 0) AFTER files (insertIndex = 3) -> [shell, files, git]
  t = place(t, "git", "git", "center", 0.5, 3);
  assert.deepEqual(group(t, "git"), { tabs: ["shell", "files", "git"], active: "git" });
  // Reorder within same group: drag files (index 1) BEFORE shell (insertIndex = 0) -> [files, shell, git]
  t = place(t, "files", "files", "center", 0.5, 0);
  assert.deepEqual(group(t, "git"), { tabs: ["files", "shell", "git"], active: "files" });
  // slotOf remembers exact index inside tab group and restores it cleanly
  const slot = slotOf(t, "shell");
  assert.deepEqual(slot, { target: "files", zone: "center", ratio: 0.5, insertIndex: 1 });
  const withoutShell = remove(t, "shell");
  assert.deepEqual(group(withoutShell, "files"), { tabs: ["files", "git"], active: "files" });
  const restored = place(withoutShell, "shell", slot.target, slot.zone, slot.ratio, slot.insertIndex);
  assert.deepEqual(group(restored, "files"), { tabs: ["files", "shell", "git"], active: "shell" });
});
