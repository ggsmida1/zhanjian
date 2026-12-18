// Run npm run ui first. Requires playwright-core on NODE_PATH and a local Chrome.
// Only the compiled UI is loaded. Tauri calls are simulated. Search position fixtures use the local Python host.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const path = require("node:path");
const { test, before, after } = require("node:test");
let browser;
before(async () => {
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
after(async () => {
  if (browser) await browser.close();
});

function installMock() {
  const calls = [],
    queue = [],
    waiting = {};
  window.MonacoEnvironment = { globalAPI: true };
  window.mock = { calls, queue, waiting };
  async function invoke(cmd, { q, ch } = {}) {
    if (cmd === "connected") return 0;
    if (cmd === "quit") {
      window.mock.quit = true;
      return;
    }
    if (cmd === "connect") {
      (mock.channels ??= []).push(ch);
      (mock.connections ??= []).push(q);
      const name = q.port === 'TEST-2' ? 'connect2' : mock.connectByRoot ? 'connect'+q.root : 'connect';
      await new Promise((ok) => (waiting[name] = ok));
      delete waiting[name];
      if (mock.failConnect) throw Error("模拟连接失败");
      window.mock.live = q.id;
      return;
    }
    if (cmd === "io") {
      (mock.operations ??= []).push(q);
      if (q.op === "resize" && mock.holdResize) {
        await new Promise(ok => waiting.resize = ok);
        delete waiting.resize;
      }
      if (q.op === "ports") {
        if (mock.holdPorts) {
          await new Promise(ok => waiting.ports = ok);
          delete waiting.ports;
        }
        return mock.extraPort ? ["TEST-1", "TEST-2"] : ["TEST-1"];
      }
      if (q.op === "write" && mock.holdWrite) {
        mock.holdWrite = false;
        await new Promise((ok) => (waiting.write = ok));
        delete waiting.write;
      }
      if (q.op === "close" && mock.holdClose) {
        await new Promise((ok) => (waiting.close = ok));
        delete waiting.close;
      }
      if (q.op === "write" && (mock.failWrite || mock.failWriteOnce)) {
        mock.failWriteOnce = false;
        throw Error("模拟发送失败");
      }
      if (q.op === "close" && mock.failClose) throw Error("模拟断开失败");
      if (q.op === "write") (mock.keys ??= []).push([q.id, q.text]);
      if (q.op === "close" && window.mock.live === q.id)
        window.mock.live = null;
      return;
    }
    if (cmd !== "api") throw Error("Unexpected IPC: " + cmd);
    calls.push(q);
    const idx = queue.findIndex((x) =>
      Object.entries(x.match).every(([k, v]) => q[k] === v),
    );
    if (idx >= 0) {
      const { name } = queue.splice(idx, 1)[0];
      await new Promise((ok) => (waiting[name] = ok));
      delete waiting[name];
    }
    switch (q.op) {
      case "aliases":
        return mock.aliases || ["lab-a", "lab-b"];
      case "ls":
        if (mock.paged && q.host && q.path === "board") {
          const revision = mock.paged;
          if (q.revision && q.revision !== revision) throw Error("目录已变化，请刷新后重试");
          const entries = Array.from({length: 1020}, (_, i) => [revision + "-" + i + ".c", false]);
          if (!q.limit) return {root:q.root, items:entries};
          const at = q.anchor ? entries.findIndex(([s]) => s === q.anchor) : 0;
          if (at < 0) throw Error("找不到指定目录项，请刷新后重试");
          const offset = q.offset ?? Math.floor(at / q.limit) * q.limit;
          return {root:q.root,items:entries.slice(offset,offset+q.limit),total:entries.length,offset,revision};
        }
        if (mock.folderName && q.path === "src") return {root:q.root, items:[[mock.folderName,true]]};
        if (mock.deep && q.path==="src") return {root:q.root,items:Array.from({length:300},(_,i)=>["folder"+i,true])};
        if (!q.path && mock.missing) return {root:q.root,items:[]};
        if (window.mock.failPath === q.root && (!mock.failChild || mock.failChild === q.path)) {
          window.mock.failPath = null;
          throw Error("模拟目录失败");
        }
        if (mock.folderRev && q.host === "lab-a" && ["~", "/home"].includes(q.root)) {
          const revision = mock.folderRev;
          if (q.offset && (!q.revision || q.anchor != null)) throw Error("无效的目录分页参数");
          if (q.revision && q.revision !== revision) throw Error("目录已变化，请刷新后重试");
          const entries = Array.from({length:503}, (_, i) => [(mock.folderPrefix || revision) + i, true]);
          if (mock.prepend) entries.unshift(...Array.from({length:mock.prepend}, (_, i) => ["added" + i, true]));
          if (!q.dirsOnly) entries.push(["hidden.c", false]);
          const index = q.anchor == null ? 0 : entries.findIndex(([name]) => name === q.anchor);
          if (index < 0) throw Error("找不到指定目录项，请刷新后重试");
          const offset = q.offset || Math.floor(index / q.limit) * q.limit;
          return {root:"/home", items:entries.slice(offset, offset+(q.limit ?? entries.length)),
            total:entries.length, offset, revision};
        }
        if (q.host === "lab-b" && q.root === "~")
          return { root: "/second", items: [["other", true]] };
        if (q.path === "src" && window.mock.large)
          return {
            root: q.root,
            items: [
              ["sub", true],
              ...Array.from({ length: 500 }, (_, i) => [i + ".c", false]),
            ],
          };

        if (mock.tree && q.host) {
          if (!q.path) return {root:"/home", items:[["slow",true],["src",true],["board",true]]};
          return {root:q.root, items:q.path === "src" ? [["sub",true]] : [["driver.c",false]]};
        }
        if (q.root === "~" || q.root === "/home")
          return { root: "/home", items: [["board", true]] };
        if (!q.path)
          return {
            root: q.root,
            items: [
              ["src", true],
              ["a.c", false],
              ["b.c", false],
              ["c.c", false],
            ],
          };
        return { root: q.root, items: [["driver.c", false]] };
      case "start": return "test-task";
      case "poll":
        if (mock.pollOffline) throw Error("offline");
        return { offset: 3, chunk: btoa("ok\n"), code: 0 };
      case "read":
        if (mock.deleted === q.path) throw Error("文件不存在");
        return {
          text: mock.longFile || "// " + q.root + " " + q.path + "\nint line2;\nint line3;\n",
          hash: mock.fileHash || "fixture",
        };
      case "save":
        if (window.mock.rejectSave) {
          window.mock.rejectSave = false;
          throw Error("外部修改");
        }
        return "saved";
      case "cancelSearch": return true;
      case "search":
        if (mock.searchError) throw Error(mock.searchError);
        if (mock.searchReply) return mock.searchReply;
        if (mock.hits) return { items: mock.hits, partial: false };
        return { items: [["src/driver.c", 3, "int line3;"]], partial: false };
      case "repos":
        if (mock.deep) return {dirs:["src"],scope:"fixture"};
        return { dirs: ["kernel", "vendor"], scope: "fixture" };
      case "status":
        if (mock.deep) return [{state:"??",name:"folder299/",old:""}];
        return [{ state: "MM", name: "a.c", old: "" }];
      case "history":
        return ["a".repeat(40) + "\t2026-10-01\tTest\tCommit " + q.path];
      case "show": return "commit delta";
      case "diff":
        return q.stage ? "staged delta" : "working delta";
      default:
        throw Error("Unexpected operation: " + q.op);
    }
  }
  window.__TAURI__ = { core: { invoke, Channel: class {} } };
}
async function app(t) {
  const p = await browser.newPage({ viewport: { width: 1300, height: 800 } });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  t.after(async () => {
    await p.close();
    assert.deepEqual(errors, []);
  });
  p.setDefaultTimeout(3000);
  await p.route("**/*", (r) => {
    const url = new URL(r.request().url());
    if (
      url.origin !== "https://workbench.invalid" ||
      !/^\/[a-zA-Z0-9_.-]+$/.test(url.pathname)
    )
      return r.abort();
    return r.fulfill({
      path: path.join(__dirname, "../ui", url.pathname.slice(1)),
    });
  });
  await p.addInitScript(installMock);
  await p.goto("https://workbench.invalid/index.html");
  const get = (a, v) =>
    p
      .locator(
        '[data-action="' +
          a +
          '"]' +
          (v === undefined ? "" : '[data-value="' + v + '"]') +
          ":visible",
      )
      .first();
  const click = (a, v) => get(a, v).click();
  async function open(root = "/boardA") {
    await click("projects");
    await p.locator("dialog [data-action=local]").click();
    await p.fill("dialog [name=root]", root);
    await p.locator("dialog button[type=submit]").click();
    await p.locator("dialog").waitFor({ state: "hidden" });
    await get("file", "a.c").waitFor();
  }
  const hold = (name, match) =>
    p.evaluate((x) => window.mock.queue.push(x), { name, match });
  const waiting = (name) =>
    p.waitForFunction((name) => !!window.mock.waiting[name], name);
  const release = async (name) => {
    await waiting(name);
    await p.evaluate(async (name) => {
      window.mock.waiting[name]();
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
    }, name);
  };
  const current = () =>
    p.locator("#tabs .tab.on [data-action=tab]").getAttribute("title");
  return { p, click, get, open, hold, release, waiting, current };
}
async function pathApp(t) {
  const ui = await app(t);
  await ui.p.evaluate(() => {
    mock.writes = [];
    Object.defineProperty(navigator, "clipboard", {value: {
      async writeText(text) {
        mock.writes.push(text);
        if (mock.waitCopy) await new Promise(resolve => mock.waiting.copy = resolve);
        if (mock.denyCopy) throw Error("denied");
      },
    }});
  });
  return ui;
}
for (const [host, root, absolute] of [
  ["本机", "D:\\工程 A\\", "D:\\工程 A\\驱动 模块\\检测.c"],
  ["本机", "D:\\", "D:\\驱动 模块\\检测.c"],
  ["本机", "\\\\nas\\共享", "\\\\nas\\共享\\驱动 模块\\检测.c"],
  ["lab-a", "/home/板子 & A", "/home/板子 & A/驱动 模块/检测.c"],
  ["lab-a", "/", "/驱动 模块/检测.c"],
]) test("copy paths from " + root, async t => {
  const { p, click, open } = await pathApp(t);
  if (host === "本机") await open(root);
  else {
    await click("remote");
    await click("alias", host);
    await p.fill("#jumpPath", root);
    await p.press("#jumpPath", "Enter");
    await click("useFolder");
  }
  assert.equal(await p.locator("#crumb [data-action=copyPath]").count(), 0);
  const relative = "驱动 模块/检测.c";
  await p.evaluate(name => mock.hits = [[name, 1, ""]], relative);
  await click("search");
  await p.fill("dialog [name=term]", "检测");
  await p.press("dialog [name=term]", "Enter");
  await click("result");
  await p.locator("#crumb [data-action=copyPath]").waitFor();
  const calls = await p.evaluate(() => mock.calls.length);
  for (const name of ["工程相对路径", "绝对路径"]) {
    await click("copyPath");
    assert.ok((await p.innerText("dialog")).includes(host));
    assert.equal(await p.getByLabel("工程相对路径", {exact:true}).inputValue(), relative);
    assert.equal(await p.getByLabel("绝对路径", {exact:true}).inputValue(), absolute);
    await p.getByRole("button", {name: "复制" + name}).click();
    await p.locator("dialog").waitFor({state:"hidden"});
  }
  assert.deepEqual(await p.evaluate(() => mock.writes), [relative, absolute]);
  assert.equal(await p.evaluate(() => mock.calls.length), calls);
});
test("copy paths selects the requested text on failure and ignores late errors", async t => {
  const {p, open, click, waiting, release} = await pathApp(t);
  await open("D:\\工程");
  await click("file", "a.c");
  await p.evaluate(() => mock.denyCopy = true);
  await click("copyPath");
  await p.getByRole("button", {name:"复制绝对路径"}).click();
  assert.match(await p.innerText("#message"), /Ctrl\+C/);
  assert.equal(await p.evaluate(() => {
    const field = document.activeElement;
    return field.value.slice(field.selectionStart, field.selectionEnd);
  }), "D:\\工程\\a.c");
  await p.evaluate(() => mock.waitCopy = true);
  await p.getByRole("button", {name:"复制工程相对路径"}).click();
  await waiting("copy");
  assert.ok(await p.getByRole("button", {name:"复制绝对路径"}).isDisabled());
  await p.keyboard.press("Escape");
  await click("search");
  await release("copy");
  assert.equal(await p.innerText("#message"), "");
  assert.ok(await p.locator("dialog [name=term]").isVisible());
});
test("copy paths is unavailable for virtual Git diffs", async t => {
  const {p, open, click} = await pathApp(t);
  await open();
  await click("file", "a.c");
  await click("git");
  await click("work");
  await p.locator("#crumb").getByText("只读", {exact:false}).first().waitFor();
  assert.equal(await p.locator("#crumb [data-action=copyPath]").count(), 0);
  assert.deepEqual(await p.evaluate(() => mock.writes), []);
});
test("closing a tab during reload preserves unrelated unsaved files", async (t) => {
  const { p, click, open, hold, waiting, release, current } = await app(t);
  await open();
  await click("file", "a.c");
  await click("file", "b.c");
  await p.keyboard.press("Control+End");
  await p.keyboard.type("draft");
  assert.match(await p.locator("#tabs").innerText(), /draft|•/);
  await click("tab", "0");
  await hold("refresh", { op: "read", path: "a.c" });
  await click("reload");
  await waiting("refresh");
  await click("untab", "0");
  await release("refresh");
  assert.deepEqual(
    await p.locator("#tabs [data-action=tab]").allTextContents(),
    ["b.c •"],
  );
  assert.equal(await current(), "b.c");
  await click("save");
  assert.match(
    await p.evaluate(
      () => mock.calls.find((x) => x.op === "save" && x.path === "b.c")?.text,
    ),
    /draft/,
  );
});
test("late read must not steal focus from a selected tab", async (t) => {
  const { open, click, hold, release, current } = await app(t);
  await open();
  await click("file", "a.c");
  await click("file", "b.c");
  await hold("slow", { op: "read", path: "c.c" });
  await click("file", "c.c");
  await click("tab", "0");
  await release("slow");
  assert.equal(await current(), "a.c");
});
test("late diff must not switch away from newer source selection", async (t) => {
  const { open, click, hold, release, current } = await app(t);
  await open();
  await click("file", "a.c");
  await click("git");
  await hold("slow", { op: "diff" });
  await click("work");
  await click("tree");
  await click("file", "b.c");
  await release("slow");
  assert.equal(await current(), "b.c");
});
test("history keeps the latest selected repository", async (t) => {
  const { open, click, hold, release, p } = await app(t);
  await open();
  await click("git");
  await hold("history", { op: "history", path: "kernel" });
  await click("history", "0");
  await click("history", "1");
  await release("history");
  assert.match(await p.locator("#list").innerText(), /Commit vendor/);
});
test("folder collapse, pending requests and cache reuse", async (t) => {
  const { p, open, click, get, hold, release } = await app(t);
  await open();
  await hold("dir", { op: "ls", path: "src" });
  await click("dir", "src");
  assert.equal(await get("dir", "src").getAttribute("aria-expanded"), "true");
  await click("dir", "src");
  await release("dir");
  assert.equal(await get("file", "src/driver.c").count(), 0);
  await click("dir", "src");
  assert.equal(await get("file", "src/driver.c").count(), 1);
  assert.equal(
    await p.evaluate(
      () => mock.calls.filter((x) => x.op === "ls" && x.path === "src").length,
    ),
    1,
  );
});
async function queuedTree(t) {
  const ui = await app(t);
  const { p, click, hold, waiting } = ui;
  await p.evaluate(() => mock.tree = true);
  await click("remote");
  await click("alias", "lab-a");
  await click("useFolder");
  await hold("slow", { op: "ls", path: "slow" });
  await click("dir", "slow");
  await waiting("slow");
  ui.reads = () => p.evaluate(() => mock.calls.filter(q => q.op === "ls" && q.path).map(q => q.path));
  return ui;
}
test("SSH tree includes time spent waiting and ignores overdue opens after a UI stall", async t => {
  const { p, click, get, reads, release } = await queuedTree(t);
  await p.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + (mock.delay || 0);
  });
  await click("dir", "src");
  await p.evaluate(() => mock.delay = 26000);
  await click("dir", "board");
  await p.evaluate(() => mock.delay += 2000);
  await release("slow");
  await get("file", "board/driver.c").waitFor();
  assert.deepEqual(await reads(), ["slow", "board"]);
  assert.ok(await p.evaluate(() => mock.calls.find(q => q.path === "board").queueWaitMs >= 2000));
  await click("retryDirectory", "src");
  await get("dir", "src/sub").waitFor();
});
test("SSH tree refresh shares pending opens even if they expire before their turn", async t => {
  const { p, click, get, reads, release } = await queuedTree(t);
  await p.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + (mock.delay || 0);
  });
  await click("dir", "src");
  await click("refresh");
  await p.evaluate(() => mock.delay = 26000);
  await release("slow");
  assert.deepEqual(await reads(), ["slow"]);
  await get("retryDirectory", "src").waitFor();
  await click("refresh");
  await get("dir", "src/sub").waitFor();
  assert.deepEqual(await reads(), ["slow", "src", "slow"]);
});
test("SSH tree skips collapsed requests and reuses a queued reopen", async t => {
  const { click, get, reads, release } = await queuedTree(t);
  await click("dir", "src");
  await click("dir", "src");
  await click("dir", "board");
  await click("dir", "board");
  await click("dir", "board");
  await release("slow");
  await get("file", "board/driver.c").waitFor();
  assert.deepEqual(await reads(), ["slow", "board"]);
  assert.equal(await get("dir", "src").getAttribute("aria-busy"), "false");
  await click("dir", "src");
  await get("dir", "src/sub").waitFor();
  assert.deepEqual(await reads(), ["slow", "board", "src"]);
});
test("SSH tree skips hidden descendants without leaving empty expanded rows", async t => {
  const { click, get, hold, reads, waiting, release } = await queuedTree(t);
  await click("dir", "src");
  await release("slow");
  await get("dir", "src/sub").waitFor();
  await hold("busy", { op: "ls", path: "board" });
  await click("dir", "board");
  await waiting("busy");
  await click("dir", "src/sub");
  await click("dir", "src");
  await release("busy");
  assert.deepEqual(await reads(), ["slow", "src", "board"]);
  await click("dir", "src");
  assert.equal(await get("dir", "src/sub").getAttribute("aria-expanded"), "false");
  await click("dir", "src/sub");
  await get("file", "src/sub/driver.c").waitFor();
});
test("SSH tree drains after an error and shares in-flight reads across collapse", async t => {
  const { p, click, get, reads, release } = await queuedTree(t);
  await p.evaluate(() => { mock.failPath = "/home"; mock.failChild = "slow"; });
  await click("dir", "slow");
  await click("dir", "slow");
  await click("dir", "src");
  assert.deepEqual(await reads(), ["slow"]);
  await release("slow");
  await get("dir", "src/sub").waitFor();
  await click("retryDirectory", "slow");
  await get("file", "slow/driver.c").waitFor();
  assert.deepEqual(await reads(), ["slow", "src", "slow"]);
});
test("SSH tree drops removed paths on refresh before sending queued reads", async t => {
  const { p, click, get, reads, release } = await queuedTree(t);
  await click("dir", "src");
  await p.evaluate(() => mock.missing = true);
  await click("refresh");
  await get("dir", "src").waitFor({state: "hidden"});
  await release("slow");
  assert.deepEqual(await reads(), ["slow"]);
  await p.evaluate(() => mock.missing = false);
  await click("refresh");
  await click("dir", "src");
  await get("dir", "src/sub").waitFor();
});
test("SSH tree discards waiting opens when switching projects", async t => {
  const { p, click, get, open, reads, release } = await queuedTree(t);
  await click("dir", "src");
  await open();
  await click("dir", "src");
  await get("file", "src/driver.c").waitFor();
  await release("slow");
  assert.deepEqual(await reads(), ["slow", "src"]);
  await click("projects");
  await p.locator('dialog [data-action=recent][data-value="1"]').click();
  assert.equal(await get("dir", "src").getAttribute("aria-expanded"), "false");
  await click("dir", "src");
  await get("dir", "src/sub").waitFor();
});
test("content search navigates to the matched line and returns to previous file", async (t) => {
  const { p, open, click, current } = await app(t);
  await open();
  await click("file", "a.c");
  await click("search");
  await p.selectOption("dialog select", "body");
  await p.fill("dialog [name=term]", "line3");
  await p.locator("dialog [type=submit]").click();
  await click("result");
  assert.equal(await current(), "src/driver.c");
  assert.match(await p.locator("#status").innerText(), /行\s*3/);
  await click("back");
  assert.equal(await current(), "a.c");
});
test("a stale project response cannot change the active editor", async (t) => {
  const { open, click, hold, release, p, current } = await app(t);
  await open();
  await hold("read", { op: "read", path: "a.c" });
  await click("file", "a.c");
  await open("/boardB");
  await click("file", "b.c");
  await release("read");
  assert.equal(await current(), "b.c");
  assert.match(await p.locator("#crumb").innerText(), /boardB/);
});
test("remote folder browser works with aliases only", async (t) => {
  const { click, p } = await app(t);
  await click("remote");
  await click("alias", "lab-a");
  await click("browseDir", "/home/board");
  await click("useFolder");
  assert.match(await p.locator("#top").innerText(), /lab-a/);
  assert.match(await p.locator("#top").innerText(), /\/home\/board/);
});
async function draft(t) {
  const a = await app(t);
  const { p, open, click, hold, waiting } = a;
  await open();
  await click("file", "a.c");
  const type = async (text) => {
    await p.keyboard.press("Control+End");
    await p.keyboard.type(text);
  };
  const save = () => p.keyboard.press("Control+s");
  const writes = () =>
    p.evaluate(() => mock.calls.filter((x) => x.op === "save"));
  const dirty = async () =>
    /•/.test(await p.locator("#tabs .tab.on").innerText());
  await type("v1");
  await hold("first", { op: "save", root: "/boardA" });
  await save();
  await waiting("first");
  return { ...a, type, save, writes, dirty };
}
test("saving earlier revision does not clear later unsaved typing", async (t) => {
  const { p, type, save, writes, dirty, release } = await draft(t);
  await type("draft");
  await release("first");
  assert.equal(await dirty(), true);
  assert.deepEqual(
    (await writes()).map((q) => q.text.split("\n").at(-1)),
    ["v1"],
  );
  await save();
  const last = (await writes()).at(-1);
  assert.equal(last.hash, "saved");
  assert.match(last.text, /v1draft$/);
  assert.equal(await dirty(), false);
});
test("saving overlapping requests keeps last explicit snapshot, never later typing", async (t) => {
  const { p, type, save, writes, dirty, release, hold } = await draft(t);
  await save();
  await type("v2");
  await save();
  await type("v3");
  await save();
  await save();
  await type("unsaved");
  assert.equal((await writes()).length, 1);
  await hold("second", { op: "save" });
  await release("first");
  await release("second");
  const all = await writes();
  assert.deepEqual(
    all.map((x) => x.text.split("\n").at(-1)),
    ["v1", "v1v2v3"],
  );
  assert.deepEqual(
    all.map((x) => x.hash),
    ["fixture", "saved"],
  );
  assert.equal(await dirty(), true);
  await save();
  assert.match((await writes()).at(-1).text, /v1v2v3unsaved$/);
  assert.equal(await dirty(), false);
});
test("saving same path across projects keeps two independent drafts", async (t) => {
  const { p, click, open, type, save, writes, dirty, release } = await draft(t);
  await type("A");
  await save();
  await type("local");
  await open("/boardB");
  await click("file", "a.c");
  await type("B");
  await release("first");
  assert.equal(await dirty(), true);
  assert.match(await p.locator("#crumb").innerText(), /boardB/);
  assert.deepEqual(
    (await writes()).map((q) => q.root),
    ["/boardA", "/boardA"],
  );
  await save();
  await click("back");
  assert.match(await p.locator("#crumb").innerText(), /boardA/);
  assert.equal(await dirty(), true);
  await save();
  const all = await writes();
  assert.deepEqual(
    all.map((q) => q.root),
    ["/boardA", "/boardA", "/boardB", "/boardA"],
  );
  assert.deepEqual(
    all.map((q) => q.text.split("\n").at(-1)),
    ["v1", "v1A", "B", "v1Alocal"],
  );
});
test("saving in flight blocks tab close and app exit", async (t) => {
  const { p, click, current, release, dirty } = await draft(t);
  await click("untab", "0");
  assert.equal(await current(), "a.c");
  await p.evaluate(() => window.requestExit());
  assert.equal(await p.evaluate(() => !!window.mock.quit), false);
  assert.equal(await p.locator("dialog").isVisible(), false);
  await release("first");
  assert.equal(await dirty(), false);
  await p.evaluate(() => window.requestExit());
  assert.equal(await p.evaluate(() => !!window.mock.quit), true);
});
test("saving conflict preserves draft and does not replay queued writes", async (t) => {
  const { p, type, save, writes, dirty, release, click } = await draft(t);
  await type("v2");
  await save();
  await p.evaluate(() => (mock.rejectSave = true));
  await release("first");
  assert.equal((await writes()).length, 1);
  assert.equal(await dirty(), true);
  await click("untab", "0");
  assert.match(await p.locator("dialog").innerText(), /放弃/);
  await p.keyboard.press("Escape");
  await click("save");
  const last = (await writes()).at(-1);
  assert.equal(last.hash, "fixture");
  assert.match(last.text, /v1v2$/);
});

test("large folders page locally and refresh skips hidden children", async (t) => {
  const { p, click, open, get } = await app(t);
  await open();
  await p.evaluate(() => (window.mock.large = true));
  await click("dir", "src");
  await get("moreFiles").waitFor();
  assert.equal(await get("file", "src/499.c").count(), 0);
  await click("moreFiles");
  await click("moreFiles");
  await get("file", "src/499.c").waitFor();
  await click("dir", "src/sub");
  await get("file", "src/sub/driver.c").waitFor();
  await click("dir", "src");
  await click("refresh");
  const paths = await p.evaluate(() =>
    window.mock.calls.filter((q) => q.op === "ls").map((q) => q.path || ""),
  );
  assert.deepEqual(paths, ["", "src", "src/sub", ""]);
});

test("closing during terminal startup releases a late session", async (t) => {
  const { p, click, open, waiting, release } = await app(t);
  await open();
  await click("shell");
  await waiting("connect");
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  await release("connect");
  assert.equal(await p.evaluate(() => window.mock.live), null);
});

