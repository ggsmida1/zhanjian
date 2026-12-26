import { test } from "node:test";
import assert from "node:assert/strict";
import { scanReads, textCache, cacheStats, clearAllCaches } from "../web/git-cache.mjs";

test("cache counts UTF-8 bytes and keys, evicts by access, releases only its owner", () => {
  const c = textCache(1050, 10);
  c.put("a", "文".repeat(80), 1);
  c.put("b", "B".repeat(240), 2);
  assert.equal(c.get("a"), "文".repeat(80));
  c.put("c", "C".repeat(240), 2);
  assert.equal(c.get("b"), undefined);
  assert.ok(c.bytes <= 1050);
  c.release(1);
  assert.equal(c.size, 1);
  assert.equal(c.get("c"), "C".repeat(240));
  c.release(2);
  assert.equal(c.bytes, 0);
});

test("cache bounds tiny entries, large Unicode patches and expiration without sliding TTL", t => {
  t.mock.timers.enable({apis:["Date"], now:100});
  const c = textCache(2 ** 22, 2, 5000);
  c.put("x", "文".repeat(350000), 1);
  assert.equal(c.size, 0);
  for (const key of ["a","b","c"]) c.put(key, key, 1);
  assert.equal(c.size, 2);
  assert.equal(c.get("a"), undefined);
  t.mock.timers.tick(4900);
  assert.equal(c.get("b"), "b");
  t.mock.timers.tick(100);
  assert.equal(c.get("b"), undefined);
});

test("per-scan requests share pending reads, isolate repositories, retry errors and ignore late completions", async () => {
  const a = scanReads(), b = scanReads();
  let finish;
  const p = a.commit(".", "abc", () => new Promise(resolve => { finish = resolve; }));
  assert.equal(a.commit(".", "abc", assert.fail), p);
  assert.equal(await b.commit(".", "abc", async () => "other"), "other");
  assert.equal(await a.commit("sub", "abc", async () => "sub"), "sub");
  await assert.rejects(a.commit(".", "xyz", async () => { throw Error("lost"); }), /lost/);
  assert.equal(await a.commit(".", "xyz", async () => "ok"), "ok");
  a.close();
  finish("late");
  await p;
  assert.equal(await a.commit(".", "abc", async () => "fresh"), "fresh");
  assert.equal(await b.commit(".", "abc", assert.fail), "other");
  b.close();
});

test("16 MiB commit budget is shared between scans, with no copies of oversized patches", async () => {
  const a = scanReads(), b = scanReads();
  const patch = "x".repeat(1024 * 1024);
  await a.commit(".", "old", async () => patch);
  for (let i = 0; i < 16; ++i) await b.commit(".", String(i), async () => patch);
  assert.equal(await a.commit(".", "old", async () => "miss"), "miss");
  assert.equal(await b.commit(".", "15", assert.fail), patch);
  await a.commit(".", "big", async () => patch.repeat(5));
  assert.equal(await a.commit(".", "big", async () => "new"), "new");
  a.close();
  b.close();
});

test("large commit previews share the 16 MiB budget without enlarging mutable entries", async () => {
  const a = scanReads();
  const camera = "x".repeat(3965460);
  await a.commit(".", "camera", async () => camera);
  await a.commit(".", "small", async () => "small");
  assert.equal((await a.commit(".", "camera", async () => "miss")).length, camera.length);
  const truncated = "x".repeat(4 * 1024 * 1024) + "【预览已截断】";
  for (let i = 0; i < 4; i++) await a.commit(".", String(i), async () => truncated);
  assert.equal(await a.commit(".", "camera", async () => "evicted"), "evicted");
  assert.equal(await a.commit(".", "0", async () => "evicted"), "evicted");
  assert.equal(await a.commit(".", "3", assert.fail), truncated);
  const opts = {name:"huge.c",stage:false,state:" M"};
  await a.diff(".", opts, async () => camera).fresh;
  const next = a.diff(".", opts, async () => "fresh");
  assert.equal(next.cached, undefined);
  assert.equal(await next.fresh, "fresh");
  a.close();
});

test("mutable patches never authorize a read, and invalidation isolates late replies by file and layer", async () => {
  const a = scanReads(), first = {name:"a.c", stage:false, state:"MM"};
  const second = {...first, name:"b.c"}, staged = {...first, stage:true};
  await a.diff(".", first, async () => "working").fresh;
  await a.diff(".", second, async () => "second").fresh;
  assert.equal(a.diff(".", staged, async () => "stage").cached, undefined);
  let resolve;
  const old = a.diff(".", first, () => new Promise(ok => { resolve = ok; }));
  assert.equal(old.cached, "working");
  assert.equal(a.diff(".", first, assert.fail).fresh, old.fresh);
  a.invalidate(".", "a.c");
  const updated = a.diff(".", first, async () => "latest");
  assert.equal(updated.cached, undefined);
  await updated.fresh;
  resolve("out of date");
  await old.fresh;
  assert.equal(a.diff(".", first, assert.fail, true).cached, "latest");
  assert.equal(a.diff(".", second, assert.fail, true).cached, "second");
  assert.equal(a.diff(".", staged, async () => "new stage").cached, undefined);
  a.invalidate(".");
  assert.equal(a.diff(".", second, async () => "new").cached, undefined);
  a.close();
});

test("cacheStats tracks shared Git cache usage and clearAllCaches resets bytes", async () => {
  clearAllCaches();
  const scan = scanReads();
  await scan.commit(".", "a".repeat(40), async () => "commit patch payload");
  const stats = cacheStats();
  assert.ok(stats.commits.size >= 1);
  assert.ok(stats.totalBytes > 0);
  assert.equal(stats.budgetBytes, 32 * 1024 * 1024);
  const freed = clearAllCaches();
  assert.equal(freed, stats.totalBytes);
  assert.equal(cacheStats().totalBytes, 0);
  scan.close();
});

test("whole-repo invalidate evicts cached and in-flight branches while single-file invalidate keeps them", async () => {
  const scan = scanReads();
  let calls = 0;
  const first = await scan.branches(".", "main", async () => ({ current: "main", branches: [{ name: "main" }], n: ++calls }));
  assert.equal(first.n, 1);
  // Single-file invalidation keeps branch list cached
  scan.invalidate(".", "a.c");
  const stillCached = await scan.branches(".", "main", assert.fail);
  assert.equal(stillCached.n, 1);
  // Whole-repo invalidation evicts cached branches
  scan.invalidate(".");
  let resolveStale;
  const inflight = scan.branches(".", "main", () => new Promise(ok => { resolveStale = ok; }));
  scan.invalidate(".");
  const fresh = await scan.branches(".", "main", async () => ({ current: "main", branches: [{ name: "main" }, { name: "hotfix" }], n: ++calls }));
  assert.equal(fresh.n, 2);
  resolveStale({ current: "main", branches: [{ name: "stale" }], n: 99 });
  await inflight;
  const afterStale = await scan.branches(".", "main", assert.fail);
  assert.equal(afterStale.n, 2);
  scan.close();
});