test("picker name fragment moves focus locally without entering a directory", async t => {
  const {p, click, requests} = await largePicker(t);
  await click("folderPage", "250");
  const before = await requests();
  await p.keyboard.type("437");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board437");
  await p.keyboard.press("Tab");
  await p.keyboard.press("Shift+Tab");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board437");
  assert.deepEqual(await requests(), before);
});
test("tree name fragment skips action buttons and leaves folders closed", async t => {
  const {p, open, click, get} = await app(t);
  await open();
  await p.evaluate(() => mock.deep = true);
  await click("dir", "src");
  await get("dir", "src/folder0").focus();
  const reads = () => p.evaluate(() => mock.calls.filter(c => c.op === "ls" || c.op === "read"));
  const before = await reads();
  await p.keyboard.type("187");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "src/folder187");
  assert.equal(await get("dir", "src/folder187").getAttribute("aria-expanded"), "false");
  assert.deepEqual(await reads(), before);
});
test("picker name fragment leaves IME, shortcuts and path editing alone", async t => {
  const {p, click, requests} = await largePicker(t);
  await click("folderPage", "250");
  const before = await requests();
  for (const guard of [{isComposing:true}, {keyCode:229}, {altKey:true}, {ctrlKey:true}, {metaKey:true}]) {
    await p.evaluate(guard => document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", {key:"4", bubbles:true, ...guard})), guard);
    assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board250");
  }
  await p.locator("#jumpPath").focus();
  await p.keyboard.press("End");
  await p.keyboard.type("/437");
  assert.equal(await p.inputValue("#jumpPath"), "/home/437");
  assert.deepEqual(await requests(), before);
});
test("picker name fragment resets after cursor movement and focus changes", async t => {
  const {p, click, requests} = await largePicker(t);
  await click("folderPage", "250");
  const before = await requests();
  await p.keyboard.type("437");
  await p.keyboard.press("ArrowDown");
  await p.keyboard.type("299");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board299");
  await p.locator("#host").focus();
  await p.locator("#folders [tabindex='0']").focus();
  await p.keyboard.type("418");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board418");
  assert.deepEqual(await requests(), before);
});
test("picker name fragment can be corrected or restarted immediately after a miss", async t => {
  const {p, click, requests} = await largePicker(t);
  await click("folderPage", "250");
  const before = await requests();
  const focused = () => p.evaluate(() => document.activeElement.dataset.value);
  await p.keyboard.type("43x");
  assert.equal(await focused(), "/home/board343");
  await p.keyboard.press("Backspace");
  await p.keyboard.press("7");
  assert.equal(await focused(), "/home/board437");
  await p.keyboard.type("x298");
  assert.equal(await focused(), "/home/board298");
  assert.deepEqual(await requests(), before);
});
test("tree name fragment can backspace a matching digit without opening anything", async t => {
  const {p, open, click, get} = await app(t);
  await open();
  await p.evaluate(() => mock.deep = true);
  await click("dir", "src");
  await get("dir", "src/folder0").focus();
  const reads = () => p.evaluate(() => mock.calls.filter(c => c.op === "ls" || c.op === "read"));
  const before = await reads();
  await p.keyboard.type("187");
  await p.keyboard.press("Backspace");
  await p.keyboard.press("2");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "src/folder182");
  const hint = p.locator("#panel [role=status]");
  assert.equal(await hint.count(), 1);
  assert.equal(await hint.textContent(), "182");
  await p.keyboard.press("x");
  assert.equal(await hint.textContent(), "未匹配");
  await p.keyboard.press("ArrowDown");
  assert.equal(await hint.textContent(), "");
  assert.deepEqual(await reads(), before);
});
test("picker name fragment ignores IME arrows and confirmation in either address field", async t => {
  const {p, requests} = await largePicker(t);
  const before = await requests();
  const send = (key, guard) => p.evaluate(({key, guard}) => document.activeElement.dispatchEvent(
    new KeyboardEvent("keydown", {key, bubbles:true, cancelable:true, ...guard})), {key, guard});
  for (const guard of [{isComposing:true}, {keyCode:229}]) {
    assert.ok(await send("ArrowDown", guard));
    assert.ok(await send("ArrowRight", guard));
    assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board0");
  }
  for (const field of ["#jumpPath", "#host"]) {
    await p.locator(field).focus();
    for (const guard of [{isComposing:true}, {keyCode:229}]) assert.ok(await send("Enter", guard));
    assert.ok(await p.locator(field).evaluate(el => el === document.activeElement));
  }
  assert.deepEqual(await requests(), before);
});
test("picker name fragment feedback stays local and clears without refocusing", async t => {
  const {p, click, requests} = await largePicker(t);
  await p.setViewportSize({width:850, height:560});
  await click("folderPage", "250");
  const before = await requests();
  const hint = p.locator("#picker [role=status]");
  const geometry = () => p.locator("#folders").boundingBox();
  const bounds = await geometry();
  await p.keyboard.type("43x");
  assert.equal(await hint.count(), 1);
  assert.match(await hint.textContent(), /本页未匹配.*43x/);
  assert.equal(await p.innerText("#message"), "");
  assert.deepEqual(await geometry(), bounds);
  await p.keyboard.press("Backspace");
  assert.equal(await hint.textContent(), "43");
  await p.keyboard.press("Control+Backspace");
  assert.equal(await hint.textContent(), "43");
  await p.locator("#jumpPath").focus();
  assert.equal(await hint.textContent(), "");
  await p.locator("#folders [tabindex='0']").dispatchEvent("keydown", {key:"9"});
  assert.ok(await p.locator("#jumpPath").evaluate(el => el === document.activeElement));
  await p.keyboard.press("End");
  await p.keyboard.press("Backspace");
  assert.equal(await p.inputValue("#jumpPath"), "/hom");
  await p.locator("#folders [tabindex='0']").focus();
  await p.keyboard.type("418");
  assert.equal(await hint.textContent(), "418");
  await p.waitForFunction(() => !document.querySelector("#picker [role=status]").textContent);
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board418");
  await p.keyboard.type("390");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "/home/board390");
  assert.deepEqual(await requests(), before);
});
async function largePicker(t) {
  const ui = await app(t);
  await ui.p.evaluate(() => mock.folderRev = "board");
  await ui.click("remote");
  await ui.click("alias", "lab-a");
  assert.equal(await ui.p.locator("#folders button").count(), 250);
  ui.requests = () => ui.p.evaluate(() => mock.calls.filter(q => q.op === "ls")
    .map(q => [q.root, q.limit, !!q.dirsOnly, q.offset ?? 0, q.revision ?? ""]));
  return ui;
}
for (const [width, height] of [[860, 560], [1320, 850]]) {
  for (const fail of [false, true]) {
    test("picker restores the visible keyboard row after " + (fail ? "failed entry " : "going up ") + width, async t => {
      const {p, get, click, hold, waiting, release, requests} = await largePicker(t);
      await p.setViewportSize({width, height});
      await click("folderPage", "250");
      const path = "/home/board437", child = get("browseDir", path);
      await child.evaluate(el => el.scrollIntoView({block: "center"}));
      assert.ok(await p.locator("#folders").evaluate(el => el.scrollTop > 0));
      if (fail) await p.evaluate(path => mock.failPath = path, path);
      await hold("child", {op: "ls", root: path, dirsOnly: true});
      await child.press("Enter");
      await waiting("child");
      await release("child");
      if (fail) assert.match(await p.innerText("#message"), /模拟目录失败/);
      else assert.equal(await p.inputValue("#jumpPath"), path);
      await get("browseDir", "/home").press("Enter");
      await p.locator("#folders button").first().waitFor();
      assert.equal(await p.inputValue("#jumpPath"), "/home");
      assert.equal(await p.innerText("#message"), "");
      assert.equal(await p.evaluate(() => document.activeElement.dataset.value), path);
      assert.ok(await child.evaluate(el => {
        const row = el.getBoundingClientRect(), list = el.closest("#folders").getBoundingClientRect();
        const dialog = el.closest("dialog").getBoundingClientRect();
        return row.top >= Math.max(list.top, dialog.top) && row.bottom <= Math.min(list.bottom, dialog.bottom);
      }));
      await p.keyboard.press("Enter");
      assert.equal(await p.inputValue("#jumpPath"), path);
      assert.ok((await requests()).every(q => q[2]));
      await click("useFolder");
      await get("file", "a.c").waitFor();
      assert.deepEqual((await requests()).filter(q => !q[2]), [[path, 250, false, 0, ""]]);
    });
  }
  test("picker late page cannot replace a newer selection on the same host " + width, async t => {
    const {p, click, hold, waiting, release, requests} = await largePicker(t);
    await p.setViewportSize({width, height});
    await hold("page", {op: "ls", offset: 250});
    await click("folderPage", "250");
    await waiting("page");
    await click("alias", "lab-a");
    await click("browseDir", "/home/board2");
    await p.locator("#jumpPath").focus();
    await release("page");
    assert.equal(await p.inputValue("#jumpPath"), "/home/board2");
    assert.equal(await p.evaluate(() => document.activeElement.id), "jumpPath");
    assert.ok((await requests()).every(q => q[2]));
    await click("useFolder");
    assert.deepEqual((await requests()).filter(q => !q[2]), [["/home/board2", 250, false, 0, ""]]);
  });
}

for (const [width,height] of [[860,560],[1320,850]]) {
  for(const [action, value] of [['folderPage','500'],['useFolder'],['refreshFolders']]) {
    test('picker recover position after '+action+' failure at '+width, async t=>{
      const {p,click,get,hold,waiting,release,requests}=await largePicker(t);
      await p.setViewportSize({width,height}); await click('folderPage','250');
      await get('browseDir','/home/board437').evaluate(el=>el.scrollIntoView({block:'center'}));
      const scrollTop=await p.locator('#folders').evaluate(el=>el.scrollTop);
      await p.evaluate(()=>mock.failPath='/home'); await hold('slow',{op:'ls',root:'/home'});
      await get(action,value).press('Enter'); await waiting('slow'); await release('slow');
      assert.match(await p.innerText('#message'),/模拟目录失败/);
      assert.equal(await p.inputValue('#jumpPath'),'/home');
      assert.equal(await p.locator('#folders').evaluate(el=>el.scrollTop),scrollTop);
      assert.ok(await get(action,value).evaluate(el=>el===document.activeElement));
      assert.equal((await requests()).filter(q=>!q[2]).length,action==='useFolder'?1:0);
    });
  }
  test('picker failure does not steal focus moved to host at '+width, async t=>{
    const {p,click,get,hold,waiting,release,requests}=await largePicker(t);
    await p.setViewportSize({width,height}); await click('folderPage','250');
    await p.evaluate(()=>mock.failPath='/home'); await hold('slow',{op:'ls',root:'/home'});
    await click('folderPage','500'); await waiting('slow'); await p.locator('#host').focus(); await release('slow');
    assert.equal(await p.evaluate(()=>document.activeElement.id),'host');
    assert.ok((await requests()).every(q=>q[2]));
  });
}

test("picker pages directories on demand and opens a fresh tree with files", async t => {
  const {p, get, click, requests} = await largePicker(t);
  assert.deepEqual(await requests(), [["~",250,true,0,""]]);
  await click("folderPage", "250");
  assert.deepEqual((await requests()).at(-1), ["/home",250,true,250,"board"]);
  assert.equal(await get("browseDir", "/home/board0").count(), 0);
  await click("folderPage", "500");
  assert.equal(await p.locator("#folders button").count(), 3);
  assert.match(await p.innerText("#picker"), /501.*503/);
  await click("folderPage", "250");
  await click("browseDir", "/home/board273");
  assert.deepEqual((await requests()).at(-1), ["/home/board273",250,true,0,""]);
  await click("useFolder");
  await get("file", "a.c").waitFor();
  assert.deepEqual((await requests()).at(-1), ["/home/board273",250,false,0,""]);
});
test("picker pages keep the last good page on failure and refresh without a stale revision", async t => {
  const {p, click, get, requests} = await largePicker(t);
  await p.evaluate(() => mock.failPath = "/home");
  await click("folderPage", "250");
  assert.match(await p.innerText("#message"), /模拟目录失败/);
  assert.ok(await get("browseDir", "/home/board0").isVisible());
  await click("folderPage", "250");
  assert.ok(await get("browseDir", "/home/board250").isVisible());
  await p.evaluate(() => mock.folderRev = "new");
  await click("folderPage", "0");
  assert.match(await p.innerText("#message"), /变化/);
  await click("refreshFolders");
  assert.deepEqual((await requests()).at(-1), ["/home",250,true,0,""]);
  assert.ok(await get("browseDir", "/home/new0").isVisible());
  assert.equal(await p.innerText("#message"), "");
});
test("picker pages discard late page and project opens when switching hosts", async t => {
  const {p, click, hold, waiting, release, get} = await largePicker(t);
  for (const [action, value, match] of [["folderPage","250",{offset:250}], ["useFolder",undefined,{root:"/home"}]]) {
    await hold(action, {op:"ls", host:"lab-a", ...match});
    await click(action, value);
    await waiting(action);
    await click("alias", "lab-b");
    await release(action);
    assert.equal(await p.inputValue("#jumpPath"), "/second");
    assert.equal(await get("folderPage").count(), 0);
    assert.equal(await p.innerText("#message"), "");
    assert.doesNotMatch(await p.innerText("#top"), /lab-a/);
    await click("alias", "lab-a");
  }
});
test("picker pages preserve the selection after open errors, and reject late errors on reopen", async t => {
  const {p, click, hold, waiting, release, get} = await largePicker(t);
  await click("folderPage", "250");
  await p.evaluate(() => mock.failPath = "/home");
  await click("useFolder");
  assert.match(await p.innerText("#message"), /模拟目录失败/);
  assert.ok(await get("browseDir", "/home/board250").isVisible());
  await p.fill("#jumpPath", "/tmp");
  for (const action of ["useFolder", "folderPage", "refreshFolders"])
    assert.ok(await get(action).isDisabled());
  await p.fill("#jumpPath", "/home");
  await p.evaluate(() => mock.failPath = "/home");
  await hold("pending", {op:"ls", root:"/home"});
  await click("useFolder");
  await waiting("pending");
  await p.keyboard.press("Escape");
  await click("remote");
  await click("alias", "lab-b");
  await release("pending");
  assert.equal(await p.inputValue("#jumpPath"), "/second");
  assert.equal(await p.innerText("#message"), "");
});
test("picker coalesces repeated host Enter while connecting", async (t) => {
  const { p, click, hold, waiting, release } = await app(t);
  await click("remote");
  await hold("first", { op: "ls", host: "lab-a" });
  await p.fill("#host", "lab-a");
  await p.press("#host", "Enter");
  await waiting("first");
  await p.press("#host", "Enter");
  await release("first");
  assert.equal(
    await p.evaluate(() => mock.calls.filter((q) => q.op === "ls").length),
    1,
  );
  assert.equal(await p.inputValue("#jumpPath"), "/home");
});
test("picker ignores stale host after switching aliases", async (t) => {
  const { p, click, hold, waiting, release } = await app(t);
  await click("remote");
  await hold("first", { op: "ls", host: "lab-a" });
  await click("alias", "lab-a");
  await waiting("first");
  await click("alias", "lab-b");
  await release("first");
  assert.equal(await p.inputValue("#host"), "lab-b");
  assert.equal(await p.inputValue("#jumpPath"), "/second");
  assert.match(await p.innerText("#folders"), /other/);
  await click("useFolder");
  assert.match(await p.innerText("#top"), /lab-b/);
});
test("picker isolates delayed failures across reopen and clears stale host selection", async (t) => {
  const { p, click, hold, waiting, release, get } = await app(t);
  await click("remote");
  await click("alias", "lab-a");
  await p.evaluate(() => (mock.failPath = "/home/board"));
  await hold("first", { op: "ls", root: "/home/board" });
  await click("browseDir", "/home/board");
  await waiting("first");
  await p.keyboard.press("Escape");
  await click("remote");
  await click("alias", "lab-b");
  await release("first");
  assert.equal(await p.innerText("#message"), "");
  assert.equal(await p.inputValue("#jumpPath"), "/second");
  await p.fill("#host", "lab-a");
  assert.equal(await get("useFolder").isVisible(), false);
});
test("picker retries or returns to last successful directory", async (t) => {
  const { p, click } = await app(t);
  await click("remote");
  await click("alias", "lab-a");
  for (const root of ["/home", "/home/board"]) {
    await p.evaluate(() => (mock.failPath = "/home/board"));
    await click("browseDir", "/home/board");
    assert.match(await p.innerText("#message"), /模拟目录失败/);
    await click("browseDir", root);
    assert.equal(await p.inputValue("#jumpPath"), root);
    assert.equal(await p.innerText("#message"), "");
  }
  await click("browseDir", "/home");
  assert.equal(await p.inputValue("#jumpPath"), "/home");
});
test("picker validates edits and preserves non-ASCII paths with spaces", async (t) => {
  const { p, click, get } = await app(t);
  await click("remote");
  await click("alias", "lab-a");
  await p.fill("#jumpPath", "   ");
  await p.press("#jumpPath", "Enter");
  assert.equal(
    await p.evaluate(() => mock.calls.filter((q) => q.op === "ls").length),
    1,
  );
  const path = "/项目/板子 A";
  await p.fill("#jumpPath", path);
  assert.ok(await get("useFolder").isDisabled());
  await p.press("#jumpPath", "Enter");
  assert.equal(await p.inputValue("#jumpPath"), path);
  assert.ok(await get("useFolder").isEnabled());
  assert.equal(
    await p.evaluate(() => mock.calls.filter((q) => q.op === "ls").at(-1).root),
    path,
  );
});
test("tree scroll returns after switching projects and panels", async (t) => {
  const {p, click, open, get} = await app(t);
  await open();
  await p.evaluate(() => window.mock.large = true);
  await click("dir", "src");
  await get("moreFiles").waitFor();
  const pos = () => p.locator("#list").evaluate(el => el.scrollTop);
  await p.locator("#list").evaluate(el => el.scrollTop = 800);
  assert.equal(await pos(),800);
  await click("git");
  await click("tree");
  assert.equal(await pos(),800);
  await open("/boardB");
  assert.equal(await pos(),0);
  await open();
  assert.equal(await pos(),800);
});

test("navigation skips a closed search origin and reaches previous project", async (t) => {
  const { p, click, open, current } = await app(t);
  await open();
  await click("file", "b.c");
  await open("/boardB");
  await click("file", "a.c");
  await click("search");
  await p.selectOption("dialog select", "body");
  await p.fill("dialog [name=term]", "line3");
  await p.locator("dialog [type=submit]").click();
  await click("result");
  assert.equal(await current(), "src/driver.c");
  await click("untab", "0");
  await click("back");
  assert.equal(await current(), "b.c");
  assert.match(await p.innerText("#crumb"), /boardA/);
});
test("navigation preserves independent drafts on a round trip with identical paths", async (t) => {
  const { p, click, open, current } = await app(t);
  for (const name of ["A", "B"]) {
    await open("/board" + name);
    await click("file", "a.c");
    await p.keyboard.press("Control+End");
    await p.keyboard.type("draft" + name);
  }
  await open("/boardC");
  await click("file", "a.c");
  for (const name of ["B", "A"]) {
    await p.keyboard.press("Alt+ArrowLeft");
    assert.match(await p.innerText("#crumb"), new RegExp("board" + name));
    assert.equal(await current(), "a.c");
    assert.match(await p.innerText("#tabs"), /•/);
    await click("save");
    const write = await p.evaluate(() => mock.calls.filter(q => q.op === "save").at(-1));
    assert.equal(write.root, "/board" + name);
    assert.equal(write.path, "a.c");
    assert.ok(write.text.endsWith("draft" + name));
  }
});
test("navigation ignores a late read after returning to the same relative path", async (t) => {
  const { p, click, open, hold, waiting, release, current } = await app(t);
  await open();
  await click("file", "a.c");
  await p.keyboard.press("Control+Home");
  await p.keyboard.press("ArrowDown");
  await open("/boardB");
  await hold("late", { op: "read", root: "/boardB", path: "a.c" });
  await click("file", "a.c");
  await waiting("late");
  await click("back");
  await release("late");
  assert.equal(await current(), "a.c");
  assert.match(await p.innerText("#crumb"), /boardA/);
  assert.match(await p.innerText("#status"), /行\s*2/);
});
test("navigation retains a return target when discarding edits is cancelled", async (t) => {
  const { p, click, open, current, get } = await app(t);
  await open();
  await click("file", "a.c");
  await p.keyboard.press("Control+End");
  await p.keyboard.type("local draft");
  await click("search");
  await p.selectOption("dialog select", "body");
  await p.fill("dialog [name=term]", "line3");
  await p.locator("dialog [type=submit]").click();
  await click("result");
  await click("untab", "0");
  await p.locator("dialog").waitFor();
  await p.keyboard.press("Escape");
  await click("back");
  assert.equal(await current(), "a.c");
  assert.equal(await get("back").isVisible(), false);
  await click("save");
  assert.ok(await p.evaluate(() => mock.calls.some(q => q.op === "save" && q.text.endsWith("local draft"))));
});
test("navigation cancelled search read leaves no phantom back entry", async (t) => {
  const { p, click, open, get, hold, waiting, release, current } = await app(t);
  await open();
  await click("file", "a.c");
  await hold("readResult", { op: "read", path: "src/driver.c" });
  await click("search");
  await p.fill("dialog [name=term]", "driver");
  await p.locator("dialog [type=submit]").click();
  await click("result");
  await waiting("readResult");
  await click("file", "b.c");
  await release("readResult");
  assert.equal(await current(), "b.c");
  assert.equal(await get("back").isVisible(), false);
});

async function largeTree(t) {
  const ui = await app(t);
  await ui.open();
  await ui.p.evaluate(() => (mock.large = true));
  await ui.click("dir", "src");
  await ui.get("moreFiles").waitFor();
  return ui;
}

test("tree arrow keys traverse main rows and paging without opening files", async t => {
  const {p, get} = await largeTree(t);
  const key = async (key, action, value) => {
    await p.keyboard.press(key);
    assert.deepEqual(await p.evaluate(() => [document.activeElement.dataset.action, document.activeElement.dataset.value]), [action, value]);
  };
  await get("dir", "src").focus();
  await key("ArrowRight", "dir", "src/sub");
  await key("ArrowDown", "file", "src/0.c");
  await key("ArrowRight", "file", "src/0.c");
  await key("ArrowLeft", "dir", "src");
  await key("End", "file", "c.c");
  for (const file of ["b.c", "a.c"]) await key("ArrowUp", "file", file);
  await key("ArrowUp", "moreFiles", "src");
  await key("ArrowUp", "file", "src/248.c");
  await key("Home", "dir", "src");
  await key("ArrowLeft", "dir", "src");
  assert.equal(await get("dir","src").getAttribute("aria-expanded"), "false");
  await key("ArrowDown", "file", "a.c");
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === "read" || q.path === "src").map(q => q.op)), ["ls"]);
});

test("tree arrows avoid repeated SSH reads and leave IME and auxiliary actions alone", async t => {
  const {p, get, hold, waiting, release, click} = await app(t);
  await p.evaluate(() => {mock.tree = true; mock.paged = "a";});
  await click("remote");await click("alias", "lab-a");await click("useFolder");
  await hold("dirKeys", {op:"ls", path:"board"});
  const dir = get("dir", "board");
  await dir.focus();
  const focus = () => p.evaluate(() => document.activeElement.dataset.value);
  for (const extra of [{repeat:true}, {isComposing:true}, {keyCode:229}, {shiftKey:true}])
    await dir.dispatchEvent("keydown", {key:"ArrowRight", ...extra});
  assert.equal(await dir.getAttribute("aria-expanded"), "false");
  await p.keyboard.press("ArrowRight");
  assert.equal(await dir.getAttribute("aria-expanded"), "true");
  await waiting("dirKeys");await p.keyboard.press("ArrowRight");assert.equal(await focus(), "board");
  await p.keyboard.press("ArrowUp");assert.equal(await focus(), "src");
  await release("dirKeys");await get("file", "board/a-0.c").waitFor();assert.equal(await focus(), "src");
  await dir.press("ArrowRight");assert.equal(await focus(), "board/a-0.c");
  await p.keyboard.press("End");assert.equal(await p.evaluate(()=>document.activeElement.dataset.action), "moreFiles");
  await p.keyboard.press("ArrowLeft");assert.equal(await focus(), "board");
  await get("findIn", "board").press("ArrowUp");
  assert.equal(await p.evaluate(()=>document.activeElement.dataset.action), "findIn");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "ls" && q.path === "board").length), 1);
});

test("tree branch expansion and collapse preserve sibling rows and the focused button", async t => {
  const {p, get, hold, waiting, release} = await largeTree(t);
  await hold("child", {op: "ls", path: "src/sub"});
  const folder = get("dir", "src/sub");
  await folder.evaluate(el => {
    mock.folder = el;
    mock.peer = document.querySelector('[data-value="src/99.c"]');
  });
  await folder.press("Enter");
  await waiting("child");
  assert.equal(await folder.getAttribute("aria-busy"), "true");
  await release("child");
  await get("file", "src/sub/driver.c").waitFor();
  await p.keyboard.press("Enter");
  assert.equal(await folder.getAttribute("aria-expanded"), "false");
  assert.ok(await p.evaluate(() => mock.folder === document.activeElement && mock.peer.isConnected));
});

test("tree local page moves keyboard focus to the new rows through the final page", async t => {
  const {p, get} = await largeTree(t);
  const focused = () => p.evaluate(() => document.activeElement.dataset.value);
  await get("moreFiles").press("Enter");
  const first = await focused();
  await get("moreFiles").press("Enter");
  assert.deepEqual([first, await focused()], ["src/249.c", "src/499.c"]);
});

test("SSH tree appending a page keeps earlier rows and panel keyboard focus", async t => {
  const {p, click, get, hold, waiting, release} = await remotePages(t);
  await click("dir", "board");
  await get("file", "board/a-0.c").evaluate(el => mock.peer = el);
  await hold("next", {op: "ls", offset: 250});
  await click("moreFiles");
  await waiting("next");
  await get("refresh").focus();
  await release("next");
  await get("file", "board/a-499.c").waitFor();
  assert.equal(await p.evaluate(() => document.activeElement.dataset.action), "refresh");
  assert.ok(await p.evaluate(() => mock.peer.isConnected));
});

test("tree selection preserves rows, scroll and editor focus across opens and previews", async t => {
  const ui = await largeTree(t), {p, get, click, current} = ui;
  await click("moreFiles");
  const top = await get("file", "src/356.c").evaluate(row => {
    row.scrollIntoView({block: "center"});
    mock.row = row;
    return row.closest("#list").scrollTop;
  });
  assert.ok(top > 0);
  await click("file", "src/356.c");
  await previewFile(ui, "src/357.c");
  await previewFile(ui, "src/358.c");
  await click("file", "src/358.c");
  assert.equal(await current(), "src/358.c");
  assert.equal(await p.locator("#list .row.on").getAttribute("data-value"), "src/358.c");
  assert.equal(await p.locator("#list").evaluate(el => el.scrollTop), top);
  assert.ok(await p.evaluate(() => !!document.activeElement.closest(".monaco-editor")));
  assert.ok(await get("file", "src/356.c").evaluate(row => row === mock.row));
});

test("tree selection follows tabs, close and reopening a collapsed folder", async t => {
  const {p, open, click, get} = await app(t);
  const selected = () => p.locator("#list .row.on").evaluateAll(rows => rows.map(row => row.dataset.value));
  await open();
  await click("dir", "src");
  await click("file", "src/driver.c");
  await click("file", "a.c");
  await click("tab", "0");
  assert.deepEqual(await selected(), ["src/driver.c"]);
  await click("dir", "src");
  await click("tab", "1");
  await click("tab", "0");
  assert.deepEqual(await selected(), []);
  await click("dir", "src");
  await get("file", "src/driver.c").waitFor();
  assert.deepEqual(await selected(), ["src/driver.c"]);
  await click("untab", "0");
  assert.deepEqual(await selected(), ["a.c"]);
  await click("untab", "0");
  assert.deepEqual(await selected(), []);
});

test("busy panel repeated tree refresh during child load reuses the whole pass", async (t) => {
  const { p, click, hold, waiting, release } = await largeTree(t);
  await hold("child", { op: "ls", path: "src" });
  await click("refresh");
  await waiting("child");
  await click("refresh");
  await click("refresh");
  await release("child");
  const paths = await p.evaluate(() => mock.calls.filter(q => q.op === "ls").map(q => q.path || ""));
  assert.deepEqual(paths, ["", "src", "", "src"]);
  await click("refresh");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "ls").length), 6);
});
test("busy panel repeated Git refresh does not issue parallel discoveries", async (t) => {
  const { p, click, hold, waiting, release, get } = await largeTree(t);
  await hold("discover", { op: "repos" });
  await click("git");
  await waiting("discover");
  await click("refresh");
  await click("refresh");
  await release("discover");
  await get("history").waitFor();
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 1);
  await get("stopGit").waitFor({ state: "hidden" });
  await click("refresh");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 2);
});
test("busy panel late Git and search responses leave the paged tree intact", async (t) => {
  const { p, click, hold, waiting, release, get } = await largeTree(t);
  await click("moreFiles");
  await click("moreFiles");
  await p.locator("#list").evaluate(el => el.scrollTop = 7500);
  await hold("discover", { op: "repos" });
  await click("git");
  await waiting("discover");
  await hold("lookup", { op: "search" });
  await click("search");
  await p.fill("dialog [name=term]", "driver");
  await p.locator("dialog [type=submit]").click();
  await waiting("lookup");
  await p.keyboard.press("Escape");
  await click("tree");
  await release("discover");
  await release("lookup");
  assert.equal(await p.locator("dialog").isVisible(), false);
  assert.equal(await get("history").count(), 0);
  assert.equal(await get("file", "src/499.c").count(), 1);
  assert.equal(await p.locator("#list").evaluate(el => el.scrollTop), 7500);
});
test("busy panel collapsed directory reopens with cached pages after delayed refresh", async (t) => {
  const { p, click, hold, waiting, release, get } = await largeTree(t);
  await click("moreFiles");
  await click("moreFiles");
  await hold("child", { op: "ls", path: "src" });
  await click("refresh");
  await waiting("child");
  await click("dir", "src");
  await release("child");
  assert.equal(await get("file", "src/499.c").count(), 0);
  await click("dir", "src");
  assert.equal(await get("file", "src/499.c").count(), 1);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "ls" && q.path === "src").length), 2);
});
test("busy panel restart after stopping ignores old discovery", async (t) => {
  const { p, click, hold, waiting, release, get } = await largeTree(t);
  await hold("firstScan", { op: "repos" });
  await click("git");
  await waiting("firstScan");
  await click("stopGit");
  await click("refresh");
  await get("history").waitFor();
  await release("firstScan");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 2);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "status").length), 2);
  assert.doesNotMatch(await p.innerText("#list"), /已停止/);
});

test("slow save failure identifies its source without replacing another project's dialog", async (t) => {
  const { p, open, click, release, dirty, type, save, writes } = await draft(t);
  await type("draft");
  await open("/boardB");
  await click("file", "a.c");
  await click("search");
  await p.evaluate(() => (mock.rejectSave = true));
  await release("first");
  assert.equal(await p.innerText("#message"), "");
  await p.keyboard.press("Escape");
  assert.equal(await dirty(), false);
  await click("back");
  assert.equal(await dirty(), true);
  const notice = await p.innerText("#toast");
  assert.match(notice, /外部修改/);
  assert.match(notice, /boardA/);
  assert.match(notice, /a\.c/);
  await save();
  assert.ok((await writes()).at(-1).text.endsWith("v1draft"));
});
test("slow save success never reports unqualified completion in another project", async (t) => {
  const { p, open, click, release, type, dirty } = await draft(t);
  await open("/boardB");
  await click("file", "a.c");
  await type("unsaved");
  await release("first");
  assert.equal(await dirty(), true);
  const notice = await p.innerText("#toast");
  if (/已保存/.test(notice)) assert.match(notice, /boardA/);
  await click("back");
  assert.equal(await dirty(), false);
});
test("slow save refreshes Git when the first write succeeds but the next fails", async (t) => {
  const { p, click, release, hold, waiting, type, save, dirty, writes } = await draft(t);
  await type("v2");
  await hold("second", { op: "save" });
  await save();
  await click("git");
  await release("first");
  await waiting("second");
  await p.evaluate(() => (mock.rejectSave = true));
  await release("second");
  assert.equal(await dirty(), true);
  assert.equal((await writes()).length, 2);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 2);
  await click("save");
  assert.equal((await writes()).at(-1).hash, "saved");
  assert.ok((await writes()).at(-1).text.endsWith("v1v2"));
  assert.equal(await dirty(), false);
});
test("slow save failure without writes leaves Git intact and preserves later edits", async (t) => {
  const { p, click, release, type, save, dirty, writes, get } = await draft(t);
  await type("v2");
  await save();
  await type("later");
  await click("git");
  await get("history").waitFor();
  await p.evaluate(() => (mock.rejectSave = true));
  await release("first");
  assert.equal(await dirty(), true);
  assert.equal((await writes()).length, 1);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 1);
  assert.ok(await get("history").isVisible());
  await click("save");
  assert.equal((await writes()).at(-1).hash, "fixture");
  assert.ok((await writes()).at(-1).text.endsWith("v1v2later"));
  assert.equal(await dirty(), false);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 2);
});
test("slow save undo during the write can explicitly restore the original text", async (t) => {
  const { p, save, dirty, writes, release } = await draft(t);
  await p.keyboard.press("Control+z");
  assert.equal(await dirty(), false);
  await save();
  await release("first");
  const calls = await writes();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].text, calls[0].text.slice(0, -2));
  assert.equal(calls[1].hash, "saved");
  assert.equal(await dirty(), false);
});
test("failed root refresh marks stale cache and stops descendant requests", async (t) => {
  const {p,click,get} = await largeTree(t);
  await p.evaluate(()=>{mock.failPath="/boardA";mock.calls.length=0});
  await click("refresh");
  assert.equal(await get("retryDirectory").count(),1);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==="ls").length),1);
  await click("retryDirectory");
  assert.equal(await get("retryDirectory").count(),0);
  assert.equal(await get("moreFiles").count(),1);
});

test("failed branch suppresses reads below cached children", async (t) => {
  const {p,click,get} = await largeTree(t);
  await click("dir","src/sub");
  await get("file","src/sub/driver.c").waitFor();
  await p.evaluate(()=>{mock.failPath="/boardA";mock.failChild="src";mock.calls.length=0});
  await click("refresh");
  await get("retryDirectory").waitFor();
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==="ls").map(q=>q.path||"")),["","src"]);
});

test("recreated directory does not reuse a removed subtree", async (t) => {
  const {p,click,get} = await largeTree(t);
  await p.evaluate(()=>mock.missing=true);
  await click("refresh");
  assert.equal(await get("dir","src").count(),0);
  await p.evaluate(()=>{mock.missing=false;mock.large=false});
  await click("refresh");
  assert.equal(await get("dir","src").getAttribute("aria-expanded"),"false");
  await click("dir","src");
  await get("file","src/driver.c").waitFor();
  assert.equal(await get("moreFiles").count(),0);
});

test("Git reveals a paged untracked folder", async (t) => {
  const {p,click,open,get} = await app(t);
  await open();
  await p.evaluate(()=>mock.deep=true);
  await click("git");
  await click("changed");
  const dir=get("dir","src/folder299");
  assert.equal(await dir.count(),1);
  assert.equal(await dir.getAttribute("aria-expanded"),"true");
  assert.ok(await dir.evaluate(el=>el.getBoundingClientRect().bottom<=el.closest("#list").getBoundingClientRect().bottom));
});
test("Git folder reveal drops a delayed jump after a file click", async (t) => {
  const {p,click,open,hold,waiting,release,current} = await app(t);
  await open();
  await p.evaluate(()=>mock.deep=true);
  await hold("slowDir",{op:"ls",path:"src"});
  await click("git");
  await click("changed");
  await waiting("slowDir");
  await click("file","a.c");
  await release("slowDir");
  assert.equal(await current(),"a.c");
  assert.equal(await p.evaluate(()=>mock.calls.some(q=>q.path==="src/folder299")),false);
});

for (const source of ["file", "Git diff", "file with existing terminal"]) {
  test("slow " + source + " never steals terminal typing", async (t) => {
    const { p, open, click, hold, waiting, release, current } = await app(t);
    const existing = source === "file with existing terminal";
    await open();
    await click("file", "a.c");
    if (existing) {
      await click("shell");
      await release("connect");
    }
    if (source === "Git diff") {
      await click("git");
      await hold("slow", { op: "diff" });
      await click("work");
    } else {
      await hold("slow", { op: "read", path: "b.c" });
      await click("file", "b.c");
    }
    await waiting("slow");
    if (existing) await p.locator(".xterm-helper-textarea").focus();
    else {
      await click("shell");
      await release("connect");
    }
    await release("slow");
    await p.keyboard.type("x");
    assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "x"]]);
    assert.equal(await current(), "a.c");
  });
}

test("typing in the current editor cancels a pending file change", async (t) => {
  const { p, open, click, hold, waiting, release, current } = await app(t);
  await open();
  await click("file", "a.c");
  await hold("slow", { op: "read", path: "b.c" });
  await click("file", "b.c");
  await waiting("slow");
  await p.locator("#editor textarea.inputarea").focus();
  await p.keyboard.type("X");
  await release("slow");
  await p.keyboard.type("Y");
  assert.equal(await current(), "a.c");
  await click("save");
  const saved = await p.evaluate(() => mock.calls.find(q => q.op === "save"));
  assert.equal(saved.path, "a.c");
  assert.match(saved.text, /^XY/);
});


test("navigation from editor with a visible terminal keeps typing in editor", async (t) => {
  const { open, click, p, get, current, release } = await app(t);
  await open();
  await click("file", "a.c");
  await click("shell");
  await release("connect");
  await p.locator("#editor textarea.inputarea").focus();
  await p.keyboard.press("Control+p");
  await p.fill("dialog [name=term]", "driver");
  await p.keyboard.press("Enter");
  await get("result").waitFor();
  await p.keyboard.press("Enter");
  assert.equal(await current(), "src/driver.c");
  await p.keyboard.press("Alt+ArrowLeft");
  assert.equal(await current(), "a.c");
  await p.keyboard.type("X");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  await p.keyboard.press("Alt+ArrowRight");
  assert.equal(await current(), "src/driver.c");
  await p.keyboard.type("Y");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
});
test("sidebar changes never redirect editor typing to a visible terminal", async (t) => {
  const { open, click, p, release } = await app(t);
  await open();
  await click("shell");
  await release("connect");
  await click("file", "a.c");
  await p.keyboard.press("Control+b");
  await p.keyboard.type("X");
  await p.keyboard.press("Control+b");
  await p.keyboard.type("Y");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  await click("save");
  assert.match(await p.evaluate(() => mock.calls.find(q => q.op === "save").text), /^XY/);
});
test("returning after a maximized foreign terminal keeps the local tree and editor visible", async (t) => {
  const { open, click, p, get, release, current } = await app(t);
  await open("/primary");
  await click("shell");
  await release("connect");
  await open("/secondary");
  await click("file", "a.c");
  await click("shell");
  await release("connect");
  await click("session", "0");
  await click("zoom");
  await open("/third");
  await click("back");
  assert.equal(await p.isVisible("#terms"), false);
  assert.equal(await current(), "a.c");
  assert.equal(await get("file", "a.c").isVisible(), true);
});

async function startSerial(ui) {
  const { p, open, click, waiting } = ui;
  await open();
  await click("serial");
  await p.locator("dialog button[type=submit]").click();
  await waiting("connect");
}


test('serial retry waits for the dismissed connection to release the port', async t => {
  const ui = await app(t), {p, click, release, waiting} = ui;
  await startSerial(ui); await p.keyboard.press('Escape');
  await p.evaluate(() => mock.holdClose = true);
  await click('serial'); await p.locator('dialog [type=submit]').click();
  assert.equal(await p.evaluate(() => mock.connections.length),1);
  await release('connect'); await waiting('close');
  assert.equal(await p.evaluate(() => mock.connections.length),1);
  await release('close'); await release('connect');
  await p.fill('#line','test'); await p.keyboard.press('Enter');
  const [old, next] = await p.evaluate(() => mock.connections);
  assert.deepEqual(await p.evaluate(() => mock.operations.filter(q => q.op === 'close').map(q => q.id)),[old.id]);
  assert.deepEqual(await p.evaluate(() => mock.keys),[[next.id,'test\r\n']]);
});

test('serial retry after a failed start skips a cancelled intermediate request', async t => {
  const ui = await app(t), {p, click, release} = ui;
  await startSerial(ui);
  for (const baud of ['9600','57600']) {
    await p.keyboard.press('Escape'); await click('serial');
    await p.fill('dialog [name=baud]',baud); await p.locator('dialog [type=submit]').click();
  }
  assert.equal(await p.evaluate(() => mock.connections.length),1);
  await p.evaluate(() => mock.failConnect = true); await release('connect');
  await p.evaluate(() => mock.failConnect = false); await release('connect');
  assert.deepEqual(await p.evaluate(() => mock.connections.map(q => q.baud)),[115200,57600]);
  assert.match(await p.innerText('#bar'),/57600/);
});

test('serial send cannot be re-confirmed after a pending write clears the draft', async t => {
  const ui = await app(t), {p, click, release, open, waiting} = ui;
  await startSerial(ui); await release('connect');
  await open('/boardB'); await click('serial'); await p.fill('#line','once');
  await p.evaluate(() => mock.holdWrite = true);
  await click('send'); await p.locator('dialog [type=submit]').click(); await waiting('write');
  await p.keyboard.press('Escape'); await click('send'); await release('write');
  if (await p.isVisible('dialog')) await p.locator('dialog [type=submit]').click();
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['once\r\n']);
  assert.equal(await p.inputValue('#line'),'');
});

test('serial send ignores held Enter and IME processing while accepting deliberate blank lines', async t => {
  const ui = await app(t), {p, release} = ui;
  await startSerial(ui); await release('connect'); await p.fill('#line','first');
  await p.keyboard.down('Enter'); await p.keyboard.down('Enter'); await p.keyboard.up('Enter');
  await p.keyboard.press('Enter'); await p.fill('#line','输入法');
  await p.dispatchEvent('#line','keydown',{key:'Enter',keyCode:229});
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['first\r\n','\r\n']);
  assert.equal(await p.inputValue('#line'),'输入法');
});

test('terminal startup during a failed close restores the original input target', async t => {
  const {p, click, open, waiting, release, get} = await app(t);
  await open(); await click('shell'); await waiting('connect'); await p.keyboard.type('x');
  await p.evaluate(() => { mock.holdClose = true; mock.failClose = true; });
  await click('endShell'); await p.locator('dialog [type=submit]').click(); await waiting('close');
  await release('connect');
  assert.equal(await p.evaluate(() => mock.operations.filter(q => q.op === 'close').length),1);
  await release('close'); assert.match(await p.innerText('dialog #message'),/模拟断开失败/);
  await p.keyboard.press('Escape'); await click('shell'); await p.keyboard.type('y');
  assert.doesNotMatch(await get('session','0').innerText(),/连接中|正在关闭/);
  const id = await p.evaluate(() => mock.connections[0].id);
  assert.deepEqual(await p.evaluate(() => mock.keys),[[id,'y']]);
});

test('terminal write failure discards queued command and Enter only in the original session', async t => {
  const {p, open, click, waiting, release} = await app(t);
  await open(); await click('shell'); await release('connect');
  await p.evaluate(() => mock.holdWrite = true);
  await p.keyboard.type('#'); await waiting('write');
  await p.keyboard.type('echo test'); await p.keyboard.press('Enter');
  await click('newShell'); await release('connect'); await p.keyboard.type('x');
  await p.evaluate(() => mock.failWriteOnce = true);
  await release('write');
  await click('session','0'); await p.keyboard.type('y');
  const [first, second] = await p.evaluate(() => mock.connections.map(q => q.id));
  assert.deepEqual(await p.evaluate(() => mock.operations.filter(q => q.op === 'write').map(q => [q.id,q.text])),
    [[first,'#'],[second,'x'],[first,'y']]);
  assert.deepEqual(await p.evaluate(() => mock.keys), [[second,'x'],[first,'y']]);
  assert.match(await p.textContent('#toast'),/模拟发送失败/);
});

test('terminal late write error after failed close preserves new input', async t => {
  const {p, open, click, waiting, release} = await app(t);
  await open(); await click('shell'); await release('connect');
  await p.evaluate(() => { mock.holdWrite = true; mock.failClose = true; });
  await p.keyboard.type('a'); await waiting('write');
  await click('endShell'); await p.locator('dialog [type=submit]').click();
  assert.match(await p.innerText('dialog #message'),/模拟断开失败/);
  await p.keyboard.press('Escape'); await click('shell'); await p.keyboard.type('y');
  await p.evaluate(() => mock.failWriteOnce = true);
  await release('write');
  assert.equal(await p.textContent('#toast'),'');
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['y']);
});

test('terminal write error never overwrites a later exit confirmation', async t => {
  const {p, open, click, waiting, release} = await app(t);
  await open(); await click('shell'); await release('connect');
  await p.evaluate(() => { mock.holdWrite = true; mock.failWrite = true; });
  await p.keyboard.type('x'); await waiting('write'); await p.evaluate(() => window.requestExit());
  await release('write'); assert.equal(await p.innerText('dialog #message'),'');
  assert.match(await p.textContent('#toast'),/模拟发送失败/);
  await p.keyboard.press('Escape'); await p.evaluate(() => mock.failWrite = false); await p.keyboard.type('y');
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['y']);
});

test('serial write error keeps the exit confirmation and the unsent draft', async t => {
  const ui = await app(t), {p, waiting, release} = ui;
  await startSerial(ui); await release('connect');
  await p.evaluate(() => { mock.holdWrite = true; mock.failWrite = true; });
  await p.fill('#line','retry'); await p.keyboard.press('Enter'); await waiting('write');
  await p.evaluate(() => window.requestExit()); await release('write');
  assert.equal(await p.innerText('dialog #message'),''); assert.match(await p.textContent('#toast'),/模拟发送失败/);
  await p.keyboard.press('Escape'); assert.equal(await p.inputValue('#line'),'retry');
  await p.evaluate(() => mock.failWrite = false); await p.keyboard.press('Enter');
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['retry\r\n']);
});

test('terminal startup after a failed close drops the cancelled input', async t => {
  const {p, click, open, waiting, release} = await app(t);
  await open(); await click('shell'); await waiting('connect'); await p.keyboard.type('old');
  await p.evaluate(() => mock.failClose = true);
  await click('endShell'); await p.locator('dialog [type=submit]').click();
  assert.match(await p.innerText('dialog #message'),/模拟断开失败/);
  await p.keyboard.press('Escape'); await click('shell'); await p.keyboard.type('y'); await release('connect');
  const id = await p.evaluate(() => mock.connections[0].id);
  assert.deepEqual(await p.evaluate(() => mock.keys),[[id,'y']]);
});

test('serial send button ignores auto-repeat while preserving keyboard activation', async t => {
  const ui = await app(t), {p, release, get} = ui;
  await startSerial(ui); await release('connect'); await p.fill('#line','test');
  await get('send').focus(); await p.keyboard.down('Enter'); await p.keyboard.down('Enter'); await p.keyboard.up('Enter');
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['test\r\n']);
});

test('serial retry allows an independent port to connect while the old request drains', async t => {
  const ui = await app(t), {p, click, release} = ui;
  await startSerial(ui); await p.keyboard.press('Escape');
  await p.evaluate(() => { mock.extraPort = true; });
  await click('serial'); await p.selectOption('dialog [name=port]','TEST-2');
  await p.locator('dialog [type=submit]').click(); await release('connect2'); await release('connect');
  assert.match(await p.innerText('#bar'),/TEST-2/);
  await p.fill('#line','test'); await p.keyboard.press('Enter');
  const [old, next] = await p.evaluate(() => mock.connections);
  assert.deepEqual(await p.evaluate(() => mock.operations.filter(q => q.op === 'close').map(q => q.id)),[old.id]);
  assert.deepEqual(await p.evaluate(() => mock.keys),[[next.id,'test\r\n']]);
});

test('terminal second close while the first is pending leaves no stale confirmation', async t => {
  const {p, click, open, waiting, release} = await app(t);
  await open(); await click('shell'); await release('connect'); await p.evaluate(() => mock.holdClose = true);
  await click('endShell'); await p.locator('dialog [type=submit]').click(); await waiting('close');
  await p.keyboard.press('Escape'); await click('endShell'); await release('close');
  assert.equal(await p.isVisible('dialog'),false);
  assert.equal(await p.evaluate(() => mock.operations.filter(q => q.op === 'close').length),1);
});


test('background serial disconnect keeps the terminal tab focused across cancelled exit', async t => {
  const ui = await app(t), {p, click, release, get} = ui;
  await startSerial(ui); await release('connect');
  await click('shell'); await release('connect');
  await click('newShell'); await release('connect');
  await get('session','0').focus();
  await p.evaluate(() => window.requestExit());
  assert.match(await p.innerText('dialog'), /退出工作台/);
  await p.evaluate(() => mock.channels[0].onmessage(''));
  await p.keyboard.press('Escape');
  assert.ok(await get('session','0').evaluate(el => el === document.activeElement));
  await p.keyboard.press('Enter'); await p.keyboard.type('x');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.connections[1].id),'x']]);
  await click('serial');
  assert.match(await p.innerText('#bar'), /已断开/);
});

test('serial disconnect leaves an unrelated exit dialog intact', async t => {
  const ui = await app(t), {p, release} = ui;
  await startSerial(ui); await release('connect');
  await p.evaluate(() => window.requestExit());
  await p.evaluate(() => mock.channels[0].onmessage(''));
  assert.equal(await p.innerText('dialog #message'), '');
  await p.keyboard.press('Escape');
  assert.match(await p.innerText('#bar'), /已断开/);
  assert.equal(await p.evaluate(() => !!mock.quit), false);
});

async function pendingTask(ui, delay = 'poll') {
  const {p, click, hold, waiting} = ui;
  await hold(delay,{op:delay});
  await click('build');
  await p.fill('dialog [name=command]', 'fixture');
  await p.locator('dialog [type=submit]').click();
  await waiting(delay);
}

for (const source of ['serial','build']) {
  test(source + ' status update preserves log filter selection and node', async t => {
    const ui = await app(t), {p, open, release} = ui;
    await p.setViewportSize({width:860,height:560});
    if (source === 'serial') { await startSerial(ui); await release('connect'); }
    else { await open(); await pendingTask(ui); }
    await p.fill('#filter','abcdef');
    await p.evaluate(() => {
      mock.field = document.activeElement;
      mock.field.setSelectionRange(1,5,'backward');
    });
    if (source === 'serial') await p.evaluate(() => mock.channels[0].onmessage(''));
    else await release('poll');
    await p.keyboard.type('x');
    assert.equal(await p.inputValue('#filter'),'axf');
    assert.ok(await p.evaluate(() => mock.field === document.activeElement));
  });
}

test('build status keeps the pause control ready for Enter', async t => {
  const ui = await app(t), {p, open, get, release} = ui;
  await open(); await pendingTask(ui);
  await get('pause').focus(); await release('poll');
  await p.keyboard.press('Enter');
  assert.match(await get('pause').getAttribute('title'), /恢复/);
  assert.ok(await get('pause').evaluate(el => el === document.activeElement));
});

for (const moved of [false, true]) {
  test('build reconnect keeps keyboard focus ' + (moved ? 'on the new target' : 'near the removed control'), async t => {
    const ui = await app(t), {p, open, get, hold, waiting, release} = ui;
    await open(); await pendingTask(ui);
    await p.evaluate(() => mock.pollOffline = true);
    await release('poll');
    await get('poll').focus(); await p.keyboard.press('Enter');
    assert.ok(await get('poll').evaluate(el => el === document.activeElement));
    await p.evaluate(() => mock.pollOffline = false);
    await hold('retry', {op:'poll'}); await p.keyboard.press('Enter'); await waiting('retry');
    if (moved) await get('pause').focus();
    await release('retry');
    assert.equal(await get('poll').count(),0);
    const target = moved ? get('pause') : p.locator('#filter');
    assert.ok(await target.evaluate(el => el === document.activeElement));
  });
}

test('late build startup leaves the current project terminal active', async t => {
  const ui = await app(t), {p, click, open, release} = ui;
  await open(); await pendingTask(ui,'start');
  await p.keyboard.press('Escape'); await open('/boardB');
  await click('shell'); await release('connect'); await p.keyboard.type('x');
  await release('start'); await p.keyboard.type('y');
  const id = await p.evaluate(()=>mock.connections[0].id);
  assert.deepEqual(await p.evaluate(()=>mock.keys),[[id,'x'],[id,'y']]);
  assert.ok(await p.isVisible('#terms'));
  await click('task','test-task');
  assert.match(await p.innerText('#bar'),/boardA.*成功/);
  assert.match(await p.innerText('#log'),/ok/);
});

test("serial draft keeps Chinese text and line ending across zoom, hide and terminal selection", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.fill("#line", "查询温度 <主板> & '测试'");
  await p.selectOption("#eol", "LF");
  await click("zoom");
  await click("hide");
  await click("shell");
  await release("connect");
  await click("serial");
  assert.equal(await p.inputValue("#line"), "查询温度 <主板> & '测试'");
  assert.equal(await p.inputValue("#eol"), "LF");
  await p.locator("#line").dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
});

test("serial draft follows its connection across projects and still requires confirmation", async t => {
  const ui = await app(t), { p, click, open, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.fill("#line", "设备状态");
  await p.selectOption("#eol", "无");
  await open("/other");
  await click("serial");
  assert.equal(await p.inputValue("#line"), "设备状态");
  assert.equal(await p.inputValue("#eol"), "无");
  await click("send");
  assert.match(await p.innerText("dialog"), /boardA.*TEST-1/);
  await p.keyboard.press("Escape");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  assert.equal(await p.inputValue("#line"), "设备状态");
});

test("serial draft survives a delayed write across panel changes", async t => {
  const ui = await app(t), { p, click, waiting, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.evaluate(() => mock.holdWrite = true);
  await p.fill("#line", "发送");
  await p.selectOption("#eol", "CR");
  await click("send");
  await waiting("write");
  await p.fill("#line", "下一条");
  await click("hide");
  await release("write");
  await click("serial");
  assert.equal(await p.inputValue("#line"), "下一条");
  assert.equal(await p.inputValue("#eol"), "CR");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "发送\r"]]);
});

test("serial close failure blocks sending until release is confirmed and keeps the draft", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await startSerial(ui); await release('connect'); await p.fill('#line','旧连接');
  await p.evaluate(() => mock.failClose = true);
  await click('unplug'); await p.locator('dialog button[type=submit]').click();
  assert.match(await p.innerText('dialog #message'), /模拟断开失败/);
  await p.keyboard.press('Escape');
  assert.match(await p.innerText('#logState'), /请重试断开/);
  await click('send'); await p.focus('#line'); await p.keyboard.press('Enter');
  assert.equal(await p.inputValue('#line'), '旧连接');
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  await p.evaluate(() => mock.failClose = false);
  await click('unplug'); await p.locator('dialog button[type=submit]').click();
  assert.equal(await p.locator('#line').count(), 0);
});

test("serial draft and line ending reset even when reconnecting the same port", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.fill("#line", "旧连接");
  await p.selectOption("#eol", "无");
  await click("unplug");
  await p.locator("dialog button[type=submit]").click();
  assert.equal(await p.locator("#line").count(), 0);
  await click("serial");
  await p.locator("dialog button[type=submit]").click();
  await release("connect");
  assert.equal(await p.inputValue("#line"), "");
  assert.equal(await p.inputValue("#eol"), "CRLF");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
});

test("cancelled serial startup releases the late connection without replacing another panel", async t => {
  const ui = await app(t), { p, click, open, release } = ui;
  await startSerial(ui);
  await p.keyboard.press("Escape");
  await open("/other");
  await click("file", "a.c");
  await release("connect");
  assert.equal(await p.evaluate(() => mock.live), null);
  assert.equal(await p.isVisible("#send"), false);
});

test("slow serial send preserves text already typed for the next command", async t => {
  const ui = await app(t), { p, click, waiting, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.evaluate(() => mock.holdWrite = true);
  await p.fill("#line", "first");
  await p.keyboard.press("Enter");
  await waiting("write");
  await p.fill("#line", "second");
  await release("write");
  assert.equal(await p.inputValue("#line"), "second");
});

test("serial input blocks duplicate sends while the first write is pending", async t => {
  const ui = await app(t), { p, waiting, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.evaluate(() => mock.holdWrite = true);
  await p.fill("#line", "once");
  await p.keyboard.press("Enter");
  await waiting("write");
  await p.keyboard.press("Enter");
  await release("write");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "once\r\n"]]);
});
test("serial send in a different project requires confirmation of the original port", async t => {
  const ui = await app(t), { p, click, open, release } = ui;
  await startSerial(ui);
  await release("connect");
  await open("/other");
  await click("serial");
  await p.fill("#line", "sample");
  await p.selectOption("#eol", "LF");
  await click("send");
  assert.match(await p.innerText("dialog"), /boardA.*TEST-1/);
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(() => mock.keys?.length || 0), 0);
  await click("send");
  await p.locator("dialog button[type=submit]").click();
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "sample\n"]]);
});

test("late serial disconnect leaves the newly selected terminal in place", async t => {
  const ui = await app(t), { p, click, waiting, release } = ui;
  await startSerial(ui);
  await release("connect");
  await p.evaluate(() => mock.holdClose = true);
  await click("unplug");
  await p.locator("dialog button[type=submit]").click();
  await waiting("close");
  await p.keyboard.press("Escape");
  await click("shell");
  await release("connect");
  await release("close");
  assert.equal(await p.isVisible("#terms"), true);
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "x"]]);
});

test('narrow tree keeps keyboard focus on the directory terminal action across a late read', async t => {
  const {p, open, get, hold, waiting, release} = await app(t);
  await p.setViewportSize({width:860, height:560});
  await open();
  await hold('src', {op:'ls', path:'src'});
  await get('dir','src').focus();
  await p.keyboard.press('Enter');
  await waiting('src');
  assert.ok(await get('dir','src').evaluate(el => el === document.activeElement));
  await p.keyboard.press('Tab');
  await p.keyboard.press('Tab');
  await release('src');
  assert.ok(await get('shellIn','src').evaluate(el => el === document.activeElement));
  await p.keyboard.press('Enter');
  await release('connect');
  await p.keyboard.type('x');
  const {keys, connections:[session]} = await p.evaluate(() => mock);
  assert.equal(session.cwd, 'src');
  assert.deepEqual(keys, [[session.id, 'x']]);
});

test('narrow terminal labels distinguish long paths of identically named projects before activation', async t => {
  const {p, open, click, get, release} = await app(t);
  await p.setViewportSize({width:860, height:560});
  const prefix = '/home/developer/projects/linux-kernel-board-support-package/';
  for (const dir of ['RK3576','SG368Z','reference']) {
    await open(prefix + dir + '/board');
    await get('dir','src').hover();
    await click('shellIn','src');
    await release('connect');
  }
  for (const [i,dir] of ['RK3576','SG368Z'].entries()) {
    const tab = get('session',String(i));
    assert.ok((await tab.getAttribute('title')).includes(prefix + dir + '/board'));
    assert.ok((await tab.innerText()).includes(dir + '/board'));
    assert.ok(await tab.locator('span').evaluate(el => el.clientWidth >= el.scrollWidth));
  }
  await get('session','0').focus();
  await p.keyboard.press('Tab');
  await p.keyboard.press('Enter');
  await p.keyboard.type('x');
  const {keys, connections} = await p.evaluate(() => mock);
  assert.deepEqual(keys, [[connections[1].id, 'x']]);
});

test('narrow terminal bar keeps the keyboard target visible on window resize', async t => {
  const {p, open, click, get, release} = await app(t);
  await open('/' + 'device-tree-'.repeat(9));
  for (let i=0; i<4; i++) {
    await click('newShell');
    await release('connect');
  }
  const target = get('session','0');
  await target.focus();
  await p.setViewportSize({width:860,height:560});
  await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await target.evaluate(el => {
    const tab = el.getBoundingClientRect(), bar = el.parentNode.getBoundingClientRect();
    return document.activeElement === el && tab.left >= bar.left-1 && tab.right <= bar.right+1;
  }));
  assert.notEqual(await target.getAttribute('aria-label'), await get('session','1').getAttribute('aria-label'));
  await p.keyboard.press('Enter');
  await p.keyboard.type('x');
  const {keys, connections} = await p.evaluate(() => mock);
  assert.deepEqual(keys, [[connections[0].id, 'x']]);
});

test('welcome new terminal starts at the project root without reusing the directory session', async t => {
  const {p, open, click, get, release} = await app(t);
  await open('/boardA');
  await get('dir','src').hover();
  await click('shellIn','src');
  await release('connect');
  await click('hide');
  await p.locator('#hero').getByText('新建终端').click();
  const requests = await p.evaluate(() => mock.connections);
  assert.deepEqual(requests.map(q => [q.root,q.cwd]), [['/boardA','src'],['/boardA','']]);
  await release('connect');
  await p.keyboard.type('x');
  await click('session','0');
  await p.keyboard.type('y');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[requests[1].id,'x'],[requests[0].id,'y']]);
});

test('directory terminal catches up with a window resize during startup before sending input', async t => {
  const {p, open, click, get, release, waiting} = await app(t);
  await open();
  await get('dir','src').hover();
  await click('shellIn','src');
  await waiting('connect');
  await p.evaluate(() => mock.holdResize = true);
  await p.setViewportSize({width: 810, height: 600});
  await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await p.keyboard.type('x');
  await release('connect');
  await waiting('resize');
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  await release('resize');
  const {connections:[initial], operations} = await p.evaluate(() => mock);
  assert.deepEqual(operations.map(q => [q.id, q.op]), [[initial.id,'resize'],[initial.id,'write']]);
  assert.ok(operations[0].cols < initial.cols && operations[0].cols > 2);
});

test('directory terminal restores focus to the correct session after out-of-order connections', async t => {
  const {p, open, click, get, release, waiting} = await app(t);
  await p.evaluate(() => mock.connectByRoot = true);
  for (const root of ['/a/board', '/b/board']) {
    await open(root);
    await get('dir','src').hover();
    await click('shellIn','src');
    await waiting('connect'+root);
  }
  await release('connect/b/board');
  await p.keyboard.type('b');
  await release('connect/a/board');
  await p.keyboard.type('c');
  await click('back');
  await p.keyboard.type('a');
  await click('forward');
  await p.keyboard.type('d');
  const {connections:[a,b], keys} = await p.evaluate(() => mock);
  assert.deepEqual(keys, [[b.id,'b'], [b.id,'c'], [a.id,'a'], [b.id,'d']]);
});

test('directory terminal closed during startup discards buffered input and spares a replacement', async t => {
  const {p, open, click, get, release, waiting} = await app(t);
  await p.evaluate(() => mock.connectByRoot = true);
  await open('/a');
  await get('dir','src').hover();
  await click('shellIn','src');
  await waiting('connect/a');
  await p.keyboard.type('x');
  await click('endShell');
  await p.locator('dialog [type=submit]').click();
  await p.locator('dialog').waitFor({state:'hidden'});
  await open('/b');
  await click('shell');
  await release('connect/b');
  await release('connect/a');
  await p.keyboard.type('b');
  const {connections:[a,b], operations, keys} = await p.evaluate(() => mock);
  assert.deepEqual(operations.filter(q => q.op === 'close').map(q => q.id), [a.id,a.id]);
  assert.deepEqual(keys, [[b.id,'b']]);
  await click('back');
  assert.equal(await p.isVisible('#terms'), false);
});

test('directory terminal opens a fresh local session and leaves the project root intact', async t => {
  const { p, open, click, get, release, waiting } = await app(t);
  await open('/boardA');
  await click('shell');
  await release('connect');
  const root = await p.evaluate(() => mock.live);
  await get('dir','src').hover();
  assert.equal(await get('shellIn','src').count(), 1);
  await click('shellIn','src');
  await waiting('connect');
  assert.equal(await get('dir','src').getAttribute('aria-expanded'), 'false');
  assert.match(await p.locator('#bar .on').getAttribute('title'), /boardA.*src/);
  await p.keyboard.type('d');
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  await release('connect');
  const [first, second] = await p.evaluate(() => mock.connections);
  assert.equal(first.cwd ?? '', '');
  assert.notEqual(second.id, root);
  assert.equal(second.root, '/boardA');
  assert.equal(second.cwd, 'src');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[second.id,'d']]);
  await click('session','0');
  await p.keyboard.type('r');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[second.id,'d'],[root,'r']]);
});

test('directory terminal opens an SSH folder from the keyboard without reading it', async t => {
  const {p, get, waiting, release, pages} = await remotePages(t);
  await get('dir','board').focus();
  await p.keyboard.press('Tab');
  assert.ok(await get('findIn','board').evaluate(el => document.activeElement === el));
  await p.keyboard.press('Tab');
  assert.ok(await get('shellIn','board').evaluate(el => document.activeElement === el && getComputedStyle(el).opacity === '1'));
  await p.keyboard.press('Enter');
  await waiting('connect');
  assert.deepEqual(await pages(), []);
  const [request] = await p.evaluate(() => mock.connections);
  assert.deepEqual([request.host,request.root,request.cwd], ['lab-a','/home','board']);
  assert.match(await p.locator('#bar .on').getAttribute('title'), /lab-a.*home.*board/);
  await release('connect');
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
});

test('directory terminal preserves nested paths and distinguishes the source project on delayed startup', async t => {
  const {p, get, open, click, waiting, release} = await app(t);
  const folder = "设备 树's & GPIO", cwd = 'src/' + folder;
  await p.setViewportSize({width: 810, height: 600});
  await open('C:\\work\\board');
  await p.evaluate(name => mock.folderName = name, folder);
  await click('dir','src');
  await get('dir',cwd).hover();
  const search = await get('findIn',cwd).boundingBox(), terminal = await get('shellIn',cwd).boundingBox();
  assert.ok(search.x + search.width <= terminal.x || terminal.x + terminal.width <= search.x);
  await click('shellIn',cwd);
  await waiting('connect');
  const [request] = await p.evaluate(() => mock.connections);
  assert.equal(request.cwd,cwd);
  assert.equal(request.root,'C:\\work\\board');
  assert.ok((await p.locator('#bar .on').getAttribute('title')).includes(cwd));
  await open('D:\\work\\board');
  await click('file','a.c');
  await release('connect');
  await p.keyboard.type('edit');
  assert.ok(await p.locator('.tab .dirtyMark').isVisible());
  await click('shell');
  await release('connect');
  assert.ok((await get('session','0').innerText()).includes(cwd));
  assert.match(await get('session','0').innerText(), /其他工程/);
  await p.keyboard.type('q');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live),'q']]);
});

test('directory terminal keeps a long session name visible in a narrow window', async t => {
  const {p, open, get, click, release} = await app(t);
  const cwd = 'src/' + 'device-tree-'.repeat(14);
  await p.setViewportSize({width: 810, height: 600});
  await open();
  await p.evaluate(name => mock.folderName = name, cwd.slice(4));
  await click('dir','src');
  await get('dir',cwd).hover();
  await click('shellIn',cwd);
  await release('connect');
  const session = p.locator('#bar .on');
  assert.ok((await session.getAttribute('title')).includes(cwd));
  assert.ok(await session.evaluate(el => {
    const tab = el.getBoundingClientRect(), bar = el.parentElement.getBoundingClientRect();
    return tab.left >= bar.left - 1 && tab.right <= bar.right + 1;
  }));
});

test("a new long-named project terminal is visible even with many other sessions", async t => {
  const { open, click, p, release } = await app(t);
  await p.setViewportSize({width: 810, height: 600});
  await open("/board_alternate_configuration");
  await click("shell");
  await release("connect");
  await click("newShell");
  await release("connect");
  await open("/board_current_configuration");
  await click("shell");
  await release("connect");
  const shown = () => p.locator("#bar .on").evaluate(el => {
    const tab = el.getBoundingClientRect(), bar = el.parentNode.getBoundingClientRect();
    return tab.left >= bar.left - 1 && tab.right <= bar.right + 1;
  });
  assert.ok(await shown());
  await click("hide");
  await click("shell");
  assert.ok(await shown());
  await p.setViewportSize({width: 1450, height: 760});
  await p.setViewportSize({width: 790, height: 590});
  await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await shown());
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "x"]]);
});

for (const next of ["project", "edit", "search", "terminal"]) {
  test("late serial port list never interrupts a newer " + next, async t => {
    const { p, click, open, release, waiting } = await app(t);
    await open();
    await click("file", "a.c");
    await p.evaluate(() => mock.holdPorts = true);
    await click("serial");
    await waiting("ports");
    if (next === "project") await open("/other");
    if (next === "edit") {
      await p.locator("#editor textarea.inputarea").focus();
      await p.keyboard.type("X");
    }
    if (next === "search") await click("search");
    if (next === "terminal") {
      await click("shell");
      await release("connect");
    }
    await release("ports");
    assert.equal(await p.isVisible("dialog [name=port]"), false);
    if (next === "search") assert.equal(await p.isVisible("dialog [name=term]"), true);
  });
}
test('late terminal close preserves the keyboard target when surviving tabs change index', async t => {
  const {p, click, open, get, release, waiting} = await app(t);
  await p.setViewportSize({width:860, height:560});
  await open('/workspace/board');
  for (let i = 0; i < 3; i++) {
    await click(i ? 'newShell' : 'shell');
    await release('connect');
  }
  await click('session', '0');
  await p.evaluate(() => mock.holdClose = true);
  await click('endShell');
  await p.locator('dialog [type=submit]').click();
  await waiting('close');
  await p.keyboard.press('Escape');
  await click('session', '2');
  await get('session', '1').focus();
  await release('close');
  assert.equal(await get('session','0').evaluate(el => document.activeElement === el), true);
  await p.keyboard.press('Enter');
  await p.keyboard.type('x');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.connections[1].id),'x']]);
});

test('repeated terminal retries replace only empty failures for the same project and cwd', async t => {
  const {p, click, open, get, release, waiting} = await app(t);
  await open('/a/board');
  await click('shell');
  await release('connect');
  await p.evaluate(() => mock.failConnect = true);
  await click('newShell');
  await waiting('connect');
  await p.evaluate(() => mock.channels.at(-1).onmessage(btoa('diagnostic')));
  await release('connect');
  await click('newShell');
  await release('connect');
  await get('dir','src').hover();
  await click('shellIn','src');
  await release('connect');
  await open('/b/board');
  await click('shell');
  await release('connect');
  for (let i = 0; i < 3; i++) {
    await click('shell');
    await release('connect');
    assert.equal(await p.locator('#terms > div').count(), 5);
  }
  await p.evaluate(() => mock.failConnect = false);
  await click('shell');
  await release('connect');
  await p.evaluate(() => mock.channels[4].onmessage(''));
  assert.equal(await p.locator('.xterm').count(), 5);
  assert.match(await get('session','2').getAttribute('title'), /连接失败.*\/a\/board/);
  assert.match(await get('session','3').getAttribute('title'), /连接失败.*src/);
  await p.keyboard.type('b');
  await click('back');
  await get('dir','src').hover();
  await click('shellIn','src');
  await release('connect');
  await p.keyboard.type('s');
  await click('newShell');
  await release('connect');
  await p.keyboard.type('a');
  assert.equal(await p.locator('.xterm').count(), 5);
  await click('session','1');
  assert.match(await p.innerText('#terms > div:visible'), /diagnostic/);
  await click('session','0');
  await p.keyboard.type('x');
  const ids = await p.evaluate(() => mock.connections.map(q => q.id));
  assert.deepEqual(await p.evaluate(() => mock.keys), [[ids[8],'b'],[ids[9],'s'],[ids[10],'a'],[ids[0],'x']]);
});

test('terminal tab keeps its keyboard target across a late file preview', async t => {
  const ui = await app(t), {p, open, click, get, hold, waiting, release, current} = ui;
  await open();
  await click('file','a.c');
  await click('shell'); await release('connect');
  await click('newShell'); await release('connect');
  await hold('late', {op:'read',path:'b.c'});
  await previewFile(ui,'b.c'); await waiting('late');
  const tab = get('session','0');
  await tab.focus();
  await release('late');
  assert.equal(await current(), 'a.c');
  assert.ok(await tab.evaluate(el => el === document.activeElement));
  await p.keyboard.press('Enter');
  await p.keyboard.type('x');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.connections[0].id),'x']]);
});

for (const input of ['key','paste','composition','pointer','reply','insert']) {
  test('terminal during a slow search preview receives ' + input, async t => {
    const {p, open, click, get, hold, waiting, release, current} = await app(t);
    await open();
    await click('file','a.c');
    await click('shell'); await release('connect');
    await p.evaluate(()=>mock.hits=[['b.c',2,'']]);
    // Open search without moving focus away from the terminal first.
    await get('search').evaluate(button => button.click());
    const field = p.locator('dialog [name=term]');
    await field.fill('b.c'); await field.press('Enter'); await get('result','0').waitFor();
    await hold('late', {op:'read',path:'b.c'});
    await field.press('Control+Enter'); await waiting('late');
    assert.ok(await p.evaluate(()=>!!document.activeElement.closest('.xterm')));
    if (input === 'key') await p.keyboard.type('x');
    if (input === 'insert') await p.keyboard.insertText('x');
    if (input === 'paste') await p.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain','hello');
      document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true}));
    });
    if (input === 'composition') await p.locator('.xterm-helper-textarea').dispatchEvent('compositionstart');
    if (input === 'pointer') await p.locator('.xterm-screen').click();
    if (input === 'reply') {
      await p.evaluate(()=>mock.channels[0].onmessage(btoa('\x1b[6n')));
      await p.waitForFunction(()=>mock.keys?.length);
    }
    await release('late');
    if (input === 'reply') {
      assert.equal(await current(), 'b.c');
      return;
    }
    if (input !== 'composition') await p.keyboard.type('y');
    assert.equal(await p.locator('.dirtyMark').count(), 0);
    assert.equal(await current(), 'a.c');
    assert.ok(await p.evaluate(()=>!!document.activeElement.closest('.xterm')));
    if (input === 'composition') return;
    const id = await p.evaluate(()=>mock.connections[0].id);
    const expected = input==='pointer'?[]:[[id,input==='paste'?'hello':'x']];
    assert.deepEqual(await p.evaluate(() => mock.keys), [...expected,[id,'y']]);
  });
}

test('closing terminals releases window resize listeners and keeps live sessions responsive', async t => {
  const {p, open, click, release} = await app(t);
  await open();
  const cdp = await p.context().newCDPSession(p);
  const {result:{objectId}} = await cdp.send('Runtime.evaluate', {expression: 'window'});
  const count = async () => (await cdp.send('DOMDebugger.getEventListeners', {objectId}))
    .listeners.filter(l => l.type === 'resize').length;
  const before = await count();
  await click('shell');
  await release('connect');
  const first = await p.evaluate(() => mock.live);
  const one = await count();
  const end = async () => {
    await click('endShell');
    await p.locator('dialog [type=submit]').click();
    await p.locator('dialog').waitFor({state:'hidden'});
  };
  for (let i = 0; i < 3; i++) {
    await click('newShell');
    await release('connect');
    await end();
  }
  assert.equal(await count(), one);
  await p.setViewportSize({width:860,height:560});
  await p.waitForFunction(id => mock.operations?.some(q => q.id === id && q.op === 'resize'), first);
  await end();
  assert.equal(await count(), before);
  assert.equal(await p.locator('#terms > div').count(), 0);
  await cdp.detach();
});

test('terminal tab distinguishes opening and failed sessions before selection', async t => {
  const {p, open, click, get, waiting, release} = await app(t);
  await open('/a/board');
  await click('shell');
  await waiting('connect');
  const tab = get('session','0');
  assert.match(await tab.innerText(), /连接中/);
  await p.keyboard.type('pending');
  await p.evaluate(() => mock.failConnect = true);
  await release('connect');
  await p.evaluate(() => mock.failConnect = false);
  await open('/b/board');
  await click('shell');
  await release('connect');
  assert.match(await tab.innerText(), /连接失败.*其他工程/);
  assert.match(await tab.getAttribute('aria-label'), /连接失败.*a\/board/);
  assert.doesNotMatch(await get('session','1').innerText(), /连接中|连接失败|已结束/);
  await p.keyboard.type('x');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), 'x']]);
});

test('terminal exit marks the original session without moving keyboard focus', async t => {
  const {p, open, click, get, release} = await app(t);
  await open();
  await click('shell');
  await release('connect');
  await click('newShell');
  await release('connect');
  const current = get('session','1');
  await current.focus();
  await p.evaluate(() => mock.channels[0].onmessage(''));
  assert.match(await get('session','0').innerText(), /已结束/);
  assert.equal(await current.evaluate(el => document.activeElement === el), true);
  await p.keyboard.press('Enter');
  await p.keyboard.type('x');
  await click('session','0');
  await p.keyboard.type('never send');
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), 'x']]);
});

test('terminal exit before registration stays visible and drops pending input', async t => {
  const {p, open, click, get, release, waiting} = await app(t);
  await open();
  await click('shell');
  await waiting('connect');
  await p.keyboard.type('discard');
  await p.evaluate(() => mock.channels[0].onmessage(''));
  await release('connect');
  assert.match(await get('session','0').innerText(), /已结束/);
  assert.deepEqual(await p.evaluate(() => mock.keys ?? []), []);
});

test("terminal input waits for session registration", async (t) => {
  const { p, click, open, waiting, release } = await app(t);
  await open();
  await click("shell");
  await waiting("connect");
  await p.locator(".xterm-helper-textarea").focus();
  await p.keyboard.type("echo test");
  assert.equal(await p.evaluate(()=>mock.keys?.length||0),0);
  await release("connect");
  assert.equal(await p.evaluate(()=>mock.keys.filter(([id])=>id===mock.live).map(([,s])=>s).join("")),"echo test");
});
test("terminal cancellation drops early input", async (t) => {
  const { p, click, open, waiting, release } = await app(t);
  await open();
  await click("shell");
  await waiting("connect");
  await p.locator(".xterm-helper-textarea").focus();
  await p.keyboard.type("pending");
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({state:"hidden"});
  await release("connect");
  await click("shell");
  await release("connect");
  assert.equal(await p.evaluate(()=>mock.keys?.length||0),0);
});

test("terminal startup failure discards input before retry", async (t) => {
  const { p, click, open, waiting, release } = await app(t);
  await open();
  await p.evaluate(()=>mock.failConnect=true);
  await click("shell");
  await waiting("connect");
  await p.locator(".xterm-helper-textarea").focus();
  await p.keyboard.type("pending");
  await release("connect");
  await p.evaluate(()=>mock.failConnect=false);
  await click("newShell");
  await release("connect");
  assert.equal(await p.evaluate(()=>mock.keys?.length||0),0);
});
test("closing the last project terminal does not focus another project", async (t) => {
  const {p,click,open,release,get} = await app(t);
  for (const root of ["/boardA","/boardB"]) {
    await open(root);
    await click("shell");
    await release("connect");
  }
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({state:"hidden"});
  assert.equal(await get("session").isVisible(), false);
  await click("back");
  assert.match(await p.innerText("#bar"),/boardA/);
});

test("reopening the terminal targets the last selected session in this project", async (t) => {
  const { p, click, open, release } = await app(t);
  await open();
  await click("shell");
  await release("connect");
  await click("newShell");
  await release("connect");
  const current = await p.evaluate(() => mock.live);
  await click("hide");
  await click("shell");
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[current, "x"]]);
});

test("cross-project terminal selection identifies its owner and is never automatic on back", async (t) => {
  const { p, click, open, release } = await app(t);
  await open("/lab/board");
  await click("shell");
  await release("connect");
  const lab = await p.evaluate(() => mock.live);
  await open("/other/board");
  await click("shell");
  await release("connect");
  const other = await p.evaluate(() => mock.live);
  await p.locator('#bar [data-action="session"]').first().click();
  assert.match(await p.innerText("#bar .on"), /\/lab\/board/);
  await p.keyboard.type("a");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[lab, "a"]]);
  await open("/third");
  await click("back");
  assert.equal(await p.isVisible("#terms"), false);
  await click("shell");
  await p.keyboard.type("b");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[lab, "a"], [other, "b"]]);
});

test("a late terminal close leaves the new project's editor focused", async (t) => {
  const { p, click, open, release, waiting } = await app(t);
  await open("/boardB");
  await click("shell");
  await release("connect");
  await open("/boardA");
  await click("shell");
  await release("connect");
  await p.evaluate(() => mock.holdClose = true);
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await waiting("close");
  await p.keyboard.press("Escape");
  await open("/boardB");
  await click("file", "a.c");
  await release("close");
  await p.keyboard.type("x");
  assert.equal(await p.isVisible("#terms"), false);
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
});

test("closing one terminal keeps the remaining local session focused", async (t) => {
  const { p, click, open, release } = await app(t);
  await open();
  await click("shell");
  await release("connect");
  const first = await p.evaluate(() => mock.live);
  await click("newShell");
  await release("connect");
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[first, "x"]]);
});

test("ending a selected foreign terminal never redirects input to the editor project", async (t) => {
  const { p, click, open, release } = await app(t);
  for (const root of ["/boardA", "/boardB"]) {
    await open(root);
    await click("shell");
    await release("connect");
  }
  await p.locator('#bar [data-action="session"]').first().click();
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  assert.equal(await p.isVisible("#terms"), false);
});

test("a delayed close cannot hide another project's active terminal", async (t) => {
  const { p, click, open, release, waiting } = await app(t);
  await open("/boardA");
  await click("shell");
  await release("connect");
  await p.evaluate(() => mock.holdClose = true);
  await click("endShell");
  await p.locator("dialog [type=submit]").click();
  await waiting("close");
  await p.keyboard.press("Escape");
  await open("/boardB");
  await click("shell");
  await release("connect");
  const b = await p.evaluate(() => mock.live);
  await release("close");
  assert.equal(await p.isVisible("#terms"), true);
  assert.match(await p.innerText("#bar .on"), /boardB/);
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[b, "x"]]);
});

async function remoteFileTree(t, roots = ['/boardA']) {
  const ui = await app(t), {p, click} = ui;
  for (const [index, root] of roots.entries()) {
    if (index) await click('projects');
    await click('remote'); await click('alias','lab-a');
    await p.fill('#jumpPath', root); await p.press('#jumpPath','Enter'); await click('useFolder');
  }
  return ui;
}
test('slow file status tracks only the newest choice without taking focus', async t => {
  const {p, hold} = await remoteFileTree(t);
  for (const path of ['a.c','b.c']) await hold(path, {op:'read',path});
  await p.clock.install({time: new Date('2026-01-01T00:00:00Z')});
  await p.clock.pauseAt(new Date('2026-01-01T00:00:05Z'));
  const choose = path => p.evaluate(path => {
    const button = document.querySelector('[data-action=file][data-value="'+path+'"]');
    button.focus(); button.click();
  }, path);
  const state = () => p.textContent('#status');
  await choose('a.c'); await p.clock.runFor(799);
  assert.doesNotMatch(await state(), /正在读取/);
  await p.clock.runFor(1);
  assert.match(await state(), /正在读取.*a\.c/);
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), 'a.c');
  await choose('b.c'); assert.doesNotMatch(await state(), /正在读取/);
  await p.clock.runFor(900); assert.match(await state(), /正在读取.*b\.c/);
  await p.evaluate(() => mock.waiting['a.c']());
  await p.clock.runFor(100); assert.match(await state(), /正在读取.*b\.c/);
  await p.evaluate(() => mock.waiting['b.c']());
  await p.clock.runFor(1000); assert.doesNotMatch(await state(), /正在读取/);
  assert.equal(await p.getAttribute('.tab.on [data-action=tab]', 'title'), 'b.c');
});

test('slow file status clears when typing in a draft supersedes a preview', async t => {
  const ui = await remoteFileTree(t), {p, click, hold, waiting, release, current} = ui;
  await click('file','a.c'); await hold('slow',{op:'read',path:'b.c'});
  await previewFile(ui,'b.c'); await waiting('slow');
  await p.locator('#status').filter({hasText:'正在读取'}).waitFor({timeout:2500});
  await p.locator('#editor textarea.inputarea').focus(); await p.keyboard.type('edit');
  assert.doesNotMatch(await p.textContent('#status'), /正在读取/);
  await release('slow'); assert.equal(await current(),'a.c');
  assert.match(await p.textContent('#status'), /未保存/);
});

test('slow file status truncates long names at the minimum window width', async t => {
  const {p, click, hold, waiting, release} = await remoteFileTree(t);
  await p.setViewportSize({width:860,height:640});
  const path = 'board_' + '设备'.repeat(70) + '.c';
  await click('file','a.c'); await p.keyboard.type('x');
  await p.evaluate(path => {
    const button = document.querySelector('[data-action=file][data-value="b.c"]');
    button.dataset.value = path;
  },path);
  await hold('long',{op:'read',path}); await click('file',path); await waiting('long');
  const status = p.locator('#readStatus');
  await status.waitFor({timeout:3000});
  assert.ok((await status.getAttribute('title')).endsWith(path));
  assert.ok(await status.evaluate(el => el.clientWidth > 80 && el.clientWidth < el.scrollWidth &&
    el.parentElement.scrollWidth <= el.parentElement.clientWidth));
  assert.match(await p.textContent('#status'), /未保存.*行 1/);
  await release('long'); await status.waitFor({state:'detached'});
});
test('slow file status names the project and clears after a failed history read', async t => {
  const ui = await remoteFileTree(t, ['/boardB','/boardA']);
  const {p, click, hold, waiting, release, current} = ui;
  await previewFile(ui,'a.c'); await previewFile(ui,'b.c');
  await hold('history',{op:'read',root:'/boardA',path:'a.c'});
  await click('back'); await waiting('history');
  const status = p.locator('#readStatus');
  await status.waitFor({timeout:3000});
  assert.match(await status.getAttribute('title'), /lab-a.*boardA.*a\.c/);
  await p.evaluate(() => mock.deleted='a.c'); await release('history');
  await status.waitFor({state:'detached'});
  assert.match(await p.textContent('#toast'), /无法恢复预览.*a\.c/);
  assert.equal(await current(),'b.c');
});
for (const folder of ['', 'src']) test('SSH file opens survive a refresh between press and release in ' + (folder || 'root'), async t => {
  const {p, click, hold, waiting, release, get} = await remoteFileTree(t);
  const path = folder ? 'src/driver.c' : 'b.c';
  if (folder) await click('dir',folder);
  await hold('refresh', {op:'ls',path:folder});
  await click('refresh'); await waiting('refresh');
  const row = get('file',path);
  await row.hover();
  await p.mouse.down();
  await release('refresh');
  await p.mouse.up();
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path)), [path]);
  assert.equal(await p.locator('.tab.on [data-action=tab]').getAttribute('title'), path);
});

test('SSH file opens keep a preview pressed while an older read and refresh finish', async t => {
  const {p, click, hold, waiting, release, get, current} = await remoteFileTree(t);
  await hold('older', {op:'read',path:'a.c'});
  await click('file','a.c'); await waiting('older');
  await hold('refresh', {op:'ls',path:''});
  await click('refresh'); await waiting('refresh');
  await get('file','b.c').hover();
  await get('previewFile','b.c').hover();
  await p.mouse.down();
  await release('older'); await release('refresh');
  await p.mouse.up();
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path)), ['a.c','b.c']);
  assert.equal(await current(), 'b.c');
  assert.equal(await get('pinTab').count(), 1);
});
for (const change of ['removed','dragged away']) test('SSH file opens ignore a refreshed row when ' + change, async t => {
  const {p, click, hold, waiting, release, get} = await remoteFileTree(t);
  await hold('refresh', {op:'ls',path:''});
  await click('refresh'); await waiting('refresh');
  await get('file','b.c').hover();
  await p.mouse.down();
  if (change === 'removed') await p.evaluate(() => mock.missing = true);
  await release('refresh');
  if (change === 'dragged away') await get('file','a.c').hover();
  await p.mouse.up();
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read')), []);
});

test('SSH file opens skip stale clicks across same-host projects while directories are slow', async t => {
  const {p, click, hold, waiting, release, current, get} = await remoteFileTree(t, ['/boardB','/boardA']);
  await hold('dir', {op:'ls',root:'/boardA',path:'src'});
  await click('dir','src'); await waiting('dir');
  await hold('file', {op:'read',root:'/boardA',path:'a.c'});
  await click('file','a.c'); await waiting('file');
  for (const [i,path] of ['b.c','c.c','a.c','b.c'].entries()) {
    await hold('stale'+i, {op:'read',root:'/boardA',path});
    await click('file',path);
  }
  await click('projects'); await p.locator('dialog [data-action=recent][data-value="1"]').click();
  await click('dir','src'); await click('file','a.c');
  await p.evaluate(() => { mock.failPath = '/boardA'; mock.failChild = 'src'; });
  await release('dir'); await get('file','src/driver.c').waitFor();
  assert.doesNotMatch(await p.innerText('#toast'), /模拟目录失败/);
  await release('file');
  await get('tab','0').waitFor();
  assert.equal(await current(), 'a.c');
  assert.match(await p.innerText('#crumb'), /boardB/);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => [q.root,q.path])),
    [['/boardA','a.c'],['/boardB','a.c']]);
});

test('SSH file opens keep the latest pinned choice after an obsolete read fails', async t => {
  const {p, click, hold, waiting, release, current, get} = await remoteFileTree(t);
  await hold('slow', {op:'read',path:'a.c'});
  await click('file','a.c'); await waiting('slow');
  await click('file','b.c'); await click('file','c.c');
  await p.evaluate(() => mock.deleted = 'a.c');
  await release('slow');
  assert.equal(await current(), 'c.c');
  assert.equal(await get('pinTab').count(), 0);
  assert.doesNotMatch(await p.innerText('#toast'), /文件不存在/);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path)), ['a.c','c.c']);
});

test('SSH file opens reuse a pending choice when reversing direction', async t => {
  const {p, click, hold, waiting, release, current, get} = await remoteFileTree(t);
  await hold('slow', {op:'read',path:'a.c'});
  await click('file','a.c'); await waiting('slow');
  await click('file','b.c'); await click('file','a.c');
  await release('slow');
  assert.equal(await current(),'a.c');
  assert.equal(await get('pinTab').count(),0);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path)), ['a.c']);
});

test('SSH file opens discard queued reads on closing the last tab', async t => {
  const {p, click, hold, waiting, release, get} = await remoteFileTree(t);
  await click('file','a.c');
  await hold('slow', {op:'read',path:'b.c'});
  await click('file','b.c'); await waiting('slow');
  await click('file','c.c'); await click('untab','0'); await release('slow');
  assert.equal(await get('tab').count(), 0);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path)), ['a.c','b.c']);
});

for (const first of ['file', 'preview']) test('SSH file opens discard pre-save reads after closing a tab via ' + first, async t => {
  const ui = await remoteFileTree(t), {p, click, hold, waiting, release, current, get} = ui;
  const choose = kind => kind === 'file' ? click('file','a.c') : previewFile(ui,'a.c');
  await hold('old', {op:'read',path:'a.c'});
  await choose(first); await waiting('old');
  await choose(first === 'file' ? 'preview' : 'file');
  assert.equal(await current(),'a.c');
  assert.equal(await get('pinTab').count(),first === 'file' ? 1 : 0);
  await p.keyboard.type('saved'); await p.keyboard.press('Control+s');
  await p.locator('.dirtyMark').waitFor({state:'hidden'});
  await click('untab','0');
  await choose(first);
  await hold('new', {op:'read',path:'a.c'});
  await release('old'); await waiting('new');
  await p.evaluate(() => mock.longFile = mock.calls.find(q => q.op === 'save').text);
  await release('new');
  assert.equal(await current(),'a.c');
  assert.match(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), /^saved/);
});

async function slowPreviews(t) {
  const ui = await app(t), {p, click, hold, waiting} = ui;
  await click('remote'); await click('alias','lab-a');
  await p.fill('#jumpPath','/boardA'); await p.press('#jumpPath','Enter'); await click('useFolder');
  await searchFor(ui, Array.from({length:121},(_,i) => [i ? i+'.c' : 'a.c',2,'']));
  await hold('slow',{op:'read',path:'1.c'});
  await p.keyboard.press('F4'); await waiting('slow');
  const reads = () => p.evaluate(() => mock.calls.filter(q=>q.op==='read').map(q=>q.path));
  return { ...ui, reads };
}
for (const action of ['edit','project','dialog','immediate']) test('cancelled F4 keeps the last visited hit after '+action,async t=>{
  const ui=await slowPreviews(t),{p,release,open,click,current,reads}=ui;
  const press=key=>p.keyboard.press(key);
  await press('F4');
  if(action==='project'){
    await open('/boardB');await click('file','a.c');await p.keyboard.type('boardBdraft');
    await click('projects');await p.locator('dialog [data-action=recent][data-value="1"]').click();
  }else if(action==='dialog'){
    await press('Control+Shift+f');
    assert.equal(await p.getAttribute('dialog [name=term]','aria-activedescendant'),'hit0');
    await press('Escape');
  }else await p.keyboard.type('draft');
  if(action==='immediate')await press('F4');
  await release('slow');
  if(action!=='immediate'){
    assert.equal(await current(),'a.c');await press('F4');
  }
  assert.equal(await current(),'1.c');
  assert.ok(!(await reads()).includes('2.c'));
  await press('Alt+ArrowLeft'); assert.equal(await current(),'a.c');
  if(action==='edit'||action==='immediate'){
    await press('Control+s');
    const save=await p.evaluate(()=>mock.calls.find(q=>q.op==='save'));
    assert.equal(save.root,'/boardA'); assert.match(save.text,/draft/);
  }
});
test('SSH previews coalesce repeated stepping into one final read',async t => {
  const {p,release,current,reads}=await slowPreviews(t);
  for(let i=2;i<=120;i++) await p.keyboard.press('F4');
  assert.deepEqual(await reads(),['a.c','1.c']);
  await release('slow');assert.equal(await current(),'120.c');
  assert.deepEqual(await reads(),['a.c','1.c','120.c']);
  await p.keyboard.press('Alt+ArrowLeft');assert.equal(await current(),'a.c');
});
test('SSH previews reuse a pending path when reversing direction',async t=>{
  const {p,release,current,reads}=await slowPreviews(t);
  await p.keyboard.press('F4'); await p.keyboard.press('Shift+F4');
  await release('slow');assert.equal(await current(),'1.c');
  assert.deepEqual(await reads(),['a.c','1.c']);
});
for(const action of ['edit','open','project','dialog']) test('SSH previews discard obsolete queued reads on '+action,async t=>{
  const {p,release,click,current,reads,open}=await slowPreviews(t);
  await p.keyboard.press('F4');
  if(action==='edit')await p.keyboard.type('draft');
  if(action==='open')await click('file','b.c');
  if(action==='project'){await open('/second');await click('file','c.c');}
  if(action==='dialog')await p.keyboard.press('Control+p');
  await release('slow');
  assert.equal((await reads()).includes('2.c'),false);
  assert.equal(await current(),action==='open'?'b.c':action==='project'?'c.c':'a.c');
  if(action==='edit')await p.locator('.dirtyMark').waitFor();
  if(action==='dialog')assert.ok(await p.locator('dialog [name=term]').isVisible());
});

for (const key of ['Shift+ArrowRight','Control+a','ArrowDown','Shift+End']) test('SSH previews respect editor selection and save target after '+key,async t=>{
  const {p,release,current,reads}=await slowPreviews(t);
  await p.keyboard.press('F4'); await p.keyboard.press(key);
  await release('slow'); await p.keyboard.type('replace'); await p.keyboard.press('Control+s');
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==='save').map(q=>q.path)),['a.c']);
  assert.equal(await current(),'a.c'); assert.deepEqual(await reads(),['a.c','1.c']);
});
test('SSH previews only charge time spent waiting for the newest selection',async t=>{
  const {p,release,reads,current}=await slowPreviews(t);
  await p.evaluate(()=>{const now=performance.now.bind(performance); mock.delay=0;performance.now=()=>now()+mock.delay;});
  await p.keyboard.press('F4');await p.evaluate(()=>mock.delay=26000);
  await p.keyboard.press('F4');await p.evaluate(()=>mock.delay+=2000);await release('slow');
  assert.equal(await current(),'3.c'); assert.deepEqual(await reads(),['a.c','1.c','3.c']);
  assert.ok(await p.evaluate(()=>mock.calls.find(q=>q.path==='3.c').queueWaitMs>=2000));
});
test('SSH previews reject expired waits and allow retry',async t=>{
  const {p,release,reads,current}=await slowPreviews(t);
  await p.keyboard.press('F4');
  await p.evaluate(()=>{const now=performance.now.bind(performance);performance.now=()=>now()+26000;});
  await release('slow');assert.deepEqual(await reads(),['a.c','1.c']);
  assert.match(await p.innerText('#toast'),/文件读取超时/);
  await p.keyboard.press('Shift+F4');await p.keyboard.press('F4');assert.equal(await current(),'2.c');
});
test('SSH previews isolate stale failures and recover from a failed final request',async t=>{
  const {p,release,current}=await slowPreviews(t);
  await p.keyboard.press('F4'); await p.evaluate(()=>mock.deleted='1.c');await release('slow');
  assert.equal(await current(),'2.c');assert.doesNotMatch(await p.innerText('#toast'),/文件不存在/);
  await p.keyboard.press('Shift+F4');assert.match(await p.innerText('#toast'),/文件不存在/);
  await p.evaluate(()=>mock.deleted=null);await p.keyboard.press('F4');await p.keyboard.press('Shift+F4');assert.equal(await current(),'1.c');
});
for(const host of ['lab-a','lab-b'])test('SSH previews isolate identical paths across projects on '+host,async t=>{
  const ui=await slowPreviews(t),{p,click,release,current,reads}=ui;
  await p.keyboard.press('F4');await click('projects');await click('remote');await click('alias',host);
  await p.fill('#jumpPath','/boardB');await p.press('#jumpPath','Enter');await click('useFolder');
  await searchFor(ui,[['b.c',2,''],['1.c',2,'']]);await p.keyboard.press('F4');
  assert.equal(await current(),host==='lab-b'?'1.c':'b.c');
  await release('slow');assert.equal(await current(),'1.c');assert.deepEqual(await reads(),['a.c','1.c','b.c','1.c']);
  await p.keyboard.type('draft');await p.keyboard.press('Control+s');
  const write=await p.evaluate(()=>mock.calls.find(q=>q.op==='save'));
  assert.equal(write.host,host);assert.equal(write.root,'/boardB');assert.match(write.text,/boardB/);
});
async function searchFor(ui, hits, pick = 0) {
  const { p, click } = ui;
  await p.evaluate((items) => mock.hits = items, hits);
  await click("search");
  await p.fill("dialog [name=term]", hits[0][0].split("/").pop());
  await p.keyboard.press("Enter");
  await click("result", String(pick));
}
for (const entry of ['F4', 'Ctrl+P', 'idle']) test('slow preview with editor find / ' + entry, async t => {
  const ui = await app(t), { p, open, hold, waiting, release, current } = ui;
  await open();
  await searchFor(ui, [['a.c', 1, ''], ['b.c', 1, '']]);
  await hold('preview', {op:'read', path:'b.c'});
  if (entry === 'F4') {
    await p.keyboard.press('F4');
    await waiting('preview');
  }
  await p.keyboard.press('Control+f');
  const query = p.locator('.find-widget :focus');
  await query.waitFor();
  if (entry !== 'F4') {
    await p.keyboard.press('Control+p');
    await p.fill('dialog [name=term]', 'c');
    await p.keyboard.press('Enter');
    await ui.get('result', '1').waitFor();
    await p.keyboard.press('ArrowDown');
    await p.keyboard.press('Control+Enter');
    await waiting('preview');
    await query.waitFor();
  }
  if (entry === 'Ctrl+P') await p.keyboard.type('ab');
  await release('preview');
  if (entry === 'idle') return assert.equal(await current(), 'b.c');
  await p.keyboard.type('cd');
  assert.equal(await p.locator('.dirtyMark').count(), 0);
  assert.equal(await current(), 'a.c');
  assert.equal(await query.inputValue(), entry === 'F4' ? 'cd' : 'abcd');
});
for (const route of ['stay', 'folder', 'return', 'project', 'find', 'find one', 'reopen']) test('replace scope / ' + route, async t => {
  const {p, open, click, get, current} = await app(t);
  await open();
  await click('file', 'a.c');
  await p.keyboard.press('ArrowDown');
  await p.keyboard.press('Home');
  for (let i = 0; i < 3; i++) await p.keyboard.press('Shift+ArrowRight');
  const findOnly = route.startsWith('find');
  await p.keyboard.press(findOnly ? 'Control+f' : 'Control+h');
  const field = p.locator('.find-widget :focus');
  await field.waitFor();
  if (!findOnly) {
    await field.fill('float');
    await p.keyboard.press('Alt+l');
  }
  if (route === 'folder') {
    await get('dir','src').hover();
    await click('findIn','src');
    await p.fill('dialog [name=term]', 'driver');
    await p.keyboard.press('Enter');
    await click('result', '0');
    assert.equal(await current(), 'src/driver.c');
  } else if (route === 'return' || route === 'project') {
    await open('/boardB');
    await click('file', 'a.c');
    if (route === 'return') await click('back');
    assert.match(await p.innerText('#crumb'), route === 'return' ? /boardA/ : /boardB/);
  }
  if (route === 'reopen') {
    await click('file', 'b.c');
    await p.keyboard.press('Control+h');
    await p.locator('.find-widget .find-part textarea').fill('int');
    await p.locator('.find-widget .replace-part textarea').fill('long');
  }
  if (!findOnly && route !== 'stay' && route !== 'reopen') {
    assert.equal(await p.locator('.find-widget .find-part textarea').inputValue(), 'int');
    assert.ok(await p.locator('.find-widget .replace-part textarea').isHidden());
  }
  await p.keyboard.press(route === 'find one' ? 'Control+Shift+Digit1' : 'Control+Alt+Enter');
  const text = await p.evaluate(()=>monaco.editor.getEditors()[0].getValue());
  const types = { stay: ['float', 'int'], reopen: ['long', 'long'] }[route] || ['int', 'int'];
  assert.deepEqual(text.split('\n').slice(1), [types[0] + ' line2;', types[1] + ' line3;', '']);
  if (route !== 'stay' && route !== 'reopen') assert.match(await p.innerText('#toast'), /Ctrl\+H/);
});
for (const route of ['same', 'other', 'folder', 'history']) test('same model scope / ' + route, async t => {
  const ui = await app(t), {p, open, click, get} = ui;
  const path = route === 'folder' ? 'src/driver.c' : 'a.c';
  await open();
  await p.evaluate(() => mock.longFile = '// file\nint line2;\n' + '// padding\n'.repeat(197) + 'int line200;\n');
  if (route === 'folder') await click('dir', 'src');
  await click('file', path);
  const capture = () => p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return {model: ed.getModel().id, line: ed.getPosition().lineNumber,
      text: [2, 200].map(i => ed.getModel().getLineContent(i))};
  });
  if (route === 'history') {
    await searchFor(ui, [[path, 200, '']]);
    await searchFor(ui, [[path, 2, '']]);
  } else await p.keyboard.press('ArrowDown');
  await p.keyboard.press('Home');
  for (let i = 0; i < 3; i++) await p.keyboard.press('Shift+ArrowRight');
  await p.keyboard.press('Control+h');
  await p.locator('.find-widget .replace-part textarea').fill('float');
  await p.keyboard.press('Alt+l');
  const start = await capture();
  if (route === 'history') await click('back');
  else {
    if (route === 'folder') {
      await get('dir', 'src').hover();
      await click('findIn', 'src');
    } else await p.keyboard.press('Control+p');
    await p.evaluate(path => mock.hits = [[path, 2, 'int line2;'], [path, 200, 'int line200;']], path);
    await p.selectOption('dialog [name=type]', 'body');
    await p.fill('dialog [name=term]', 'int');
    await p.keyboard.press('Enter');
    await get('result', '1').waitFor();
    if (route !== 'same') await p.keyboard.press('ArrowDown');
    await p.keyboard.press(route === 'folder' ? 'Control+Enter' : 'Enter');
  }
  const before = await capture();
  assert.equal(before.model, start.model);
  assert.equal(before.line, route === 'same' ? 2 : 200);
  await p.keyboard.press('Control+Alt+Enter');
  const expected = ['float line2;', 'int line200;'];
  assert.deepEqual((await capture()).text, route === 'same' ? expected : start.text);
  if (route === 'other') {
    // Explicit reopening keeps the old scope bounded instead of widening it.
    await p.keyboard.press('Control+h');
    await p.keyboard.press('Control+Alt+Enter');
    assert.deepEqual((await capture()).text, expected);
  }
});
test("reveal current file expands only its ancestors, including paged entries", async (t) => {
  const ui = await app(t), { p, click, open, get } = ui;
  await open();
  await p.evaluate(() => mock.large = true);
  await searchFor(ui, [["src/499.c", 1, ""]]);
  assert.equal(await get("reveal").count(), 1);
  await click("reveal");
  const target = get("file", "src/499.c");
  await target.waitFor();
  assert.ok(await target.evaluate(el => el.classList.contains("on") && el.getBoundingClientRect().bottom <= el.closest("#list").getBoundingClientRect().bottom));
  assert.ok(await p.evaluate(() => !!document.activeElement.closest(".monaco-editor")));
  await click("toggle");
  await p.keyboard.press("Control+Shift+e");
  await target.waitFor();
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === "ls").map(q => q.path)), ["", "src"]);
});
test("reveal stops when the user collapses a loading ancestor", async (t) => {
  const ui = await app(t), { p, click, open, get, hold, waiting, release } = ui;
  await open();
  await p.evaluate(() => mock.large = true);
  await searchFor(ui, [["src/sub/driver.c", 1, ""]]);
  await hold("ancestor", { op:"ls", path:"src" });
  await click("reveal");
  await waiting("ancestor");
  await click("dir", "src");
  await release("ancestor");
  assert.equal(await get("dir", "src").getAttribute("aria-expanded"), "false");
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.path === "src/sub")), false);
});
test("same-name tabs show the shortest distinguishing parent and keep drafts", async (t) => {
  const ui = await app(t), { p, click, open, get } = ui;
  await open();
  await p.setViewportSize({width: 810, height: 600});
  await click("file", "a.c");
  await p.keyboard.type("draft");
  for (const path of ["src/board/a.c", "drivers/board/a.c", "other/a.c"]) {
    await searchFor(ui, [[path, 1, ""]]);
  }
  const names = () => p.locator("#tabs [data-action=tab]").allTextContents();
  assert.deepEqual(await names(), ["a.c • · .", "a.c · src/board", "a.c · drivers/board", "a.c · other"]);
  assert.ok(await get("tab", "3").evaluate(el => el.getBoundingClientRect().right <= el.closest("#tabs").getBoundingClientRect().right));
  await click("untab", "2");
  assert.equal((await names())[1], "a.c · board");
  await click("untab", "2");
  await click("untab", "1");
  assert.deepEqual(await names(), ["a.c •"]);
  assert.equal(await get("file","a.c").evaluate(el => el.classList.contains("on")), true);
});

test('SSH search shows elapsed time only for the running scan and clears it on retry', async t => {
  const { p, click, hold } = await remotePages(t);
  await click('search');
  for (const term of ['first', 'next', 'retry']) await hold(term, {op:'search', term});
  await p.clock.install({time: new Date('2026-01-01T00:00:00Z')});
  await p.clock.pauseAt(new Date('2026-01-01T00:00:05Z'));
  const state = () => p.textContent('#searchState');
  const start = async term => {
    await p.fill('dialog [name=term]', term);
    await p.keyboard.press('Enter');
  };
  await start('first');
  await p.clock.runFor(799);
  assert.equal(await state(), '正在搜索…');
  await p.clock.runFor(1);
  assert.match(await state(), /lab-a.*已等待/);
  await p.clock.runFor(3200);
  assert.match(await state(), /已等待 4 秒/);
  await start('next');
  await p.clock.runFor(2000);
  assert.match(await state(), /^等待上一次搜索结束/);
  await p.evaluate(() => mock.waiting.first());
  await p.clock.runFor(500);
  assert.equal(await state(), '正在搜索…');
  await p.evaluate(() => { mock.searchError = '读取失败'; mock.waiting.next(); });
  await p.clock.runFor(1500);
  assert.equal(await state(), '');
  assert.match(await p.innerText('#message'), /读取失败/);
  await p.evaluate(() => mock.searchError = '');
  await start('retry');
  await p.clock.runFor(2000);
  assert.match(await state(), /已等待 2 秒/);
  await p.evaluate(() => mock.waiting.retry());
  await p.clock.runFor(2000);
  assert.match(await state(), /1 个结果/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'cancelSearch').length), 1);
});

test('SSH search button allows keyboard selection after a delayed response', async t => {
  const { p, click, hold, waiting, release, get, current } = await remotePages(t);
  await p.evaluate(() => mock.hits = [['a.c', 1, ''], ['b.c', 2, '']]);
  await hold('scan', { op: 'search', host: 'lab-a' });
  await click('search');
  await p.fill('dialog [name=term]', '.c');
  await p.click('dialog [type=submit]');
  await waiting('scan');
  await release('scan');
  await get('result').waitFor();
  await p.keyboard.press('ArrowDown');
  assert.equal(await get('result', '1').getAttribute('aria-selected'), 'true');
  await p.keyboard.press('Enter');
  assert.equal(await current(), 'b.c');
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'search').length), 1);
});

test('SSH search button keeps Enter retry available after failure', async t => {
  const { p, click, hold, release, waiting, get } = await remotePages(t);
  await click('search');
  await hold('scan', { op: 'search', host: 'lab-a' });
  await p.fill('dialog [name=term]', 'driver');
  await p.click('dialog [type=submit]');
  await waiting('scan');
  await p.evaluate(() => mock.searchError = '读取失败');
  await release('scan');
  assert.match(await p.innerText('#message'), /读取失败/);
  await p.evaluate(() => mock.searchError = '');
  await p.keyboard.press('Enter');
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'search').map(q => q.term)), ['driver', 'driver']);
  await get('result').waitFor();
});

test('SSH search button leaves later focus on the type selector', async t => {
  const { p, click, hold, waiting, release, get } = await remotePages(t);
  await click('search');
  await hold('scan', { op: 'search', host: 'lab-a' });
  await p.fill('dialog [name=term]', 'driver');
  await p.click('dialog [type=submit]');
  await waiting('scan');
  await p.focus('dialog [name=type]');
  await release('scan');
  await get('result').waitFor();
  assert.equal(await p.evaluate(() => document.activeElement.name), 'type');
});

test("search keyboard keeps the query focused and opens the selected line once", async t => {
  const { open, click, p, current, get } = await app(t);
  await open();
  await click("file", "a.c");
  await p.evaluate(() => mock.hits = [["b.c", 2, "line2"], ["src/driver.c", 3, "int line3;"]]);
  await p.keyboard.press("Control+p");
  await p.selectOption("dialog select", "body");
  await p.fill("dialog [name=term]", "line");
  await p.keyboard.press("Enter");
  await get("result").waitFor();
  assert.equal(await get("result", "0").getAttribute("aria-selected"), "true");
  await p.keyboard.press("ArrowDown");
  assert.equal(await get("result", "1").getAttribute("aria-selected"), "true");
  assert.equal(await p.evaluate(() => document.activeElement.name), "term");
  await p.locator('[name=term]').dispatchEvent("keydown", {key:"Enter", isComposing:true});
  assert.equal(await p.locator('dialog').isVisible(), true);
  await p.keyboard.press("Enter");
  assert.equal(await current(), "src/driver.c");
  assert.match(await p.innerText("#status"), /行\s*3/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "search").length), 1);
  await p.keyboard.press("Alt+ArrowLeft");
  assert.equal(await current(), "a.c");
});
test("editing a search discards delayed results and changing mode clears stale hits", async t => {
  const { open, click, p, hold, waiting, release, get } = await app(t);
  await open();
  await click("search");
  await hold("old", {op:"search"});
  const field = p.locator('dialog [name=term]');
  await field.fill("old");
  await field.press("Enter");
  await waiting("old");
  await field.fill("new");
  await release("old");
  assert.equal(await get("result").count(), 0);
  await field.press("Enter");
  await get("result").waitFor();
  await p.selectOption("dialog select", "body");
  assert.equal(await get("result").count(), 0);
  assert.match(await p.innerText("dialog"), /boardA/);
  await p.keyboard.press("Escape");
  assert.equal(await p.locator('dialog').isVisible(), false);
});

test("reading selection and scroll survive an engineering round trip and forward navigation", async t => {
  const ui = await app(t), {p, open, click, get, current} = ui;
  await open();
  await p.evaluate(() => mock.longFile = Array.from({length: 500}, (_, i) => "int value_" + (i+1) + " = 0;").join("\n"));
  await click("file", "a.c");
  await searchFor(ui, [["a.c", 267, "int value_267 = 0;"]]);
  await p.keyboard.press("Shift+End");
  await p.waitForFunction(() => document.querySelector('.view-lines').innerText.includes('value_267'));
  const first = () => p.locator('.view-lines .view-line').first().textContent();
  const before = await first();
  await open("/boardB");
  await click("file", "b.c");
  await p.keyboard.press("Control+End");
  await p.keyboard.press("Alt+ArrowLeft");
  assert.equal(await current(), "a.c");
  await p.waitForFunction(() => document.querySelector('.view-lines').innerText.includes('value_267'));
  assert.equal(await first(), before);
  await p.keyboard.type("REPLACED");
  await p.keyboard.press("Control+s");
  await p.waitForFunction(() => mock.calls.some(q => q.op === 'save'));
  assert.equal(await p.evaluate(() => mock.calls.find(q => q.op === 'save').text.split('\n')[266]), "REPLACED");
  assert.equal(await get("forward").count(), 1);
  await p.keyboard.press("Alt+ArrowRight");
  assert.equal(await current(), "b.c");
  assert.match(await p.innerText("#status"), /行\s*500/);
  await click("back");
  await searchFor(ui, [["b.c", 4, ""]]);
  assert.equal(await get("forward").count(), 0);
  assert.match(await p.innerText("#crumb"), /boardA/);
});

test("folder search from tree limits scope and can return to the project", async t => {
  const { open, click, p, get } = await app(t);
  await open();
  await get('dir','src').hover();
  assert.equal(await get('findIn','src').count(), 1);
  await click('findIn','src');
  assert.match(await p.innerText('dialog'), /src/);
  const input = p.locator('dialog [name=term]');
  await input.fill('driver');
  await input.press('Enter');
  await get('result').waitFor();
  await click('clearScope');
  assert.equal(await get('result').count(), 0);
  assert.equal(await input.inputValue(), 'driver');
  await p.keyboard.press('Enter');
  await get('result').waitFor();
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q=>q.op==='search').map(q=>q.scope)), ['src','']);
  assert.equal(await p.evaluate(() => mock.calls.filter(q=>q.op==='ls').length), 1);
});
test("a slow search queues only the newest explicit query across reopen", async t => {
  const { open, click, p, get, hold, waiting, release } = await app(t);
  await open();
  await hold('lookup',{op:'search'});
  await click('search');
  const input = p.locator('dialog [name=term]');
  const run = async q => {await input.fill(q); await input.press('Enter');};
  const calls = () => p.evaluate(() => mock.calls.filter(q=>q.op==='search').map(q=>q.term));
  await run('one');
  await waiting('lookup');
  await run('two');
  await p.keyboard.press('Escape');
  await click('search');
  await run('three');
  await run('four');
  assert.deepEqual(await calls(), ['one']);
  assert.match(await p.innerText('#searchState'), /等待/);
  await release('lookup');
  await get('result').waitFor();
  assert.deepEqual(await calls(), ['one','four']);
});
test('tree distinguishes the active source from a hovered peer in both themes', async t => {
  const { open, get, click, p } = await app(t);
  await open(); await click('file','a.c');
  for (const dark of [false,true]) {
    if (dark) await click('theme');
    await get('file','b.c').hover();
    const colors = await p.locator('#list [data-action=file]').evaluateAll(nodes =>
      nodes.map(n => [n.dataset.value, n.classList.contains('on'), getComputedStyle(n).backgroundColor]));
    assert.deepEqual(colors.filter(row => row[1]).map(row => row[0]), ['a.c']);
    assert.notEqual(colors[0][2], colors[1][2]);
  }
});

test('content preview keeps short statements intact and highlights original Unicode text', async t => {
  const { open, click, p, get } = await app(t);
  await open();
  const lines = ['static int main_probe(void) {', 'İİ中 probe();', '👩‍💻'.repeat(8)+'İ'.repeat(24)+'Probe();'];
  await p.evaluate(lines => mock.hits = lines.map((s,i)=>['a.c',i+1,s]),lines);
  await click('search'); await p.selectOption('dialog select','body');
  await p.fill('dialog [name=term]','probe'); await p.keyboard.press('Enter'); await get('result','2').waitFor();
  const snippets = await p.locator('#results code').allTextContents();
  assert.equal(snippets[0],lines[0]); assert.equal(snippets[1],lines[1]);
  assert.deepEqual(await p.locator('#results mark').allTextContents(),['probe','probe','Probe']);
  assert.ok(snippets.every(s => s.isWellFormed()));
});

test("content preview shows a late literal match even in a short window", async t => {
  const { open, click, p, get } = await app(t);
  await open();
  await p.setViewportSize({width:810,height:560});
  await p.evaluate(() => mock.hits = [['src/driver.c', 3, '前'.repeat(56) + 'A<B & C> ' + '后'.repeat(77)]]);
  await click('search');
  await p.selectOption('dialog select','body');
  await p.fill('dialog [name=term]', 'a<b & c>');
  await p.keyboard.press('Enter');
  await get('result').waitFor();
  const mark = p.locator('#results code mark');
  assert.equal(await mark.count(), 1);
  assert.equal(await mark.textContent(), 'A<B & C>');
  assert.ok(await mark.evaluate(el=>el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right));
});

async function remotePages(t) {
  const ui = await app(t);
  await ui.p.evaluate(() => mock.paged = 'a');
  await ui.click('remote');
  await ui.click('alias','lab-a');
  await ui.click('useFolder');
  ui.pages = () => ui.p.evaluate(() => mock.calls.filter(q => q.op === 'ls' && q.path === 'board').map(q => [q.limit, q.offset ?? 0, q.anchor ?? '', q.revision ?? '']));
  return ui;
}
async function jumpPage(t, number = 1019) {
  const ui = await remotePages(t);
  await searchFor(ui, [["board/a-" + number + ".c", 1, ""]]);
  await ui.click("reveal");
  ui.row = n => ui.get("file", "board/a-" + n + ".c");
  ui.y = n => ui.row(n).evaluate(el => el.getBoundingClientRect().top - el.closest("#list").getBoundingClientRect().top);
  await ui.row(number).waitFor();
  return ui;
}

test("SSH viewport keeps the first visible page when inserting earlier rows", async t => {
  const { p, y, row, click, hold, waiting, release } = await jumpPage(t);
  const start = await y(1000);
  await hold("page", { op: "ls", offset: 750 });
  await click("previousFiles");
  await waiting("page");
  const during = await y(1000);
  await release("page");
  await row(999).waitFor();
  assert.equal(during, start);
  const remaining = await p.locator("#list").evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  assert.equal(remaining, 0);
  assert.ok(await y(1000) >= start && await y(1000) < 180);
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "board/a-999.c");
  await click("reveal");
  assert.ok(await row(1019).evaluate(el => el.getBoundingClientRect().bottom <= el.closest("#list").getBoundingClientRect().bottom));
  assert.ok(await p.evaluate(() => !!document.activeElement.closest(".monaco-editor")));
});

test("SSH viewport follows a new scroll position and editor focus while the page loads", async t => {
  const { p, y, row, click, hold, waiting, release } = await jumpPage(t, 856);
  await hold("page", { op: "ls", offset: 500 });
  await click("previousFiles");
  await waiting("page");
  await row(898).evaluate(el => el.scrollIntoView({ block: "center" }));
  await p.locator(".monaco-editor .view-lines").first().click();
  const before = await y(898);
  await release("page");
  assert.equal(await y(898), before);
  assert.ok(await p.evaluate(() => !!document.activeElement.closest(".monaco-editor")));
});

test("SSH viewport reopens the original project at its saved row after a background page", async t => {
  const { p, y, open, click, hold, waiting, release, current } = await jumpPage(t, 750);
  const before = await y(750);
  await hold("page", { op: "ls", offset: 500 });
  await click("previousFiles");
  await waiting("page");
  await open("/boardB");
  await click("file", "a.c");
  await release("page");
  assert.equal(await current(), "a.c");
  assert.equal(await p.locator("#list").evaluate(el => el.scrollTop), 0);
  assert.ok(await p.evaluate(() => !!document.activeElement.closest(".monaco-editor")));
  await click("back");
  assert.equal(await y(750), before);
  assert.ok(await p.evaluate(() => !!document.activeElement.closest(".monaco-editor")));
});

test("SSH viewport follows the loaded rows before a gap or tail", async t => {
  const ui = await remotePages(t), { p, click, get } = ui;
  const last = get("file", "board/a-249.c");
  const y = () => last.evaluate(el => el.getBoundingClientRect().top);
  await click("dir", "board");
  await get("moreFiles").scrollIntoViewIfNeeded();
  const first = await y();
  await click("moreFiles");
  await get("file", "board/a-250.c").waitFor();
  assert.equal(await y(), first);
  await searchFor(ui, [["board/a-1019.c", 1, ""]]);
  await click("reveal");
  await get("fillGap").scrollIntoViewIfNeeded();
  const near = get("file", "board/a-499.c");
  await near.evaluate(el => el.scrollIntoView({ block: "center" }));
  const before = await near.evaluate(el => el.getBoundingClientRect().top);
  await click("fillGap");
  await get("file", "board/a-500.c").waitFor();
  assert.equal(await near.evaluate(el => el.getBoundingClientRect().top), before);
  assert.equal(await p.evaluate(() => document.activeElement.dataset.value), "board/a-500.c");
});

test('SSH page loads only on demand, reuses cached rows and rejects a changed revision', async t => {
  const {click, get, p, pages} = await remotePages(t);
  await click('dir','board');
  assert.deepEqual(await pages(), [[250,0,'','']]);
  assert.equal(await get('file','board/a-250.c').count(),0);
  await click('moreFiles','board');
  await get('file','board/a-499.c').waitFor();
  await click('dir','board');
  await click('dir','board');
  assert.deepEqual(await pages(), [[250,0,'',''],[250,250,'','a']]);
  await p.evaluate(() => mock.paged = 'b');
  await click('moreFiles','board');
  await get('retryDirectory','board').waitFor();
  assert.equal(await get('file','board/b-500.c').count(),0);
  await click('retryDirectory','board');
  await get('file','board/b-0.c').waitFor();
  assert.equal(await get('file','board/a-0.c').count(),0);
});
test('SSH page reveal jumps to a distant result and allows loading earlier pages', async t => {
  const ui = await remotePages(t), {click, get, pages, p} = ui;
  await searchFor(ui, [['board/a-1019.c',1,'']]);
  await click('reveal');
  await get('file','board/a-1019.c').waitFor();
  assert.deepEqual(await pages(), [[250,0,'a-1019.c','']]);
  assert.equal(await p.locator('#list [data-action=file]').count(),20);
  await click('previousFiles','board');
  await get('file','board/a-750.c').waitFor();
  assert.deepEqual((await pages())[1], [250,750,'','a']);
  assert.equal(await p.locator('#list [data-action=file]').count(),270);
});

test('serial send keeps a new draft identical to the pending input', async t => {
  const ui = await app(t), { p, waiting, release } = ui;
  await startSerial(ui);
  await release('connect');
  await p.evaluate(() => mock.holdWrite = true);
  await p.fill('#line','status');
  await p.keyboard.press('Enter');
  await waiting('write');
  await p.fill('#line','');
  await p.fill('#line','status');
  await release('write');
  assert.equal(await p.inputValue('#line'),'status');
});
test('SSH page reveal preserves first page and fills only the requested gap', async t => {
  const ui = await remotePages(t), {p, click, get, pages} = ui;
  await click('dir','board');
  await searchFor(ui,[['board/a-1019.c',1,'']]);
  await click('reveal');
  await get('file','board/a-1019.c').waitFor();
  await get('file','board/a-0.c').waitFor();
  await click('fillGap');
  await get('file','board/a-250.c').waitFor();
  assert.equal(await p.locator('#list [data-action=file]').count(),520);
  assert.equal(await get('file','board/a-500.c').count(),0);
  assert.deepEqual((await pages())[2], [250,250,'','a']);
});

for (const reason of ['escape','close','keyword','type','scope']) {
  test('search cancels the previous scan once on '+reason, async t=>{
    const { open, click, hold, waiting, release, p, get } = await app(t);
    await open();
    await hold('running',{op:'search'});
    await get('dir','src').hover();
    await click('findIn','src');
    const term = p.locator('dialog [name=term]');
    await term.fill('first');await term.press('Enter');await waiting('running');
    if(reason==='keyword'){await term.fill('second');await term.fill('third');}
    if(reason==='type')await p.selectOption('dialog [name=type]','body');
    if(reason==='scope')await click('clearScope');
    if(reason==='close')await click('cancel');
    if(reason==='escape')await p.keyboard.press('Escape');
    await p.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
    const ids = await p.evaluate(()=>mock.calls.filter(q=>['search','cancelSearch'].includes(q.op)).map(q=>[q.op,q.searchId]));
    assert.equal(ids.length,2);assert.ok(ids[0][1]);assert.deepEqual(ids[1],['cancelSearch',ids[0][1]]);
    await release('running');
    assert.equal(await get('result').count(),0);
    if(reason==='escape'||reason==='close')await click('search');
    await term.fill('another');await term.press('Enter');await get('result').waitFor();
    await p.keyboard.press('Escape');
    assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='cancelSearch').length),1);
    assert.notEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').at(-1).searchId),ids[0][1]);
  });
}

test('same-name tabs expose board identifiers beyond a shared long directory prefix', async t => {
  const ui = await app(t), {p, open, get} = ui;
  await p.setViewportSize({width:860,height:640}); await open();
  const ids = ['rk3576','sg368z'];
  const paths = ids.map(id=>'vendor/android_platform_for_'+id+'/drivers/media/i2c/sensor.c');
  paths.push('vendor/other/drivers/media/i2c/sensor.c');
  for (const path of paths) await searchFor(ui,[[path,1,'']]);
  await p.keyboard.type('draft');
  for (const [i,id] of ids.entries()) {
    const tab = get('tab', String(i)), parent = tab.locator('.tabParent');
    assert.equal(await tab.getAttribute('title'),paths[i]);
    assert.ok((await parent.textContent()).includes(id));
    assert.ok(await parent.evaluate(el=>el.scrollWidth <= el.clientWidth));
  }
  assert.ok(await p.locator('.tab.on .dirtyMark').isVisible());
});
test('long duplicate tab labels keep their distinguishing folder and draft visible', async t=>{
  const ui=await app(t), {p,open}=ui;
  await p.setViewportSize({width:810,height:580});
  await open();
  const name='rk_camera_sensor_register_configuration_with_a_long_name.c';
  for(const dir of ['kernel','vendor']) await searchFor(ui,[[dir+'/'+name,1,'']]);
  await p.keyboard.type('a');
  const parents = p.locator('#tabs .tabParent');
  assert.deepEqual(await parents.allTextContents(),[' · kernel',' · vendor']);
  assert.ok(await parents.evaluateAll(els=>els.every(el=>el.offsetWidth>0 && el.scrollWidth<=el.clientWidth)));
  assert.ok(await p.locator('#tabs .tab.on .dirtyMark').isVisible());
  const tab = await p.locator('#tabs .tab.on').elementHandle();
  await p.keyboard.type('bcdef');
  assert.equal(await tab.evaluate(el=>el.isConnected),true);
  await p.keyboard.press('Control+s');
  await p.locator('#tabs .dirtyMark').waitFor({state:'detached'});
});

test('finishing an obsolete search keeps the new submission locked', async t => {
  const { open, click, p, get, hold, waiting, release } = await app(t);
  await open();
  await click('search');
  const term = p.locator('dialog [name=term]');
  const submit = p.locator('dialog [type=submit]');
  for (const text of ['first', 'next']) {
    await hold(text, {op:'search', term:text});
    await term.fill(text);
    await term.press('Enter');
    if (text === 'first') await waiting(text);
  }
  await release('first');
  await waiting('next');
  assert.ok(await submit.isDisabled());
  await term.press('Enter');
  await p.evaluate(() => document.querySelector('dialog form').requestSubmit());
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'cancelSearch').length), 1);
  await release('next');
  await get('result').waitFor();
  assert.ok(await submit.isEnabled());
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'search').map(q => q.term)), ['first','next']);
});

async function previewFile(ui, file) {
  await ui.get('file', file).hover();
  await ui.click('previewFile', file);
}
test('source preview reuses one tab and history restores the exact cursor', async t => {
  const ui = await app(t), {open,p,click,current,get} = ui;
  await open();
  await click('file','a.c');
  await previewFile(ui,'b.c');
  await p.keyboard.press('Control+End');
  await p.keyboard.press('Shift+ArrowUp');
  const pos = await p.innerText('#status');
  await previewFile(ui,'c.c');
  assert.equal(await current(), 'c.c');
  assert.equal(await p.locator('.tab').count(),2);
  await click('back');
  assert.equal(await current(),'b.c');
  assert.equal(await p.innerText('#status'),pos);
  await click('forward');
  assert.equal(await current(),'c.c');
  await click('back');
  await click('back');
  assert.equal(await current(),'a.c');
  await click('forward');
  await click('pinTab');
  assert.equal(await get('pinTab').count(),0);
  await previewFile(ui, 'c.c');
  assert.equal(await p.locator('.tab').count(),3);
  assert.equal(await get('forward').count(),0);
});
test('source preview auto-keeps edits and never demotes a normal tab', async t => {
  const ui = await app(t), {open,p,click,current,get} = ui;
  await open();
  await previewFile(ui,'a.c');
  await p.keyboard.type('draft');
  assert.equal(await get('pinTab').count(),0);
  await previewFile(ui,'b.c');
  await previewFile(ui,'a.c');
  assert.equal(await current(),'a.c');
  assert.equal(await p.locator('.tab.on .dirtyMark').count(),1);
  await previewFile(ui,'c.c');
  await click('file','c.c');
  assert.equal(await get('pinTab').count(),0);
  await previewFile(ui,'b.c');
  assert.equal(await p.locator('.tab').count(),3);
  await click('tab','0');
  await p.keyboard.press('Control+s');
  assert.match(await p.evaluate(()=>mock.calls.find(q=>q.op==='save').text),/^draft/);
});
test('source preview supports keyboard search and returns after switching projects', async t => {
  const ui = await app(t), {open,p,click,current,get} = ui;
  await open();
  await click('file','a.c');
  await click('search');
  await p.fill('dialog [name=term]','driver');
  await p.keyboard.press('Enter');
  await get('result').waitFor();
  await p.keyboard.press('Control+Enter');
  assert.equal(await current(),'src/driver.c');
  assert.equal(await get('pinTab').count(),1);
  assert.match(await p.innerText('#status'),/行 3/);
  await open('/boardB');
  await previewFile(ui,'b.c');
  await click('back');
  assert.equal(await current(),'src/driver.c');
  assert.ok((await p.innerText('#crumb')).includes('boardA'));
  await click('forward');
  assert.equal(await current(),'b.c');
});

// Count the real editor models, including hidden projects. Enable the global API in the mock only.
const modelCount = p => p.evaluate(() => monaco.editor.getModels().length);
for (const route of ['active', 'background', 'clean', 'clean background', 'cancel', 'button']) test('tab close preserves next keystroke / ' + route, async t => {
  const ui = await app(t), {p, click, open, current} = ui;
  await open();
  await previewFile(ui, 'a.c');
  await click('pinTab');
  await p.keyboard.press('Control+End');
  await previewFile(ui, 'b.c');
  const dirty = !route.startsWith('clean');
  if (dirty) await p.keyboard.type('draft');
  if (route.endsWith('background')) await click('tab','0');
  await click('untab','1');
  if (route === 'cancel') await p.keyboard.press('Escape');
  else if (route === 'button') await p.getByRole('button',{name:'取消'}).click();
  else if (dirty) await p.getByRole('button',{name:'放弃修改'}).click();
  const keep = route === 'cancel' || route === 'button';
  assert.equal(await current(), keep ? 'b.c' : 'a.c');
  assert.equal(await modelCount(p), keep ? 2 : 1);
  await p.keyboard.type('tail');
  await p.keyboard.press('Control+s');
  const writes = await p.evaluate(() => mock.calls.filter(q => q.op === 'save'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, keep ? 'b.c' : 'a.c');
  assert.match(writes[0].text, keep ? /^drafttail/ : /tail$/);
});
for (const [route, target] of [['clean','shell'], ['discard','shell'], ['clean','search'], ['cancel','search']]) {
  test('tab close respects focus moved immediately to ' + target + ' / ' + route, async t => {
    const {p, click, open, release, current} = await app(t);
    await open();
    await click('file','a.c');
    await click('file','b.c');
    const clean = route === 'clean';
    if (!clean) {
      await p.keyboard.type('draft');
      await click('untab','1');
    }
    // Move focus before any pending dialog close events or animation frames.
    await p.evaluate(([route, target]) => {
      const selector = route === 'clean' ? '[data-action=untab][data-value="1"]'
        : route === 'cancel' ? 'dialog [data-action=cancel]' : 'dialog [type=submit]';
      document.querySelector(selector).click();
      document.querySelector('[data-action='+target+']').click();
    }, [route, target]);
    if (target === 'shell') await release('connect');
    else await p.evaluate(() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await p.keyboard.type('x');
    if (target === 'shell') assert.deepEqual(await p.evaluate(()=>mock.keys), [[await p.evaluate(()=>mock.connections[0].id),'x']]);
    else assert.equal(await p.inputValue('dialog [name=term]'),'x');
    assert.equal(await current(), route === 'cancel' ? 'b.c' : 'a.c');
    assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()), route === 'cancel' ? /^draft\/\// : /^\/\//);
  });
}
test('two project preview churn keeps drafts and frees closed tabs', async t => {
  const {p, click, open, current} = await app(t);
  await p.evaluate(()=>mock.large=true);
  for (const [index,root] of ['/boardA', '/boardB'].entries()) {
    await open(root);
    await click('dir','src');
    const sizes = await p.evaluate(async () => {
      const click = (action, value) => document.querySelector('[data-action="'+action+'"][data-value="'+value+'"]').click();
      let counts=[];
      for (let i=0;i<24;i++) {
        click('previewFile','src/'+i+'.c');
        await new Promise(resolve=>setTimeout(resolve,0));
        if (i%6===0) click('pinTab',i/6);
        counts.push(monaco.editor.getModels().length);
      }
      return counts;
    });
    assert.deepEqual(sizes,Array.from({length:24},(_,i)=>index+1+Math.ceil(i/6)));
    await p.keyboard.press('Control+End');
    await p.keyboard.type(root);
    for (let i=0;i<4;i++) await click('untab','0');
    assert.equal(await current(),'src/23.c');
    assert.equal(await modelCount(p), index+1);
  }
  await click('projects');
  await p.locator('dialog .row').filter({hasText:'boardA'}).click();
  await p.keyboard.type('resume');
  await p.keyboard.press('Control+s');
  const saves=()=>p.evaluate(()=>mock.calls.filter(q=>q.op==='save').map(q=>[q.root,q.path,q.text.split('\n').at(-1)]));
  assert.deepEqual(await saves(), [['/boardA','src/23.c','/boardAresume']]);
  await click('back');
  await p.keyboard.type('again');
  await p.keyboard.press('Control+s');
  assert.deepEqual((await saves()).at(-1), ['/boardB','src/23.c','/boardBagain']);
  await click('untab','0');
  await click('projects');
  await p.locator('dialog .row').filter({hasText:'boardA'}).click();
  await click('untab','0');
  assert.equal(await modelCount(p),0);
});
test('editor models release replaced previews, reloads and explicitly discarded drafts', async t => {
  const ui = await app(t), {p, open, click} = ui;
  await open();
  for (const path of ['a.c','b.c','c.c','a.c']) {
    await previewFile(ui, path);
    await click('reload');
    assert.equal(await modelCount(p), 1);
  }
  await p.keyboard.type('draft');
  await previewFile(ui,'c.c');
  await click('untab','0');
  await p.keyboard.press('Escape');
  assert.equal(await modelCount(p), 2);
  await click('untab','0');
  await p.getByRole('button',{name:'放弃修改'}).click();
  await click('untab','0');
  assert.equal(await modelCount(p), 0);
});
test('editor models reuse a Git preview independently from source previews and pinned snapshots', async t => {
  const ui = await app(t), {p, open, click, current} = ui;
  await open();
  await previewFile(ui,'a.c');
  await click('git');
  await click('work','0,0');
  await click('work','0,0');
  await click('stage','0,0');
  assert.equal(await modelCount(p), 2);
  assert.match(await current(), /已暂存.*kernel\/a.c/);
  await p.locator('.tab.on [data-action=pinTab]').click();
  await click('work','1,0');
  assert.match(await current(), /未暂存.*vendor\/a.c/);
  await click('history','0');
  await click('commit','0');
  assert.equal(await modelCount(p), 3);
  await click('tree');
  await previewFile(ui,'b.c');
  assert.equal(await modelCount(p), 3);
  await click('tab','1');
  assert.match(await current(), /已暂存.*kernel\/a.c/);
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), 'staged delta');
  for (let i=0;i<3;i++) await click('untab','0');
  assert.equal(await modelCount(p), 0);
});
async function browseProjects(p, count) {
  // Use the same controls without animation delays when exercising the whole navigation history.
  await p.evaluate(async count => {
    const click = a => document.querySelector('[data-action='+a+']').click();
    for (let i=1;i<=count;i++) {
      click('projects');
      document.querySelector('dialog [data-action=local]').click();
      document.querySelector('dialog [name=root]').value = '/visit'+i;
      document.querySelector('dialog form').requestSubmit();
      await new Promise(resolve => setTimeout(resolve, 0));
      click('previewFile');
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!document.querySelector('.tab.on.preview') || document.querySelector('#top [data-action=projects]').innerText !== 'visit'+i)
        throw Error('Failed to open preview in visit'+i);
    }
  }, count);
}
test('editor models keep older drafts accessible outside recents with undo and save intact', async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await click('file','a.c');
  await p.keyboard.type('draft');
  await browseProjects(p, 13);
  await click('projects');
  const entry = p.locator('dialog .row').filter({hasText:'boardA'});
  assert.equal(await entry.count(), 1);
  assert.match(await entry.innerText(), /未保存/);
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.recent).length),12);
  await entry.click();
  assert.equal(await current(), 'a.c');
  await p.keyboard.press('Control+z');
  assert.equal(await p.locator('.dirtyMark').count(),0);
  await p.keyboard.press('Control+y');
  await click('save');
  const write = await p.evaluate(() => mock.calls.find(q => q.op==='save'));
  assert.equal(write.root,'/boardA');
  assert.match(write.text,/^draft/);
});
test('editor models release inactive projects outside history but protect pending saves', async t => {
  const {p, release, writes, type} = await draft(t);
  await type('keep');
  await browseProjects(p, 46);
  assert.equal(await modelCount(p), 42); // 40 history entries, active preview, pending draft
  await release('first');
  await p.evaluate(() => window.requestExit());
  assert.match(await p.innerText('dialog'), /boardA.*a.c/);
  await p.keyboard.press('Escape');
  await p.keyboard.press('Control+o');
  await p.locator('dialog .row').filter({hasText:'boardA'}).click();
  await p.keyboard.press('Control+s');
  assert.match((await writes()).at(-1).text, /v1keep$/);
});

test('editor models release previews when branching from an older project', async t => {
  const ui = await app(t), {p, get, click, current} = ui;
  await browseProjects(p, 16);
  await p.evaluate(() => {
    for (let i=0; i<15; i++) document.querySelector('[data-action=back]').click();
  });
  assert.equal(await get('projects').innerText(), 'visit1');
  assert.equal(await modelCount(p), 16);
  await previewFile(ui, 'c.c');
  assert.equal(await get('forward').count(), 0);
  assert.equal(await modelCount(p), 13); // active project and 12 recent ones
  const files = await p.evaluate(() => monaco.editor.getModels().map(m => m.getLineContent(1)));
  assert.deepEqual(files.sort(), ['// /visit1 c.c', ...Array.from({length:12}, (_, i) => '// /visit'+(i+5)+' a.c')].sort());
  await click('back');
  assert.equal(await current(), 'a.c');
  await click('forward');
  assert.equal(await current(), 'c.c');
});
test('editor models release old projects when in-project previews fill history', async t => {
  const {p, click, current} = await app(t);
  await browseProjects(p, 14);
  const counts = await p.evaluate(async () => {
    const counts = [];
    // 13 project switches + 27 file jumps fill the 40-entry history.
    for (let i=1; i<=29; i++) {
      const file = i%2 ? 'b.c' : 'a.c';
      document.querySelector('[data-action=previewFile][data-value="'+file+'"]').click();
      await new Promise(resolve => setTimeout(resolve, 0));
      if (i>=27) counts.push(monaco.editor.getModels().length);
    }
    return counts;
  });
  assert.deepEqual(counts, [14,13,12]); // projects 1 and 2 leave history in sequence
  await click('back');
  assert.equal(await current(), 'a.c');
});

async function previewHistory(t) {
  const ui = await app(t);
  await ui.open();
  await ui.click('file','a.c');
  await previewFile(ui,'b.c');
  await previewFile(ui,'c.c');
  return ui;
}
test('source preview missing from disk preserves current selection and earlier history', async t => {
  const {p, click, current, get} = await previewHistory(t);
  await p.keyboard.press('Control+End');
  const status = await p.innerText('#status');
  await p.evaluate(() => mock.deleted='b.c');
  await click('back');
  assert.match(await p.innerText('#toast'), /无法恢复预览.*b.c/);
  assert.equal(await current(),'c.c');
  assert.equal(await p.innerText('#status'),status);
  assert.equal(await get('forward').count(),0);
  await click('back');
  assert.equal(await current(),'a.c');
  await click('forward');
  assert.equal(await current(),'c.c');
});
test('source preview reload retains cursor and temporary status and close prunes history', async t => {
  const ui = await app(t), {p, open, click, current, get} = ui;
  await open();
  await previewFile(ui,'b.c');
  await p.keyboard.press('Control+End');
  await p.keyboard.press('Shift+ArrowUp');
  const before = await p.innerText('#status');
  await click('reload');
  assert.equal(await p.innerText('#status'),before);
  assert.ok(await get('pinTab').isVisible());
  await previewFile(ui,'c.c');
  await click('back');
  assert.equal(await current(),'b.c');
  await click('forward');
  await click('file','b.c');
  await click('untab','1');
  assert.equal(await current(),'c.c');
  assert.equal(await get('back').count(),0);
});
for (const next of ['dialog','edit','tab','project','pin','git','folder','repeat','stale failure']) {
  test('source preview delayed history respects ' + next, async t => {
    const {p, hold, waiting, release, click, current, open} = await previewHistory(t);
    await hold('old',{op:'read',path:'b.c'});
    await p.keyboard.press('Alt+ArrowLeft');
    await waiting('old');
    if (next === 'dialog' || next === 'stale failure') {
      await click('search');
      if (next === 'dialog') await p.keyboard.press('Escape');
      else await p.evaluate(()=>mock.deleted='b.c');
    } else if (next==='edit') await p.keyboard.type('keep');
    else if (next==='tab') await click('tab','0');
    else if (next==='pin') await click('pinTab');
    else if (next==='git') await click('git');
    else if (next==='folder') await click('dir','src');
    else if (next==='project') {await open('/boardB'); await click('file','a.c')}
    else await p.keyboard.press('Alt+ArrowLeft');
    await release('old');
    assert.equal(await current(),({tab:'a.c',project:'a.c',repeat:'b.c'})[next] || 'c.c');
    if (next==='project') assert.match(await p.innerText('#crumb'),/boardB/);
    if (next==='stale failure') {
      assert.equal(await p.innerText('#message'),'');
      await p.keyboard.press('Escape');
      await p.evaluate(()=>mock.deleted=null);
    }
    if (next==='edit') assert.ok(await p.locator('.tab.on .dirtyMark').isVisible());
    if (next!=='project') {
      await click('back');
      assert.equal(await current(),next==='repeat'?'a.c':'b.c');
    }
  });
}
for (const field of ['line', 'filter']) {
  test('in-flight preview preserves typing focus in ' + field, async t => {
    const ui = await app(t), {p, hold, waiting, click, release, current} = ui;
    await startSerial(ui);
    await release('connect');
    await click('file', 'a.c');
    await hold('preview',{op:'read',path:'b.c'});
    await previewFile(ui,'b.c');
    await waiting('preview');
    await p.fill('#'+field,'part');
    await release('preview');
    await p.keyboard.type('two');
    assert.equal(await p.inputValue('#'+field),'parttwo');
    assert.equal(await p.locator('.dirtyMark').count(),0);
    assert.equal(await current(),'a.c');
  });
}

test('favorites persist by workspace without scanning or replacing drafts', async t => {
  const {p,open,click,get,current}=await app(t);
  await open(); await click('file','a.c');
  await p.keyboard.type('unsaved');
  await click('starFile','a.c');
  await click('file','b.c');
  const count=()=>p.evaluate(()=>mock.calls.length);
  const before=await count();
  await click('favorites'); await click('goFavorite','a.c');
  assert.match(await current(),/a\.c/);
  assert.equal(await count(),before);
  assert.equal(await p.locator('#tabs .on [aria-label*="未保存"]').count(),1);
  await open('/boardB'); await click('favorites');
  assert.equal(await get('goFavorite').count(),0);
  await p.keyboard.press('Escape'); await p.reload(); await open();
  await p.keyboard.press('Control+Shift+o');
  await get('goFavorite','a.c').waitFor();
  assert.equal(await p.evaluate(()=>mock.calls.some(q=>q.op==='read')),false);
  await click('removeFavorite','a.c');
  assert.equal(await get('goFavorite').count(),0);
});
test('favorites reveal a directory after reload and keep the editor open',async t=>{
  const {p,open,click,get,current}=await app(t);
  await open(); await get('dir','src').click({button:'right'});
  await click('starFolder','src');
  assert.equal(await get('dir','src').getAttribute('aria-expanded'),'false');
  await p.reload(); await open(); await click('file','a.c');
  await click('favorites'); await click('goFavorite','src');
  await get('file','src/driver.c').waitFor();
  assert.match(await current(),/a\.c/);
  assert.equal(await get('dir','src').evaluate(el=>el===document.activeElement),true);
});
test('favorites keep missing files removable and ignore bad stored paths',async t=>{
  const {p,open,click,get}=await app(t);
  await open(); await click('file','a.c'); await click('starFile','a.c');
  await p.evaluate(()=>{
    const key=Object.keys(localStorage).find(k=>k.startsWith('favorites:'));
    const list=JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key,JSON.stringify([...list,null,{path:'../outside',folder:false},list[0],{path:'/tmp/x',folder:true}]));
  });
  await p.reload(); await open(); await p.evaluate(()=>mock.deleted='a.c');
  await click('favorites'); assert.equal(await get('goFavorite').count(),1);
  await click('goFavorite','a.c'); await p.waitForFunction(()=>document.querySelector('#toast').textContent.includes('文件不存在'));
  await click('favorites'); await click('removeFavorite','a.c');
  assert.equal(await get('goFavorite').count(),0);
});
test('favorites keep editor focus if a slow directory finishes after a click',async t=>{
  const {p,open,click,get,hold,release,waiting}=await app(t);
  await open();await click('file','a.c');await get('dir','src').click({button:'right'});await click('starFolder','src');
  await hold('dir',{op:'ls',path:'src'});await click('favorites');await click('goFavorite','src');await waiting('dir');
  await p.locator('#editor .view-lines').click({position:{x:40,y:12}});await release('dir');
  assert(await p.evaluate(()=>document.activeElement.closest('#editor')!==null));
});
test('favorites use the keyboard menu and show each root name once',async t=>{
  const {p,open,click,get}=await app(t);await open();const dir=get('dir','src');
  await dir.focus();await p.keyboard.press('Shift+F10');await get('starFolder','src').waitFor();
  await p.keyboard.press('Enter');assert(await dir.evaluate(e=>e===document.activeElement));
  await p.keyboard.press('Control+Shift+o');const target=get('goFavorite','src');
  assert.equal((await target.innerText()).match(/src/g)?.length,1);
  await click('removeFavorite','src');assert(await p.evaluate(()=>!!document.activeElement.closest('dialog button')));
});
test('favorites isolate identical roots by host and report failed persistence',async t=>{
  const {p,click,get}=await app(t);
  for (const host of ['lab-a','lab-b']){
    if(host==='lab-b')await click('projects');
    await click('remote');await click('alias',host);await p.fill('#jumpPath','/same');await p.press('#jumpPath','Enter');await click('useFolder');
    await click('file','a.c');await click('favorites');assert.equal(await get('goFavorite').count(),0);await p.keyboard.press('Escape');
    if(host==='lab-b')await p.evaluate(()=>{const write=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k.startsWith('favorites:'))throw Error('quota');return write.call(this,k,v)}});
    await click('starFile','a.c');
  }
  assert.match(await p.innerText('#toast'),/收藏未更改/);await click('favorites');assert.equal(await get('goFavorite').count(),0);
});
test('favorites reject invalid paths before saving',async t=>{
  const {p,open,click,get}=await app(t);await open();await click('file','a.c');
  await get('starFile').evaluate(b=>b.dataset.value='../bad');await click('starFile');
  assert.equal(await p.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith('favorites:'))),false);
  assert.match(await p.innerText('#toast'),/无法收藏/);
});

test('partial search distinguishes timeout, skipped paths, result limit and a complete miss',async t=>{
  const {p,open,click}=await app(t);await open();await click('search');
  const term=p.locator('dialog [name=term]');
  for(const [reason,skipped,items,expect] of [
    ['timeout',0,[],/搜索超时.*缩小/],
    ['io',3,[],/3 个路径不可读/],
    ['timeout',2,[['a.c',1,'']],/搜索超时.*2 个路径不可读/],
    ['limit',0,[['b.c',1,'']],/达到结果上限/],
    ['',0,[],/未找到匹配项/],
  ]){
    await p.evaluate(reply=>mock.searchReply=reply,{reason,skipped,items,partial:!!reason});
    await term.fill(reason||'missing');await term.press('Enter');
    await p.waitForFunction(()=>!document.querySelector('dialog [type=submit]').disabled);
    const state=await p.innerText('#searchState');assert.match(state,expect);
    if(reason)assert.doesNotMatch(state,/未找到匹配项/);
    assert.equal(await p.locator('#results button').count(),items.length);
  }
});

test('search cleanup leaves the editor ready for typing after Esc', async t=>{
  const {p,click,hold,waiting,release}=await remoteFileTree(t);
  await click('file','a.c');
  const term=p.locator('dialog [name=term]');
  for(let i=0;i<4;i++) {
    await p.keyboard.press('Control+p');
    await term.fill('b.c');
    if(i%2){await term.press('Enter');await p.locator('#results button').first().waitFor();}
    else {
      await hold('read',{op:'read',path:'b.c'});await term.press('Alt+Enter');await waiting('read');
      await term.press('Alt+Enter');
    }
    await p.evaluate(()=>{mock.closed=new Promise(resolve=>{
      document.querySelector('dialog').addEventListener('close',()=>resolve(),{once:true});
    });});
    await term.press('Escape');await p.evaluate(()=>mock.closed);
    await p.keyboard.type('keep');
    if(!(i%2))await release('read');
    assert.ok(await p.evaluate(n=>monaco.editor.getEditors()[0].getValue().startsWith('keep'.repeat(n)),i+1));
    assert.equal(await p.locator('#results button').count(),0);
  }
});
test('recent searches release hidden rows and preserve a reopened dialog', async t=>{
  const {p,open,click,current}=await app(t);
  await open();
  await p.evaluate(()=>{mock.hits=Array.from({length:200},(_,i)=>['src/'+i+'.c',2,'int line2;']);});
  await click('search');
  const term=p.locator('dialog [name=term]');
  await p.selectOption('[name=type]','body');
  await term.fill('line');await term.press('Enter');
  assert.equal(await p.locator('#results button').count(),200);
  await term.press('ArrowDown');await term.press('Control+Enter');
  assert.equal(await current(),'src/1.c');
  await p.locator('#results button').first().waitFor({state:'detached'});
  assert.ok(await p.evaluate(()=>monaco.editor.getEditors()[0].hasTextFocus()));
  await p.keyboard.press('Control+Shift+f');
  await p.evaluate(async()=>{
    document.querySelector('dialog').close();
    document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}));
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  });
  assert.equal(await p.locator('#results button').count(),200);
  assert.equal(await term.getAttribute('aria-activedescendant'),'hit1');
  assert.ok(await term.evaluate(e=>e===document.activeElement));
  await term.press('Escape');
  await p.locator('#results button').first().waitFor({state:'detached'});
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),1);
});
test('recent searches keep keyboard focus when a delayed scan or direct read finishes',async t=>{
  const ui=await app(t),{p,open,get,click,hold,waiting,release,current}=ui;await open();
  await searchFor(ui,[['a.c',1,'']]);await searchFor(ui,[['b.c',1,'']]);
  const term=p.locator('dialog [name=term]'), focused=()=>p.locator('#queries :focus').getAttribute('data-value',{timeout:1200});
  await click('search');await term.fill('late.c');
  for(const [op,key] of [['search','Enter'],['read','Alt+Enter']]){
    await hold(op,{op});await term.press(key);await waiting(op);
    await term.press('Alt+ArrowDown');await p.keyboard.press('ArrowUp');assert.equal(await focused(),'1');
    await release(op);assert.equal(await focused(),'1');assert.equal(await current(),'b.c');
    await p.keyboard.press('Escape');assert.equal(await term.inputValue(),'late.c');
    assert(await term.evaluate(e=>e===document.activeElement));assert.equal(await get('recentSearches').getAttribute('aria-expanded'),'false');
  }
  await term.press('Alt+ArrowDown');await p.keyboard.press('Enter');assert.equal(await term.inputValue(),'b.c');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='cancelSearch').length),1);
});
test('recent searches fit four long entries in a short window and restore zero matches safely',async t=>{
  const {p,open,click,get}=await app(t);await open();await p.setViewportSize({width:810,height:560});
  const term=p.locator('dialog [name=term]'), long='驱动  <代码> & "x" '+ '名'.repeat(130);
  await p.evaluate(()=>mock.hits=[]);await click('search');
  for(const word of ['A','B','C',long]){
    await term.fill(word);await term.press('Enter');await p.waitForFunction(()=>document.querySelector('#searchState').textContent.includes('未找到'));
  }
  await term.press('Escape');await p.keyboard.press('Control+p');await term.press('Alt+ArrowDown');
  assert.equal(await get('restoreSearch','0').locator('strong').textContent(),long);
  assert(await p.evaluate(()=>{
    const dialog=document.querySelector('dialog'),rect=dialog.getBoundingClientRect();
    return dialog.scrollWidth<=dialog.clientWidth && [...document.querySelectorAll('#queries button')].every(b=>{
      const r=b.getBoundingClientRect();return r.top>=rect.top&&r.bottom<=rect.bottom&&b.contains(document.elementFromPoint(r.left+20,r.top+10));
    });
  }));
  await p.keyboard.press('ArrowUp');await p.keyboard.press('Tab');assert.equal(await get('restoreSearch').count(),0);
  assert(await term.evaluate(e=>e===document.activeElement));
  await click('recentSearches');await click('restoreSearch','0');assert.equal(await term.inputValue(),long);
  assert.match(await p.innerText('#searchState'),/文件可能已变化.*未找到匹配项/);
});
test('recent searches restore scoped content and F4 without a rescan',async t=>{
  const ui=await app(t),{p,open,get,click,current}=ui;await open();
  const term=p.locator('dialog [name=term]');
  await p.evaluate(()=>mock.searchReply={items:[['src/one.c',2,'int line2;'],['src/two.c',3,'int line3;']],partial:true,reason:'limit'});
  await get('dir','src').hover();await click('findIn','src');await p.selectOption('[name=type]','body');
  await term.fill('line');await term.press('Enter');await click('result','1');
  await p.evaluate(()=>mock.searchReply=null);await searchFor(ui,[['b.c',1,'']]);
  await p.keyboard.press('Control+Shift+f');await click('recentSearches');
  assert.equal(await p.locator('[data-action=restoreSearch]').count(),2);
  assert.equal(await get('restoreSearch','1').locator('strong').textContent(),'line');
  assert.equal(await get('restoreSearch','1').locator('small').textContent(),'内容 · src · 2 条 · 未完成');
  await click('restoreSearch','1');assert.equal(await term.inputValue(),'line');assert.match(await p.innerText('#scope'),/src/);
  assert.equal(await p.inputValue('[name=type]'),'body');assert.equal(await term.getAttribute('aria-activedescendant'),'hit1');
  assert.match(await p.innerText('#searchState'),/文件可能已变化.*达到结果上限/);
  assert(await term.evaluate(e=>e===document.activeElement));await term.press('Escape');await p.keyboard.press('Shift+F4');
  assert.equal(await current(),'src/one.c');assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),2);
  await p.keyboard.press('Control+Shift+f');assert.equal(await term.getAttribute('aria-activedescendant'),'hit0');
  await click('recentSearches');assert.match(await get('restoreSearch','0').innerText(),/line/);
});
test('recent searches deduplicate, evict and isolate per workspace and reload',async t=>{
  const ui=await app(t),{p,open,click,get}=ui;await open();
  const term=p.locator('dialog [name=term]'), rows=p.locator('[data-action=restoreSearch]');
  for(const term of ['000','111','222','333','444','222'])await searchFor(ui,[['sensitive'+term+'.c',1,'']]);
  await p.keyboard.press('Control+p');await click('recentSearches');assert.equal(await rows.count(),4);
  assert.deepEqual(await rows.locator('strong').allTextContents(),['222','444','333','111'].map(x=>'sensitive'+x+'.c'));
  assert.equal(await p.evaluate(()=>JSON.stringify(localStorage).includes('sensitive')),false);
  await p.keyboard.press('Escape');assert.equal(await term.inputValue(),'');assert(await term.evaluate(e=>e===document.activeElement));
  await term.press('Escape');await open('/boardB');await click('search');assert.equal(await get('recentSearches').count(),0);
  await term.press('Escape');await p.reload();await open();await click('search');assert.equal(await get('recentSearches').count(),0);
});
test('recent searches bound workspace caches separately from drafts and previews',async t=>{
  const {p,open,click,current}=await app(t);
  await open('/P0');
  await p.evaluate(async()=>{
    const find=s=>document.querySelector(s);
    const click=a=>find('[data-action='+a+']').click();
    const tick=async()=>{for(let i=0;i<24;i++)await Promise.resolve();};
    window.enterSearchProject=async i=>{
      click('projects');find('dialog [data-action=local]').click();
      const root=find('dialog [name=root]');root.value='/P'+i;root.form.requestSubmit();await tick();
    };
    for(let i=0;i<=12;i++){
      if(i===12){
        await window.enterSearchProject(0);
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,shiftKey:true,bubbles:true}));
        if(find('[name=term]').value!=='query0') throw Error('missing restored query');
        find('dialog').close();
      }
      if(i)await window.enterSearchProject(i);
      mock.hits=[['a.c',2,'']];click('search');
      const term=find('dialog [name=term]');term.value='query'+i;term.form.requestSubmit();await tick();
      term.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true}));await tick();
      if(i===1)monaco.editor.getEditors()[0].trigger('keyboard','type',{text:'draft'});
    }
  });
  await p.evaluate(()=>window.enterSearchProject(1));
  assert.equal(await current(),'a.c');
  assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),/draftint line2/);
  await p.keyboard.press('Control+Shift+f');
  assert.equal(await p.inputValue('dialog [name=term]'),'');
  assert.equal(await p.locator('#results button').count(),0);
  await p.keyboard.press('Escape');
  await p.evaluate(()=>window.enterSearchProject(0));
  assert.equal(await current(),'a.c');
  await p.keyboard.press('Control+Shift+f');
  assert.equal(await p.inputValue('dialog [name=term]'),'query0');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),13);
});
for (const action of ['refresh','cancel','insert','retry','missing','change','switch']) test('recent search deep selection after '+action, async t=>{
  const ui=await app(t), {p,open,get,click,current}=ui;
  await open(); await p.setViewportSize({width:810,height:560});
  const term=p.locator('dialog [name=term]'), press=key=>p.keyboard.press(key);
  const hits = Array.from({length:200},(_,i)=>['src/'+i+'.c',2,'int line2;']);
  hits[199]=['src/198.c',3,'int line3;'];
  await p.evaluate(items=>mock.hits=items,hits);
  await get('dir','src').hover();await click('findIn','src');await p.selectOption('dialog [name=type]','body');
  await term.fill('line');await term.press('Enter');await click('result','198');
  await searchFor(ui,[['a.c',1,'']]);
  await press('Control+Shift+f');await press('Alt+ArrowDown');await press('ArrowDown');await press('Enter');
  let index = 198;
  const refresh=()=>p.locator('dialog [type=submit]').click();
  if(action==='cancel'||action==='switch'){
    await ui.hold('late',{op:'search'});await refresh();await ui.waiting('late');
    if(action==='switch'){
      await press('Escape');await open('/boardB');await click('search');await term.fill('draft');
      await ui.release('late');assert.equal(await term.inputValue(),'draft');
      await press('Escape');await click('projects');await p.locator('dialog [data-action=recent][data-value="1"]').click();await press('Control+Shift+f');
    } else {
      await press('Alt+ArrowDown');await press('Escape');await ui.release('late');
    }
  }else{
    if(action==='insert'){hits.unshift(['src/new.c',2,'int line2;']);hits.pop();index++;}
    if(action==='missing'){hits.splice(index,1);index=0;}
    if(action==='change'){await term.fill('line2');index=0;}
    if(action==='retry'){
      await p.evaluate(()=>mock.searchError='读取失败');await refresh();assert.match(await p.innerText('#message'),/读取失败/);
    }
    await p.evaluate(items=>{mock.hits=items;mock.searchError='';},hits);
    await refresh();
  }
  assert.match(await p.innerText('#scope'),/src/);
  assert.equal((await p.innerText('#searchState')).includes('原选中项不在本次结果中'),action==='missing');
  assert.equal(await term.getAttribute('aria-activedescendant'),'hit'+index);
  assert.ok(await get('result',String(index)).evaluate(e=>{const r=e.getBoundingClientRect(),b=e.parentNode.getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1&&r.bottom<=innerHeight}));
  await press('Enter');assert.equal(await current(),index?'src/198.c':'src/0.c');
  await press(index?'Shift+F4':'F4');assert.equal(await current(),index?'src/197.c':'src/1.c');
});
test('recent searches distinguish scope and type, reject late scans and preserve pasted locations',async t=>{
  const ui=await app(t),{p,open,get,click,hold,waiting,release,current}=ui;await open();
  const term=p.locator('dialog [name=term]');
  await p.evaluate(()=>mock.hits=[['src/a.c',1,'']]);await get('dir','src').hover();await click('findIn','src');
  await term.fill('a.c:2:3');await term.press('Enter');await click('result');
  await click('search');await term.fill('a.c:2:3');await term.press('Enter');await click('result');
  await click('search');await p.selectOption('[name=type]','body');await term.fill('a.c:2:3');await term.press('Enter');await click('result');
  await hold('slow',{op:'search'});await click('search');await term.fill('late');await term.press('Enter');await waiting('slow');
  await click('recentSearches');assert.equal(await p.locator('[data-action=restoreSearch]').count(),3);
  await p.keyboard.press('ArrowDown');await p.keyboard.press('ArrowDown');await p.keyboard.press('Enter');await release('slow');
  assert.equal(await term.inputValue(),'a.c:2:3');assert.match(await p.innerText('#scope'),/src/);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='cancelSearch').length),1);await term.press('Enter');
  assert.equal(await current(),'src/a.c');assert.match(await p.innerText('#status'),/行 2，列 3/);
});
test('resume search restores the exact scoped partial list and selection without a new scan',async t=>{
  const {p,open,click,get,current}=await app(t);
  await open();await p.setViewportSize({width:810,height:600});
  await p.evaluate(()=>mock.searchReply={items:Array.from({length:200},(_,i)=>['src/'+i+'.c',2,'int unique_value;']),partial:true,reason:'timeout',skipped:2});
  await get('dir','src').hover();await click('findIn','src');
  const term=p.locator('dialog [name=term]');await p.selectOption('dialog [name=type]','body');
  await term.fill('unique_value');await term.press('Enter');await click('result','198');assert.equal(await current(),'src/198.c');
  await p.keyboard.press('Control+Shift+f');await term.waitFor();
  assert.equal(await term.inputValue(),'unique_value');assert.equal(await p.inputValue('dialog [name=type]'),'body');
  assert.match(await p.innerText('#scope'),/src/);assert.match(await p.innerText('#searchState'),/上次结果.*搜索超时.*2 个路径不可读/);
  assert.equal(await term.getAttribute('aria-activedescendant'),'hit198');assert(await term.evaluate(e=>e===document.activeElement));
  assert.ok(await get('result','198').evaluate(e=>{const r=e.getBoundingClientRect(),b=e.parentNode.getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1&&r.bottom<=innerHeight}));
  await p.keyboard.press('ArrowDown');await p.keyboard.press('Control+Enter');assert.equal(await current(),'src/199.c');
  await get('pinTab').waitFor();await p.keyboard.press('Control+p');assert.equal(await term.inputValue(),'');
  assert.equal(await p.inputValue('dialog [name=type]'),'name');assert.equal(await p.locator('#scope').count(),0);
  await click('resumeSearch');assert.equal(await term.getAttribute('aria-activedescendant'),'hit199');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),1);
  assert.equal(await p.evaluate(()=>JSON.stringify(localStorage).includes('unique_value')),false);
  await p.evaluate(()=>mock.searchReply={items:[['src/new.c',3,'unique_value']],partial:false});
  const submit=p.locator('dialog [type=submit]');assert.equal(await submit.innerText(),'重新搜索');await submit.click();
  await p.waitForFunction(()=>document.querySelector('#hit0')?.title==='src/new.c');
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').map(q=>[q.scope,q.content,q.term])),Array(2).fill(['src',true,'unique_value']));
  assert.doesNotMatch(await p.innerText('#searchState'),/上次结果|搜索超时/);
  await click('clearScope');assert.equal(await get('result').count(),0);assert.equal(await submit.innerText(),'搜索');
});
async function coldRecent(t) {
  const ui = await app(t), {p, click, hold} = ui;
  await p.evaluate(() => localStorage.recent = JSON.stringify(['/boardA','/boardB'].map(root => ({root, host:'lab-a', name:root.slice(1)}))));
  await p.reload();
  await click('recent','0');
  await hold('cold', {op:'ls', root:'/boardB'});
  return ui;
}
for (const next of ['dialog','direct','F4','failure','edit']) test('cold recent project yields to a newer ' + next, async t => {
  const ui = await coldRecent(t), {p, click, waiting, release, current} = ui;
  await searchFor(ui, [['a.c',1,''],['b.c',2,'']]);
  await click('projects'); await click('recent','1'); await waiting('cold');
  assert.match(await p.textContent('#toast'), /boardB/);
  if (next === 'F4') await p.keyboard.press('F4');
  else if (next === 'edit') {
    await p.locator('#editor .view-lines').click({position:{x:40,y:12}});
    await p.keyboard.type('draft');
  }
  else {
    await p.keyboard.press('Control+p');
    await p.fill('dialog [name=term]', 'c.c:3:5');
    if (next === 'direct') await p.keyboard.press('Alt+Enter');
    if (next === 'failure') await p.evaluate(() => mock.failPath = '/boardB');
  }
  await release('cold');
  assert.match(await p.innerText('#crumb'), /boardA/);
  assert.doesNotMatch(await p.textContent('#toast'), /boardB/);
  if (next === 'dialog' || next === 'failure') {
    assert.equal(await p.textContent('#message'), '');
    await p.keyboard.press('Alt+Enter');
  }
  assert.equal(await current(), ({F4:'b.c',edit:'a.c'})[next] || 'c.c');
  assert.match(await p.innerText('#status'), ({F4:/行 2/,edit:/未保存/})[next] || /行 3，列 5/);
  await p.keyboard.type('keep'); await p.keyboard.press('Control+s');
  assert.equal(await p.evaluate(() => mock.calls.find(q=>q.op==='save').root), '/boardA');
});
test('cold recent project cannot clear a newer notice after switching back', async t => {
  const {p, click, waiting, release} = await coldRecent(t);
  await click('recent','1'); await waiting('cold');
  await click('recent','0');
  assert.equal(await p.textContent('#toast'), '');
  await click('file','a.c'); await p.keyboard.type('draft'); await p.keyboard.press('Control+s');
  await release('cold');
  assert.match(await p.textContent('#toast'), /已保存.*boardA/);
  assert.match(await p.innerText('#crumb'), /boardA/);
});
test('cold recent project identifies a current failure and permits retry', async t => {
  const {p, click, release} = await coldRecent(t);
  await click('recent','1');
  await p.evaluate(() => mock.failPath = '/boardB');
  await release('cold');
  assert.match(await p.textContent('#toast'), /lab-a.*boardB.*模拟目录失败/);
  assert.match(await p.innerText('#crumb'), /boardA/);
  await click('recent','1');
  assert.match(await p.innerText('#crumb'), /boardB/);
  assert.equal(await p.textContent('#toast'), '');
});
test('cold recent project coalesces duplicate opens until the first response', async t => {
  const {p,click,waiting,release} = await coldRecent(t);
  await click('recent','1'); await waiting('cold');
  await click('recent','1');
  await release('cold');
  assert.match(await p.innerText('#crumb'), /boardB/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q=>q.op==='ls' && q.root==='/boardB').length), 1);
});
test('resume search isolates projects, survives a late cancelled scan and drops results on reload',async t=>{
  const ui=await app(t),{p,open,click,get,hold,waiting,release}=ui;await open();
  await searchFor(ui,[['a.c',1,''],['b.c',2,'']],1);await open('/boardB');
  await p.keyboard.press('Control+Shift+f');const term=p.locator('dialog [name=term]');await term.waitFor();
  assert.equal(await get('result').count(),0);assert.equal(await get('resumeSearch').count(),0);
  await p.keyboard.press('Escape');await searchFor(ui,[['c.c',1,'']]);
  await click('projects');await p.locator('dialog [data-action=recent]').filter({hasText:'boardA'}).click();
  await hold('slow',{op:'search'});await click('search');await term.fill('late');await term.press('Enter');await waiting('slow');
  await click('resumeSearch');await release('slow');assert.equal(await term.inputValue(),'a.c');
  assert.equal(await term.getAttribute('aria-activedescendant'),'hit1');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='cancelSearch').length),1);
  await p.keyboard.press('Escape');await p.reload();await open();await click('search');assert.equal(await get('resumeSearch').count(),0);
});
test('resume search preserves drafts and selection when a file is removed',async t=>{
  const ui=await app(t),{p,open,click,get,current}=ui;await open();
  await searchFor(ui,[['a.c',1,''],['src/lost.c',1,'']]);await p.keyboard.type('draft');await p.locator('.dirtyMark').waitFor();
  await p.evaluate(()=>mock.deleted='src/lost.c');await p.keyboard.press('Control+Shift+f');await get('result').waitFor();
  await p.keyboard.press('ArrowDown');await p.keyboard.press('Control+Enter');
  await p.waitForFunction(()=>document.querySelector('#toast').textContent.includes('文件不存在'));
  assert.equal(await current(),'a.c');assert.equal(await p.locator('.dirtyMark').count(),1);
  await click('search');await click('resumeSearch');assert.equal(await get('result','1').getAttribute('aria-selected'),'true');
  await p.keyboard.press('ArrowUp');await p.keyboard.press('Control+Enter');assert.equal(await get('pinTab').count(),0);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='read'&&q.path==='a.c').length),1);
});

test('resume search ignores failures and explicit cancellation replies',async t=>{
  const ui=await app(t),{p,open,click,get}=ui;await open();await searchFor(ui,[['a.c',1,'']]);
  await click('search');const term=p.locator('dialog [name=term]');
  await p.evaluate(()=>mock.searchError='读取失败');await term.fill('failed');await term.press('Enter');
  await p.waitForFunction(()=>document.querySelector('#message').textContent.includes('读取失败'));
  await click('resumeSearch');assert.equal(await term.inputValue(),'a.c');
  await p.evaluate(()=>{mock.searchError='';mock.searchReply={items:[],partial:true,reason:'cancelled',skipped:0}});
  await term.fill('cancelled');await term.press('Enter');
  await p.waitForFunction(()=>!document.querySelector('dialog [type=submit]').disabled);
  assert.match(await p.innerText('#searchState'),/已取消/);await click('resumeSearch');
  assert.equal(await term.inputValue(),'a.c');assert.equal(await get('result').getAttribute('title'),'a.c');
});

test('search distinguishes a hovered row from the keyboard selection in both themes',async t=>{
  const {p,open,click,get,current}=await app(t);await open();
  await p.evaluate(()=>mock.hits=[['a.c',1,''],['b.c',2,'']]);
  for(const dark of [false,true]) {
    if(dark)await click('theme');
    await click('search');await p.fill('dialog [name=term]','.c');await p.keyboard.press('Enter');
    await get('result','1').hover();
    const [selected,hovered]=await p.locator('#results button').evaluateAll(rows=>rows.map(row=>{
      const css=getComputedStyle(row);return [css.backgroundColor,css.boxShadow];
    }));
    assert.notEqual(selected[0],hovered[0]);assert.notEqual(selected[1],hovered[1]);
    await p.keyboard.press('Enter');assert.equal(await current(),'a.c');
  }
});

test('host search positions match Monaco ranges',async t=>{
  const searchPositions = JSON.parse(require('node:child_process').execFileSync('python', [path.join(__dirname, 'search_positions.py')], {encoding:'utf8'}));
  const ui=await app(t), {open,click,p}=ui;
  await open();
  const wrong=[];
  for (const {id,term,text,reply,expected} of searchPositions) {
    await p.evaluate(({text,reply})=>{mock.longFile=text;mock.searchReply=reply},{text,reply});
    await click('search');await p.selectOption('dialog select','body');await p.fill('dialog [name=term]',term);
    await p.locator('dialog [type=submit]').click();await click('result');
    for(const [i,target] of expected.entries()) {
      if(i>0)await p.keyboard.press('F4');
      await p.waitForFunction(()=>monaco.editor.getEditors()[0].getModel()!==null);
      const got=await p.evaluate(({line,column,endColumn})=>{
        const ed=monaco.editor.getEditors()[0], m=ed.getModel(), s=ed.getSelection();
        return {line:s.startLineNumber, column:s.startColumn, endColumn:s.endColumn, selected:m.getValueInRange(s),
          oracle:m.getValueInRange({startLineNumber:line,endLineNumber:line,startColumn:column,endColumn})};
      },target);
      assert.equal(got.oracle,target.selected,id);
      delete got.oracle;
      if(got.line!==target.line || got.column!==target.column || got.endColumn!==target.endColumn ||
          got.selected!==target.selected)wrong.push({id,got,target});
    }
  }
  assert.deepEqual(wrong,[]);
});

test('F4 reveals long-line matches across preview history and projects', async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.longFile = 'probe();';
    mock.longSource = 'probe();\n\t/*驱动😀*/' + 'x'.repeat(65535) + 'İ PROBE();\n' +
      ('// ' + 'y'.repeat(100) + '\n').repeat(700);
    mock.hits = [['a.c', 1, 'probe();'], ['b.c', 2, 'İ PROBE();'], ['c.c', 1, 'probe();']];
  });
  await p.keyboard.press('Control+Shift+f');
  await p.fill('dialog [name=term]', 'probe');
  await p.keyboard.press('Enter'); await click('result', '0');
  const state = () => p.evaluate(async () => {
    const ed = monaco.editor.getEditors()[0];
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const s = ed.getSelection(), layout = ed.getLayoutInfo();
    const start = ed.getScrolledVisiblePosition(s.getStartPosition());
    const end = ed.getScrolledVisiblePosition(s.getEndPosition());
    return {
      selected: ed.getModel().getValueInRange(s),
      visible: ed.getDomNode().querySelector('.view-lines').textContent.includes(ed.getModel().getValueInRange(s)),
      wrap: layout.isViewportWrapping,
      inView: !!start && !!end && start.left >= layout.contentLeft && end.left > start.left &&
        end.left <= layout.contentLeft + layout.contentWidth && start.top >= 0 && start.top < layout.height,
    };
  });
  const long = {selected:'PROBE', visible:true, inView:true, wrap:true};
  const normal = {selected:'probe', visible:true, inView:true, wrap:false};
  const source = useLong => p.evaluate(long => {mock.longFile = long ? mock.longSource : 'probe();';}, useLong);
  assert.deepEqual(await state(), normal);
  await source(true); await p.keyboard.press('F4');
  assert.equal(await current(), 'b.c'); assert.deepEqual(await state(), long);
  await source(false); await p.keyboard.press('F4');
  assert.equal(await current(), 'c.c'); assert.deepEqual(await state(), normal);
  await source(true); await p.keyboard.press('Alt+ArrowLeft');
  assert.equal(await current(), 'b.c'); assert.deepEqual(await state(), long);
  await source(false); await p.keyboard.press('Alt+ArrowRight');
  assert.equal(await current(), 'c.c'); assert.deepEqual(await state(), normal);
  await source(true); await p.keyboard.press('Shift+F4');
  assert.deepEqual(await state(), long);
  await source(false); await open('/boardB'); await click('file','b.c');
  assert.equal((await state()).wrap, false);
  await open('/boardA'); assert.deepEqual(await state(), long);
  await source(true); await click('reload'); assert.deepEqual(await state(), long);
  await source(false); await p.evaluate(() => {mock.fileHash = 'changed';});
  await click('reload');
  const changed = await state();
  assert.equal(changed.selected, ''); assert.equal(changed.wrap, false);
});

test('content results use the active draft and keep stale ranges empty', async t => {
  const {p, open, click, get, current} = await app(t);
  const selected = () => p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return ed.getModel().getValueInRange(ed.getSelection());
  });
  await open();
  await p.evaluate(() => {
    mock.longFile = 'void prep();\n  int PROBE;\nint probe();';
    mock.hits = [['a.c', 2, 'int PROBE;'], ['a.c', 3, 'int probe();']];
  });
  await p.keyboard.press('Control+Shift+f');
  await p.fill('dialog [name=term]', 'probe');
  await p.keyboard.press('Enter'); await get('result', '0').waitFor();
  await p.keyboard.press('Control+Enter'); await get('pinTab').waitFor();
  assert.equal(await selected(), 'PROBE');
  await p.keyboard.insertText('draft');
  await p.locator('.dirtyMark').waitFor();
  await p.keyboard.press('F4');
  assert.equal(await selected(), 'probe');
  await p.keyboard.press('Shift+F4');
  assert.equal(await selected(), '');
  assert.match(await p.innerText('#toast'), /该行已找不到关键词/);
  await p.keyboard.insertText('  /* Probe */');
  await p.keyboard.press('Control+Shift+f'); await get('result', '0').waitFor();
  await p.keyboard.press('Enter');
  assert.equal(await selected(), 'Probe');
  assert.match(await p.innerText('#status'), /行 2，列 6　/);
  await p.keyboard.press('Control+a'); await p.keyboard.insertText('only probe left');
  await p.keyboard.press('F4');
  assert.equal(await current(), 'a.c'); assert.equal(await selected(), '');
  assert.match(await p.innerText('#toast'), /该行已找不到关键词/);
  await click('save');
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'save').map(q => [q.path, q.text])),
    [['a.c', 'only probe left']]);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').length), 1);
});

for (const route of ['local', 'recent']) test('cross-project history restores search focus and protects drafts via ' + route, async t => {
  const {p, open, click, current, hold, waiting, release} = await app(t);
  const state = () => p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return [ed.getValue(), ed.getModel().getValueInRange(ed.getSelection()), ed.hasTextFocus()];
  });
  await open();
  await p.keyboard.press('Control+Shift+f');
  await p.fill('dialog [name=term]', 'line3');
  await p.keyboard.press('Enter'); await click('result','0');
  await open('/boardB');
  await click('dir','src'); await click('file','src/driver.c');
  await p.keyboard.type('B'); await p.keyboard.press('Shift+ArrowLeft');
  const boardB = await state();
  await hold('saveB', {op:'save', root:'/boardB'});
  await p.keyboard.press('Control+s'); await waiting('saveB');
  if (route === 'recent') {
    await click('projects'); await click('recent','1');
  } else await open('/boardA');
  await release('saveB');
  assert.deepEqual((await state()).slice(1), ['line3', true]);
  await p.keyboard.insertText('replacement');
  const draft = (await state())[0];
  assert.match(draft, /int replacement;/);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.deepEqual(await state(), boardB);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.equal(await current(), 'src/driver.c');
  assert.deepEqual(await state(), [draft, '', true]);
  await p.keyboard.type('x');
  assert.ok((await state())[0].includes('replacement'));
});

for (const route of ['reload', 'preview', 'draft']) test('rebuilt model protects selection on ' + route, async t => {
  const ui = await app(t), {p, open, click} = ui;
  const selected = () => p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return ed.getModel().getValueInRange(ed.getSelection());
  });
  await open();
  await p.evaluate(() => mock.longFile = 'probe();');
  await previewFile(ui, 'a.c');
  await p.keyboard.press('Shift+End');
  async function rebuild() {
    if (route === 'reload') return click('reload');
    await previewFile(ui, 'b.c');
    await click('back');
  }
  await rebuild();
  assert.equal(await selected(), 'probe();');
  if (route === 'draft') {
    await previewFile(ui, 'b.c');
    await click('file', 'a.c');
    await p.keyboard.type('draft');
    await click('back');
  } else {
    await p.evaluate(() => {mock.longFile = 'checked();'; mock.fileHash = 'changed';});
    await rebuild();
  }
  assert.equal(await selected(), '');
  assert.match(await p.innerText('#status'), /行 1，列 9/);
});

test('a delayed content hit cannot change the newer selected match or notice', async t => {
  const {p, open, click, hold, waiting, release, current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.longFile = 'int PROBE;\nint probe;';
    mock.hits = [['a.c', 1, 'int PROBE;'], ['b.c', 4, 'int probe;'], ['c.c', 2, 'int probe;']];
  });
  await p.keyboard.press('Control+Shift+f'); await p.fill('dialog [name=term]', 'probe');
  await p.keyboard.press('Enter'); await click('result', '0');
  await hold('late', {op:'read', path:'b.c'}); await p.keyboard.press('F4'); await waiting('late');
  await p.keyboard.press('F4'); await release('late');
  assert.equal(await current(), 'c.c'); assert.match(await p.innerText('#toast'), /3 \/ 3/);
  assert.equal(await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return ed.getModel().getValueInRange(ed.getSelection());
  }), 'probe');
});

test('SSH direct path sends only the newest edited choice across reopened dialogs', async t => {
  const {p,hold,waiting,release,current} = await remoteFileTree(t);
  const input = p.locator('dialog [name=term]');
  const paths = () => p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path));
  await hold('first',{op:'read',path:'0.c'});
  for (let i=0; i<=12; i++) {
    if (i%4 === 0) {
      if (i) await input.press('Escape');
      await p.keyboard.press('Control+p');
    }
    if (i) await hold('stale'+i,{op:'read',path:i+'.c'});
    await input.fill(i+'.c'); await input.press('Alt+Enter');
    if (!i) await waiting('first');
  }
  assert.deepEqual(await paths(),['0.c']);
  await input.fill('src/driver.c:3:5'); await input.press('Alt+Enter');
  await p.evaluate(() => mock.deleted='0.c');
  await release('first');
  assert.deepEqual(await paths(),['0.c','src/driver.c']);
  assert.equal(await current(),'src/driver.c');
  assert.match(await p.innerText('#status'), /行 3，列 5/);
  assert.doesNotMatch(await p.innerText('#toast'),/不存在/);
});
test('SSH direct path drops dismissed choices without blocking normal opens or previews', async t => {
  const ui = await remoteFileTree(t), {p,click,hold,waiting,release,current} = ui;
  await hold('first',{op:'read',path:'0.c'});
  await hold('obsolete',{op:'read',path:'1.c'});
  const input = p.locator('dialog [name=term]');
  await p.keyboard.press('Control+p');
  await input.fill('0.c'); await input.press('Alt+Enter'); await waiting('first');
  await input.fill('1.c'); await input.press('Alt+Enter'); await input.press('Escape');
  await click('dir','src'); await click('file','a.c'); await previewFile(ui,'b.c');
  await release('first');
  assert.equal(await current(),'b.c');
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.path).map(q => [q.path,!!q.exactPath])),
    [['0.c',true],['src',false],['a.c',false],['b.c',false]]);
});
test('SSH direct path never reuses a less restricted read for the same path', async t => {
  const {p,get,click,hold,waiting,release,current} = await remoteFileTree(t);
  await hold('first',{op:'read',path:'src/driver.c',scope:''});
  const input = p.locator('dialog [name=term]');
  await p.keyboard.press('Control+p');
  await input.fill('src/driver.c'); await input.press('Alt+Enter'); await waiting('first');
  await input.press('Escape'); await get('dir','src').hover(); await click('findIn','src');
  await input.fill('driver.c:2'); await input.press('Alt+Enter');
  const reads = () => p.evaluate(() => mock.calls.filter(q => q.op==='read').map(q => [q.scope,q.path,q.exactPath]));
  assert.equal((await reads()).length,1);
  await release('first');
  assert.deepEqual(await reads(),[['','src/driver.c',true],['src','src/driver.c',true]]);
  assert.equal(await current(),'src/driver.c');
});
test('SSH direct path keeps the newest location when returning to an active path', async t => {
  const {p,hold,waiting,release,current} = await remoteFileTree(t);
  const input = p.locator('dialog [name=term]');
  await hold('first',{op:'read',path:'a.c'});
  await p.keyboard.press('Control+p');
  await input.fill('a.c:1'); await input.press('Alt+Enter'); await waiting('first');
  await input.fill('b.c'); await input.press('Alt+Enter');
  await input.fill('a.c:3:5'); await input.press('Alt+Enter'); await release('first');
  assert.equal(await current(),'a.c');
  assert.match(await p.innerText('#status'),/行 3，列 5/);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op==='read').map(q => q.path)),['a.c']);
});
test('SSH direct path skips expired requests and allows a retry', async t => {
  const {p,hold,waiting,release,current} = await remoteFileTree(t);
  const input = p.locator('dialog [name=term]');
  await hold('first',{op:'read',path:'a.c'});
  await p.keyboard.press('Control+p');
  await input.fill('a.c'); await input.press('Alt+Enter'); await waiting('first');
  await input.fill('b.c'); await input.press('Alt+Enter');
  await p.evaluate(() => { const now = performance.now.bind(performance); performance.now = () => now()+26000; });
  await release('first');
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op==='read').map(q => q.path)),['a.c']);
  assert.match(await p.innerText('#message'),/文件读取超时/);
  await input.press('Alt+Enter'); assert.equal(await current(),'b.c');
});
test('SSH direct path never reuses pre-save content after reopening the dialog', async t => {
  const {p,hold,waiting,release,current,click} = await remoteFileTree(t);
  const input = p.locator('dialog [name=term]');
  await hold('old',{op:'read',path:'a.c',exactPath:true});
  await p.keyboard.press('Control+p');
  await input.fill('a.c'); await input.press('Alt+Enter'); await waiting('old');
  await input.press('Escape'); await click('file','a.c');
  await p.keyboard.type('saved'); await p.keyboard.press('Control+s');
  await p.locator('.dirtyMark').waitFor({state:'hidden'}); await click('untab','0');
  await p.keyboard.press('Control+p'); await input.fill('a.c'); await input.press('Alt+Enter');
  await hold('fresh',{op:'read',path:'a.c',exactPath:true});
  await release('old'); await waiting('fresh');
  await p.evaluate(() => mock.longFile = mock.calls.find(q => q.op==='save').text);
  await release('fresh'); assert.equal(await current(),'a.c');
  assert.match(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), /^saved/);
});
test('direct path opens a location with one SSH read and keeps search and draft', async t => {
  const {p, click, get, current} = await remoteFileTree(t);
  const term=p.locator('dialog [name=term]');
  await click('file','a.c');await p.keyboard.type('draft');
  await click('search');await term.fill('driver');await term.press('Enter');await get('result','0').waitFor();await term.press('Escape');
  await p.keyboard.press('Control+p');await term.fill('/boardA/src/driver.c:3:5');await term.press('Alt+Enter');
  assert.equal(await current(),'src/driver.c');assert.match(await p.innerText('#status'),/行 3，列 5/);
  await p.keyboard.press('Control+Shift+f');assert.equal(await term.inputValue(),'driver');await term.press('Escape');
  await p.keyboard.press('Alt+ArrowLeft');assert.equal(await current(),'a.c');
  await p.keyboard.press('Control+p');await term.fill('./a.c:1:2');await term.press('Alt+Enter');
  assert.match(await p.textContent('#status'),/未保存.*行 1，列 2/);
  assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),/^draft/);
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search'||q.op==='read').map(q=>[q.op,q.path,!!q.exactPath])),
    [['read','a.c',false],['search','',false],['read','src/driver.c',true]]);
});
test('direct path keeps scope and rejects unrelated roots before reading', async t => {
  const {p, open, click, get, current} = await app(t);await open('D:\board');
  await get('dir','src').hover();await click('findIn','src');const term=p.locator('dialog [name=term]');
  for(const value of ['D:/board2/src/driver.c','D:/board/other/a.c:2','../driver.c','out/a.c']) {
    await term.fill(value);await term.press('Alt+Enter');assert.ok(await p.innerText('#message'));
  }
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>['search','read'].includes(q.op)).length),0);
  await term.fill('driver.c:2');await click('directFile');assert.equal(await current(),'src/driver.c');
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==='read').map(q=>[q.scope,q.path,q.exactPath])),[['src','src/driver.c',true]]);
});
for(const event of ['edit','close','submit']) test('direct path ignores late reads after '+event, async t => {
  const {p,click,get,current,hold,waiting,release}=await remoteFileTree(t);await click('file','a.c');
  const term=p.locator('dialog [name=term]');await p.keyboard.press('Control+p');await term.fill('b.c');
  await hold('read',{op:'read',path:'b.c'});await term.press('Alt+Enter');
  assert.equal(await p.evaluate(()=>mock.calls.at(-1).op),'read');await waiting('read');
  await term.press('Alt+Enter');assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.path==='b.c').length),1);
  if(event==='close'){await term.press('Escape');await p.keyboard.type('keep');}
  if(event==='edit')await term.fill('c.c');
  if(event==='submit'){await term.press('Enter');await get('result','0').waitFor();}
  await release('read');assert.equal(await current(),'a.c');
  if(event==='close')assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),/^keep/);
  if(event==='edit')assert.equal(await term.inputValue(),'c.c');
  if(event==='submit')assert.ok(await get('result','0').isVisible());
});
test('direct path failure keeps input and allows ordinary search', async t => {
  const {p,open,click,get}=await app(t);await open();await click('search');
  const term=p.locator('dialog [name=term]');await p.evaluate(()=>mock.deleted='bad.c');
  await term.fill('bad.c:2');await term.press('Alt+Enter');assert.match(await p.innerText('#message'),/不存在/);
  assert.equal(await term.inputValue(),'bad.c:2');assert.ok(await term.evaluate(el=>el===document.activeElement));
  await term.press('Enter');await get('result','0').waitFor();assert.equal(await p.evaluate(()=>mock.calls.at(-1).term),'bad.c');
  await p.selectOption('dialog [name=type]','body');assert.ok(await get('directFile').isHidden());
});
test('pasted location in a path preserves history, results and draft navigation', async t => {
  const {p,open,click,get,current} = await app(t);
  await open('C:\\work dir\\板'); await click('file','a.c');
  await p.keyboard.press('Control+End');await p.keyboard.type('draft');
  await p.evaluate(()=>mock.hits=[['src/camera driver.c',1,''],['dir/src/camera driver.c',1,'']]);
  const input = p.locator('dialog [name=term]'), pos = () => p.innerText('#status');
  const pasted = 'c:\\work dir\\板\\src\\camera driver.c:2:6';
  await p.keyboard.press('Control+p'); await input.fill(pasted); await input.press('Enter');
  await get('result','0').waitFor();
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').at(-1).term),'src/camera driver.c');
  assert.match(await get('result','0').innerText(),/2:6/);
  await input.press('Control+Enter');assert.equal(await current(),'src/camera driver.c');
  assert.match(await pos(),/行 2，列 6/);await p.keyboard.press('F4');
  assert.equal(await current(),'dir/src/camera driver.c');assert.match(await pos(),/行 2，列 6/);
  await p.keyboard.press('Alt+ArrowLeft');await p.keyboard.press('Control+Shift+f');
  assert.equal(await input.inputValue(),pasted);assert.equal(await get('result','0').getAttribute('aria-selected'),'true');
  await input.press('Escape');await p.keyboard.press('Alt+ArrowLeft');assert.equal(await current(),'a.c');
  assert.match(await pos(),/未保存/);assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),1);
});
test('pasted location keeps literal queries and blocks unrelated absolute paths', async t => {
  const {p,open,click,get} = await app(t);await open();await click('search');
  const input=p.locator('dialog [name=term]'), searches=()=>p.evaluate(()=>mock.calls.filter(q=>q.op==='search').map(q=>q.term));
  await input.fill('/boardAB/src/a.c:2');await input.press('Enter');
  assert.match(await p.innerText('#message'),/当前工程/);assert.deepEqual(await searches(),[]);
  for (const query of ['"test.c:2"','chip:3','a.c:0','a.c:1:0','a.c:bad','a.c:123456789123']) {
    await input.fill(query);await input.press('Enter');await get('result','0').waitFor();
    assert.equal((await searches()).at(-1),query.replaceAll('"',''));
  }
  await p.selectOption('dialog [name=type]','body');await input.fill('src/main.c:2:3');await input.press('Enter');
  await get('result','0').waitFor();assert.equal((await searches()).at(-1),'src/main.c:2:3');
});
test('pasted location warns when position exceeds the active model', async t => {
  const {p,open,click,get} = await app(t);await open();await click('search');
  const input=p.locator('dialog [name=term]');
  await input.fill('src/driver.c:900:15');await input.press('Enter');await get('result','0').waitFor();
  await input.press('Enter');assert.match(await p.innerText('#status'),/行 4，列 1/);
  assert.match(await p.innerText('#toast'),/900:15.*4:1/);
});
test('refreshed F4 keeps the new position across old history, drafts and cancelled reverse reads',async t=>{
  const ui=await remoteFileTree(t),{p,hold,waiting,release,current,click,open}=ui;
  const press=key=>p.keyboard.press(key), arrive=async (path,index)=>{
    assert.equal(await current(),path);
    await press('Control+Shift+f');
    assert.equal(await p.getAttribute('dialog [name=term]','aria-activedescendant'),'hit'+index);
    await press('Escape');
  };
  await searchFor(ui,[['a.c',1,''],['b.c',2,''],['c.c',3,'']]);
  await p.keyboard.type('draftA');await press('F4');await press('F4');
  await press('Control+Shift+f');
  for (const names of [['b.c','c.c','a.c'],['a.c','b.c','c.c','new.c']]) {
    await p.evaluate(names=>mock.hits=names.map(name=>[name,name==='c.c'?3:1,'']),names);
    await p.locator('dialog [type=submit]').click();
  }
  await press('Escape');await press('Alt+ArrowLeft');await arrive('b.c',2);
  await press('Alt+ArrowRight');await arrive('c.c',2);
  await hold('reverse',{op:'read',root:'/boardA',path:'b.c'});
  await press('Shift+F4');await waiting('reverse');
  await open('/boardB');await click('file','a.c');await p.keyboard.type('draftB');
  await release('reverse');await press('Alt+ArrowLeft');await arrive('c.c',2);
  await press('Alt+ArrowRight');await press('Control+s');await press('Alt+ArrowLeft');
  await press('F4');assert.equal(await current(),'new.c');await click('tab','0');await press('Control+s');
  const writes=await p.evaluate(()=>mock.calls.filter(q=>q.op==='save'));
  assert.deepEqual(writes.map(q=>[q.root,q.path]),[['/boardB','a.c'],['/boardA','a.c']]);
  assert.match(writes[0].text,/draftB/);assert.match(writes[1].text,/draftA/);
});
test('result cursor follows back and forward in the same search, even on the same line number in another file', async t => {
  const ui = await app(t), {p, open, current, get} = ui;
  await open(); await searchFor(ui, [['a.c',1,''], ['a.c',2,''], ['b.c',2,''], ['c.c',3,'']]);
  const press = key => p.keyboard.press(key);
  const check = async (file,line,index) => {
    assert.equal(await current(),file);
    assert.ok((await p.innerText('#status')).includes('行 ' + line + '，'));
    await press('Control+Shift+f');
    assert.equal(await get('result',String(index)).getAttribute('aria-selected'),'true');
    await press('Escape');
  };
  await press('F4'); await press('F4'); await press('F4');
  await press('Alt+ArrowLeft'); await check('b.c',2,2);
  await press('Alt+ArrowLeft'); await check('a.c',2,1);
  await press('Alt+ArrowLeft'); await check('a.c',1,0);
  await press('Alt+ArrowRight'); await check('a.c',2,1);
  await press('F4'); await check('b.c',2,2);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),1);
});
test('result cursor survives reloading an unchanged match and navigating away', async t => {
  const ui = await app(t), {p, open, click, get} = ui;
  await open(); await searchFor(ui, [['a.c',1,''], ['b.c',2,''], ['c.c',3,'']]);
  await p.keyboard.press('F4'); await click('reload'); await p.keyboard.press('F4');
  await p.keyboard.press('Alt+ArrowLeft'); await p.keyboard.press('Control+Shift+f');
  assert.equal(await get('result','1').getAttribute('aria-selected'),'true');
});
test('result cursor dismisses obsolete end notices on return', async t => {
  const ui = await app(t), {p,open,current} = ui;
  await open(); await searchFor(ui, [['a.c',1,''], ['b.c',2,'']]);
  await p.keyboard.press('F4'); await p.keyboard.press('F4');
  assert.match(await p.textContent('#toast'), /最后/);
  await p.keyboard.press('Alt+ArrowLeft'); assert.equal(await current(),'a.c');
  assert.equal(await p.textContent('#toast'),'');
});
test('result cursor never restores the old index over a newer search with identical hits', async t => {
  const ui = await app(t), {p, open, get} = ui;
  await open();
  const hits = [['a.c',1,''],['b.c',2,''],['c.c',3,'']];
  await searchFor(ui, hits, 2); await searchFor(ui, hits, 0);
  await p.keyboard.press('Alt+ArrowLeft'); await p.keyboard.press('Control+Shift+f');
  assert.equal(await get('result','0').getAttribute('aria-selected'),'true');
});
test('result stepping opens previews without rescanning, retains edits and uses selection across return', async t => {
  const ui = await app(t), {p,open,current,get,click} = ui;
  await open(); await searchFor(ui, [['a.c',1,''],['a.c',3,''],['b.c',2,''],['c.c',1,'']]);
  await p.keyboard.type('draft'); await p.locator('.dirtyMark').waitFor();
  await p.keyboard.press('F4'); assert.match(await p.innerText('#status'),/行 3，列 1/);
  assert.equal(await get('pinTab').count(),0);
  await p.keyboard.press('F4'); assert.equal(await current(),'b.c');
  assert.match(await p.innerText('#status'),/行 2，列 1/); await get('pinTab').waitFor();
  await p.keyboard.press('F4'); assert.equal(await current(),'c.c');
  assert.equal(await p.locator('#tabs .tab').count(),2);
  await p.keyboard.press('F4'); assert.equal(await current(),'c.c');
  assert.match(await p.innerText('#toast'),/最后/);
  await p.keyboard.press('Shift+F4'); assert.equal(await current(),'b.c');
  await p.keyboard.press('Control+Shift+f'); assert.equal(await get('result','2').getAttribute('aria-selected'),'true');
  await p.keyboard.press('Escape'); await p.keyboard.press('Alt+ArrowLeft'); assert.equal(await current(),'c.c');
  await click('tab','0'); await p.keyboard.press('Control+s');
  assert.ok(await p.evaluate(()=>mock.calls.some(q=>q.op==='save'&&q.path==='a.c'&&q.text.includes('draft'))));
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='search').length),1);
});
test('result stepping skips a missing hit on the next keystroke and ignores stale reads', async t => {
  const ui=await app(t),{p,open,current,hold,waiting,release}=ui; await open();
  await searchFor(ui,[['a.c',1,''],['lost.c',1,''],['b.c',1,''],['c.c',2,'']]);
  await p.evaluate(()=>mock.deleted='lost.c'); await p.keyboard.press('F4');
  assert.equal(await current(),'a.c'); assert.match(await p.innerText('#toast'),/文件不存在/);
  await hold('late',{op:'read',path:'b.c'}); await p.keyboard.press('F4'); await waiting('late');
  await p.keyboard.press('F4'); assert.equal(await current(),'c.c'); await release('late');
  assert.equal(await current(),'c.c'); assert.equal(await p.locator('#tabs .tab').count(),2);
  await open('/boardB'); await p.keyboard.press('F4'); assert.equal(await p.locator('#tabs .tab').count(),0);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='read'&&q.root==='/boardB').length),0);
});
test('result stepping leaves the terminal, serial fields, dialogs and IME alone',async t=>{
  const ui=await app(t),{p,click,release,current}=ui;await startSerial(ui);await release('connect');
  await searchFor(ui,[['a.c',1,''],['b.c',1,'']]);
  for(const field of ['#line','#filter','#eol']){
    await p.focus(field); await p.keyboard.press('F4'); await p.keyboard.press('Shift+F4');
    assert.equal(await current(),'a.c');assert.ok(await p.locator(field).evaluate(e=>document.activeElement===e));
  }
  await click('shell');await release('connect');await p.locator('.xterm-helper-textarea').focus();
  await p.keyboard.press('F4');await p.keyboard.press('Shift+F4');assert.equal(await current(),'a.c');
  await click('search');await p.keyboard.press('F4');assert.equal(await current(),'a.c');await p.keyboard.press('Escape');
  await click('tab','0');await p.evaluate(()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'F4',isComposing:true,bubbles:true})));
  await p.keyboard.press('Control+F4');assert.equal(await current(),'a.c');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='read'&&q.path==='b.c').length),0);
});

test('zoomed favorite directory opens and focuses the directory', async t => {
  const ui=await app(t),{p,open,click,get,release}=ui;
  await open();await click('file','a.c');
  await get('dir','src').click({button:'right'}); await click('starFolder','src');
  await click('shell');await release('connect');await click('zoom');
  await get('newShell').focus(); await p.keyboard.press('Control+Shift+o');await click('goFavorite','src');
  await get('file','src/driver.c').waitFor();
  assert.ok(await get('dir','src').evaluate(el=>el===document.activeElement));
});
test('Ctrl+Shift+S from terminal cannot save a dirty source model', async t => {
  const {p,open,click,release}=await app(t);
  await open();await click('file','a.c');await p.keyboard.type('dirty');
  await click('shell');await release('connect');
  await p.keyboard.press('Control+Shift+s');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='save').length),0);
});
test('Ctrl+Shift+O from terminal cannot open the project picker', async t => {
  const {p,open,click,release}=await app(t);
  await open();await click('file','a.c');await click('shell');await release('connect');
  await p.keyboard.press('Control+Shift+o');
  assert.equal(await p.locator('dialog').isVisible(),false);
});

test('modified shortcut chords cannot silently save a draft', async t => {
  const {p,open,click} = await app(t);
  await open(); await click('file','a.c'); await p.keyboard.type('dirty');
  for (const chord of ['Control+Shift+s','Control+Alt+s','Control+Alt+Shift+s']) {
    await p.keyboard.press(chord);
    assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'save').length), 0, chord);
  }
  await p.keyboard.press('Control+s');
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'save').length), 1);
});

test('pending terminal startup requires an exit choice before dropping input', async t => {
  const {p, open, click, waiting, release} = await app(t);
  await open(); await click('shell'); await waiting('connect');
  await p.keyboard.type('x'); await p.evaluate(()=>window.requestExit());
  assert.equal(await p.evaluate(()=>!!mock.quit), false);
  await p.keyboard.press('Escape'); await release('connect'); await p.keyboard.type('y');
  const id = await p.evaluate(()=>mock.connections[0].id);
  assert.deepEqual(await p.evaluate(()=>mock.keys),[[id,'x'],[id,'y']]);
});


test('project button retains keyboard focus while polling a task', async t => {
  const ui = await app(t), {get, open, release} = ui;
  await open(); await pendingTask(ui);
  assert.match(await get('task').innerText(), /启动中/);
  await get('projects').focus(); await release('poll');
  assert.ok(await get('projects').evaluate(el => el === document.activeElement));
  assert.match(await get('task').innerText(), /成功/);
});

for (const change of ['reordered', 'removed', 'focus', 'switched', 'failure']) {
  test('picker revalidates parent item on return after ' + change, async t => {
    const {p, click, get, hold, waiting, release, requests} = await largePicker(t);
    await click('folderPage', '250');
    const path = '/home/board437';
    await click('browseDir', path);
    if (change === 'removed') await p.evaluate(() => mock.folderRev = 'new');
    if (change === 'reordered' || change === 'switched')
      await p.evaluate(() => Object.assign(mock, {folderPrefix:'board', folderRev:'rev2', prepend:100}));
    if (change === 'failure') await p.evaluate(() => mock.failPath = '/home');
    await hold('up', {op:'ls', root:'/home'});
    await click('browseDir','/home'); await waiting('up');
    if (change === 'focus') await p.locator('#host').focus();
    if (change === 'switched') await click('alias', 'lab-b');
    await release('up');
    const parentCalls = await p.evaluate(() => mock.calls.filter(q => q.root === '/home' && q.op === 'ls').slice(1)
      .map(q => [q.anchor ?? null, q.revision ?? null, q.offset ?? null]));
    const expected = [['board437', 'board', null]];
    if (['reordered','removed'].includes(change)) expected.push(['board437', null, null]);
    if (change === 'removed') expected.push([null,null,null]);
    assert.deepEqual(parentCalls, expected);
    if (change === 'switched') {
      assert.equal(await p.inputValue('#jumpPath'), '/second');
      await click('alias','lab-a');
      assert.equal(await p.locator('#folders button').first().innerText(),'added0');
    } else if (change === 'failure') {
      assert.match(await p.innerText('#message'), /模拟目录失败/);
      await click('browseDir','/home');
      assert.ok(await get('browseDir', path).evaluate(el => el === document.activeElement));
    } else if (change === 'removed') {
      assert.ok(await get('browseDir','/home/new0').isVisible());
      assert.match(await p.innerText('#message'), /第一页/);
    } else if (change === 'focus') {
      assert.ok(await p.locator('#host').evaluate(el => el === document.activeElement));
    } else {
      assert.match(await p.innerText('#picker'), /501.*603/);
      assert.ok(await get('browseDir', path).evaluate(el => el === document.activeElement));
    }
    assert.ok((await requests()).every(q => q[2]));
  });
}

for (const [width, height] of [[860, 560], [1320, 850]]) {
  test('picker keyboard route with many aliases at ' + width, async t => {
    const {p, click, get, hold, waiting, release} = await app(t);
    await p.setViewportSize({width, height});
    await p.evaluate(() => Object.assign(mock, {folderRev:'board',
      aliases:['lab-a', ...Array.from({length:99}, (_, i) => 'android-builder-' + i)]}));
    await click('remote');
    await get('alias','lab-a').press('Enter');
    const check = async name => {
      assert.equal(await p.evaluate(() => document.activeElement.dataset.value), '/home/board'+name);
      assert.ok(await p.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const row = document.activeElement.getBoundingClientRect(), list = rect('#folders');
        return row.top >= Math.max(list.top,rect('dialog').top) && row.bottom <= list.bottom &&
          rect('[data-action=useFolder]').bottom <= rect('dialog').bottom;
      }));
    };
    await check(0);
    for (const [key, index] of [['ArrowDown',1],['End',249],['ArrowUp',248],['Home',0]]) {
      await p.keyboard.press(key); await check(index);
    }
    await p.keyboard.press('Tab');
    assert.ok(await get('folderPage','250').evaluate(el => el === document.activeElement));
    await p.keyboard.press('Enter'); await check(250);
    await p.keyboard.press('ArrowRight');
    assert.equal(await p.inputValue('#jumpPath'), '/home/board250');
    await p.keyboard.press('ArrowLeft'); await check(250);
    await p.evaluate(() => mock.failPath = '/home');
    await hold('open',{op:'ls',root:'/home'});
    await get('useFolder').press('Enter'); await waiting('open');
    await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await release('open');
    assert.match(await p.innerText('#message'), /模拟目录失败/);
    assert.ok(await p.evaluate(() => {
      const dialog = document.querySelector('dialog').getBoundingClientRect();
      return document.activeElement.dataset.action === 'useFolder' &&
        [document.activeElement,document.querySelector('#message')].every(el => {
          const r = el.getBoundingClientRect(); return r.top >= dialog.top && r.bottom <= dialog.bottom;
        });
    }));
    assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'ls' && !q.dirsOnly).length),1);
  });
}

test('serial startup waits for an app exit choice', async t => {
  const ui = await app(t), {p,release} = ui;
  await startSerial(ui); await p.evaluate(() => window.requestExit());
  assert.equal(await p.evaluate(()=>!!mock.quit),false);
  assert.match(await p.innerText('dialog'), /退出工作台/);
  await p.keyboard.press('Escape'); await release('connect');
  assert.equal(await p.evaluate(()=>mock.live),null);
});

test('picker Tab back returns to the last row selected with arrows', async t => {
  const {p, get, click} = await largePicker(t);
  await click('folderPage','250');
  for (let i = 0; i < 18; i++) await p.keyboard.press('ArrowDown');
  const selected = get('browseDir','/home/board268');
  assert.ok(await selected.evaluate(el => el === document.activeElement));
  await p.keyboard.press('Tab');
  assert.ok(await get('folderPage','0').evaluate(el => el === document.activeElement));
  await p.keyboard.press('Shift+Tab');
  assert.ok(await selected.evaluate(el => el === document.activeElement));
  assert.equal(await p.locator('#folders button[tabindex="0"]').count(), 1);
});

// Intercept just the next mock file read, after any held response is released.
async function failHistoryRead(p, reason = '文件读取超时，请重试') {
  await p.evaluate(message => {
    Object.defineProperty(mock, 'deleted', {
      configurable: true, get() { delete mock.deleted; throw Error(message); },
    });
  }, reason);
}
async function remoteHistory(t) {
  const ui = await remoteFileTree(t, ['/boardB','/boardA']);
  const {p, click} = ui;
  await previewFile(ui, 'a.c'); await p.keyboard.press('Control+End');
  await click('projects'); await p.locator('dialog [data-action=recent][data-value="1"]').click();
  await previewFile(ui, 'a.c'); await p.keyboard.press('ArrowDown');
  await previewFile(ui, 'b.c');
  return ui;
}

for (const direction of ['back','forward']) test('SSH history combines repeated presses while restoring one preview ' + direction, async t => {
  const {p, hold, waiting, release, current} = await remoteHistory(t);
  const back = direction === 'back';
  if (!back) await p.keyboard.press('Alt+ArrowLeft');
  const path = back ? 'a.c' : 'b.c';
  const target = {op:'read',root:'/boardB',path};
  const count = () => p.evaluate(path => mock.calls.filter(q=>q.op==='read' && q.root==='/boardB' && q.path===path).length, path);
  const initial = await count();
  for (let i=0; i<10; i++) await hold('go'+i, target);
  for (let i=0; i<10; i++) await p.keyboard.press(back ? 'Alt+ArrowLeft' : 'Alt+ArrowRight');
  await waiting('go0');
  assert.equal((await count()) - initial, 1);
  await release('go0');
  assert.equal(await current(), path);
  assert.match(await p.textContent('#crumb'), /boardB/);
  assert.match(await p.textContent('#status'), back ? /行 2/ : /行 1/);
});
test('SSH history retries a timed out preview before returning to a namesake in another project', async t => {
  const {p, current} = await remoteHistory(t);
  await failHistoryRead(p);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.equal(await current(),'b.c');
  assert.match(await p.textContent('#toast'), /boardB.*a\.c.*文件读取超时.*后退/);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.doesNotMatch(await p.textContent('#toast'), /后退重试/);
  assert.equal(await current(),'a.c');
  assert.match(await p.textContent('#crumb'), /boardB/);
  assert.match(await p.textContent('#status'), /行 2/);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.match(await p.textContent('#crumb'), /boardA/);
  assert.match(await p.textContent('#status'), /行 4/);
  await p.keyboard.press('Alt+ArrowRight');
  await failHistoryRead(p, '目录请求过多，请稍后重试');
  await p.keyboard.press('Alt+ArrowRight');
  assert.equal(await current(),'a.c');
  assert.match(await p.textContent('#toast'), /boardB.*b\.c.*前进/);
  await p.keyboard.press('Alt+ArrowRight');
  assert.equal(await current(),'b.c');
});

test('SSH history keeps the retry action visible for a deeply nested project', async t => {
  const ui = await remoteFileTree(t, ['/vendor'.repeat(80)+'/boardA']);
  const {p} = ui;
  await previewFile(ui, 'a.c'); await previewFile(ui,'b.c');
  await failHistoryRead(p); await p.keyboard.press('Alt+ArrowLeft');
  assert.match(await p.textContent('#toast'), /lab-a.*boardA.*a\.c.*超时.*后退重试/);
});
test('SSH history skips a second failure without switching projects automatically', async t => {
  const {p, current} = await remoteHistory(t);
  for (let i = 0; i < 2; i++) {
    await failHistoryRead(p, '只读请求中断或超时，请重试');
    await p.keyboard.press('Alt+ArrowLeft');
    assert.equal(await current(), 'b.c');
    assert.match(await p.innerText('#crumb'), /boardB/);
  }
  assert.match(await p.textContent('#toast'), /已跳过/);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.match(await p.innerText('#crumb'), /boardA/);
});

test('SSH history ignores a cancelled retry failure without consuming the pending entry', async t => {
  const {p, current, hold, waiting, release} = await remoteHistory(t);
  await failHistoryRead(p);
  await p.keyboard.press('Alt+ArrowLeft');
  await hold('retry', {op:'read', root:'/boardB', path:'a.c'});
  await p.keyboard.press('Alt+ArrowLeft'); await waiting('retry');
  await p.keyboard.type('keep');
  await failHistoryRead(p); await release('retry');
  assert.equal(await current(), 'b.c');
  assert.doesNotMatch(await p.textContent('#toast'), /已跳过/);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.equal(await current(), 'a.c');
  assert.match(await p.innerText('#crumb'), /boardB/);
  await p.keyboard.press('Alt+ArrowRight');
  assert.match(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), /^keep/);
});
