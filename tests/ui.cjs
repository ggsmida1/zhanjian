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
  if (sessionStorage.deletedOnRestart) {
    mock.deleted = sessionStorage.deletedOnRestart;
    sessionStorage.removeItem("deletedOnRestart");
  }
  if (localStorage.getItem('holdRestore') === '1')
    queue.push({ match: { op: 'ls', root: '/slow-restore' }, name: 'restore' });
  async function invoke(cmd, { q, ch } = {}) {
    if (cmd === "set_window_theme") {
      (mock.windowThemes ??= []).push(arguments[1].dark);
      return;
    }
    if (cmd === "focus_main") return;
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
        return mock.portsList ?? (mock.extraPort ? ["TEST-1", "TEST-2"] : ["TEST-1"]);
      }
      if (q.op === "portLabels") return mock.portLabels || {};
      if (q.op === "recordStart") {
        (mock.recordings ??= []).push({ op: "start", id: q.id, path: q.path });
        return true;
      }
      if (q.op === "recordStop") {
        (mock.recordings ??= []).push({ op: "stop", id: q.id });
        return true;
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
    if (cmd === "transfer") {
      const progress = arguments[1].progress;
      (mock.transfers ??= []).push(q);
      progress.onmessage({ready:true});
      progress.onmessage({done:100,total:200});
      if (mock.holdTransfer) await new Promise(ok => waiting.transfer = ok);
      if (mock.failTransfer) throw Error("传输中断");
      return {path:q.dest + "/" + q.source.split(/[/\\]/).pop(), total:200, copied:1, skipped:0, verified:1,
        ...(mock.transferHash ? {sha256: mock.transferHash} : {})};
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
    const failure = mock.gitError;
    if (failure && q.op === failure.op && (!failure.path || q.path === failure.path))
      throw Error(failure.message);
    switch (q.op) {
      case "transferList":
        return q.host ? {path:q.path, parent:"/", items:[["out",true,0],["boot.img",false,99999]]} :
          {path:q.path === "~" ? "D:\\local" : q.path, parent:"D:\\", items:[["firmware",true,0],["配置.ini",false,200]]};
      case "transferControl": return;
      case "transferDrop": return "D:\\desktop";
      case "browse": return mock.browseDir || "D:\\local";
      case "pickSaveLog": return mock.saveLogPath ?? "";
      case "buildTransferSource": return q.spec.folder + "/" + q.path;
      case "aliases":
        return mock.aliases || ["lab-a", "lab-b"];
      case "ls":
        if (mock.branchSwitches && mock.checkoutTree?.[q.path])
          return { root: q.root, items: mock.checkoutTree[q.path] };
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
        if (q.dirsOnly && mock.folderLists?.[q.root])
          return {root: q.root, items: mock.folderLists[q.root].map(name => [name, true])};
        if (mock.folderRev && q.host === "lab-a" && ["~", "/home"].includes(q.root)) {
          const revision = mock.folderRev;
          if (q.offset && (!q.revision || q.anchor != null)) throw Error("无效的目录分页参数");
          if (q.revision && q.revision !== revision && !q.fallback) throw Error("目录已变化，请刷新后重试");
          const entries = Array.from({length:503}, (_, i) => [(mock.folderPrefix || revision) + i, true]);
          if (mock.prepend) entries.unshift(...Array.from({length:mock.prepend}, (_, i) => ["added" + i, true]));
          if (!q.dirsOnly) entries.push(["hidden.c", false]);
          const index = q.anchor == null ? 0 : entries.findIndex(([name]) => name === q.anchor);
          if (index < 0 && !q.fallback) throw Error("找不到指定目录项，请刷新后重试");
          const anchorMissing = index < 0 && !!q.fallback;
          const offset = anchorMissing ? 0 : (q.offset || Math.floor(index / q.limit) * q.limit);
          return {root:"/home", items:entries.slice(offset, offset+(q.limit ?? entries.length)),
            total:entries.length, offset, revision, ...(anchorMissing ? {anchorMissing: true} : {})};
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
      case "buildConfigs": return mock.configs || [];
      case "buildFiles": return mock.outputs || [];
      case "buildSource": return mock.buildSource;
      case "start": return q.spec ? crypto.randomUUID() : "test-task";
      case "cleanBuild": return true;
      case "stop":
        if (mock.failStop) throw Error(mock.failStop);
        if (mock.stopResult) return mock.stopResult;
        mock.stoppedTasks = (mock.stoppedTasks || new Set()).add(q.id);
        return { stopped: true, alreadyFinished: false, code: -15 };
      case "poll":
        if (mock.pollOffline) throw Error("offline");
        if (mock.stoppedTasks?.has(q.id))
          return { offset: 32, chunk: btoa("running\n[Workbench] stopped\n"), code: -15, active: false, stopped: true };
        if (mock.buildResult) return mock.buildResult;
        return { offset: 3, chunk: btoa("ok\n"), code: 0 };
      case "read":
        if (mock.fileIssue?.[q.path] && q.view) {
          if (q.view === 'head') return {text:"first lines", truncated:true, readonly:true};
          return {problem:mock.fileIssue[q.path], size:52428800, readonly:true};
        }
        if (mock.externalLink && q.allowExternalLink)
          return {text:"echo linked", hash:"link", readonly:true, link:true, externalLink:mock.externalLink};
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
      case "repos": {
        const dirs = mock.gitDirs || (mock.deep ? ["src"] : ["kernel", "vendor"]);
        const head = q.includeHead && dirs.length ? { path: dirs[0], branch: mock.gitBranches?.[dirs[0]] || "main" } : null;
        return { dirs: [...dirs], head, scope: "fixture", ...mock.gitDiscovery };
      }
      case "status": {
        if (q.verifyOwner && mock.nestedOnSave) {
          mock.gitDirs=[".","src"];
          mock.gitStatus.src=[{state:" M",name:"driver.c"}];
          return {rediscover:true};
        }
        const status = path => {
          const items = q.trackedOnly && mock.gitTracked ? mock.gitTracked
            : mock.gitStatus?.[path] ?? (mock.deep
              ? [{ state: "??", name: "folder299/", old: "" }]
              : [{ state: "MM", name: "a.c", old: "" }]);
          const branch = mock.gitBranches?.[path] || "main";
          const tip = (mock.commits?.[0] || mock.gitHistory?.[0] || "a".repeat(40)).split("\t")[0];
          return q.reportWarnings ? {
            items, warning: mock.gitWarnings?.[path] || "", branch,
            snapshot: q.writeSnapshot && items.length ? { branch, tip, index: String(mock.indexId || 1) } : undefined,
          } : items;
        };
        if (!q.paths) return status(q.path);
        if (mock.gitBatchReply) return mock.gitBatchReply;
        return q.paths.map(path => mock.gitBatchErrors?.[path]
          ? { path, error: mock.gitBatchErrors[path] }
          : { path, data: status(path) });
      }
      case "stageFiles":
      case "unstageFiles":
      case "commitStaged": {
        const next = mock.gitWrites?.shift();
        if (!next || next.op !== q.op) throw Error("Unexpected Git write " + q.op);
        (mock.gitStatus ??= {})[q.path] = next.items;
        mock.indexId = (mock.indexId || 1) + 1;
        if (next.tip) mock.gitHistory = [next.tip + "\t2026-12-22\tTest\t" + q.message.split("\n")[0]];
        if (next.error) throw Error(next.error);
        return {changed: true, tip: next.tip};
      }
      case "branches": {
        const current = mock.gitBranches?.[q.path] || "main";
        return {
          current,
          detached: false,
          tracking: mock.tracking || [],
          branches: mock.localBranches?.[q.path] || [
            { name: "main", revision: "a".repeat(40) },
            { name: "feature/uart", revision: "b".repeat(40) },
          ],
        };
      }
      case "switch": {
        if (mock.gitSwitchError) throw Error(mock.gitSwitchError);
        (mock.branchSwitches ??= []).push({ path: q.path, branch: q.branch });
        (mock.gitBranches ??= {})[q.path] = q.branch;
        return { branch: q.branch, changed: true };
      }
      case "history":
        if (mock.commits) {
          const start = q.skip || 0;
          const commits = q.tip ? mock.commits.slice(mock.commits.findIndex(c => c.startsWith(q.tip))) : mock.commits;
          return commits.slice(start, start + (q.limit || 40));
        }
        if (mock.gitHistory) return mock.gitHistory;
        return ["a".repeat(40) + "\t2026-10-01\tTest\tCommit " + q.path];
      case "show": return mock.gitShow || "commit delta";
      case "blame":
        if (mock.failBlame) throw Error(mock.failBlame);
        if (mock.gitBlame) return mock.gitBlame;
        return { commits: [["b".repeat(40), "Bob", "2026-12-20", "fix driver init"]], lines: [0, 0] };
      case "diff":
        if (q.full) {
          if (mock.gitFullDiff !== undefined) return mock.gitFullDiff;
          return {
            original: "int a = 1;\nint b = 2;\n",
            modified: "int a = 1;\nint b = 99;\n",
            originalLabel: q.stage ? "HEAD" : "HEAD",
            modifiedLabel: q.stage ? "暂存区" : "工作区",
          };
        }
        if (mock.gitDiff !== undefined) return mock.gitDiff;
        return q.stage ? "staged delta" : "working delta";
      default:
        throw Error("Unexpected operation: " + q.op);
    }
  }
  window.__TAURI__ = { core: { invoke, Channel: class {} } };
  window.mock.invoke = invoke;
  window.mock.invoke = invoke;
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
  await p.context().route("**/*", (r) => {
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
  const click = async (a, v) => {
    if (a === "tree" || a === "git") return scene(p, a === "tree" ? "source" : "git").click();
    if (["copyPath", "reveal"].includes(a) && !await get(a, v).count()) {
      await p.locator("#tabs .tab.on [data-action=tab]").click({button:"right"});
    }
    if (a === "endShell") {
      const tab = v == null ? p.locator("#bar [data-action=session].on") : get("session", v);
      await tab.hover();
      return tab.locator("..").locator("[data-action=endShell]").click();
    }
    if (a === "zoom" || a === "hide") {
      const action = a === "hide" ? "close" : "zoom";
      return p.locator('.dockStrip[data-drag="' + v + '"] [data-dock="' + action + '"]').click();
    }
    return get(a, v).click();
  };
  async function open(root = "/boardA") {
    await click("projects");
    if (await p.locator("#projectMenu [data-action=projectLocation]").filter({hasText:"显示本地"}).count())
      await click("projectLocation");
    if (await p.locator("#projectMenu").count()) {
      await chooseProjectPath(p, root);
    } else {
      await p.fill("dialog [name=root]", root);
      await p.locator("dialog button[type=submit]").click();
      await p.locator("dialog").waitFor({ state: "hidden" });
    }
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
async function chooseSshProject(p, host, root) {
  await p.locator('#top [data-action=projects]').click();
  const toggle = p.locator('#projectMenu [data-action=projectLocation]');
  if (await toggle.innerText() === "显示本地") await toggle.click();
  await toggle.click();
  await p.locator('[data-action=projectHost][data-value="'+host+'"]').click();
  await chooseProjectPath(p,root);
}
async function confirmProjectPath(p, root) {
  await p.fill("#projectPath", root);
  await p.locator("#projectMenu .primary").click();
}
async function chooseProjectPath(p, root) {
  await confirmProjectPath(p, root);
  await p.locator("#projectMenu").waitFor({ state: "detached" });
}
test("project menu browses the current folder from anywhere on its row before switching to a child", async t => {
  const parent = "/home/user/work", root = parent + "/SC200U", child = root + "/SC200U_WE200X";
  const {p, click, get} = await remoteFileTree(t, [root]);
  await p.evaluate(({parent, root}) => mock.folderLists = {
    [parent]: ["SC200U", "SC60"], [root]: ["SC200U_WE200X"],
  }, {parent, root});
  await click("projects");
  const row = p.locator(".projectChoice[aria-current]");
  for (const part of ["span", "svg:first-child", "svg:last-child", null]) {
    await (part ? row.locator(part) : row).click();
    assert.equal(await p.inputValue("#projectPath"), root);
    assert.equal(await get("projectBrowse", child).innerText(), "SC200U_WE200X");
    if (part) await click("projectBrowse", parent);
  }
  await click("projectBrowse", child);
  assert.equal(await p.inputValue("#projectPath"), child);
  assert.equal(await get("projects").innerText(), "SC200U");
  await click("projectDir");
  assert.equal(await get("projects").innerText(), "SC200U_WE200X");
});
test("project menu lists SSH siblings in place, browses folders and switches on the same host", async t => {
  const parent = "/home/huanghaocheng/work/SG368Z/QSM368ZPWFRC/64-userdebug";
  const original = "sg368z_android13.0_r01_rkr3";
  const {p, click, get, current} = await remoteFileTree(t, [parent + "/" + original]);
  await p.evaluate(({parent, original}) => mock.folderLists = {
    [parent]: ["artifacts", "logs", original],
    [parent + "/logs"]: ["daily"],
  }, {parent, original});
  await click("file", "a.c");
  await p.keyboard.type("keep");
  await click("projects");
  assert.equal(await p.locator("dialog:visible, [data-action=recent]").count(), 0);
  assert.equal(await p.inputValue("#projectPath"), parent);
  assert.deepEqual(await p.locator(".projectMenuRow").allTextContents(), ["artifacts", "logs", original]);
  assert.equal(await p.innerText(".projectChoice[aria-current]"), original);
  const anchor = await get("projects").boundingBox(), box = await p.locator("#projectMenu").boundingBox();
  assert.ok(Math.abs(box.x - anchor.x) < 1 && box.y > anchor.y + anchor.height);
  await click("projectBrowse", parent + "/logs");
  assert.equal(await p.inputValue("#projectPath"), parent + "/logs");
  assert.equal(await get("projects").innerText(), original);
  await click("projectBrowse", parent);
  await click("projectBrowse", parent + "/artifacts");
  await click("projectDir");
  assert.equal(await get("projects").innerText(), "artifacts");
  assert.equal(await p.locator("#projectMenu").count(), 0);
  const listing = await p.evaluate(() => mock.calls.filter(q => q.op === "ls").at(-1));
  assert.deepEqual([listing.host, listing.root, !!listing.dirsOnly], ["lab-a", parent + "/artifacts", false]);
  await click("projects");
  await get("projectBrowse", parent + "/" + original).press("Enter");
  assert.equal(await current(), "a.c");
  assert.equal(await p.locator(".dirtyMark").count(), 1);
});
test("project menu dismisses stale reads and opens edited paths only on confirmation", async t => {
  const {p, open, click, get, hold, release, waiting} = await app(t);
  await open("D:\\BSP\\boardA");
  await hold("slow", { op: "ls", root: "D:\\BSP", dirsOnly: true });
  await click("projects");
  await waiting("slow");
  await p.fill("#projectPath", "E:\\work");
  await p.press("#projectPath", "Enter");
  await get("projectDir").waitFor();
  await release("slow");
  assert.equal(await p.inputValue("#projectPath"), "E:\\work");
  assert.equal(await p.locator(".projectMenuRow").getAttribute("data-value"), "E:\\work\\src");
  await hold("switch", { op: "ls", root: "E:\\work\\src" });
  await p.locator(".projectMenuRow").press("Enter");
  await waiting("switch");
  await p.keyboard.press("Escape");
  await release("switch");
  assert.equal(await get("projects").innerText(), "boardA");
  assert.equal(await get("projects").getAttribute("aria-expanded"), "false");
  await click("projects");
  await p.locator("#workspace").click({position:{x:10,y:440}});
  assert.equal(await p.locator("#projectMenu").count(), 0);
  await click("projects");
  await chooseProjectPath(p, "D:\\");
  await click("projects");
  assert.equal(await p.inputValue("#projectPath"), "D:\\");
  assert.equal(await p.locator('.projectChoice[title="上一级"]').count(), 0);
});
test("project menu finds the current SSH page and refreshes after a directory change", async t => {
  const {p, click, get} = await remoteFileTree(t, ["/home/v260"]);
  await p.evaluate(() => mock.folderRev = "v");
  await click("projects");
  assert.equal(await p.innerText(".projectMenuFoot small"), "251–500 / 503");
  assert.equal(await p.innerText(".projectChoice[aria-current]"), "v260");
  await click("projectMenuPage", "500");
  assert.equal(await p.innerText(".projectMenuFoot small"), "501–503 / 503");
  await p.evaluate(() => mock.folderRev = "w");
  await click("projectMenuPage", "250");
  assert.match(await p.innerText(".projectMenuError"), /目录已变化/);
  await click("projectMenuRefresh");
  assert.equal(await p.innerText(".projectMenuFoot small"), "1–250 / 503");
  assert.equal(await get("projects").innerText(), "v260");
});
test("project menu switches between local and SSH locations without a new dialog", async t => {
  const {p, open, click, get} = await app(t);
  await open("/local");
  await click("projects");
  await click("projectLocation");
  await click("projectHost","lab-b");
  assert.equal(await p.inputValue("#projectPath"), "/second");
  assert.equal(await p.locator("dialog:visible").count(), 0);
  await p.keyboard.press("ArrowUp");
  await p.keyboard.press("Enter");
  assert.equal(await get("projects").innerText(), "other");
  assert.match(await p.innerText("#top"), /lab-b/);
  await open("/local");
  assert.match(await p.innerText("#top"), /本机/);
});
test("workbench navigation uses a terminal scene, preserves sessions and drops legacy build panes", async t => {
  const {p, open, click, release} = await app(t);
  await open("/A");
  await p.evaluate(() => localStorage.setItem('dock.v1.["","/A"]', JSON.stringify({
    source: {tabs:["source","build"], active:"build"},
    shell: {axis:"x",ratio:0.6,a:{tabs:["shell"],active:"shell"},b:{tabs:["serial"],active:"serial"}},
  })));
  await p.reload();
  await p.locator("[data-action=file]").first().waitFor();
  assert.deepEqual(await p.locator("#tools button").allTextContents(), ["源码", "Git", "终端", "编译", "传输", "串口", ""]);
  assert.equal(await p.locator("[data-pane]:visible").count(), 1);
  assert.ok(await pane(p, "source").isVisible());
  await click("shell");
  await release("connect");
  assert.ok(await pane(p, "shell").isVisible());
  assert.ok(await pane(p, "serial").isVisible());
  assert.ok(!await pane(p, "source").isVisible());
  assert.equal(await scene(p,"shell").getAttribute("aria-pressed"), "true");
  await scene(p, "source").click();
  await click("shell");
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => [mock.connections.length, mock.keys.at(-1)[1]]), [1, "x"]);
});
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
  await p.locator("#tabs .tab.on").waitFor();
  assert.equal(await p.locator("#crumb [data-action=copyPath]").count(), 0);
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
  await p.locator('#tabs .tab.on [title*="未暂存"]').waitFor();
  assert.doesNotMatch(await p.innerText("#crumb"), /只读快照/);
  assert.ok(await p.evaluate(() => monaco.editor.getEditors()[0].getRawOptions().readOnly));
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
  await click("gitOverview");
  await hold("history", { op: "history", path: "vendor" });
  await click("history", "1");
  await click("history", "0");
  await release("history");
  assert.match(await p.locator("#gitList").innerText(), /Commit kernel/);
});
test("Git panel distinguishes no repositories, discovery failure and a clean repository", async (t) => {
  const { open, click, p } = await app(t);
  await open();
  await p.evaluate(() => { mock.gitDirs = []; });
  await click("git");
  assert.match(await p.innerText("#gitList"), /未识别 Git 仓库/);
  await p.evaluate(() => { mock.gitError = { op: "repos", message: "repo listing failed" }; });
  await click("refresh");
  assert.match(await p.innerText("#gitList"), /repo listing failed/);
  await p.evaluate(() => {
    mock.gitError = null;
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [] };
  });
  await click("refresh");
  const list = await p.innerText("#gitList");
  assert.match(await p.innerText("#status"), /1\/1/);
  assert.match(list, /0 项|干净|无改动/);
  assert.doesNotMatch(list, /未识别|失败/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "status").length), 1);
});
test("Git panel shows incomplete discovery even when every listed repository is clean", async (t) => {
  const { open, click, p } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["vendor"];
    mock.gitDiscovery = {
      sources: { vendor: "project.list" }, partial: true,
      warnings: ["1 项未检出或无法访问"],
    };
    mock.gitStatus = { vendor: [] };
  });
  await click("git");
  const list = await p.innerText("#gitList");
  assert.match(list, /未检出或无法访问/);
  assert.match(list, /project\.list/);
  assert.match(await p.innerText("#status"), /部分|未查完|不完整|未完成|未覆盖/);
  const calls = await p.evaluate(() => mock.calls.filter(q => q.op === "status"));
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].trackedOnly);
});
test("Git panel keeps changes on a status warning and clears the warning after retry", async (t) => {
  const { open, click, get, current, p } = await app(t);
  await open();
  await p.evaluate(() => { mock.gitWarnings = { vendor: "could not open directory 'vendor/logs'" }; });
  await click("git");
  await click("gitOverview");
  assert.match(await p.innerText("#gitList"), /could not open directory/);
  assert.match(await p.innerText("#status"), /不完整/);
  await click("work", "1,0");
  assert.match(await current(), /vendor\/a\.c/);
  await p.evaluate(() => { mock.gitWarnings = {}; });
  await click("retry", "1");
  assert.equal(await get("retry").count(), 0);
  assert.doesNotMatch(await p.innerText("#gitList"), /could not open directory|不完整/);
  assert.match(await p.innerText("#status"), /2 项.*2\/2/);
  const checks = await p.evaluate(() => mock.calls.filter(q => q.op === "status" && q.path === "vendor"));
  assert.deepEqual(checks.map(q => q.reportWarnings), [true, true]);
});
test("Git panel reports a parent repository without silently scanning outside the project", async (t) => {
  const { open, click, p } = await app(t);
  await open("/workspace/kernel/drivers");
  await p.evaluate(() => {
    mock.gitDirs = [];
    mock.gitDiscovery = {
      sources: {}, partial: true, parentRoot: "/workspace/kernel",
      warnings: ["当前工程位于上级仓库内，请打开仓库根目录 /workspace/kernel 查看完整改动"],
    };
  });
  await click("git");
  assert.match(await p.innerText("#gitList"), /上级仓库.*\/workspace\/kernel/);
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.op === "status")), false);
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.root === "/workspace/kernel")), false);
});
test("Git panel ignores a failed parent repository open after changing projects", async (t) => {
  const { open, click, hold, waiting, release, p } = await app(t);
  await open("/boardA/drivers");
  await p.evaluate(() => {
    mock.gitDirs = [];
    mock.gitDiscovery = { partial: true, parentRoot: "/boardA" };
  });
  await click("git");
  await hold("parent", { op: "ls", root: "/boardA" });
  await click("parentGit");
  await waiting("parent");
  await open("/boardB");
  await p.evaluate(() => { mock.failPath = "/boardA"; });
  await release("parent");
  assert.match(await p.innerText("#top"), /boardB/);
  assert.doesNotMatch(await p.innerText("#toast"), /模拟目录失败/);
});
test("Git panel prioritizes the deepest repository containing the active file", async (t) => {
  const { open, click, p } = await app(t);
  await open();
  await click("file", "a.c");
  await click("search");
  await p.fill("dialog [name=term]", "kernel/driver/mod.c");
  await p.press("dialog [name=term]", "Alt+Enter");
  await p.evaluate(() => {
    mock.gitDirs = [".", "kernel", "kernel/drivers", "vendor", "kernel/driver"];
    mock.gitDiscovery = { sources: { ".": "工程根", "kernel/driver": "文件路径" } };
  });
  await click("git");
  const { hints, statuses } = await p.evaluate(() => ({
    hints: mock.calls.find(q => q.op === "repos").hints,
    statuses: mock.calls.filter(q => q.op === "status"),
  }));
  assert.equal(statuses[0].path, "kernel/driver");
  assert.ok(!statuses.some(q => q.trackedOnly));
  assert.equal(hints[0], "kernel/driver/mod.c");
  assert.ok(hints.includes("a.c"));
});
async function rootGitScan(t, pauseFirst = false) {
  const ui = await app(t);
  const { open, click, hold, p } = ui;
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitDiscovery = { sources: { ".": "工程根" }, warnings: [], partial: false };
    mock.gitTracked = [{ state: " M", name: "tracked.c", old: "" }];
    mock.gitStatus = { ".": [{ state: "??", name: "new.c", old: "" }] };
    mock.gitHistory = ["a", "b", "c", "d"].map(id => id.repeat(40) + "\t2026-10-01\tTest\tCommit " + id);
  });
  const phases = () => p.evaluate(() => mock.calls.filter(q => q.op === "status").map(q => q.trackedOnly));
  await hold("status", { op: "status", path: ".", trackedOnly: pauseFirst });
  await click("git");
  assert.deepEqual(await phases(), pauseFirst ? [true] : [true, false]);
  await ui.waiting("status");
  return { ...ui, phases };
}
test("Git panel shares a root history read between recent commits and the full history while status waits", async (t) => {
  const { click, current, get, release, p } = await rootGitScan(t, true);
  const recent = p.locator('[data-action="recentCommit"]');
  assert.equal(await recent.count(), 4);
  assert.match(await recent.first().innerText(), /Commit a/);
  await click("recentCommit", "1");
  assert.match(await current(), /bbbbbbbb/);
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), "commit delta");
  await click("repoHistory", "0");
  assert.equal(await p.locator('[data-action="commit"]').count(), 4);
  await click("commit", "3");
  assert.match(await current(), /dddddddd/);
  await release("status");
  assert.ok(await get("changes").isVisible());
  await click("changes");
  assert.match(await p.innerText("#gitList"), /new\.c/);
  const calls = await p.evaluate(() => mock.calls.filter(q => q.op === "history" || q.op === "show"));
  assert.deepEqual(calls.map(q => [q.op, q.path, q.commit]), [
    ["history", ".", undefined],
    ["show", ".", "b".repeat(40)],
    ["show", ".", "d".repeat(40)],
  ]);
});
test("Git panel restores recent commits after a successful root history retry", async (t) => {
  const { open, click, p, get } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitDiscovery = { sources: { ".": "工程根" } };
    mock.gitError = { op: "history", message: "history timed out" };
  });
  await click("git");
  assert.match(await p.innerText("#gitList"), /history timed out/);
  await p.evaluate(() => { mock.gitError = null; });
  await click("repoHistory", "0");
  assert.ok(await get("commit", "0").isVisible());
  await click("changes");
  assert.doesNotMatch(await p.innerText("#gitList"), /history timed out/);
  assert.ok(await get("recentCommit", "0").isVisible());
  await click("repoHistory", "0");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "history").length), 2);
});
test("Git panel shows a tracked diff immediately and replaces it with the full result", async (t) => {
  const { click, current, release, p } = await rootGitScan(t);
  const initial = await p.innerText("#gitList");
  assert.match(initial, /tracked\.c/);
  assert.match(initial, /未跟踪/);
  assert.doesNotMatch(initial, /new\.c/);
  await click("work");
  assert.match(await current(), /tracked\.c/);
  await release("status");
  const complete = await p.innerText("#gitList");
  assert.match(complete, /new\.c/);
  assert.doesNotMatch(complete, /tracked\.c/);
  assert.match(await p.innerText("#status"), /1\/1/);
  await p.locator(".gitPath").filter({hasText:"new.c"}).click();
  assert.equal(await current(), "new.c");
  assert.equal(await p.locator(".changeRow.chosen").count(), 1);
});
test("Git panel preserves tracked changes when full status fails", async (t) => {
  const { click, get, release, p } = await rootGitScan(t);
  await p.evaluate(() => {
    mock.gitError = { op: "status", path: ".", message: "full scan timed out" };
  });
  await release("status");
  const partial = await p.innerText("#gitList");
  assert.match(partial, /tracked\.c/);
  assert.match(partial, /full scan timed out/);
  assert.match(partial, /未跟踪|部分|不完整/);
  assert.ok(await get("work").isVisible());
  await p.evaluate(() => { mock.gitError = null; });
  await click("retry");
  const complete = await p.innerText("#gitList");
  assert.match(complete, /new\.c/);
  assert.doesNotMatch(complete, /full scan timed out|tracked\.c/);
});
test("Git panel snapshot retains a tracked warning and a later full status error together", async (t) => {
  const { hold, release, waiting, p } = await rootGitScan(t, true);
  await p.evaluate(() => { mock.gitWarnings = { ".": "tracked paths inaccessible" }; });
  await hold("full", { op: "status", path: ".", trackedOnly: false });
  await release("status");
  await waiting("full");
  await p.evaluate(() => {
    mock.gitWarnings = {};
    mock.gitError = { op: "status", path: ".", message: "full status timed out" };
  });
  await release("full");
  const list = await p.innerText("#gitList");
  assert.match(list, /tracked\.c/);
  assert.match(list, /full status timed out/);
  assert.match(list, /tracked paths inaccessible/);
});
test("Git panel snapshot retries full status directly and keeps untracked files on failure", async (t) => {
  const { click, hold, release, waiting, phases, p } = await rootGitScan(t);
  await p.evaluate(() => { mock.gitWarnings = { ".": "incomplete directory listing" }; });
  await release("status");
  assert.match(await p.innerText("#gitList"), /incomplete directory listing/);
  await hold("retry", { op: "status", path: ".", trackedOnly: false });
  await click("retry");
  await waiting("retry");
  const pending = await p.innerText("#gitList");
  await p.evaluate(() => {
    mock.gitError = { op: "status", path: ".", message: "retry timed out" };
  });
  await release("retry");
  const list = await p.innerText("#gitList");
  assert.deepEqual(await phases(), [true, false, false]);
  assert.match(pending, /\?\?\s+new\.c/);
  assert.match(list, /\?\?\s+new\.c/);
  assert.match(list, /retry timed out/);
});
test("Git drops unfinished discovery after leaving a project without a manual stop", async t => {
  const { open, hold, click, waiting, release, p } = await app(t);
  await open();
  await hold("discovery", {op:"repos"});
  await click("git");
  await waiting("discovery");
  assert.equal(await p.locator("[data-action=stopGit]").count(), 0);
  await open("/boardB");
  await release("discovery");
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.op === "status")), false);
  assert.doesNotMatch(await p.innerText("#status"), /发现仓库…/);
});
test("Git skips the second status lookup when leaving a project during tracked lookup", async t => {
  const { open, phases, release, p } = await rootGitScan(t, true);
  await open("/boardB");
  await release("status");
  assert.deepEqual(await phases(), [true]);
  assert.doesNotMatch(await p.innerText("#gitList"), /tracked\\.c/);
});
test("Git panel exposes both diff layers and a failed repo before the slow repo finishes", async (t) => {
  const { open, click, hold, waiting, release, current, p } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["kernel", "vendor", "hal"];
    mock.gitError = { op: "status", path: "vendor", message: "vendor failed" };
  });
  await hold("slow", { op: "status", path: "hal" });
  await click("git");
  await click("gitOverview");
  await waiting("slow");
  const list = await p.innerText("#gitList");
  assert.match(list, /vendor failed/);
  assert.match(list, /1\/3/);
  await click("stage", "0,0");
  assert.match(await current(), /已暂存.*kernel\/a\.c/);
  await click("work", "0,0");
  assert.match(await current(), /未暂存.*kernel\/a\.c/);
  await release("slow");
  assert.match(await p.innerText("#gitList"), /2\/3/);
  assert.match(await p.innerText("#gitList"), /vendor failed/);
});
test("Git panel deduplicates an in-flight retry and only refreshes that repository", async (t) => {
  const { open, click, get, hold, waiting, release, p } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitError = { op: "status", path: "kernel", message: "kernel failed" };
  });
  await click("git");
  await get("retry", "0").waitFor();
  await p.evaluate(() => { mock.gitError = null; });
  await hold("retry", { op: "status", path: "kernel" });
  await click("retry", "0");
  await waiting("retry");
  // A second click is possible only if the old retry button is still active.
  const retry = get("retry", "0");
  if (await retry.isVisible() && await retry.isEnabled()) await retry.click();
  await release("retry");
  const paths = await p.evaluate(() => mock.calls.filter(q => q.op === "status").map(q => q.path));
  assert.deepEqual(paths.sort(), ["kernel", "kernel", "vendor"]);
  assert.match(await p.innerText("#gitList"), /2\/2/);
  assert.doesNotMatch(await p.innerText("#gitList"), /kernel failed/);
});
test("Git drops queued lookups and ignores late results after opening another project", async (t) => {
  const { open, click, hold, waiting, release, p } = await app(t);
  await open();
  const active = ["kernel", "vendor", "hal"];
  await p.evaluate(dirs => { mock.gitDirs = [...dirs, "queued"]; }, active);
  for (const path of active) await hold(path, { op: "status", path });
  await click("git");
  for (const path of active) await waiting(path);
  await open("/boardB");
  await release("hal");
  await p.evaluate(() => { mock.gitDirs = ["current"]; });
  await click("git");
  await release("kernel");
  await release("vendor");
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.op === "status" && q.path === "queued")), false);
  const list = await p.innerText("#gitList");
  assert.match(list, /current/);
  assert.doesNotMatch(list, /kernel|vendor|已停止/);
});
test("Git panel still reports the current repository's history failure and allows retry", async (t) => {
  const { open, click, p } = await app(t);
  await open();
  await click("git");
  await click("gitOverview");
  await p.evaluate(() => {
    mock.gitError = { op: "history", path: "vendor", message: "history unavailable" };
  });
  await click("history", "1");
  // A pointer release can defer rendering beyond the click event.
  await p.locator("#toast").filter({ hasText: "history unavailable" }).waitFor();
  await p.evaluate(() => { mock.gitError = null; });
  await click("history", "1");
  await p.locator("#gitList [data-action=commit]").filter({ hasText: "Commit vendor" }).waitFor();
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === "history").map(q => q.path)), ["kernel", "vendor", "vendor"]);
  assert.doesNotMatch(await p.innerText("#toast"), /history unavailable/);
});
test("Git history success in a different repo leaves the original failure visible", async t => {
  const { open, click, p } = await app(t);
  await open();
  await click("git");
  await click("gitOverview");
  await p.evaluate(() => {
    mock.gitError = { op: "history", path: "vendor", message: "vendor unavailable" };
  });
  await click("history", "1");
  const error = p.locator("#toast").filter({ hasText: "vendor unavailable" });
  await error.waitFor();
  await click("repoHistory", "0");
  await p.locator("#gitList [data-action=commit]").filter({ hasText: "Commit kernel" }).waitFor();
  assert.ok(await error.isVisible());
});
for (const [op, action, value] of [
  ["history", "history", "1"],
  ["diff", "work", "0,0"],
  ["show", "commit", "0"],
]) {
  test("Git panel ignores a late " + op + " error after changing projects", async (t) => {
    const { open, click, hold, waiting, release, current, p } = await app(t);
    await open();
    await click("git");
    await click("gitOverview");
    if (op === "show") await click("history", "0");
    await hold("old", { op, path: op === "history" ? "vendor" : "kernel" });
    await click(action, value);
    await waiting("old");
    await open("/boardB");
    await click("file", "a.c");
    await p.evaluate(op => {
      mock.gitError = { op, path: op === "history" ? "vendor" : "kernel", message: "old project error" };
    }, op);
    await release("old");
    assert.equal(await current(), "a.c");
    assert.doesNotMatch(await p.innerText("#toast"), /old project error/);
  });
}
test("Git panel leaves keyboard focus on a diff button when another repository finishes", async (t) => {
  const { open, click, get, hold, waiting, release, current } = await app(t);
  await open();
  await hold("slow", { op: "status", path: "vendor" });
  await click("git");
  await waiting("slow");
  const button = get("stage", "0,0");
  await button.focus();
  await release("slow");
  assert.ok(await button.evaluate(el => document.activeElement === el));
  await button.press("Enter");
  assert.match(await current(), /已暂存.*kernel\/a\.c/);
});
test("Git panel discards an old commit preview after choosing another repository history", async (t) => {
  const { open, click, hold, waiting, release, current, p } = await app(t);
  await open();
  await click("file", "a.c");
  await click("git");
  await click("gitOverview");
  await click("history", "0");
  await hold("show", { op: "show", path: "kernel" });
  await click("commit", "0");
  await waiting("show");
  await click("changes");
  await click("history", "1");
  await release("show");
  assert.match(await p.innerText("#gitList"), /Commit vendor/);
  assert.equal(await current(), "a.c");
});
test("Git panel ignores late history after a newer diff selection in another repository", async (t) => {
  const { open, click, get, hold, waiting, release, current } = await app(t);
  await open();
  await click("git");
  await click("gitOverview");
  await hold("history", { op: "history", path: "vendor" });
  await click("history", "1");
  await waiting("history");
  await click("work", "0,0");
  await release("history");
  assert.match(await current(), /kernel\/a\.c/);
  assert.ok(await get("work", "0,0").isVisible());
  assert.equal(await get("changes").count(), 0);
});
test("Git panel preserves a mouse press while another repository renders", async (t) => {
  const { open, click, get, hold, waiting, release, p } = await app(t);
  await open();
  await hold("slow", { op: "status", path: "vendor" });
  await click("git");
  await waiting("slow");
  await get("stage", "0,0").hover();
  await p.mouse.down();
  await release("slow");
  await p.mouse.up();
  const calls = await p.evaluate(() => mock.calls.filter(q => q.op === "diff"));
  assert.deepEqual(calls.map(q => [q.path, q.name, q.stage]), [["kernel", "a.c", true]]);
});
test("Git keeps a branch press when status finishes before mouseup", async t => {
  const { get, release, p } = await rootGitScan(t, true);
  await get("branchPicker").hover();
  await p.mouse.down();
  await release("status");
  await p.mouse.up();
  await p.locator("#gitPopup [data-branch]").first().waitFor();
  await p.keyboard.press("Escape");
  assert.equal(await p.locator("#gitPopup").count(), 0);
  assert.ok(await get("branchPicker").evaluate(b => b === document.activeElement));
});
test("Git panel applies a filter press across the last repository response", async (t) => {
  const { open, click, get, hold, release, waiting, p } = await app(t);
  await open();
  await p.evaluate(() => { mock.gitStatus = { kernel: [] }; });
  await hold("slow", { op: "status", path: "vendor" });
  await click("git");
  await click("gitOverview");
  await waiting("slow");
  await get("gitFilter").hover();
  await p.mouse.down();
  await release("slow");
  await p.mouse.up();
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  assert.equal(await get("history", "0").count(), 0);
  assert.ok(await get("history", "1").isVisible());
  assert.ok(await get("gitFilter").evaluate(b => b === document.activeElement));
});
test("Git panel keeps a filtered retry visible and returns focus when the result becomes clean", async (t) => {
  const { open, click, get, hold, release, waiting, p } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitError = { op: "status", path: "vendor", message: "cannot list vendor" };
    mock.gitStatus = { kernel: [], vendor: [] };
  });
  await click("git");
  await click("gitOverview");
  await click("gitFilter");
  await p.evaluate(() => { mock.gitError = null; });
  await hold("retry", { op: "status", path: "vendor" });
  await get("retry", "1").press("Enter");
  await waiting("retry");
  assert.ok(await get("history", "1").isVisible());
  assert.equal(await get("retry").count(), 0);
  await release("retry");
  assert.equal(await get("history").count(), 0);
  assert.ok(await get("gitFilter").evaluate(b => b === document.activeElement));
});
test("Git panel paging puts keyboard focus on the first new file and keeps scan time", async (t) => {
  const { open, click, get, p } = await app(t);
  await open();
  await p.clock.setFixedTime(new Date("2026-01-01T00:00:00Z"));
  await p.evaluate(() => {
    mock.gitStatus = { kernel: Array.from({ length: 205 }, (_, i) => ({
      state: " M", name: "src/" + i + ".c", old: "",
    })), vendor: [] };
  });
  await click("git");
  await click("gitOverview");
  const stamp = p.locator(".gitSummary small");
  const updated = await stamp.innerText();
  assert.ok(updated);
  await p.clock.setFixedTime(new Date("2026-01-01T00:01:00Z"));
  await click("gitFilter");
  assert.equal(await stamp.innerText(), updated);
  for (const offset of [100, 200]) {
    await get("gitMore").press("Enter");
    assert.ok(await get("changed", "0," + offset).evaluate(b => {
      const view = b.closest("#gitList").getBoundingClientRect();
      const rect = b.getBoundingClientRect();
      return document.activeElement === b && rect.top >= view.top && rect.bottom <= view.bottom;
    }));
    assert.equal(await stamp.innerText(), updated);
  }
  assert.equal(await get("gitMore").count(), 0);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "status").length), 2);
});
async function gitBatchApp(t, count = 16) {
  const ui = await app(t);
  await ui.open();
  await ui.p.evaluate(count => {
    mock.gitDirs = Array.from({ length: count }, (_, i) => "repo" + i);
    mock.gitDiscovery = { batch: true, sources: {}, warnings: [], partial: false };
  }, count);
  const requests = () => ui.p.evaluate(() => mock.calls.filter(q => q.op === "status"));
  return { ...ui, requests };
}
test("Git batch bounds requests and prioritizes a repository filter during a scan", async t => {
  const { p, click, get, hold, waiting, release, requests } = await gitBatchApp(t, 20);
  for (const name of ["first", "second", "next"]) await hold(name, { op: "status", path: "" });
  await click("git");
  await click("gitOverview");
  await waiting("first");
  const active = await requests();
  assert.equal(active.length, 2);
  assert.ok(active.every(q => q.paths.length <= 4));
  await p.fill("#gitRepoFilter", "REPO19");
  await release("first");
  await waiting("next");
  assert.equal((await requests())[2].paths[0], "repo19");
  await release("second");
  await release("next");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  const calls = await requests();
  assert.ok(calls.every(q => q.paths.length <= 4));
  assert.deepEqual(calls.flatMap(q => q.paths).sort(), await p.evaluate(() => [...mock.gitDirs].sort()));
  assert.equal(await p.locator("#gitList [data-action=history]:visible").count(), 1);
  assert.ok(await p.locator("#gitRepoFilter").evaluate(el => document.activeElement === el));
  assert.match(await p.innerText("#status"), /20\/20/);
});
test("Git batch queries the current repository separately and retries one failed member", async t => {
  const { p, click, get, hold, waiting, release, requests } = await gitBatchApp(t, 9);
  await click("search");
  await p.fill("dialog [name=term]", "repo8/a.c");
  await p.press("dialog [name=term]", "Alt+Enter");
  await p.evaluate(() => { mock.gitBatchErrors = { repo0: "repo0 failed" }; });
  await hold("slow", { op: "status", path: "" });
  await click("git");
  await click("gitOverview");
  await waiting("slow");
  assert.equal((await requests())[0].path, "repo8");
  assert.ok(await get("stage", "0,0").isVisible());
  await release("slow");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  assert.match(await p.innerText("#gitList"), /repo0 failed/);
  assert.match(await p.innerText("#status"), /8\/9.*失败 1/);
  await click("retry");
  const retry = (await requests()).at(-1);
  assert.equal(retry.path, "repo0");
  assert.equal(retry.interactive, true);
  assert.match(await p.innerText("#status"), /9\/9/);
});
test("Git batch leaves another project's controls intact after delayed results", async t => {
  const { p, click, open, hold, waiting, release } = await gitBatchApp(t, 8);
  await hold("old", { op: "status", path: "" });
  await click("git");
  await waiting("old");
  await open("/boardB");
  await p.evaluate(() => {
    mock.gitDirs = ["kernel", "vendor"];
    mock.gitStatus = { kernel: [], vendor: [] };
  });
  await click("git");
  await click("gitOverview");
  await click("gitFilter");
  const before = await p.innerText("#gitList");
  await release("old");
  assert.equal(await p.innerText("#gitList"), before);
  assert.match(await p.innerText("#status"), /0 项.*2\/2/);
});
test("Git batch treats missing and malformed members as individual failures", async t => {
  const { p, click, get } = await gitBatchApp(t, 8);
  await p.evaluate(() => {
    mock.gitBatchReply = mock.gitDirs.slice(0, 7).map((path, index) =>
      ({ path, data: index === 1 ? {} : { items: [], branch: "test" } }));
  });
  await click("git");
  await click("gitOverview");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  assert.match(await p.innerText("#status"), /6\/8.*失败 2/);
  assert.ok(await get("retry", "1").isVisible());
  assert.ok(await get("retry", "7").isVisible());
  assert.equal(await p.locator('#gitList [data-action="retry"]').count(), 2);
});
test("Git batch excludes unmerged states from staged counts and repository filters", async t => {
  const { p, click, get } = await gitBatchApp(t, 8);
  await p.evaluate(() => {
    mock.gitStatus = Object.fromEntries(mock.gitDirs.map(dir => [dir, []]));
    mock.gitStatus.repo0 = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].map(state =>
      ({ state, name: state + ".c", old: "" }));
    mock.gitStatus.repo1 = [{ state: "MM", name: "changed.c", old: "" }];
  });
  await click("git");
  await click("gitOverview");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  assert.match(await p.innerText("#status"), /已暂存 1(?!\d)/);
  assert.match(await p.innerText("#repo-0"), /冲突/);
  assert.equal(await p.locator('#repo-0 [data-action="stage"], #repo-0 [data-action="repoStage"]').count(), 0);
  assert.equal(await p.locator('#repo-1 [data-action="stage"], #repo-1 [data-action="work"]').count(), 2);
  await click("gitStaged");
  assert.equal(await get("history", "0").count(), 0);
  assert.ok(await get("history", "1").isVisible());
  await click("gitStaged");
  assert.ok(await get("history", "0").isVisible());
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
for (const kind of ['local','ssh']) {
  test('directory press survives parent refresh / '+kind, async t=>{
    const ui=kind==='local'?await app(t):await remoteFileTree(t);
    const {p,click,get,hold,waiting,release}=ui;
    if(kind==='local')await ui.open();
    await hold('parent',{op:'ls',path:''});
    await click('refresh');await waiting('parent');
    const dir=get('dir','src');
    await dir.hover();await p.mouse.down();
    await release('parent');await p.mouse.up();
    assert.equal(await dir.getAttribute('aria-expanded'),'true');
    assert.equal(await get('file','src/driver.c').count(),1);
    assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='ls'&&q.path==='src').length),1);
    assert.ok(await dir.evaluate(e=>document.activeElement===e));
  });
  test('directory retry keeps keyboard focus / '+kind, async t=>{
    const ui=kind==='local'?await app(t):await remoteFileTree(t);
    const {p,click,get,hold,waiting,release}=ui;
    if(kind==='local')await ui.open();
    await p.evaluate(()=>{mock.failPath='/boardA';mock.failChild='src';});
    await click('dir','src');
    await hold('retry',{op:'ls',path:'src'});
    await get('retryDirectory','src').press('Enter');await waiting('retry');
    const during=await p.evaluate(()=>document.activeElement.dataset.value??document.activeElement.tagName);
    await release('retry');
    const after=await p.evaluate(()=>document.activeElement.dataset.value??document.activeElement.tagName);
    assert.deepEqual([during,after],['src','src']);
    await p.keyboard.press('ArrowRight');
    assert.ok(await get('file','src/driver.c').evaluate(e=>document.activeElement===e));
  });
}
test('directory press survives large sibling loading above it',async t=>{
  const {p,click,get,hold,waiting,release,reads}=await queuedTree(t);
  await release('slow');
  await p.evaluate(()=>mock.large=true);
  await hold('large',{op:'ls',path:'src'});
  await click('dir','src');await waiting('large');
  const dir=get('dir','board');
  await dir.hover();await p.mouse.down();
  const top=await dir.evaluate(b=>b.getBoundingClientRect().top);
  await release('large');
  const moved=await dir.evaluate(b=>b.getBoundingClientRect().top);
  await p.mouse.up();
  assert.ok(moved-top>500);
  assert.deepEqual(await reads(),['slow','src','board']);
  assert.equal(await dir.getAttribute('aria-expanded'),'true');
  assert.equal(await get('file','board/driver.c').count(),1);
});
test('directory press rejects abandoned gestures and ordinary double click toggles twice',async t=>{
  const {p,click,get,hold,waiting,release}=await remoteFileTree(t,['/boardB','/boardA']);
  const dir=get('dir','src');
  const reads=()=>p.evaluate(()=>mock.calls.filter(q=>q.op==='ls'&&q.path==='src').length);
  for(const action of ['move','drag','wheel','right','blur','focus','cancel','removed','return','project']){
    await hold('parent',{op:'ls',path:''});await click('refresh');await waiting('parent');
    await dir.hover();
    const b=await dir.boundingBox();
    const button=action==='right'?'right':'left';
    await p.mouse.down({button});
    if(action==='removed')await p.evaluate(()=>mock.missing=true);
    await release('parent');
    if(action==='move')await p.mouse.move(b.x+b.width/2,b.y+b.height+5);
    if(action==='drag')await p.mouse.move(b.x+5,b.y+b.height/2);
    if(action==='wheel')await p.mouse.wheel(0,60);
    if(action==='blur')await p.evaluate(()=>window.dispatchEvent(new Event('blur')));
    if(action==='focus')await get('file','a.c').focus();
    if(action==='cancel')await dir.dispatchEvent('pointercancel',{pointerId:1});
    if(action==='project'||action==='return')await p.evaluate(async back=>{
      for(const name of back ? ['boardB','boardA'] : ['boardB']) {
        document.querySelector('[data-action=projects]').click();
        document.querySelector('#projectPath').value='/'+name;
        document.querySelector('#projectMenu .primary').click();
        await new Promise(resolve=>setTimeout(resolve,0));
      }
      document.querySelector('[data-action=dir][data-value="src"]').focus();
    },action==='return');
    await p.mouse.up({button});
    assert.equal(await reads(),0,action);
    if(action==='removed'){
      await p.evaluate(()=>mock.missing=false);await click('refresh');await dir.waitFor();
    }
  }
  await dir.dblclick();
  assert.equal(await reads(),1);
  assert.equal(await dir.getAttribute('aria-expanded'),'false');
  await click('dir','src');
  assert.equal(await dir.getAttribute('aria-expanded'),'true');
  assert.equal(await reads(),1);
});
test('directory retry does not take focus back from editor',async t=>{
  const {p,click,get,hold,waiting,release}=await remoteFileTree(t);
  await p.evaluate(()=>{mock.failPath='/boardA';mock.failChild='src';});
  await click('dir','src');await hold('retry',{op:'ls',path:'src'});
  await click('retryDirectory','src');await waiting('retry');
  await click('file','a.c');await release('retry');
  await p.keyboard.type('typed');
  assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),/^typed/);
  await p.evaluate(()=>{mock.failPath='/boardA';mock.failChild=null;});await click('refresh');
  await get('retryDirectory','').press('Enter');
  assert.ok(await get('refresh').evaluate(b=>b===document.activeElement));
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
  await chooseSshProject(p, "lab-a", "/home");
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

test("material file icons distinguish BSP files, expanded folders, themes and tabs", async t => {
  const {p, open, get, click} = await app(t);
  const entries = [['kernel-5.10',true],['drivers',true],['64-userdebug',true],['a.c',false],
    ['build.sh',false],['board.dtsi',false],['Android.bp',false],['COMPLETE',false],['archive.zip',false],
    ['constructor',false],['notes.md',false],['app.py',false],['boot.img',false]];
  await p.evaluate(items => {mock.branchSwitches=1; mock.checkoutTree={'':items};}, entries);
  await open();
  const icons = p.locator('#list .fileIcon');
  const classes = await icons.evaluateAll(els => els.map(el=>el.classList[1]));
  assert.deepEqual(classes.slice(0,8), ['mi-folder-linux','mi-folder-connection','mi-folder-debug','mi-c','mi-console','mi-tree','mi-android','mi-verified']);
  for(let i=0;i<2;i++){
    assert.ok(await icons.evaluateAll(els => els.every(el=>getComputedStyle(el).backgroundImage.includes('data:image/svg+xml'))));
    await click('theme');
  }
  await click('dir','drivers');
  await get('dir','drivers').locator('.mi-folder-connection-open').waitFor();
  await click('file','build.sh');
  await get('tab').locator('.mi-console').waitFor();
});

test("large file notice stays in the editor and its bounded preview cannot be saved", async t => {
  const {p, click, current} = await remoteFileTree(t);
  await p.evaluate(()=>mock.fileIssue={'b.c':'large','c.c':'binary'});
  await click('file','a.c');
  await p.keyboard.type('draft');
  await click('file','b.c');
  assert.equal(await current(),'b.c');
  assert.match(await p.innerText('#fileProblem'), /50.00 MiB/);
  assert.equal(await p.innerText('#toast'),'');
  assert.equal(await p.isVisible('#editor'),false);
  await click('previewHead');
  assert.match(await p.innerText('#crumb'),/256 KiB.*只读/);
  await p.keyboard.type('change');
  await p.keyboard.press('Control+s');
  assert.equal(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),'first lines');
  assert.equal(await p.evaluate(()=>mock.calls.some(q=>q.op==='save')),false);
  await click('file','c.c');
  assert.match(await p.innerText('#fileProblem'), /二进制/);
  assert.equal(await p.isVisible('[data-action=previewHead]'), false);
  await click('untab','1');
  await click('closeProblem');
  assert.equal(await current(),'a.c');
  assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),/^draft/);
});

test("unreadable file tab retries in place and keeps earlier tabs available", async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await p.evaluate(()=>mock.fileIssue={'b.c':'encoding'});
  await click('file','a.c');
  await click('file','b.c');
  assert.match(await p.innerText('#fileProblem'), /UTF-8/);
  await click('tab','0');
  await click('tab','1');
  await p.evaluate(()=>mock.fileIssue=null);
  await click('reload');
  assert.equal(await current(),'b.c');
  assert.equal(await p.isVisible('#fileProblem'), false);
  assert.equal(await p.locator('#tabs .tab').count(),2);
  assert.ok(await p.isVisible('#editor'));
});

test("explicit tree click opens an external file link read-only and shows its target", async t => {
  const {p, click} = await remoteFileTree(t);
  const target = '/shared/"board"/build.sh';
  await p.evaluate(path => mock.externalLink = path, target);
  await click("file","a.c");
  await p.locator("#crumb [title]").last().waitFor();
  assert.match(await p.innerText("#crumb"), /工程外链接.*只读/);
  assert.equal(await p.locator("#crumb [title]").last().getAttribute("title"), target);
  await p.keyboard.type("edit");
  await p.keyboard.press("Control+s");
  assert.equal(await p.evaluate(() => monaco.editor.getModels()[0].getValue()), "echo linked");
  assert.equal(await p.evaluate(() => mock.calls.some(q=>q.op==="save")), false);
});

test("terminal tab hover closes only that background session without a dialog", async t => {
  const {p, open, click, get, release} = await app(t);
  await open();
  for (const a of ["shell","newShell"]) { await click(a); await release("connect"); }
  const [first, second] = await p.evaluate(() => mock.connections.map(q=>q.id));
  const buttons = p.locator("#bar [data-action=endShell]");
  assert.equal(await buttons.count(), 2);
  const opacity = () => buttons.evaluateAll(items=>items.map(b=>getComputedStyle(b).opacity));
  await p.mouse.move(1,1);
  assert.deepEqual(await opacity(), ["0","0"]);
  const before = await get("session","1").boundingBox();
  await get("session","0").hover();
  assert.deepEqual(await opacity(), ["1","0"]);
  assert.deepEqual(await get("session","1").boundingBox(), before);
  await buttons.first().click();
  assert.equal(await p.isVisible("dialog"), false);
  assert.deepEqual(await p.evaluate(()=>mock.operations.filter(q=>q.op==="close").map(q=>q.id)), [first]);
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(()=>mock.keys), [[second,"x"]]);
  await get("session","0").focus();
  await p.keyboard.press("Delete");
  assert.deepEqual(await p.evaluate(()=>mock.operations.filter(q=>q.op==="close").map(q=>q.id)), [first, second]);
  assert.equal(await p.isVisible("dialog"), false);
});

test("closing during terminal startup releases a late session", async (t) => {
  const { p, click, open, waiting, release } = await app(t);
  await open();
  await click("shell");
  await waiting("connect");
  await click("endShell");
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
  await get("branchPicker").waitFor();
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 1);
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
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
test("busy panel reopening Git shares in-flight discovery", async t => {
  const { p, click, hold, waiting, release, get } = await largeTree(t);
  await hold("firstScan", { op: "repos" });
  await click("git");
  await waiting("firstScan");
  await click("tree");
  await click("git");
  await release("firstScan");
  await get("branchPicker").waitFor();
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 1);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "status").length), 2);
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
  await get("branchPicker").waitFor();
  await p.evaluate(() => (mock.rejectSave = true));
  await release("first");
  assert.equal(await dirty(), true);
  assert.equal((await writes()).length, 1);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos").length), 1);
  assert.ok(await get("branchPicker").isVisible());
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
      await startSplitTerminal(p);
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
  await startSplitTerminal(p);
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
  await startSplitTerminal(p);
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
  await click("zoom", "shell");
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
  await click('serialBar');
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
  assert.match(await p.innerText('#serialPane .logBar'),/57600/);
});

test('serial send cannot be re-confirmed after a pending write clears the draft', async t => {
  const ui = await app(t), {p, click, release, open, waiting} = ui;
  await startSerial(ui); await release('connect');
  await open('/boardB'); await click('serial'); await click('serialBar'); await p.fill('#line','once');
  await p.evaluate(() => mock.holdWrite = true);
  await click('send'); await p.locator('dialog [type=submit]').click(); await waiting('write');
  await p.keyboard.press('Escape'); await click('send'); await release('write');
  if (await p.isVisible('dialog')) await p.locator('dialog [type=submit]').click();
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['once\r\n']);
  assert.equal(await p.inputValue('#line'),'');
});

test('serial send ignores held Enter and IME processing while accepting deliberate blank lines', async t => {
  const ui = await app(t), {p, click, release} = ui;
  await startSerial(ui); await release('connect'); await click('serialBar'); await p.fill('#line','first');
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
  await click('endShell'); await waiting('close');
  await release('connect');
  assert.equal(await p.evaluate(() => mock.operations.filter(q => q.op === 'close').length),1);
  await release('close'); assert.match(await p.innerText('#toast'),/模拟断开失败/);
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
  await click('endShell');
  assert.match(await p.innerText('#toast'),/模拟断开失败/);
  await p.keyboard.press('Escape'); await click('shell'); await p.keyboard.type('y');
  await p.evaluate(() => mock.failWriteOnce = true);
  const closeFailure = await p.textContent('#toast');
  await release('write');
  assert.equal(await p.textContent('#toast'),closeFailure);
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
  const ui = await app(t), {p, click, waiting, release} = ui;
  await startSerial(ui); await release('connect'); await click('serialBar');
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
  await click('endShell');
  assert.match(await p.innerText('#toast'),/模拟断开失败/);
  await p.keyboard.press('Escape'); await click('shell'); await p.keyboard.type('y'); await release('connect');
  const id = await p.evaluate(() => mock.connections[0].id);
  assert.deepEqual(await p.evaluate(() => mock.keys),[[id,'y']]);
});

test('serial send button ignores auto-repeat while preserving keyboard activation', async t => {
  const ui = await app(t), {p, click, release, get} = ui;
  await startSerial(ui); await release('connect'); await click('serialBar'); await p.fill('#line','test');
  await get('send').focus(); await p.keyboard.down('Enter'); await p.keyboard.down('Enter'); await p.keyboard.up('Enter');
  assert.deepEqual(await p.evaluate(() => mock.keys.map(([,text]) => text)),['test\r\n']);
});

test('serial retry allows an independent port to connect while the old request drains', async t => {
  const ui = await app(t), {p, click, release} = ui;
  await startSerial(ui); await p.keyboard.press('Escape');
  await p.evaluate(() => { mock.extraPort = true; });
  await click('serial'); await p.selectOption('dialog [name=port]','TEST-2');
  await p.locator('dialog [type=submit]').click(); await release('connect2'); await release('connect');
  assert.match(await p.innerText('#serialPane .logBar'),/TEST-2/);
  await click('serialBar');
  await p.fill('#line','test'); await p.keyboard.press('Enter');
  const [old, next] = await p.evaluate(() => mock.connections);
  assert.deepEqual(await p.evaluate(() => mock.operations.filter(q => q.op === 'close').map(q => q.id)),[old.id]);
  assert.deepEqual(await p.evaluate(() => mock.keys),[[next.id,'test\r\n']]);
});

test('terminal second close while the first is pending leaves no stale confirmation', async t => {
  const {p, click, open, waiting, release} = await app(t);
  await open(); await click('shell'); await release('connect'); await p.evaluate(() => mock.holdClose = true);
  await click('endShell'); await waiting('close'); await click('endShell'); await release('close');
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
  assert.match(await p.innerText('#serialPane .logBar'), /已断开/);
});

test('serial disconnect leaves an unrelated exit dialog intact', async t => {
  const ui = await app(t), {p, release} = ui;
  await startSerial(ui); await release('connect');
  await p.evaluate(() => window.requestExit());
  await p.evaluate(() => mock.channels[0].onmessage(''));
  assert.equal(await p.innerText('dialog #message'), '');
  await p.keyboard.press('Escape');
  assert.match(await p.innerText('#serialPane .logBar'), /已断开/);
  assert.equal(await p.evaluate(() => !!mock.quit), false);
});

test("transfer queue follows the originating SSH host and supports multi-select, pause and retry", async t => {
  const {p, click} = await remoteFileTree(t);
  await p.evaluate(()=>mock.holdTransfer=true);
  await scene(p,"transfer").click();
  const left = p.locator('[data-side="0"]'), right = p.locator('[data-side="1"]');
  await right.getByText("out",{exact:true}).click();
  assert.equal(await right.locator(".txPath input").inputValue(), "/boardA/out");
  await left.getByLabel("选择 firmware").check();
  await left.getByText("配置.ini").click();
  assert.equal(await left.locator(".txEntry small").innerText(), "200 B");
  assert.match(await left.locator(".txFoot").innerText(), /已选 2/);
  await click("transferSelected",0);
  assert.match(await p.innerText("dialog"),/\/boardA\/out/);
  assert.equal(await p.inputValue("dialog select"),"skip");
  await p.selectOption("dialog select","rename");
  await p.click("dialog [type=submit]");
  await click("transferPause");
  assert.match(await p.innerText(".txJobs"),/已暂停/);
  await click("transferResume");
  assert.equal(await p.evaluate(()=>mock.transfers.length),1);
  await scene(p,"source").click();
  assert.equal(await scene(p,"transfer").locator(".sceneCount").innerText(),"2");
  await chooseSshProject(p,"lab-b","/boardB");
  assert.match(await p.innerText("#top"), /lab-b/);
  await p.evaluate(()=>window.requestExit());
  assert.match(await p.innerText("dialog"),/中断文件传输/);
  await p.keyboard.press("Escape");
  await p.evaluate(()=>{mock.holdTransfer=false;mock.failTransfer=true;mock.waiting.transfer()});
  await scene(p,"transfer").click();
  await p.locator("[data-action=transferRetry]").nth(1).waitFor();
  await p.evaluate(()=>mock.failTransfer=false);
  await click("transferRetry");
  await p.locator(".txJobs").getByText(/已完成/).waitFor();
  const items=await p.evaluate(()=>mock.transfers);
  assert.equal(items.length,3);
  assert.ok(items.every(q=>q.host==="lab-a" && q.upload && q.policy==="rename" && q.dest==="/boardA/out"));
  assert.ok(items[0].resumeKey && items.every(q=>q.resumeKey === items[0].resumeKey));
  assert.deepEqual(items.slice(0,2).map(q=>q.source),["D:\\local\\firmware","D:\\local\\配置.ini"]);
  await click("transferClear");
  assert.equal(await p.locator(".txJob").count(),0);
});
test("transfer via file menu, Windows drop and remote list requires explicit confirmation", async t => {
  const {p,click,get}=await remoteFileTree(t);
  await get("file","a.c").click({button:"right"});
  await click("transferSave");
  assert.match(await p.innerText("dialog"),/\/boardA\/a.c/);
  await p.click("dialog [type=submit]");
  const dir=get("dir","src");
  await dir.evaluate(el=>{
    const r=el.getBoundingClientRect();
    const x=(r.x+20)*devicePixelRatio, y=(r.y+10)*devicePixelRatio;
    window.workbenchDrop(x,y);
    if(!el.classList.contains("txTarget")) throw Error("missing drop highlight");
    window.workbenchDrop(x,y,["D:\\源文件.c"]);
  });
  assert.match(await p.innerText("dialog"),/\/boardA\/src/);
  assert.equal(await p.evaluate(()=>mock.transfers.length),1);
  await p.click("dialog [type=submit]");
  await scene(p,"transfer").click();
  await p.getByLabel("选择 boot.img").check();
  await click("transferSelected",1);
  await p.click("dialog [type=submit]");
  const jobs=await p.evaluate(()=>mock.transfers);
  assert.deepEqual(jobs.map(j=>[j.upload,j.source,j.dest]),[
    [false,"/boardA/a.c","D:\\local"], [true,"D:\\源文件.c","/boardA/src"], [false,"/boardA/boot.img","D:\\local"]
  ]);
});
test("transfer drag between panes supports folder targets and multi-selection, and drag out requires confirmation",async t=>{
  const {p,click,get}=await remoteFileTree(t);
  await scene(p,"transfer").click();
  const left=p.locator('[data-side="0"]'),right=p.locator('[data-side="1"]');
  async function drag(source, dest) {
    const from=await source.boundingBox(), to=dest && await dest.boundingBox();
    await p.mouse.move(from.x+10,from.y+12);
    await p.mouse.down();
    await p.mouse.move(to?to.x+20:1320,to?to.y+12:300,{steps:12});
    if (to) await p.locator(".txTarget").waitFor();
    await p.mouse.up();
    await p.locator("dialog[open]").waitFor();
  }
  await left.getByLabel("选择 firmware").check();
  await left.getByLabel("选择 配置.ini").check();
  await drag(left.locator(".txEntry button").last(),right.locator(".txEntry button").first());
  assert.match(await p.innerText("dialog"),/上传 2 项/);
  assert.match(await p.innerText("dialog"),/\/boardA\/out/);
  await p.keyboard.press("Escape");
  await drag(right.locator(".txEntry button").last(),left.locator(".txEntry button").first());
  assert.match(await p.innerText("dialog"),/D:\\local\\firmware/);
  await p.keyboard.press("Escape");
  await drag(right.locator(".txEntry button").last());
  assert.match(await p.innerText("dialog"),/D:\\desktop/);
  await p.keyboard.press("Escape");
  await scene(p,"source").click();
  await drag(get("dir","src"));
  assert.match(await p.innerText("dialog"),/\/boardA\/src/);
  assert.equal(await p.evaluate(()=>mock.transfers?.length||0),0);
  await p.click("dialog [type=submit]");
  await p.waitForFunction(()=>mock.transfers?.length);
  assert.equal(await p.evaluate(()=>mock.transfers[0].dest),"D:\\desktop");
});
test("transfer from build validates the configured source and queues a verified download", async t=>{
  const {p,click}=await buildWorkspace(t);
  await p.evaluate(()=>mock.outputs=[["firmware.zip",false,8388608]]);
  await click("bspFiles","artifacts");
  await click("bspEntry");
  await p.click("dialog [type=submit]");
  await p.waitForFunction(()=>mock.transfers?.length);
  assert.equal(await p.evaluate(()=>mock.transfers[0].buildSize),8388608);
  assert.ok(await p.evaluate(()=>mock.calls.some(q=>q.op==="buildTransferSource")));
});
async function buildWorkspace(t) {
  const ui = await remoteFileTree(t, ["/home/lab/work/SC200U"]);
  await ui.p.evaluate(() => {
    mock.configs = ["32go-userdebug","64-userdebug"].map(variant => ({
      platform:"SC200U", branch:"SC200U_WE200X", variant, jobs:12, sdk:"sdk",
      folder:"/home/lab/work/SC200U/SC200U_WE200X/" + variant,
      actions:["settings","launcher","framework","kernel","module","target","incremental","package","full","update","unpack"]
    }));
  });
  await scene(ui.p, "build").click();
  await ui.p.locator('#buildVariant').waitFor();
  return ui;
}
test("BSP build opens without starting, previews a module, remembers settings and repeats the exact action",async t=>{
  const {p, click, get, hold, waiting, release} = await buildWorkspace(t);
  const starts = () => p.evaluate(()=>mock.calls.filter(q=>q.op==="start"));
  assert.deepEqual(await starts(),[]);
  assert.equal(await get("bspChoose","rootfs").count(),0);
  await p.selectOption("#buildVariant","64-userdebug");
  await p.fill("#buildJobs","7");
  await p.fill("#buildModule","SystemUI");
  await click("bspChoose","target");
  assert.equal(await p.innerText(".buildCommand"),"./build.sh target SystemUI -j 7");
  await hold("check",{op:"poll"});
  await click("bspRun","dry");
  await waiting("check");
  assert.ok(await get("bspRun","start").isDisabled());
  await release("check");
  const [first] = await starts();
  assert.equal(first.host,"lab-a");
  assert.equal(first.command,undefined);
  assert.deepEqual(first.spec, {folder:first.root+"/SC200U_WE200X/64-userdebug", sdk:"sdk",branch:"SC200U_WE200X",
    variant:"64-userdebug",action:"target",module:"SystemUI",jobs:7,dry:true});
  await click("bspRepeat");
  assert.deepEqual((await starts())[1],first);
  await click("bspChoose","full");
  await click("bspRun","start");
  assert.match(await p.innerText("dialog"),/确认全量编译/);
  await p.keyboard.press("Escape");
  assert.equal((await starts()).length,2);
  await p.evaluate(()=>sessionStorage.buildConfig=JSON.stringify(mock.configs));
  await p.reload();
  await p.locator('[data-action=file]').first().waitFor();
  await p.evaluate(()=>mock.configs=JSON.parse(sessionStorage.buildConfig));
  await scene(p,"build").click();
  assert.equal(await p.inputValue("#buildVariant"),"64-userdebug");
  assert.equal(await p.inputValue("#buildJobs"),"7");
  assert.equal(await p.locator(".taskRow").count(),2);
  assert.deepEqual(await starts(),[]);
});
test("BSP build opens output folders, follows first error in the owning SDK and blocks a dirty start",async t=>{
  const {p,click,current}=await buildWorkspace(t);
  await p.evaluate(()=>{
    mock.outputs=[["firmware.zip",false,8388608]];
    mock.buildSource="SC200U_WE200X/32go-userdebug/sdk/qssi/src/driver.c";
    mock.buildResult={offset:100,chunk:btoa("src/driver.c:2:1: error: example\n"),code:1};
  });
  await click("bspFiles","artifacts");
  assert.match(await p.innerText(".buildFiles"),/firmware.zip/);
  await p.keyboard.press("Escape");
  await click("bspChoose","settings");
  await click("bspRun","start");
  await click("first");
  assert.equal(await current(),await p.evaluate(()=>mock.buildSource));
  await p.keyboard.type("edited");
  await scene(p,"build").click();
  await click("bspRun","start");
  assert.match(await p.innerText("#toast"),/保存/);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==="start").length),1);
});
test("BSP build RK targets, input validation and small viewport",async t=>{
  const {p,get,click}=await buildWorkspace(t);
  await p.fill("#buildModule","bad;echo");
  assert.ok(await get("bspRun","start").isDisabled());
  await p.evaluate(()=>mock.configs=[{platform:"RK3576",branch:"WE3576",variant:"Linux",sdk:"sdk",folder:"/work/RK3576/WE3576/Linux",
    jobs:8,actions:["rootfs","uboot","recovery","kernel","full","incremental","package","update"]}]);
  await click("bspRefresh");
  await p.setViewportSize({width:680,height:580});
  assert.equal(await get("bspChoose","settings").count(),0);
  assert.equal(await p.inputValue("#buildJobs"),"8");
  await click("bspChoose","rootfs");
  assert.equal(await p.innerText(".buildCommand"),"./build.sh rootfs -j 8");
  await click("bspRun","start");
  assert.equal(await p.evaluate(()=>mock.calls.find(q=>q.op==="start").spec.action),"rootfs");
});
async function pendingTask(ui, delay = 'poll') {
  const {p, click, hold, waiting} = ui;
  await hold(delay,{op:delay});
  await p.locator('#buildPane .logBar [data-action=build]').evaluate(button => button.click());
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
    await p.fill('#'+source+'Filter','abcdef');
    await p.evaluate(() => {
      mock.field = document.activeElement;
      mock.field.setSelectionRange(1,5,'backward');
    });
    if (source === 'serial') await p.evaluate(() => mock.channels[0].onmessage(''));
    else await release('poll');
    await p.keyboard.type('x');
    assert.equal(await p.inputValue('#'+source+'Filter'),'axf');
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
    const target = moved ? get('pause') : p.locator('#buildFilter');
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
  assert.equal(await p.locator('#tools [data-action=task]').count(),0);
  assert.deepEqual(await p.evaluate(()=>JSON.parse(localStorage.tasks).map(t=>[t.root,t.state])),[['/boardA','成功']]);
});

test('custom build can be stopped with confirmation and transitions to stopped state', async t => {
  const ui = await app(t), {p, open, get, hold, waiting, release} = ui;
  await open();
  await p.evaluate(() => { mock.buildResult = { offset: 8, chunk: btoa("running\n"), code: null, active: true }; });
  await pendingTask(ui, 'poll');
  await release('poll');
  await p.locator('#buildPane .logBar [data-action=stopBuild]').waitFor({ state: 'visible' });
  await p.locator('#buildPane .logBar [data-action=stopBuild]').click();
  assert.match(await p.innerText('dialog'), /停止编译任务/);
  await p.keyboard.press('Escape');
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'stop').length), 0);
  await hold('stopReq', { op: 'stop' });
  await p.locator('#buildPane .logBar [data-action=stopBuild]').click();
  await p.locator('dialog [type=submit]').click();
  await waiting('stopReq');
  assert.ok(await p.locator('#buildPane .logBar [data-action=stopBuild]').isDisabled());
  assert.match(await p.innerText('#buildPane .logState'), /正在停止/);
  await release('stopReq');
  await p.waitForFunction(() => document.querySelector('#buildPane .logState')?.textContent?.includes('已停止'));
  assert.equal(await p.locator('#buildPane .logBar [data-action=stopBuild]').isVisible(), false);
  assert.equal(await p.locator('.taskRow.failed').count(), 0);
  assert.deepEqual(await p.evaluate(() => JSON.parse(localStorage.tasks).map(x => [x.state, !!x.stopped])), [['已停止', true]]);
});

test('BSP build exposes stop control in config panel and re-enables start after stop', async t => {
  const {p, click, get, hold, waiting, release} = await buildWorkspace(t);
  await p.evaluate(() => { mock.buildResult = { offset: 4, chunk: btoa("run\n"), code: null, active: true }; });
  await hold('poll1', { op: 'poll' });
  await click('bspRun', 'start');
  await waiting('poll1');
  await release('poll1');
  await p.locator('[data-action=bspStop]').waitFor({ state: 'visible' });
  assert.ok(await get('bspRun', 'start').isDisabled());
  await p.locator('[data-action=bspStop]').click();
  await p.locator('dialog [type=submit]').click();
  await p.waitForFunction(() => !document.querySelector('[data-action=bspRun][data-value=start]')?.disabled);
  assert.equal(await p.locator('[data-action=bspStop]').isVisible(), false);
  assert.equal(await p.locator('[data-action=bspRepeat]').isVisible(), true);
  assert.match(await p.innerText('#buildPane .logState'), /已停止/);
});

test("serial draft keeps Chinese text and line ending across zoom, hide and terminal selection", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await startSerial(ui);
  await release("connect");
  await click("serialBar");
  await p.fill("#line", "查询温度 <主板> & '测试'");
  await p.selectOption("#eol", "LF");
  await click("zoom", "serial");
  await click("hide", "serial");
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
  await click("serialBar");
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
  await click("serialBar");
  await p.evaluate(() => mock.holdWrite = true);
  await p.fill("#line", "发送");
  await p.selectOption("#eol", "CR");
  await click("send");
  await waiting("write");
  await p.fill("#line", "下一条");
  await click("hide", "serial");
  await release("write");
  await click("serial");
  assert.equal(await p.inputValue("#line"), "下一条");
  assert.equal(await p.inputValue("#eol"), "CR");
  assert.deepEqual(await p.evaluate(() => mock.keys), [[await p.evaluate(() => mock.live), "发送\r"]]);
});

test("serial close failure blocks sending until release is confirmed and keeps the draft", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await startSerial(ui); await release('connect'); await click('serialBar'); await p.fill('#line','旧连接');
  await p.evaluate(() => mock.failClose = true);
  await click('unplug'); await p.locator('dialog button[type=submit]').click();
  assert.match(await p.innerText('dialog #message'), /模拟断开失败/);
  await p.keyboard.press('Escape');
  assert.match(await p.innerText('#serialPane .logState'), /请重试断开/);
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
  await click("serialBar");
  await p.fill("#line", "旧连接");
  await p.selectOption("#eol", "无");
  await click("unplug");
  await p.locator("dialog button[type=submit]").click();
  assert.equal(await p.locator("#line").count(), 0);
  await click("serial");
  await p.locator("dialog button[type=submit]").click();
  await release("connect");
  assert.equal(await p.isVisible("#send"), false);
  await click("serialBar");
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
  await click("serialBar");
  await p.evaluate(() => mock.holdWrite = true);
  await p.fill("#line", "first");
  await p.keyboard.press("Enter");
  await waiting("write");
  await p.fill("#line", "second");
  await release("write");
  assert.equal(await p.inputValue("#line"), "second");
});

test("serial input blocks duplicate sends while the first write is pending", async t => {
  const ui = await app(t), { p, click, waiting, release } = ui;
  await startSerial(ui);
  await release("connect");
  await click("serialBar");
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
  await click("serialBar");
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
    const tab = el.getBoundingClientRect(), bar = el.closest("#bar").getBoundingClientRect();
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
  await click('hide','shell');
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
  await startSplitTerminal(p);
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
    const tab = el.getBoundingClientRect(), bar = el.closest("#bar").getBoundingClientRect();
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
    const tab = el.getBoundingClientRect(), bar = el.closest("#bar").getBoundingClientRect();
    return tab.left >= bar.left - 1 && tab.right <= bar.right + 1;
  });
  assert.ok(await shown());
  await click("hide", "shell");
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
  await waiting('close');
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
  await startSplitTerminal(p);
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
  await startSplitTerminal(p); await release('connect');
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
    await startSplitTerminal(p); await release('connect');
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
  const end = () => click('endShell');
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
  await click("hide", "shell");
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
  await waiting("close");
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
  await waiting("close");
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
  return enterRemote(await app(t), roots);
}
async function enterRemote(ui, roots = ['/boardA']) {
  const {p, click} = ui;
  for (const [index, root] of roots.entries()) {
    if (index) {
      await click('projects');
      await chooseProjectPath(p, root);
      continue;
    }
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
  await p.locator('#readStatus').filter({hasText:'正在读取'}).waitFor({timeout:2500});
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
  await click('projects'); await chooseProjectPath(p, '/boardB');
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
    await chooseSshProject(p, 'lab-a', '/boardA');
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
  await p.keyboard.press('F4');await chooseSshProject(p, host, '/boardB');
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
test('editor find and replace buttons render with the bundled Codicon font', async t => {
  const {p, open, click} = await app(t);
  await open();
  await click('file', 'a.c');
  await p.keyboard.press('Control+f');
  const widget = p.locator('.find-widget');
  await widget.locator(':focus').fill('int');
  await widget.locator('.codicon-find-collapsed').click();
  await widget.locator('.codicon-find-replace-all').waitFor();
  const icons = await widget.locator('.codicon:visible').evaluateAll(async nodes => {
    const styles = nodes.map(node => getComputedStyle(node, '::before'));
    await document.fonts.ready;
    return {
      loaded: [...document.fonts].some(face => face.family === 'codicon' && face.status === 'loaded'),
      missing: nodes.filter((node, i) => styles[i].fontFamily !== 'codicon' ||
        !/^".+"$/.test(styles[i].content)).map(node => node.className),
    };
  });
  assert.deepEqual(icons, {loaded:true, missing:[]});
});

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
  assert.equal(await get("reveal").count(), 0);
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

test('theme switch uses high contrast black and fog, syncs the titlebar and persists', async t => {
  const { open, click, p } = await app(t);
  await open();
  const palette = () => p.evaluate(() => {
    const css = getComputedStyle(document.body);
    return {
      frame: css.getPropertyValue('--frame').trim(),
      canvas: css.getPropertyValue('--bg').trim(),
      accent: css.getPropertyValue('--accent').trim(),
      dark: document.body.classList.contains('dark'),
    };
  });
  const darkTheme = await palette();
  assert.equal(darkTheme.frame, '#000000');
  assert.equal(darkTheme.canvas, '#000000');
  assert.equal(darkTheme.accent, '#55d6f5');
  assert.equal(darkTheme.dark, true);
  await click('theme');
  const fog = await palette();
  assert.equal(fog.frame, '#e8edf3');
  assert.equal(fog.canvas, '#f9fbfd');
  assert.equal(fog.dark, false);
  await click('theme');
  assert.deepEqual(await palette(), darkTheme);
  await p.waitForFunction(() => mock.windowThemes?.at(-1) === true);
  await p.reload();
  assert.deepEqual(await palette(), darkTheme);
});

test('existing graphite users get a black editor and a loaded code font on restart', async t => {
  const { p, open, click } = await app(t);
  await p.evaluate(() => localStorage.setItem('theme', JSON.stringify('graphite')));
  await p.reload();
  await open();
  await click('file', 'a.c');
  const styles = await p.evaluate(async () => {
    await document.fonts.ready;
    const code = getComputedStyle(document.querySelector('.view-lines'));
    return {
      bg: getComputedStyle(document.querySelector('.monaco-editor-background')).backgroundColor,
      edge: getComputedStyle(document.querySelector('aside')).borderRightColor,
      ui: getComputedStyle(document.querySelector('#panel .fileHeading')).fontFamily,
      font: code.fontFamily, size: code.fontSize,
      loaded: [...document.fonts].filter(face=>face.status === 'loaded').map(face=>[
        face.family.replaceAll('"',''), face.weight === 'normal' ? '400' : face.weight
      ]),
      labels: ['#tabs [data-action=tab]', '#list [data-action=file]'].map(selector=>{
        const css = getComputedStyle(document.querySelector(selector));
        return [css.fontSize,css.fontWeight];
      }),
    };
  });
  assert.equal(styles.bg, 'rgb(0, 0, 0)');
  assert.equal(styles.edge, 'rgb(85, 214, 245)');
  assert.match(styles.ui, /^MiSans/);
  assert.match(styles.font, /Maple Mono CN/);
  assert.equal(styles.size, '16px');
  assert.deepEqual(styles.labels, [['14px','500'],['14px','500']]);
  for (const [name, weight] of [['MiSans','400'],['MiSans','500'],['Maple Mono CN','400']])
    assert.ok(styles.loaded.some(([family,w])=>family===name && w===weight), JSON.stringify(styles.loaded));
});

test('terminal and logs load their own fonts with two-column Chinese glyphs', async t => {
  const {p,open,click,release} = await app(t);
  await open();
  await click('shell');
  await release('connect');
  await p.waitForFunction(()=>getComputedStyle(document.querySelector('.xterm-rows')).fontFamily.includes('Maple Mono NF CN'));
  const faces = await p.evaluate(async () => {
    const ctx = document.createElement('canvas').getContext('2d');
    return Promise.all(['.xterm-rows','#serialPane .logOutput','#buildPane .logOutput'].map(async selector=>{
      const css = getComputedStyle(document.querySelector(selector));
      const font = css.fontSize+' '+css.fontFamily;
      const loaded = await document.fonts.load(font,'中文AB');
      ctx.font = font;
      return [css.fontFamily.split(',')[0].replaceAll('"',''),css.fontSize,loaded[0].status,
        Math.abs(ctx.measureText('中文').width-ctx.measureText('A0iW').width)<0.1];
    }));
  });
  const log = ['Sarasa Mono SC','15px','loaded',true];
  assert.deepEqual(faces,[['Maple Mono NF CN','15px','loaded',true],log,log]);
});

test('restart keeps source tab order and cursors and reads inactive files on demand', async t => {
  const {p, click, current, get} = await remoteFileTree(t);
  await click('file','a.c');
  await p.keyboard.press('Control+End');
  await p.keyboard.press('ArrowLeft');
  const caret = () => p.evaluate(() => monaco.editor.getEditors()[0].getPosition());
  const position = await caret();
  await click('file','b.c');
  await click('file','c.c');
  await click('tab','1');
  await p.evaluate(() => window.requestExit());
  await p.reload();
  await p.locator('.tab.on [title="b.c"]').waitFor();
  const titles = () => p.locator('#tabs [data-action=tab]').evaluateAll(els => els.map(el => el.title));
  assert.deepEqual(await titles(), ['a.c','b.c','c.c']);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q=>q.op==='read').map(q=>q.path)), ['b.c']);
  await click('untab','2');
  await click('tab','0');
  assert.equal(await current(), 'a.c');
  assert.deepEqual(await caret(),position);
  await p.reload();
  await p.locator('.tab.on [title="a.c"]').waitFor();
  assert.deepEqual(await titles(), ['a.c','b.c']);
  await click('untab','0');
  await p.locator('.tab.on [title="b.c"]').waitFor();
  await click('untab','0');
  await p.reload();
  await get('file','a.c').waitFor();
  assert.deepEqual(await titles(), []);
});

test('restart can retry a failed SSH project without reselecting the path', async t => {
  const {p, get, click, current} = await remoteFileTree(t);
  await click('file','a.c');
  await p.evaluate(() => window.requestExit());
  await p.evaluate(() => {
    const saved = JSON.parse(localStorage.lastProject);
    saved.root = "/slow-restore";
    localStorage.lastProject = JSON.stringify(saved);
    localStorage.holdRestore = "1";
  });
  await p.reload();
  await p.waitForFunction(() => mock.waiting.restore);
  assert.match(await p.innerText('#welcome'),/正在恢复.*工程/);
  await p.evaluate(() => { mock.failPath = '/slow-restore'; mock.waiting.restore(); });
  await get('retryWorkspace').waitFor();
  await click('retryWorkspace');
  assert.equal(await current(),'a.c');
  assert.equal(await p.evaluate(()=>mock.calls.find(q=>q.op==='read').host),'lab-a');
});

test('restart preserves the file list during an interrupted read and never stores a discarded draft', async t => {
  const {p, click, open, current} = await app(t);
  await open();
  await click('file','a.c');
  await click('file','b.c');
  await p.keyboard.type('private-draft');
  await p.evaluate(() => window.requestExit());
  await p.locator('dialog [type=submit]').click();
  assert.doesNotMatch(await p.evaluate(()=>JSON.stringify(localStorage)), /private-draft|int line2/);
  await p.evaluate(() => sessionStorage.deletedOnRestart = 'b.c');
  await p.reload();
  await p.waitForFunction(()=>document.querySelector('#fileProblem').innerText.includes('文件不存在'));
  assert.equal(await p.locator('#tabs .tab').count(),2);
  await p.reload();
  assert.equal(await current(),'b.c');
  assert.doesNotMatch(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()), /private-draft/);
});

test('restart behind a temporary preview keeps the pinned file without saving source text', async t => {
  const {p, open, click, get, current} = await app(t);
  await open();
  await click('file','a.c');
  await get('file','b.c').hover();
  await click('previewFile','b.c');
  await p.evaluate(() => window.requestExit());
  assert.doesNotMatch(await p.evaluate(()=>JSON.stringify(localStorage)), /int line2|b\.c/);
  await p.reload();
  await get('file','a.c').waitFor();
  assert.equal(await current(),'a.c');
});

test('normal exit reopens the source from disk with its cursor and Git sidebar', async t => {
  const { p, open, click, get, current } = await app(t);
  await open('/resume');
  await click('file', 'a.c');
  await p.keyboard.press('Control+End');
  await p.keyboard.press('ArrowLeft');
  await click('git');
  const position = await p.evaluate(() => monaco.editor.getEditors()[0].getPosition());
  await p.evaluate(() => window.requestExit());
  assert.equal(await p.evaluate(() => JSON.stringify(localStorage).includes('int line2')), false);
  await p.reload();
  await get('tab').waitFor();
  assert.equal(await current(), 'a.c');
  await get('branchPicker').waitFor();
  assert.deepEqual(await p.evaluate(() => monaco.editor.getEditors()[0].getPosition()), position);
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').map(q => q.path)), ['a.c']);
});

test('exit ignores temporary source previews and keeps their paths out of storage', async t => {
  const { p, open, click, get } = await app(t);
  await open('/resume');
  await get('file', 'a.c').hover();
  await click('previewFile', 'a.c');
  await get('pinTab').waitFor();
  await p.evaluate(() => window.requestExit());
  assert.equal(await p.evaluate(() => JSON.stringify(localStorage).includes('a.c')), false);
  await p.reload();
  await get('file', 'a.c').waitFor();
  assert.equal(await get('tab').count(), 0);
});

test('SSH restart reopens a nested source on the same host and expands the file tree', async t => {
  const { p, get, click, current } = await remoteFileTree(t, ['/android']);
  await click('dir', 'src');
  await click('file', 'src/driver.c');
  await p.evaluate(() => window.requestExit());
  await p.reload();
  await get('file', 'src/driver.c').waitFor();
  assert.equal(await current(), 'src/driver.c');
  assert.ok(await get('file', 'src/driver.c').evaluate(el => el.classList.contains('on')));
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'read')
    .map(q => [q.host, q.root, q.path])), [['lab-a', '/android', 'src/driver.c']]);
});

test('startup ignores invalid resume paths and leaves the project usable', async t => {
  const { p, get, open, click, current } = await app(t);
  await open('/android');
  await p.evaluate(() => {
    const last = JSON.parse(localStorage.lastProject);
    last.resume = { path: '../secret.c', line: 2, column: 4 };
    localStorage.lastProject = JSON.stringify(last);
  });
  await p.reload();
  await get('file', 'b.c').waitFor();
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'read').length), 0);
  await click('file', 'b.c');
  assert.equal(await current(), 'b.c');
});

test('SSH checkout closes the picker before a slow tree refresh and keeps the new files', async t => {
  const ui = await app(t), { p, get, click, hold, waiting, release } = ui;
  await p.evaluate(() => {
    mock.gitDirs = ['.'];
    mock.gitStatus = { '.': [] };
    mock.checkoutTree = { '': [['new.dts', false]] };
  });
  await enterRemote(ui);
  await click('git');
  await hold('checkoutTree', { op: 'ls', path: '' });
  await click('branchPicker');
  await p.locator('#gitPopup [data-branch]').filter({hasText:'feature/uart'}).click();
  await waiting('checkoutTree');
  await p.locator('#gitPopup').waitFor({ state: 'hidden' });
  await click('tree');
  assert.match(await p.innerText('#list'), /正在读取/);
  assert.equal(await get('file', 'a.c').count(), 0);
  await release('checkoutTree');
  await get('file', 'new.dts').waitFor();
});

test('startup restores the last project and Git panel', async t => {
  const { open, click, p, get } = await app(t);
  await open('/resume-board');
  await click('file', 'a.c');
  assert.equal(await p.evaluate(() => localStorage.getItem('workspaceFiles')), null);
  await click('git');
  await get('repoHistory', '0').waitFor();
  await open('/newer-project');
  await click('projects');
  await chooseProjectPath(p, '/resume-board');
  await get('repoHistory', '0').waitFor();
  await p.reload();
  await p.waitForFunction(() => document.querySelector('#repo-0'));
  assert.match(await get('projects').innerText(), /resume-board/);
  assert.equal(await scene(p, 'git').getAttribute('aria-pressed'), 'true');
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'ls').length), 1);
});

async function slowStartup(t) {
  const ui = await app(t);
  await ui.p.evaluate(() => {
    localStorage.holdRestore = "1";
    localStorage.lastProject = JSON.stringify({
      host:"lab-a", root:"/slow-restore", name:"slow-restore",
      resume:{path:"a.c",line:2,column:3},
    });
  });
  await ui.p.reload();
  await ui.waiting("restore");
  return ui;
}

test('startup restore survives clicking the current source scene and changing theme', async t => {
  const {p,click,get,release} = await slowStartup(t);
  await click("tree");
  await click("theme");
  assert.match(await p.innerText("#welcome"), /正在恢复上次工程/);
  await release("restore");
  await get("tab","0").waitFor();
  assert.match(await p.innerText("#status"), /行 2，列 3/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "ls").length), 1);
});

test('startup restore keeps Git selected without asking for another project', async t => {
  const {p,click,get,release} = await slowStartup(t);
  await click("git");
  assert.equal(await p.locator("dialog[open]").count(), 0);
  await release("restore");
  await get("recentCommit","0").waitFor();
  assert.match(await p.innerText("#top"), /slow-restore/);
  assert.match(await p.innerText("#status"), /行 2，列 3/);
});

test('startup restore finishes the pending source read after a scene change', async t => {
  const {p,click,hold,waiting,release,current} = await slowStartup(t);
  await hold("source", {op:"read",path:"a.c"});
  await release("restore");
  await waiting("source");
  await click("git");
  await release("source");
  assert.equal(await current(), "a.c");
  assert.equal(await scene(p,"git").getAttribute("aria-pressed"), "true");
  assert.match(await p.innerText("#status"), /行 2，列 3/);
});

test('startup restore never replaces a more recent file selection', async t => {
  const {click,hold,waiting,release,current,get} = await slowStartup(t);
  await hold("source", {op:"read",path:"a.c"});
  await release("restore");
  await waiting("source");
  await click("file","b.c");
  await release("source");
  await get("tab","1").waitFor();
  assert.equal(await current(), "b.c");
});

test('startup restore uses the last pending action and keeps the search field focused', async t => {
  const {p,click,release,get} = await slowStartup(t);
  await click("git");
  await click("search");
  assert.match(await p.innerText("#welcome"), /恢复后打开查找/);
  await release("restore");
  const input = p.locator("dialog [name=term]");
  await input.waitFor();
  assert.ok(await input.evaluate(el => el === document.activeElement));
  await p.keyboard.press("Escape");
  await get("tab","0").waitFor();
  assert.equal(await scene(p,"git").getAttribute("aria-pressed"), "false");
});

test('startup restore can finish before an explicit alternative opens', async t => {
  const {p,click,hold,waiting,release,get} = await slowStartup(t);
  await click("projects");
  await hold("other", {op:"ls",root:"/other"});
  await p.fill("dialog [name=root]", "/other");
  await p.locator("dialog [type=submit]").click();
  await waiting("other");
  await release("restore");
  assert.ok(await p.locator("dialog").isVisible());
  await release("other");
  await get("file","a.c").waitFor();
  assert.match(await get("projects").innerText(), /other/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "read").length), 0);
});

test('startup restore preserves an intentional choice of another project', async t => {
  const {p,open,release,get} = await slowStartup(t);
  await open("/new-project");
  await release("restore");
  assert.match(await get("projects").innerText(), /new-project/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "read").length), 0);
});

test('startup restore yields to an explicitly opened project picker and resumes after dismissal', async t => {
  const { p, get, waiting, release, click } = await app(t);
  await p.evaluate(async () => {
    localStorage.setItem('holdRestore', '1');
    localStorage.setItem('recent', JSON.stringify([{ host: '', root: '/slow-restore', name: 'slow-restore' }]));
  });
  await p.reload();
  await waiting('restore');
  await click('projects');
  assert.equal(await p.locator('dialog').isVisible(), true);
  await release('restore');
  assert.equal(await p.locator('dialog').isVisible(), true);
  assert.equal(await get('file', 'a.c').count(), 0);
  await p.keyboard.press('Escape');
  await get('file','a.c').waitFor();
  assert.match(await get('projects').innerText(), /slow-restore/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === 'ls').length), 1);
});

test('Git branch picker switches a clean repository and refreshes its branch state', async t => {
  const { open, click, p, get } = await app(t);
  await open();
  await p.evaluate(() => { mock.gitBranches = { kernel: 'main' }; mock.gitStatus = { kernel: [] }; });
  await click('git');
  await get('branchPicker', '0').waitFor();
  assert.match(await get('branchPicker', '0').innerText(), /main/);
  await click('branchPicker', '0');
  await p.locator('#gitPopup [data-branch]').filter({hasText:'feature/uart'}).click();
  await p.locator('#gitPopup').waitFor({ state: 'hidden' });
  await p.waitForFunction(() => document.querySelector('[data-action="branchPicker"][data-value="0"]')?.textContent.includes('feature/uart'));
  assert.deepEqual(await p.evaluate(() => mock.branchSwitches), [{ path: 'kernel', branch: 'feature/uart' }]);
});

test('Git branch switching protects an unsaved editor draft', async t => {
  const { open, click, p, get, current } = await app(t);
  await open();
  await p.evaluate(() => { mock.gitBranches = { kernel: 'main' }; });
  await click('git');
  await click("gitOverview");
  await click('changed', '0,0');
  await p.keyboard.type('unsaved');
  assert.equal(await current(), 'kernel/a.c');
  await click('branchPicker', '0');
  assert.match(await p.innerText('#gitPopup .gitHint'), /先保存或关闭/);
  assert.equal(await get('dialog').count(), 0);
  assert.equal(await p.evaluate(() => (mock.branchSwitches || []).length), 0);
});

test('Git checkout refreshes root and expanded folders before returning to files', async t => {
  const { p, open, click, get } = await app(t);
  await open();
  await click('dir', 'src');
  await get('file', 'src/driver.c').waitFor();
  await p.evaluate(() => {
    mock.gitDirs = ['.'];
    mock.gitStatus = { '.': [] };
    mock.gitBranches = { '.': 'main' };
    mock.checkoutTree = { '': [['src', true], ['board.dts', false]], src: [['uart.c', false]] };
  });
  await click('git');
  await click('branchPicker');
  await p.locator('#gitPopup [data-branch]').filter({hasText:'feature/uart'}).click();
  await p.locator('#gitPopup').waitFor({ state: 'hidden' });
  await click('tree');
  await get('file', 'board.dts').waitFor();
  await get('file', 'src/uart.c').waitFor();
  assert.equal(await get('file', 'src/driver.c').count(), 0);
  assert.equal(await get('file', 'a.c').count(), 0);
});

test('Git branch picker explains when there is only the current branch', async t => {
  const { p, open, click } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ['.'];
    mock.localBranches = { '.': [{ name: 'main', revision: 'abcdef0' }] };
  });
  await click('git');
  await click('branchPicker');
  await p.locator('#gitPopup').waitFor();
  assert.match(await p.innerText('#gitPopup'), /没有其他.*分支/);
  assert.equal(await p.locator('#gitPopup [data-branch]:not(.on)').count(), 0);
});

test('Git offers tracking a fetched remote branch only after explicit selection', async t => {
  const { p, open, click } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ['.'];
    mock.gitStatus = { '.': [] };
    mock.localBranches = { '.': [{ name: 'main', revision: 'abcdef0' }] };
    mock.tracking = [{ name: 'uart', ref: 'refs/remotes/origin/uart', revision: 'ad01337' }];
  });
  await click('git');
  await click('branchPicker');
  await p.locator('#gitPopup [data-branch]').filter({hasText:'origin/uart'}).click();
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.op === 'switch')), false);
  const submit = p.locator('#gitPopup .gitConfirm .primary');
  assert.match(await submit.innerText(), /创建.*切换/);
  await submit.click();
  await p.locator('#gitPopup').waitFor({ state: 'hidden' });
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === 'switch').map(q => [q.branch, q.remoteRef])),
    [['uart', 'refs/remotes/origin/uart']]);
});

test('Git keeps pinned diffs from another repository on checkout', async t => {
  const { p, open, click, get } = await app(t);
  await open();
  await p.evaluate(() => { mock.gitStatus = { kernel: [] }; });
  await click('git');
  await click("gitOverview");
  await click('work','1,0');
  await click('pinTab');
  const before = await get('tab').getAttribute('title');
  await click('branchPicker','0');
  await p.locator('#gitPopup [data-branch]').filter({hasText:'feature/uart'}).click();
  await p.locator('#gitPopup').waitFor({ state: 'hidden' });
  assert.equal(await get('tab').count(), 1);
  assert.equal(await get('tab').getAttribute('title'), before);
});

test('markdown highlights Chinese notes and embedded bash, wrapping only prose', async t => {
  const {open, click, p} = await app(t);
  await p.evaluate(() => {
    mock.branchSwitches = [];
    mock.checkoutTree = {'': [['a.c', false], ['说明.md', false]]};
    mock.longFile = '# 编译说明\n正文\n> **重要**\n运行 `build.sh`\n```bash\n./build.sh settings -j4\n```';
  });
  await open();
  await click('file','说明.md');
  await p.waitForFunction(() => monaco.editor.getEditors()[0].getModel()?.getLanguageId() === 'markdown');
  const wrap = () => p.evaluate(() => monaco.editor.getEditors()[0].getOption(monaco.editor.EditorOption.wordWrap));
  assert.equal(await wrap(), 'on');
  await p.evaluate(async () => {
    await document.fonts.ready;
    const editor = monaco.editor.getEditors()[0];
    const m = editor.getModel();
    m.applyEdits([{range:new monaco.Range(2,3,2,3),text:'检查编译参数和设备型号'.repeat(25)}]);
  });
  await p.waitForFunction(() => {
    const editor = monaco.editor.getEditors()[0];
    const widths = editor.getOption(monaco.editor.EditorOption.fontInfo);
    return Math.abs(widths.typicalFullwidthCharacterWidth - 2 * widths.typicalHalfwidthCharacterWidth) < 0.1 &&
      editor.getScrollWidth() <= editor.getLayoutInfo().contentWidth + 2;
  });
  const colors = () => p.evaluate(() => {
    const spans = [...document.querySelectorAll('#editor .view-line span span')];
    return ['编译说明','正文','重要','`build.sh`','./build.sh'].map(text => {
      const span = spans.find(s => s.textContent.includes(text));
      return span && getComputedStyle(span).color;
    });
  });
  await p.waitForFunction(() => {
    const tokens = monaco.editor.tokenize(monaco.editor.getEditors()[0].getValue(), 'markdown').flat();
    const lines = [...document.querySelectorAll('#editor .view-line')].map(l => l.textContent).join('\n');
    return tokens.some(t => t.type === 'function.shell') && lines.includes('./build.sh');
  });
  const dark = await colors();
  assert.ok(dark.every(Boolean));
  assert.equal(new Set(dark).size, 5);
  assert.notEqual(dark[1], 'rgb(255, 255, 255)');
  await click('theme');
  assert.notEqual((await colors())[1], dark[1]);
  await click('file','a.c');
  assert.equal(await wrap(), 'off');
});

test('file menu targets the clicked tab, breadcrumb or tree file without activating it', async t => {
  const {open, click, p, get} = await app(t);
  await open();
  await click('file','a.c');
  await click('file','b.c');
  assert.equal(await p.locator('#crumb :is([data-action=starFile],[data-action=copyPath],[data-action=reveal])').count(), 0);
  for (const [target, path] of [[get('tab',0),'a.c'], [p.locator('#crumb .ellipsis'),'b.c'], [get('file','a.c'),'a.c']]) {
    await target.click({button:'right'});
    await get('copyPath',path).click();
    assert.equal(await p.locator('#copyValue0').inputValue(), path);
    await p.keyboard.press('Escape');
    assert.equal(await p.locator('#tabs .on [data-action=tab]').getAttribute('title'), 'b.c');
  }
});

test('C, device-tree, shell and Makefile use the calm syntax palette', async t => {
  const { open, p } = await app(t);
  await open();
  const tokens = await p.evaluate(() => {
    const sample = (language, source) => monaco.editor.tokenize(source, language).flatMap(line => line.map(t => t.type));
    const editor = monaco.editor.getEditors()[0], previous = editor.getModel();
    let loaded;
    const shellReady = new Promise(resolve => { loaded = resolve; });
    monaco.languages.onLanguage('shell', loaded);
    const shellModel = monaco.editor.createModel('if test -n "$UART"; then echo ready; fi', 'shell');
    editor.setModel(shellModel);
    return shellReady.then(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      const shell = sample('shell', 'if test -n "$UART"; then echo ready; fi');
      editor.setModel(previous);
      shellModel.dispose();
      return {
      cpp: sample('cpp', '#define UART_BASE 0x4000'),
      dts: sample('device-tree', '/dts-v1/;\nreg = <0x4000>;'),
      shell,
      make: sample('makefile', 'obj-y += uart.o\nccflags-y := -DTRACE'),
      colors: ['--code-keyword', '--code-directive', '--code-macro', '--code-type', '--code-string', '--code-hex']
        .map(name => getComputedStyle(document.body).getPropertyValue(name).trim()),
    };
    });
  });
  assert.ok(tokens.cpp.some(x => x.includes('keyword.directive')));
  assert.ok(tokens.cpp.some(x => x.includes('macro')));
  assert.ok(tokens.cpp.some(x => x.includes('number.hex')));
  assert.ok(tokens.dts.some(x => x.includes('keyword.directive')));
  assert.ok(tokens.dts.some(x => x.includes('number.hex')));
  assert.ok(tokens.make.some(x => x.includes('macro')));
  assert.ok(tokens.shell.some(x => x.includes('keyword')));
  assert.ok(tokens.colors.every(x => /^#[0-9a-f]{6}$/i.test(x)));
});

test('Git XY badges keep staged, worktree, delete, rename and untracked states distinct', async t => {
  const { open, click, p } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitStatus = { kernel: [
      { state: 'MM', name: 'both.c' },
      { state: 'A ', name: 'added.c' },
      { state: ' M', name: 'work.c' },
      { state: 'D ', name: 'deleted.c' },
      { state: 'R ', name: 'renamed.c', old: 'old.c' },
      { state: '??', name: 'new.c' },
    ] };
  });
  await click('git');
  await click("gitOverview");
  const rows = await p.evaluate(() => {
    const cells = index => [...document.querySelectorAll(`#repo-0 [data-action="changed"][data-value="0,${index}"] .gitCodeCell`)]
      .map(el => ({ text: el.textContent.trim(), className: el.className, color: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor }));
    return [0,1,2,3,4,5].map(index => cells(index));
  });
  assert.match(rows[0][0].className, /gitCodeStagedModify/);
  assert.match(rows[0][1].className, /gitCodeModify/);
  assert.notEqual(rows[0][0].background, rows[0][1].background);
  assert.match(rows[1][0].className, /gitCodeAdd/);
  assert.match(rows[2][1].className, /gitCodeModify/);
  assert.match(rows[3][0].className, /gitCodeDelete/);
  assert.match(rows[4][0].className, /gitCodeRename/);
  assert.match(rows[5][0].className, /gitCodeUnknown/);
  const pill = p.locator('#repo-0 [data-action="stage"]').first();
  assert.equal(await pill.evaluate(el => getComputedStyle(el).borderStyle), 'solid');
  const before = await pill.evaluate(el => getComputedStyle(el).backgroundColor);
  await pill.hover();
  await p.waitForFunction(
    ([el, prev]) => getComputedStyle(el).backgroundColor !== prev,
    [await pill.elementHandle(), before],
  );
  assert.notEqual(await pill.evaluate(el => getComputedStyle(el).backgroundColor), before);
});

test('Git patch decorates added and deleted whole lines while preserving patch text', async t => {
  const { open, click, p } = await app(t);
  await open();
  const patch = [
    'diff --git a/a.c b/a.c',
    'index 1234567..abcdef0 100644',
    '--- a/a.c',
    '+++ b/a.c',
    '@@ -1,2 +1,2 @@ static int probe(void)',
    ' int keep;',
    '-int before = 1;',
    '+int after = 2;',
  ].join('\n');
  await p.evaluate(patch => {
    mock.gitStatus = { kernel: [{ state: ' M', name: 'a.c' }] };
    mock.gitDiff = patch;
  }, patch);
  await click('git');
  await click('work', '0,0');
  const result = await p.evaluate(() => {
    const model = monaco.editor.getEditors()[0].getModel();
    return {
      language: model.getLanguageId(),
      text: model.getValue(),
      tokens: monaco.editor.tokenize(model.getValue(), 'git-patch').map(line => line.map(token => token.type)),
      decorations: model.getAllDecorations().filter(item => item.options.className).map(item => ({
        line: item.range.startLineNumber,
        wholeLine: item.options.isWholeLine,
        className: item.options.className,
        stripe: item.options.linesDecorationsClassName,
      })),
      rendered: [...document.querySelectorAll('[class*="gitDiff"]')].map(el => ({
        tag: el.tagName,
        className: el.className,
        background: getComputedStyle(el).backgroundColor,
        stripeWidth: getComputedStyle(el).borderLeftWidth,
      })),
    };
  });
  assert.equal(result.language, 'git-patch');
  assert.equal(result.text, patch);
  assert.ok(result.tokens[0].some(token => token.includes('patchMeta')));
  assert.ok(result.tokens[4].some(token => token.includes('patchHunk')));
  assert.deepEqual(result.decorations.map(item => [item.line, item.wholeLine, item.className, item.stripe ?? null]), [
    [5, true, 'gitDiffHunkLine', null],
    [7, true, 'gitDiffDeletedLine', 'gitDiffDeletedStripe'],
    [8, true, 'gitDiffAddedLine', 'gitDiffAddedStripe'],
  ]);
  const addedLine = result.rendered.find(item => String(item.className).includes('gitDiffAddedLine'));
  const hunk = result.rendered.find(item => String(item.className).includes('gitDiffHunkLine'));
  assert.ok(hunk && hunk.background !== 'rgba(0, 0, 0, 0)');
  const deletedStripe = result.rendered.find(item => String(item.className).includes('gitDiffDeletedStripe'));
  assert.ok(addedLine);
  assert.notEqual(addedLine.background, 'rgba(0, 0, 0, 0)', JSON.stringify(result.rendered));
  assert.ok(deletedStripe);
  assert.equal(deletedStripe.stripeWidth, '3px');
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
  const ui = await app(t), { p, click, waiting, release } = ui;
  await startSerial(ui);
  await release('connect');
  await click('serialBar');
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
async function dragTreeFile(p, name, cancel = false) {
  const file = p.locator('#list [data-action=file][data-value="'+name+'"]');
  await file.hover();
  const bar = await p.locator('#tabs').boundingBox();
  await p.mouse.down();
  await p.mouse.move(bar.x + 40, bar.y + bar.height / 2, {steps: 8});
  await p.locator('#tabs.dropReady').waitFor();
  if (cancel) await p.keyboard.press('Escape');
  await p.mouse.up();
  assert.equal(await p.locator('#tabs[data-drop-file]').count(), 0);
}
test('file tab limit reuses the eighth slot silently and keeps dropped extras across restart', async t => {
  const ui = await largeTree(t), {p, click, current} = ui;
  await click('file','a.c');
  await p.keyboard.type('draft');
  for (let i=0; i<7; i++) await click('file','src/'+i+'.c');
  const count = () => p.locator('#tabs .tab').count();
  const reads = () => p.evaluate(() => mock.calls.filter(q => q.op === 'read').length);
  const paths = () => p.locator('#tabs [data-action=tab]').evaluateAll(tabs=>tabs.map(t=>t.title));
  const firstSeven = (await paths()).slice(0,7);
  await click('file','a.c');
  await click('file','src/7.c');
  assert.deepEqual(await paths(), [...firstSeven,'src/7.c']);
  assert.equal(await current(),'src/7.c');
  await click('file','src/8.c');
  assert.deepEqual(await paths(), [...firstSeven,'src/8.c']);
  assert.equal(await modelCount(p),8);
  assert.equal(await p.innerText('#toast'),'');
  const before = await reads();
  await dragTreeFile(p,'src/7.c',true);
  assert.equal(await p.locator('#tabLimitNotice').count(),0);
  await ui.get('file','src/7.c').hover();
  await p.mouse.down();
  await p.mouse.move(350,350,{steps:6});
  await p.mouse.up();
  assert.equal(await reads(),before);
  assert.equal(await count(),8);
  await dragTreeFile(p,'src/7.c');
  assert.equal(await current(),'src/7.c');
  assert.equal(await count(),9);
  await dragTreeFile(p,'src/7.c');
  await click('file','a.c');
  assert.equal(await reads(),before+1);
  assert.equal(await count(),9);
  assert.equal(await p.locator('#tabs .tab.on .dirtyMark').count(),1);
  await click('file','src/7.c');
  await p.reload();
  await p.locator('#tabs .tab.on [title="src/7.c"]').waitFor();
  assert.equal(await count(),9);
  await click('file','b.c');
  assert.deepEqual(await paths(), [...firstSeven,'b.c','src/7.c']);
  assert.equal(await current(),'b.c');
  await click('untab',8);
  await click('untab',7);
  await click('file','c.c');
  assert.equal(await current(),'c.c');
  assert.equal(await count(),8);
});
test('file tab limit preserves the eighth draft or pending save beside the replacement', async t => {
  const {p, click, current, hold, waiting, release} = await largeTree(t);
  for (let i=0; i<8; i++) await click('file','src/'+i+'.c');
  await p.keyboard.type('keep');
  await click('file','a.c');
  await click('file','b.c');
  assert.equal(await p.locator('#tabs .tab').count(),9);
  assert.equal(await p.locator('#tabs .tab.on [data-action=tab]').getAttribute('data-value'),'7');
  await click('tab',8);
  assert.equal(await current(),'src/7.c');
  assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()),/^keep/);
  await click('untab',7);
  await hold('write',{op:'save',path:'src/7.c'});
  await click('save');
  await waiting('write');
  await click('file','c.c');
  await release('write');
  assert.equal(await current(),'c.c');
  assert.equal(await p.locator('#tabs .tab').count(),9);
  await click('tab',8);
  assert.equal(await current(),'src/7.c');
  assert.equal(await p.locator('#tabs .dirtyMark').count(),0);
});
test('file tab limit allows SSH preview replacement and drag but stays scoped to each project', async t => {
  const ui = await remoteFileTree(t), {p, click, current} = ui;
  await p.evaluate(()=>mock.large=true);
  await click('dir','src');
  for (let i=0; i<7; i++) await click('file','src/'+i+'.c');
  await previewFile(ui,'a.c');
  await previewFile(ui,'b.c');
  assert.equal(await current(),'b.c');
  await click('file','c.c');
  assert.equal(await current(),'c.c');
  assert.equal(await p.locator('#tabs .tab.preview').count(),0);
  await click('search');
  const term = p.locator('dialog [name=term]');
  await term.fill('a.c:2');
  await term.press('Alt+Enter');
  await p.locator('dialog').waitFor({state:'hidden'});
  assert.equal(await current(),'a.c');
  assert.equal(await p.locator('#tabs .tab').count(),8);
  await p.keyboard.press('Alt+ArrowLeft');
  assert.equal(await current(),'c.c');
  assert.equal(await p.locator('#tabs .tab.preview').count(),0);
  await dragTreeFile(p,'b.c');
  assert.equal(await current(),'b.c');
  assert.equal(await p.locator('#tabs .tab').count(),9);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='read' && q.path==='c.c').length),2);
  await click('projects');
  await chooseProjectPath(p,'/boardB');
  await click('file','a.c');
  assert.equal(await current(),'a.c');
  assert.equal(await p.locator('#tabs .tab').count(),1);
});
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
  await chooseProjectPath(p, '/boardA');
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
  await chooseProjectPath(p, '/boardA');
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
  await click("gitOverview");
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
      const path = document.querySelector('#projectPath, dialog[open] [name=root]');
      path.value = '/visit'+i;
      if (path.form) path.form.requestSubmit();
      else document.querySelector('#projectMenu .primary').click();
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
  assert.equal(await p.locator('[data-action=recent]').count(), 0);
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.recent).length),12);
  await chooseProjectPath(p, '/boardA');
  assert.equal(await p.locator('.dirtyMark').count(),1);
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
  await chooseProjectPath(p, '/boardA');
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
for (const field of ['line', 'serialFilter']) {
  test('in-flight preview preserves typing focus in ' + field, async t => {
    const ui = await app(t), {p, hold, waiting, click, release, current} = ui;
    await startSerial(ui);
    await release('connect');
    if (field === 'line') await click('serialBar');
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

test('file tree and menus omit favorites and preserve old saved paths', async t => {
  const {p,open,click,get} = await app(t);
  await open();
  const key = 'favorites:' + JSON.stringify(['', '/boardA']);
  const stored = JSON.stringify([{path:'a.c',folder:false}]);
  await p.evaluate(([k,v]) => localStorage.setItem(k,v), [key,stored]);
  await click('file','a.c');
  assert.equal(await p.locator('[data-action=favorites]').count(), 0);
  await p.keyboard.press('Control+Shift+o');
  assert.equal(await p.locator('dialog[open]').count(), 0);
  await get('file','a.c').click({button:'right'});
  assert.equal(await p.locator('[data-action=starFile]').count(), 0);
  assert.ok(await get('copyPath').isVisible());
  assert.ok(await get('reveal').isVisible());
  await p.keyboard.press('Escape');
  await get('dir','src').focus();
  await p.keyboard.press('Shift+F10');
  await p.locator('dialog [data-action=findIn]').waitFor();
  assert.equal(await p.locator('[data-action=starFolder]').count(), 0);
  assert.ok(await p.locator('dialog [data-action=shellIn]').isVisible());
  assert.equal(await p.evaluate(() => document.activeElement.dataset.action), 'findIn');
  await p.keyboard.press('Escape');
  assert.equal(await p.evaluate(k => localStorage.getItem(k), key), stored);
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
  // Distinguish private query text from the file paths restored on startup.
  for(const value of ['000','111','222','333','444','222']) {
    await p.evaluate(v=>mock.hits=[['driver'+v+'.c',1,'sensitive'+v]], value);
    await click('search');
    await p.selectOption('dialog [name=type]','body');
    await term.fill('sensitive'+value);
    await term.press('Enter');
    await click('result','0');
  }
  await p.keyboard.press('Control+p');await click('recentSearches');assert.equal(await rows.count(),4);
  assert.deepEqual(await rows.locator('strong').allTextContents(),['222','444','333','111'].map(x=>'sensitive'+x));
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
      click('projects');find('#projectPath').value='/P'+i;
      find('#projectMenu .primary').click();await tick();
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
      await press('Escape');await click('projects');await chooseProjectPath(p, '/boardA');await press('Control+Shift+f');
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
async function pendingProject(t) {
  const ui = await remoteFileTree(t);
  await ui.p.evaluate(() => mock.folderLists = {"/":["boardA","boardB"]});
  await ui.hold('cold', {op:'ls', root:'/boardB'});
  return ui;
}
for (const next of ['dialog','direct','F4','failure','edit']) test('project menu pending switch yields to a newer ' + next, async t => {
  const ui = await pendingProject(t), {p, click, waiting, release, current} = ui;
  await searchFor(ui, [['a.c',1,''],['b.c',2,'']]);
  await click('projects'); await confirmProjectPath(p,'/boardB'); await waiting('cold');
  assert.match(await p.inputValue('#projectPath'), /boardB/);
  if (next === 'F4') { await p.keyboard.press('Escape'); await p.keyboard.press('F4'); }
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
test('project menu pending switch cannot clear a newer notice after switching back', async t => {
  const {p, click, waiting, release} = await pendingProject(t);
  await click('projects'); await confirmProjectPath(p,'/boardB'); await waiting('cold');
  await chooseProjectPath(p, '/boardA');
  assert.equal(await p.textContent('#toast'), '');
  await click('file','a.c'); await p.keyboard.type('draft'); await p.keyboard.press('Control+s');
  await release('cold');
  assert.match(await p.textContent('#toast'), /已保存.*boardA/);
  assert.match(await p.innerText('#crumb'), /boardA/);
});
test('project menu pending switch identifies a current failure and permits retry', async t => {
  const {p, click, release} = await pendingProject(t);
  await click('projects'); await confirmProjectPath(p,'/boardB');
  await p.evaluate(() => mock.failPath = '/boardB');
  await release('cold');
  assert.match(await p.textContent('.projectMenuError'), /模拟目录失败/);
  assert.match(await p.innerText('#crumb'), /boardA/);
  await p.locator('#projectMenu .primary').click();
  assert.match(await p.innerText('#crumb'), /boardB/);
  assert.equal(await p.textContent('#toast'), '');
});
test('project menu pending switch coalesces duplicate opens until the first response', async t => {
  const {p,click,waiting,release} = await pendingProject(t);
  await click('projects'); await confirmProjectPath(p,'/boardB'); await waiting('cold');
  await p.locator('#projectMenu .primary').click();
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
  await click('projects');await chooseProjectPath(p,'/boardA');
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

for (const route of ['local', 'sibling']) test('cross-project history restores search focus and protects drafts via ' + route, async t => {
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
  if (route === 'sibling') {
    await p.evaluate(()=>mock.folderLists = {'/':['boardA','boardB']});
    await click('projects'); await click('projectBrowse','/boardA'); await click('projectDir');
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
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.path && ["ls", "read"].includes(q.op)).map(q => [q.path,!!q.exactPath])),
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
  const ui=await app(t),{p,click,release,current}=ui;await startSerial(ui);await release('connect');await click('serialBar');
  await searchFor(ui,[['a.c',1,''],['b.c',1,'']]);
  for(const field of ['#line','#serialFilter','#eol']){
    await p.focus(field); await p.keyboard.press('F4'); await p.keyboard.press('Shift+F4');
    assert.equal(await current(),'a.c');assert.ok(await p.locator(field).evaluate(e=>document.activeElement===e));
  }
  await p.locator('#serialPane .xterm-helper-textarea').focus();
  await p.keyboard.press('F4');await p.keyboard.press('Shift+F4');assert.equal(await current(),'a.c');
  await click('shell');await release('connect');await p.locator('#bottom .xterm-helper-textarea').focus();
  await p.keyboard.press('F4');await p.keyboard.press('Shift+F4');assert.equal(await current(),'a.c');
  await click('search');await p.keyboard.press('F4');assert.equal(await current(),'a.c');await p.keyboard.press('Escape');
  await scene(p,'source').click();await click('tab','0');await p.evaluate(()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'F4',isComposing:true,bubbles:true})));
  await p.keyboard.press('Control+F4');assert.equal(await current(),'a.c');
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==='read'&&q.path==='b.c').length),0);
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
  assert.match(await ui.p.innerText('#buildPane .logState'), /启动中/);
  await get('projects').focus(); await release('poll');
  assert.ok(await get('projects').evaluate(el => el === document.activeElement));
  assert.match(await ui.p.innerText('#buildPane .logState'), /成功/);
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
  await click('projects'); await chooseProjectPath(p, '/boardB');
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
test("Git source gutter marks all worktree hunks, preserves navigation and clears on stage", async t => {
  const {p,open,click,get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".":[{state:" M", name:"a.c"}]};
    mock.gitWrites = [{op:"stageFiles", items:[{state:"M ", name:"a.c"}]}];
    mock.longFile = "first\nsecond\nthird\nkeep\nlast";
    mock.gitDiff = [
      "@@ -1,3 +1,3 @@", " first", "-old", "-older", "+second", "+third",
      "@@ -5,0 +5 @@", "+last", "\\ No newline at end of file",
      "@@ -6 +5,0 @@", "-tail", ""
    ].join("\n");
  });
  await click("git");
  await click("work");
  await click("gitSource");
  const marks = () => p.evaluate(() => monaco.editor.getEditors()[0].getModel().getAllDecorations()
    .filter(d => d.options.linesDecorationsClassName?.startsWith("gitSource"))
    .map(d => [d.range.startLineNumber, d.range.endLineNumber, d.options.linesDecorationsClassName])
    .sort((a,b) => a[0]-b[0] || a[2].localeCompare(b[2])));
  const expected = [[2,3,"gitSourceAdded"],[2,2,"gitSourceDeleted"],[5,5,"gitSourceAdded"],[5,5,"gitSourceDeletedEnd"]];
  assert.deepEqual(await marks(), expected);
  await p.locator(".line-numbers.gitSourceNumber").first().waitFor();
  assert.deepEqual(await p.locator(".line-numbers.gitSourceNumber").allTextContents(), ["2","3","5"]);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "diff").length), 1);
  await p.keyboard.press("Alt+ArrowLeft");
  await click("gitSource");
  assert.deepEqual(await marks(), expected);
  await click("stageFiles");
  await get("unstageFiles").waitFor();
  await p.locator("[data-action=unstageFiles]:enabled").first().waitFor();
  assert.deepEqual(await marks(), []);
});

test("Git source gutter skips stale patches and refreshes from saved content", async t => {
  const {p,open,click} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".":[{state:" M", name:"a.c"}]};
    mock.longFile = "keep\nadded\n";
    mock.gitDiff = "@@ -1 +1,2 @@\n stale\n+added\n";
  });
  await click("git");
  await click("work");
  await click("gitSource");
  assert.equal(await p.locator(".gitSourceAdded").count(), 0);
  await p.evaluate(() => { mock.gitDiff = "@@ -1 +1,2 @@\n keep\n+added\n"; });
  await click("work");
  await click("gitSource");
  await p.locator(".gitSourceAdded").first().waitFor();
  await p.keyboard.press("Control+Home");
  await p.keyboard.type("new");
  await p.evaluate(() => { mock.gitDiff = "@@ -1 +1,2 @@\n-keep\n+newkeep\n+added\n"; });
  await p.keyboard.press("Control+s");
  await p.locator(".gitSourceDeleted").waitFor();
  assert.deepEqual(await p.locator(".line-numbers.gitSourceNumber").allTextContents(), ["1","2"]);
});

test("Git source jump preserves a draft and position after a pinned patch and rescan", async t => {
  const {p,open,click,current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDiff = "@@ -1 +1,2 @@\n-new\n+another\n+line 2\n";
  });
  await click("git");
  await click("gitOverview");
  await click("changed","0,0");
  await p.keyboard.type("draft");
  await click("work","0,0");
  await click("pinTab","1");
  await p.evaluate(()=>{ mock.gitDirs = ["vendor","kernel"]; });
  await click("refresh");
  await click("gitSource");
  assert.equal(await current(),"kernel/a.c");
  assert.match(await p.innerText("#status"),/行 1，列 6/);
  assert.match(await p.innerText("#toast"),/草稿/);
  assert.match(await p.evaluate(()=>monaco.editor.getEditors()[0].getValue()), /^draft/);
});
test("Git source jump is unavailable for a submodule, deleted path or commit without a text patch", async t => {
  const {p,open,click,get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitStatus = {kernel:[
      {state:" M",name:"sensor",old:""},
      {state:"D ",name:"deleted.c",old:""}
    ]};
    mock.gitDiff = "diff --git a/sensor b/sensor\nindex 123..456 160000\n--- a/sensor\n+++ b/sensor\n@@ -1 +1 @@\n-Subproject commit 123\n+Subproject commit 456";
  });
  await click("git");
  await click("work","0,0");
  assert.equal(await get("gitSource").count(), 0);
  await p.evaluate(()=>{mock.gitDiff="deleted file mode 100644";});
  await click("stage","0,1");
  assert.equal(await get("gitSource").count(), 0);
  await click("repoHistory","0");
  await click("commit","0");
  assert.equal(await get("gitSource").count(), 0);
});
test("Git restores a fresh status when a save finishes in a background project", async t => {
  const {p,open,click,release,get} = await draft(t);
  await click("git");
  await get("branchPicker").waitFor();
  await open("/boardB");
  await p.evaluate(() => { mock.gitStatus = { kernel:[{state:" M",name:"saved.c"}], vendor:[] }; });
  await release("first");
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==="repos").length), 1);
  await click("back");
  await get("work","0,0").waitFor({timeout:1300});
  assert.match(await p.innerText("#gitList"), /saved\.c/);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==="repos").length), 2);
});
test("Git recent commits stay within reach below a long list and can be collapsed", async t => {
  const {p,click,get,release} = await rootGitScan(t);
  await p.setViewportSize({width:860,height:560});
  await p.evaluate(()=>{mock.gitStatus["."]=Array.from({length:180},(_,i)=>({
    name:"drivers/board/camera"+i+".c",state:" M",old:""
  }));});
  await release("status");
  const last = get("recentCommit","2");
  assert.ok(await last.evaluate(b=>b.getBoundingClientRect().bottom <= b.closest("#gitList").getBoundingClientRect().bottom));
  await p.locator("#gitRecent summary").click();
  assert.equal(await get("recentCommit").count(), 0);
  await click("repoHistory");
  await click("changes");
  assert.equal(await get("recentCommit").count(), 0);
  assert.ok(await get("work","0,0").isVisible());
  await p.locator("#gitRecent summary").click();
  await click("recentCommit","2");
  assert.match(await p.innerText("#crumb"), /cccccccc/);
});
test("Git SSH multi-repo scan leaves capacity for history and checks the rest as results arrive", async t => {
  const ui = await app(t), {p,click,hold,waiting,release,get} = ui;
  await p.evaluate(() => { mock.gitDirs = ["kernel","vendor","hal"]; });
  for (const path of ["kernel","vendor"]) await hold(path, { op:"status",path });
  await enterRemote(ui);
  await click("git");
  await click("gitOverview");
  await waiting("kernel");
  await waiting("vendor");
  await click("repoHistory","2");
  assert.match(await p.innerText("#gitList"), /Commit hal/);
  await click("changes");
  assert.equal(await p.evaluate(() => mock.calls.filter(q=>q.op==="status").length),2);
  await release("vendor");
  await get("work","2,0").waitFor();
  await release("kernel");
  assert.match(await p.innerText("#gitInfo"), /已查 3\/3/);
});
test("Git SSH single checkout lets a fast history free the existing connection but never blocks on a slow one", async t => {
  const ui = await app(t), {p,click,hold,waiting,release,get} = ui;
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitDiscovery = { sources: { ".": "工程根" } };
  });
  await hold("history", {op:"history"});
  await enterRemote(ui);
  await click("git");
  await waiting("history");
  const scans = () => p.evaluate(() => mock.calls.filter(q=>q.op==="status").length);
  assert.equal(await scans(), 0);
  await release("history");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  assert.equal(await scans(), 2);
  await hold("slow", {op:"history"});
  await click("refresh");
  await waiting("slow");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  assert.equal(await scans(), 4);
  await release("slow");
  assert.ok(await get("recentCommit").isVisible());
});
test("Git untracked files open directly with an editor tab and a centered notice for large logs", async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitStatus = { kernel: [
      { state: "??", name: "qssi/qssi_makelog.txt" },
      { state: "??", name: "target/vendor/Android.bp" },
      { state: "??", name: "gone.txt" },
    ] };
    mock.fileIssue = { "kernel/qssi/qssi_makelog.txt": "large" };
    mock.deleted = "kernel/gone.txt";
  });
  await click("git");
  const row = name => p.locator(".gitPath").filter({hasText:name});
  await row("Android.bp").click();
  assert.equal(await current(), "kernel/target/vendor/Android.bp");
  await p.keyboard.type("draft");
  await row("qssi_makelog").click();
  assert.equal(await current(), "kernel/qssi/qssi_makelog.txt");
  assert.match(await p.innerText("#fileProblem"), /qssi_makelog\.txt.*50\.00 MiB/);
  assert.match(await p.innerText(".changeRow.chosen"), /qssi_makelog/);
  await click("previewHead");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), "first lines");
  assert.match(await p.innerText("#crumb"), /256 KiB.*只读/);
  await row("gone.txt").click();
  assert.equal(await current(), "kernel/gone.txt");
  assert.match(await p.innerText("#fileProblem"), /文件不存在/);
  assert.equal(await p.innerText("#toast"), "");
  await p.evaluate(() => mock.deleted = null);
  await click("reload");
  assert.equal(await p.isVisible("#fileProblem"), false);
  await row("Android.bp").click();
  assert.match(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), /^draft/);
  assert.equal(await p.evaluate(() => mock.calls.some(q => q.op === "diff")), false);
});
test("Git untracked non-text preview uses the editor notice and preserves source drafts", async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await click("file", "a.c");
  await p.keyboard.type("draft");
  await p.evaluate(() => {
    mock.gitStatus = { kernel: [{ state: "??", name: "target/new.bin" }] };
    mock.fileIssue = { "kernel/target/new.bin": "binary" };
  });
  await click("git");
  await p.locator(".gitPath").filter({hasText:"new.bin"}).click();
  assert.equal(await current(), "kernel/target/new.bin");
  assert.match(await p.innerText("#fileProblem"), /二进制/);
  assert.equal(await p.innerText("#toast"), "");
  await click("closeProblem");
  assert.equal(await current(), "a.c");
  assert.match(await p.evaluate(() => monaco.editor.getEditors()[0].getValue()), /^draft/);
});
test("Git slow preview shows the pending path and repeated clicks reuse the same query", async t => {
  const {p, open, click, hold, waiting, release, current} = await app(t);
  await open();
  await click("git");
  await click("gitOverview");
  await hold("diff", {op:"diff", path:"vendor"});
  await click("work", "1,0");
  await waiting("diff");
  await click("work", "1,0");
  assert.match(await p.innerText("#status"), /正在读取.*vendor\/a\.c/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "diff").length), 1);
  await release("diff");
  assert.match(await current(), /未暂存.*vendor\/a\.c/);
  assert.doesNotMatch(await p.innerText("#status"), /正在读取/);
});
test("Git source jump from a removed line prefers the replacement over unchanged context", async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDiff = "@@ -1,2 +1,2 @@\n-old\n+changed outside the editor\n int line2;\n";
  });
  await click("git");
  await click("stage", "0,0");
  await click("gitSource");
  assert.equal(await current(), "kernel/a.c");
  assert.match(await p.innerText("#toast"), /工作区与暂存区内容不同/);
});
test("Git source jump uses the selected new-side line and returns to the same diff", async t => {
  const {p, open, click, get, current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDiff = [
      "diff --git a/a.c b/a.c", "--- a/a.c", "+++ b/a.c", "@@ -1,3 +1,3 @@",
      " first", "-old", "-more", "+int line2;", "+int line3;", ""
    ].join("\n");
  });
  await click("git");
  await click("repoPicker");
  await click("chooseRepo", "1");
  await click("work", "1,0");
  await p.evaluate(() => monaco.editor.getEditors()[0].setPosition({lineNumber:9, column:3}));
  assert.ok(await get("gitSource").isVisible());
  await click("gitSource");
  assert.equal(await current(), "vendor/a.c");
  assert.match(await p.innerText("#status"), /行 3，列 1/);
  await p.keyboard.press("Alt+ArrowLeft");
  assert.match(await current(), /未暂存.*vendor\/a\.c/);
  assert.match(await p.innerText("#status"), /行 9，列 3/);
});
test("Git pages history from its original tip and refresh picks up a newer commit", async t => {
  const {p,open,click,get,current} = await app(t);
  await open();
  await p.evaluate(()=>{
    mock.commits = Array.from({length:43},(_,i)=>(100+i).toString(16).padStart(40,"0")+"\t2026-12-15\tTest\tPatch "+i+"\x1f"+(i===0?"HEAD -> board":""));
  });
  await click("git");
  await click("gitOverview");
  await click("history","1");
  assert.match(await get("commit","0").innerText(), /HEAD -> board/);
  assert.equal(await p.locator("[data-action=commit]").count(),40);
  assert.ok(await get("moreHistory").isVisible());
  await p.evaluate(()=>mock.commits.unshift("c".repeat(40)+"\t2026-12-20\tTest\tnewer"));
  await click("moreHistory");
  assert.equal(await p.locator("[data-action=commit]").count(),43);
  assert.match(await get("commit","40").innerText(), /Patch 40/);
  assert.equal(await get("moreHistory").count(),0);
  await click("commit","42");
  assert.match(await current(),/vendor/);
  assert.equal(await p.evaluate(()=>mock.calls.find(q=>q.op==="show").commit),"8e".padStart(40,"0"));
  await click("refreshHistory");
  assert.match(await get("commit","0").innerText(), /newer/);
  assert.equal(await p.locator("[data-action=commit]").count(),40);
});
test("Git staged repositories filter and full staged patch stay scoped to the selected repository", async t => {
  const {p,open,click,current,get} = await app(t);
  await open();
  await p.evaluate(()=>{mock.gitStatus={kernel:[{name:"unstaged.c",state:" M"}],vendor:[{name:"new.c",state:"A "}]};});
  await click("git");
  await click("gitOverview");
  await click("gitStaged");
  assert.equal(await get("history","0").count(),0);
  await click("repoStage","1");
  assert.match(await current(),/已暂存.*vendor/);
  assert.equal(await get("gitSource").count(),0);
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.op==="diff").map(q=>[q.path,q.all,q.stage])),[["vendor",true,true]]);
  await click("gitStaged");
  assert.ok(await get("history","0").isVisible());
});
test("Git isolated child commit opens from its real repository and reuses the history", async t => {
  const {p,open,click,current} = await app(t);
  await open();
  await p.evaluate(()=>{mock.gitDirs=["device/board"];});
  await click("git");
  await click("recentCommit","0");
  assert.match(await current(),/device\/board/);
  await click("repoHistory");
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>["history","show"].includes(q.op)).map(q=>[q.op,q.path])),
    [["history","device/board"],["show","device/board"]]);
});
for (const scenario of ["known", "hinted child", "partial", "failed", "busy", "outside", "warning", "unknown child"]) {
  test("Git batch save refresh / " + scenario, async t => {
    const { click, get, p, hold, waiting, release } = await gitBatchApp(t, 8);
    async function direct(path) {
      await click("search");
      await p.fill("dialog [name=term]", path);
      await p.press("dialog [name=term]", "Alt+Enter");
      await p.locator('[data-action=tab][title="' + path + '"]').waitFor();
    }
    await direct(scenario === "hinted child" ? "repo3/driver/a.c" : "repo3/a.c");
    await p.evaluate(scenario => {
      if (scenario === "partial") mock.gitDiscovery.partial = true;
      if (scenario === "failed") mock.gitBatchErrors = { repo1: "bad repo" };
      if (scenario === "warning") mock.gitWarnings = { repo1: "cannot read path" };
      mock.gitStatus = { repo3: [{ state: " M", name: "a.c", old: "" }] };
    }, scenario);
    if (scenario === "busy") await hold("slow", { op: "status", path: "" });
    await click("git");
    if (scenario === "busy") await waiting("slow");
    else await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
    if (scenario === "outside") await direct("outside/a.c");
    if (scenario === "unknown child") await direct("repo3/new-dir/a.c");
    const start = await p.evaluate(() => {
      mock.gitStatus.repo3 = [{ state: "MM", name: "new.c", old: "" }];
      return mock.calls.length;
    });
    await p.locator("#tabs .tab.on [data-action=tab]").click();
    await p.keyboard.type("saved");
    await p.keyboard.press("Control+s");
    await p.waitForFunction(start => mock.calls.slice(start).some(q => q.op === "status" || q.op === "repos"), start);
    if (scenario === "busy") await release("slow");
    await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
    const requests = await p.evaluate(start =>
      mock.calls.slice(start).filter(q => q.op === "status" || q.op === "repos"), start);
    if (scenario === "known" || scenario === "hinted child") {
      assert.deepEqual(requests.map(q => [q.op, q.path, q.interactive]), [["status", "repo3", true]]);
      assert.match(await p.innerText("#gitList"), /new\.c/);
    } else {
      assert.equal(requests[0].op, "repos");
    }
  });
}
test("Git batch typing in the repository filter cancels a pending diff", async t => {
  const { click, p, hold, waiting, release, current } = await gitBatchApp(t, 8);
  await click("file", "a.c");
  await click("git");
  await click("gitOverview");
  await hold("diff", { op: "diff", path: "repo0" });
  await click("work", "0,0");
  await waiting("diff");
  await p.fill("#gitRepoFilter", "repo");
  await release("diff");
  await p.keyboard.type("1");
  assert.equal(await p.inputValue("#gitRepoFilter"), "repo1");
  assert.equal(await current(), "a.c");
});
test("Git paging shares duplicate requests and ignores the next page after leaving history", async t => {
  const { p, open, click, hold, waiting, release, get } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.commits = Array.from({ length: 41 }, (_, i) =>
      (i + 1).toString(16).padStart(40, "0") + "\t2026-12-19\tTest\tSubject\x1fpart " + i + "\x1fHEAD -> main");
  });
  await click("git");
  await click("gitOverview");
  await click("repoHistory", "0");
  assert.match(await get("commit", "0").innerText(), /part 0/);
  await hold("page", { op: "history", skip: 40 });
  await click("moreHistory");
  await waiting("page");
  await click("moreHistory");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.skip === 40).length), 1);
  await click("changes");
  await click("repoHistory", "1");
  await release("page");
  assert.equal(await p.locator("[data-action=commit]").count(), 40);
  assert.match(await p.innerText("#gitList"), /vendor/);
});
test("Git grouped file buttons keep the original file after staged entries move up", async t => {
  const { p, open, click, current } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitStatus = { kernel: [{ name: "work.c", state: " M" }, { name: "both.c", state: "MM" }] };
  });
  await click("git");
  await click("gitOverview");
  const first = p.locator("#repo-0 [data-action=changed]").first();
  assert.match(await first.innerText(), /both\.c/);
  await p.locator("#repo-0 [data-action=work]").first().click();
  assert.match(await current(), /kernel\/both\.c/);
  assert.equal(await p.evaluate(() => mock.calls.find(q => q.op === "diff").name), "both.c");
});
test("Git pre-commit group flags partial staging, caches multi-repo history and previews inline recent commits", async t => {
  const { p, open, click, get, current } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitStatus = {
      kernel: [{ name: "drivers/camera.c", state: "MM", old: "" }],
      vendor: [],
    };
  });
  await click("git");
  await click("gitOverview");
  assert.match(await p.innerText("#repo-0"), /准备提交 · 已暂存 1 项 · 1 项另有未暂存/);
  assert.match(await p.innerText("#repo-0"), /暂存后工作区另有修改/);
  await click("toggleRepoRecent", "0");
  await get("repoRecentCommit", "0,0").waitFor();
  assert.match(await get("repoRecentCommit", "0,0").innerText(), /Commit kernel/);
  await click("repoRecentCommit", "0,0");
  assert.match(await current(), /aaaaaaaa · kernel/);
  await click("repoHistory", "0");
  assert.ok(await get("commit", "0").isVisible());
  await click("changes");
  await click("repoHistory", "0");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "history" && q.path === "kernel").length), 1);
  await click("refreshHistory");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "history" && q.path === "kernel").length), 2);
});
test("Git batch active repository previews tracked changes first and supports on-demand queryNow", async t => {
  const { p, click, get, hold, waiting, release, requests } = await gitBatchApp(t, 12);
  await click("search");
  await p.fill("dialog [name=term]", "repo9/a.c");
  await p.press("dialog [name=term]", "Alt+Enter");
  await p.evaluate(() => {
    mock.gitTracked = [{ state: "M ", name: "staged_fast.c", old: "" }];
    mock.gitStatus = { repo9: [{ state: "M ", name: "staged_fast.c", old: "" }, { state: "??", name: "new.c", old: "" }] };
  });
  await hold("full9", { op: "status", path: "repo9", trackedOnly: false });
  await hold("batch1", { op: "status", path: "" });
  await click("git");
  await click("gitOverview");
  await waiting("full9");
  assert.match(await p.innerText("#repo-0"), /staged_fast\.c/);
  assert.match(await p.innerText("#repo-0"), /准备提交 · 已暂存 1 项/);
  await p.fill("#gitRepoFilter", "repo11");
  await get("queryNow", "11").waitFor();
  await click("queryNow", "11");
  const last = (await requests()).at(-1);
  assert.equal(last.path, "repo11");
  assert.equal(last.interactive, true);
  await release("full9");
  await release("batch1");
});
test("Git preview remembers open source file for Alt+ArrowLeft, names root commit project and locates from trailing blank patch line", async t => {
  const { p, open, click, current } = await app(t);
  await open("/boardA");
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitDiscovery = { sources: { ".": "工程根" } };
    mock.gitStatus = { ".": [{ state: " M", name: "a.c", old: "" }] };
    mock.gitDiff = "@@ -2,2 +2,2 @@\n-old\n+int line2;\n int line3;\n";
  });
  await click("file", "a.c");
  await click("git");
  await click("recentCommit", "0");
  assert.match(await current(), / · boardA$/);
  await p.keyboard.press("Alt+ArrowLeft");
  assert.equal(await current(), "a.c");
  await click("work", "0,0");
  await p.evaluate(() => {
    const editor = monaco.editor.getEditors()[0];
    editor.setPosition({ lineNumber: editor.getModel().getLineCount(), column: 1 });
  });
  await click("gitSource");
  assert.equal(await current(), "a.c");
  assert.match(await p.innerText("#status"), /行 2，列 1/);
  assert.doesNotMatch(await p.innerText("#toast"), /内容不同/);
});
test("Switching away from an active multi-repo scan stops background batch dispatch", async t => {
  const { p, click, open, hold, waiting, release } = await gitBatchApp(t, 16);
  await hold("b1", { op: "status", path: "" });
  await hold("b2", { op: "status", path: "" });
  await click("git");
  await waiting("b1");
  await waiting("b2");
  await open("/boardB");
  const before = await p.evaluate(() => mock.calls.filter(q => q.op === "status").length);
  await release("b1");
  await release("b2");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "status").length), before);
});

test("Git SSH preloads while browsing files, keeps history and branch after a tracked status timeout", async t => {
  const ui = await app(t), { p, click, get, hold, waiting, release } = ui;
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitDiscovery = {sources: {".": "工程根"}};
    mock.gitBranches = {".": "dev/board"};
  });
  await hold("first", {op: "status", trackedOnly: true});
  await enterRemote(ui);
  await waiting("first");
  assert.ok(await get("file", "a.c").isVisible());
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "history").length), 1);
  await click("git");
  assert.equal(await get("branchPicker").innerText(), "dev/board");
  assert.equal(await get("stopGit").count(), 0);
  assert.match(await p.innerText("#gitLogRows"), /Commit/);
  await p.fill("#gitMessage", "保留这条说明");
  await p.evaluate(() => {
    mock.gitError = { op: "status", message: "检查已跟踪文件超过 45 秒，改动尚未确认" };
  });
  await release("first");
  assert.match(await p.innerText("#gitList"), /已跟踪文件超过 45 秒/);
  assert.ok(await get("commitStaged").isDisabled());
  await click("branchPicker");
  await p.locator("#gitPopup [data-branch]").last().click();
  assert.match(await p.innerText(".gitHint"), /尚未查完/);
  await p.keyboard.press("Escape");
  await p.evaluate(() => { mock.gitError = null; });
  await click("retry");
  assert.equal(await p.inputValue("#gitMessage"), "保留这条说明");
  assert.ok(await get("commitStaged").isEnabled());
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => ["history","repos","switch"].includes(q.op)).map(q => q.op)), ["repos", "history"]);
});

test("Git stages only a selected file, unstages and submits the index once with Ctrl+Enter", async t => {
  const { p, open, click, get, hold, waiting, release } = await app(t);
  await open();
  await p.evaluate(() => {
    const work = { name:"a.c", state:" M" }, staged = { ...work, state:"M " }, other = { name:"b.c", state:"??" };
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [work, other] };
    mock.gitWrites = [
      { op:"stageFiles", items:[staged, other] },
      { op:"unstageFiles", items:[work, other] },
      { op:"stageFiles", items:[{...work, state:"MM"}, other] },
      { op:"commitStaged", items:[work, other], tip:"b".repeat(40) },
    ];
  });
  await click("git");
  await p.fill("#gitMessage", "改动说明\n\n正文");
  await p.press("#gitMessage", "Control+Enter");
  assert.ok(await get("commitStaged").isDisabled());
  await click("stageFiles", "0,0");
  await get("stage", "0,0").waitFor();
  assert.match(await get("commitStaged").innerText(), /1 项/);
  await click("unstageFiles", "0,0");
  await get("work", "0,0").waitFor();
  assert.equal(await get("stage").count(), 0);
  await click("stageFiles", "0,0");
  assert.ok(await get("work", "0,0").isVisible());
  assert.ok(await get("stage", "0,0").isVisible());
  assert.match(await p.innerText(".partialNote"), /只提交已暂存的部分/);
  await hold("write", {op:"commitStaged"});
  await p.press("#gitMessage", "Control+Enter");
  await waiting("write");
  assert.ok(await get("commitStaged").isDisabled());
  await p.keyboard.press("Control+Enter");
  await release("write");
  assert.equal(await p.inputValue("#gitMessage"), "");
  assert.equal(await get("stage").count(), 0);
  assert.match(await p.innerText("#gitLogRows"), /改动说明/);
  assert.equal(await p.locator("[data-layer=work] .gitPath").count(), 2);
  const writes = await p.evaluate(() => mock.calls.filter(q => q.expected));
  assert.deepEqual(writes.map(q => [q.op,q.names,q.expected.index]), [
    ["stageFiles",["a.c"],"1"],["unstageFiles",["a.c"],"2"],["stageFiles",["a.c"],"3"],["commitStaged",undefined,"4"],
  ]);
  assert.equal(writes[3].message,"改动说明\n\n正文");
});

test("Git preserves drafts per repository and branch and requests explicit review after a lost write reply", async t => {
  const { p, open, click, get } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitWrites = [{op:"commitStaged", items:[], tip:"d".repeat(40), error:"连接中断，写入结果未确认"}];
  });
  await click("git");
  await p.fill("#gitMessage", "kernel draft");
  await click("repoPicker");
  await p.fill("#gitPopup input", "vendor");
  await p.press("#gitPopup input", "Enter");
  assert.equal(await p.inputValue("#gitMessage"), "");
  await p.fill("#gitMessage", "vendor draft");
  await p.evaluate(() => { mock.gitBranches = {vendor:"release"}; });
  await click("refresh");
  assert.equal(await p.inputValue("#gitMessage"), "");
  await p.evaluate(() => { mock.gitBranches.vendor = "main"; });
  await click("refresh");
  assert.equal(await p.inputValue("#gitMessage"), "vendor draft");
  await click("commitStaged");
  await get("checkWrite").waitFor();
  assert.ok(await get("commitStaged").isDisabled());
  assert.equal(await p.inputValue("#gitMessage"), "vendor draft");
  await click("checkWrite");
  assert.match(await p.innerText(".gitAlert"), /dddddddd.*vendor draft/);
  await click("checkWrite");
  assert.equal(await get("checkWrite").count(), 0);
  await click("repoPicker");
  await click("chooseRepo", "0");
  assert.equal(await p.inputValue("#gitMessage"), "kernel draft");
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === "commitStaged").map(q => q.path)), ["vendor"]);
});

test("Git SSH save shows the saved path first, waits for full status before staging and reuses history", async t => {
  const ui = await app(t), { p, click, get, hold, waiting, release } = ui;
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".":[] };
  });
  await enterRemote(ui);
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  await click("file","a.c");
  await p.keyboard.type("saved");
  await p.evaluate(() => { mock.gitStatus["."] = [{name:"a.c", state:" M"}]; });
  await hold("full", {op:"status", trackedOnly:false});
  await p.keyboard.press("Control+s");
  await waiting("full");
  await click("git");
  assert.match(await p.innerText("#gitList"), /a\.c/);
  assert.ok(await get("stageFiles").isDisabled());
  await release("full");
  assert.ok(await get("stageFiles").isEnabled());
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => ["status","repos","history"].includes(q.op)).map(q => q.file || q.op)),
    ["repos","history","status","a.c","status"]);
});

test("Git branch search can select a local branch without leaving the current panel", async t => {
  const {open,click,p} = await app(t);
  await open();
  await p.evaluate(() => { mock.gitStatus = {kernel:[]}; });
  await click("git");
  await click("branchPicker");
  assert.equal(await p.locator("dialog:visible").count(), 0);
  await p.fill("#gitPopup input", "UART");
  assert.equal(await p.locator("#gitPopup [data-branch]").count(), 1);
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await p.locator("#gitPopup").waitFor({state:"hidden"});
  assert.deepEqual(await p.evaluate(() => mock.branchSwitches), [{path:"kernel",branch:"feature/uart"}]);
});

test("Git SSH picks the active file repository on entry and keeps a manual selection", async t => {
  const ui = await app(t), {p,click,get} = ui;
  await p.evaluate(() => {mock.gitDirs = ["kernel", "src"];});
  await enterRemote(ui);
  await click("dir", "src");
  await click("file", "src/driver.c");
  await click("git");
  assert.equal(await get("repoPicker").innerText(), "src");
  assert.match(await p.innerText("#gitLogRows"), /Commit src/);
  await click("repoPicker");
  await click("chooseRepo", "0");
  await click("tree");
  await click("git");
  assert.equal(await get("repoPicker").innerText(), "kernel");
  assert.deepEqual(await p.evaluate(() => mock.calls.filter(q => q.op === "history").map(q => q.path)), ["kernel", "src"]);
});

test("Git split keeps diff and log selection distinct while resizing and paging", async t => {
  const {p,open,click,get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.commits = Array.from({length:43}, (_, i) => (i+1).toString(16).padStart(40,"0") + "\t2026-12-22\tTest\tPatch " + i);
  });
  await click("git");
  await click("work");
  assert.equal(await p.locator("[data-layer=work] .chosen").count(), 1);
  await click("stage");
  assert.equal(await p.locator("[data-layer=stage] .chosen").count(), 1);
  const height = () => p.locator("#gitRecent").evaluate(el => el.clientHeight);
  const start = await height();
  await p.press("#gitDivider", "ArrowUp");
  assert.equal(await height(), start + 20);
  await click("moreLog");
  assert.equal(await p.locator("#gitLogRows .gitLogRow").count(), 43);
  await click("recentCommit","41");
  assert.equal(await p.locator(".gitLogRow.chosen").getAttribute("data-value"), "41");
  assert.equal(await p.locator(".gitFile.chosen").count(), 0);
  assert.ok(await get("stage").isVisible());
});

test("Git refuses to stage an unsaved draft or submit with unresolved conflicts", async t => {
  const {p,open,click,get} = await app(t);
  await open();
  await click("file","a.c");
  await p.keyboard.type("not yet saved");
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".":[{state:"MM",name:"a.c"},{state:"UU",name:"conflict.c"}]};
  });
  await click("git");
  await click("stageFiles","0,0");
  assert.match(await p.innerText("#toast"), /先保存/);
  await p.fill("#gitMessage","resolve");
  assert.match(await p.innerText("#gitList"), /未解决冲突/);
  assert.ok(await get("commitStaged").isDisabled());
  await p.press("#gitMessage","Control+Enter");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.expected).length), 0);
});

test("Git SSH reopening a cached workspace refreshes without clicking Git", async t => {
  const ui = await remoteFileTree(t, ["/boardA", "/boardB"]), {p,click} = ui;
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  await p.evaluate(() => {mock.gitHistory = ["e".repeat(40) + "\t2026-12-22\tLin\tNew work"];});
  await click("projects");
  await chooseProjectPath(p, '/boardA');
  await p.waitForFunction(() => mock.calls.filter(q=>q.root==="/boardA" && q.op==="history").length === 2);
  await click("git");
  assert.match(await p.innerText("#gitLogRows"), /New work/);
});

test("Git SSH a nested file save checks ownership before attaching the change to the parent", async t => {
  const ui = await app(t), {p,click} = ui;
  await p.evaluate(() => {mock.gitDirs=["."]; mock.gitStatus={".":[]};});
  await enterRemote(ui);
  await click("dir","src");
  await click("file","src/driver.c");
  await p.keyboard.type("saved");
  await p.evaluate(() => {mock.nestedOnSave = true;});
  await p.keyboard.press("Control+s");
  await p.waitForFunction(()=>mock.calls.filter(q=>q.op==="repos").length===2);
  assert.equal(await p.evaluate(()=>mock.calls.find(q=>q.file==="src/driver.c")?.verifyOwner),true);
  await click("git");
  assert.match(await p.innerText("#repo-0"), /driver\.c/);
});

test("Git history wheel scrolls a bounded list without moving the changes or editor", async t => {
  const {p, open, click} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.commits = Array.from({length:43}, (_,i) => (100+i).toString(16).padStart(40,"0") + "\t2026-12-22\tLin\tPatch " + i);
  });
  await click("file","a.c");
  await click("git");
  const log = p.locator("#gitLogRows");
  const metrics = await log.evaluate(el => [el.clientHeight, el.scrollHeight, el.closest("#gitRecent").clientHeight]);
  assert.ok(metrics[0] < metrics[2] && metrics[0] < metrics[1], "history viewport, content, pane " + metrics);
  await p.locator(".gitLogRow").nth(1).hover();
  await p.mouse.wheel(0,520);
  await p.waitForFunction(() => document.querySelector("#gitLogRows").scrollTop > 0);
  assert.deepEqual(await p.evaluate(() => [document.querySelector(".gitUpper").scrollTop,
    document.querySelector("#gitList").scrollTop, monaco.editor.getEditors()[0].getScrollTop()]), [0,0,0]);
});

test("Git history source is available for a commit with a text patch", async t => {
  const {p,open,click,get,current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitShow = "commit abc\n\ndiff --git a/a.c b/a.c\n--- a/a.c\n+++ b/a.c\n@@ -2 +2 @@\n-old\n+int line2;\n";
  });
  await click("git");
  await click("recentCommit","0");
  assert.equal(await get("gitSource").count(),1);
  assert.doesNotMatch(await p.innerText("#crumb"), /只读快照/);
  assert.ok(await p.evaluate(() => monaco.editor.getEditors()[0].getRawOptions().readOnly));
  await click("gitSource");
  assert.equal(await current(),"kernel/a.c");
  assert.match(await p.innerText("#status"), /行 2，列 1/);
});

test("Git history wheel loads the next page once, preserves the tip and leaves the current selection alone", async t => {
  const {p, open, click, hold, waiting, release} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.commits = Array.from({length:55}, (_,i) => (100+i).toString(16).padStart(40,"0") + "\t2026-12-22\tLin\tPatch " + i);
  });
  await click("git");
  await click("recentCommit","1");
  await hold("older",{op:"history",skip:40});
  await p.evaluate(()=>mock.commits.unshift("a".repeat(40)+"\t2026-12-23\tLin\tNewer"));
  const log = p.locator("#gitLogRows");
  await log.hover();
  await p.mouse.wheel(0,2900);
  await waiting("older");
  const top = await log.evaluate(el => el.scrollTop);
  await p.mouse.wheel(0,150);
  await release("older");
  assert.equal(await log.locator(".gitLogRow").count(),55);
  assert.equal(await log.evaluate(el => el.scrollTop),top);
  assert.equal(await log.locator(".chosen").getAttribute("data-value"),"1");
  assert.match(await log.locator(".gitLogRow").last().innerText(),/Patch 54/);
  assert.deepEqual(await p.evaluate(()=>mock.calls.filter(q=>q.skip).map(q=>q.tip)),["64".padStart(40,"0")]);
  await p.mouse.wheel(0,1200);
  await p.waitForFunction(() => {
    const log = document.querySelector("#gitLogRows");
    return log.scrollTop + log.clientHeight >= log.scrollHeight - 1;
  });
  await click("recentCommit","54");
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==="show").at(-1).commit),"9a".padStart(40,"0"));
});

async function historyFiles(t) {
  const ui=await app(t), {open,click,p}=ui;
  await open();
  await p.evaluate(()=>{
    mock.gitShow=[
      "commit 123", "Author: Example", "Date: Today", "", "    Multi-file", "---",
      " .../product/Board.mk    |  2 +-",
      " assets/obsolete.bin    | Bin 8 -> 0 bytes",
      " device/a => b/config 1.xml |  2 +-",
      " 3 files changed, 2 insertions(+), 2 deletions(-)", "",
      "diff --git a/vendor/build/target/product/Board.mk b/vendor/build/target/product/Board.mk",
      "index 123..456 100644","--- a/vendor/build/target/product/Board.mk","+++ b/vendor/build/target/product/Board.mk",
      "@@ -2 +2 @@","-old","+int line2;",
      "diff --git a/assets/obsolete.bin b/assets/obsolete.bin","deleted file mode 100644",
      "Binary files a/assets/obsolete.bin and /dev/null differ",
      "diff --git a/device/a/config 1.xml b/device/b/config 1.xml","similarity index 80%",
      "rename from device/a/config 1.xml","rename to device/b/config 1.xml","--- a/device/a/config 1.xml\t","+++ b/device/b/config 1.xml\t",
      "@@ -2,2 +2,2 @@"," int line2;","-old","+int line3;",""
    ].join("\n");
  });
  await click("git");
  await click("recentCommit","0");
  const move = lineNumber => p.evaluate(n=>monaco.editor.getEditors()[0].setPosition({lineNumber:n,column:2}),lineNumber);
  return {...ui,move};
}
test("Git history source follows file sections and shortened stat rows and returns to the cursor", async t => {
  const {p,click,move,current}=await historyFiles(t);
  for (const [row,path,n] of [[30,"device/b/config 1.xml",3],[7,"vendor/build/target/product/Board.mk",2],
                             [9,"device/b/config 1.xml",3],[17,"vendor/build/target/product/Board.mk",2],
                             [29,"device/b/config 1.xml",2]]) {
    await move(row);
    await click("gitSource");
    assert.equal(await current(),"kernel/"+path);
    assert.match(await p.innerText("#status"), new RegExp("行 "+n+"，列 1"));
    await p.keyboard.press("Alt+ArrowLeft");
    assert.match(await p.innerText("#status"), new RegExp("行 "+row+"，列 2"));
  }
  await move(8);
  await click("gitSource");
  assert.match(await p.innerText("#toast"), /没有可跳转|无法跳转|不支持/);
  assert.equal(await p.evaluate(()=>mock.calls.some(q=>q.path?.includes("obsolete"))),false);
});

test("Git history source offers file search in the commit header and keeps drafts on return", async t => {
  const {p,click,move,current}=await historyFiles(t);
  await click("gitSource");
  assert.equal(await p.locator("#gitPopup .gitChoices button").count(),2);
  await p.fill("#gitPopup input","config");
  await p.keyboard.press("Enter");
  assert.equal(await current(),"kernel/device/b/config 1.xml");
  await p.keyboard.type("draft");
  await p.keyboard.press("Alt+ArrowLeft");
  await move(31);
  await click("gitSource");
  assert.match(await p.innerText("#toast"),/草稿/);
  assert.match(await p.innerText("#status"),/行 3，列 6/);
  assert.equal(await p.evaluate(()=>mock.calls.filter(q=>q.op==="read").length),1);
});

test("Git history source matches a shifted line only once and reports a missing working file", async t => {
  const {p,open,click,current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs=["."];
    mock.gitShow="diff --git a/app.c b/app.c\n--- a/app.c\n+++ b/app.c\n@@ -1 +1 @@\n-old\n+init(x[0]);\n";
    mock.longFile="// added later\n// comment\ninit(x[0]);\n";
    mock.deleted="app.c";
  });
  await click("git");
  await click("repoHistory");
  await click("commit","0");
  const title=await current();
  await click("gitSource");
  assert.equal(await current(),title);
  assert.match(await p.innerText("#toast"), /工作区无法打开 app\.c/);
  await p.evaluate(()=>{mock.deleted=null;});
  await click("gitSource");
  assert.equal(await current(),"app.c");
  assert.match(await p.innerText("#status"),/行 3，列 1/);
  await p.keyboard.press("Alt+ArrowLeft");
  assert.equal(await current(),title);
});

test("Git history source refuses links, gitlinks, deleted and invalid paths and patch content imitating a header", async t => {
  const {p,open,click,get} = await app(t);
  await open();
  await p.evaluate(()=>{
    mock.gitShow=["../escape.c",".git/config","/abs","a/../../b","link","sub","deleted"].map(name=>{
      const mode = name==="link" ? "120000" : name==="sub" ? "160000" : "100644";
      return ["diff --git a/file b/file","index abc..def "+mode,"--- a/file",
        name==="deleted"?"+++ /dev/null":"+++ b/"+name,"@@ -1 +1 @@","--- a/file","+++ b/fake.c"].join("\n");
    }).join("\n");
  });
  await click("git");
  await click("recentCommit","0");
  assert.equal(await get("gitSource").count(),0);
  assert.equal(await p.evaluate(()=>mock.calls.some(q=>q.op==="read")),false);
});

test("Git history wheel ignores delayed pages from the previous repository", async t => {
  const {p,open,click,hold,waiting,release}=await app(t);
  await open();
  await p.evaluate(()=>{
    mock.commits=Array.from({length:80},(_,i)=>(i+1).toString(16).padStart(40,"0")+"\t2026-12-22\tLin\tPatch "+i);
  });
  await click("git");
  await hold("page",{op:"history",skip:40});
  await p.locator("#gitLogRows").hover();
  await p.mouse.wheel(0,3500);
  await waiting("page");
  await click("repoPicker");
  await click("chooseRepo","1");
  await release("page");
  assert.equal(await p.locator("#gitLogRows .gitLogRow").count(),40);
  assert.equal(await p.locator("#gitLogRows").evaluate(el=>el.scrollTop),0);
});

test("Git history wheel restores the scroll position separately for cached repositories", async t => {
  const {p,open,click}=await app(t);
  await open();
  await p.evaluate(()=>{
    mock.commits=Array.from({length:31},(_,i)=>(i+1).toString(16).padStart(40,"0")+"\t2026-12-22\tLin\tPatch "+i);
  });
  await click("git");
  const log=p.locator("#gitLogRows"), top=()=>log.evaluate(el=>el.scrollTop);
  await log.hover();
  await p.mouse.wheel(0,380);
  await p.waitForFunction(()=>document.querySelector("#gitLogRows").scrollTop>0);
  const kernel=await top();
  await p.fill("#gitMessage","切换前的草稿");
  await scene(p,"source").click();
  await scene(p,"git").click();
  assert.equal(await top(),kernel);
  assert.equal(await p.inputValue("#gitMessage"),"切换前的草稿");
  await click("repoPicker");
  await click("chooseRepo","1");
  assert.equal(await top(),0);
  await log.hover();
  await p.mouse.wheel(0,690);
  await p.waitForFunction(()=>document.querySelector("#gitLogRows").scrollTop>0);
  const vendor=await top();
  await click("repoPicker");
  await click("chooseRepo","0");
  assert.equal(await top(),kernel);
  await click("repoPicker");
  await click("chooseRepo","1");
  assert.equal(await top(),vendor);
});

const pane = (p, id) => p.locator('[data-pane="' + id + '"]');
const scene = (p, id) => p.locator('#tools [data-drag="' + id + '"]');
const strip = (p, id) => p.locator('.dockStrip[data-drag="' + id + '"]');
test("Git uses one scene entry and one dock header with working refresh", async t => {
  const {p, open, click, get} = await app(t);
  await open();
  assert.equal(await p.locator("#panel").innerText(), "文件");
  assert.equal(await p.locator("#panel [data-action=git]").count(), 0);
  await scene(p,"git").click();
  await get("repoHistory","0").waitFor();
  const header = strip(p,"git");
  assert.equal(await header.locator("[data-dock=tab]").count(), 1);
  assert.equal(await p.locator("#gitPane #panel").count(), 0);
  assert.equal(await p.locator("#gitPane [data-action=refresh]").count(), 0);
  const scans = () => p.evaluate(() => mock.calls.filter(q => q.op === "repos").length);
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  const previous = await scans();
  await header.locator("[data-action=refresh]").click();
  await p.waitForFunction(n => mock.calls.filter(q => q.op === "repos").length > n, previous);
  await click("zoom","git");
  assert.ok(await header.locator("[data-action=refresh]").isVisible());
  await scene(p,"source").click();
  await get("file","a.c").waitFor();
  assert.equal(await p.locator("#panel").innerText(), "文件");
});
async function dragPane(p, from, to, x, y) {
  const a = await from.boundingBox(), b = await to.boundingBox();
  assert(a && b);
  await p.mouse.move(a.x+a.width/2, a.y+a.height/2);
  await p.mouse.down();
  await p.mouse.move(b.x+b.width*x, b.y+b.height*y, {steps:12});
  assert.ok(await p.isVisible("#dropHint"));
  await p.mouse.up();
  assert.ok(!(await p.isVisible("#dropHint")));
}
async function startSplitTerminal(p) {
  await dragPane(p, scene(p,"shell"), pane(p,"source"), .5, .92);
  await p.locator('#bar [data-action=newShell]').click();
}
async function dockThree(p) {
  await dragPane(p, scene(p,"serial"), pane(p,"source"), .92, .5);
  await dragPane(p, scene(p,"shell"), pane(p,"serial"), .5, .88);
}
test("dock nested splits, adjust size, merge and zoom with actual pointer events", async t => {
  const {p, open, click} = await app(t);
  await open(); await click("file","a.c"); await p.keyboard.type("draft");
  await dockThree(p);
  const left = await pane(p,"source").boundingBox();
  const top = await pane(p,"serial").boundingBox();
  const bottom = await pane(p,"shell").boundingBox();
  assert.ok(top.x>left.x && top.y===left.y && Math.abs(left.width-top.width)<2);
  assert.ok(bottom.x===top.x && bottom.y>top.y && bottom.width===top.width);
  const h=p.locator('.dockDivider[data-axis=x]');
  const box=await h.boundingBox();
  await p.mouse.move(box.x+3,box.y+15); await p.mouse.down();
  await p.mouse.move(box.x+88,box.y+15,{steps:6}); await p.mouse.up();
  assert.ok((await pane(p,"source").boundingBox()).width>left.width+80);
  await dragPane(p, strip(p,"shell").locator(".on"),pane(p,"serial"),.55,.5);
  assert.ok(!await pane(p,"serial").isVisible());
  await strip(p,"shell").locator('[data-drag="serial"]').click();
  assert.ok(await pane(p,"serial").isVisible());
  assert.ok(!await pane(p,"shell").isVisible());
  await strip(p,"serial").dblclick();
  assert.ok(!await pane(p,"source").isVisible());
  await strip(p,"serial").dblclick();
  assert.ok(await pane(p,"source").isVisible());
  await click("save");
  assert.match(await p.evaluate(()=>mock.calls.find(q=>q.op==="save").text),/^draft/);
  assert.deepEqual(await p.evaluate(()=>[mock.connections||[],mock.calls.filter(q=>q.op==="start")]),[[],[]]);
  await click("hide","serial"); await click("hide","shell");
  assert.equal(await p.locator(".dockDivider").count(),0);
});
test("dock project layout survives scenes, other roots and reload without starting services",async t=>{
  const {p,open,click}=await app(t);
  await open("/A"); await dockThree(p);
  await scene(p,"serial").click();
  assert.equal(await p.locator("[data-pane]:visible").count(),1);
  await scene(p,"source").click();
  assert.equal(await p.locator("[data-pane]:visible").count(),3);
  await open("/B"); assert.equal(await p.locator("[data-pane]:visible").count(),1);
  await open("/A"); assert.equal(await p.locator("[data-pane]:visible").count(),3);
  await click("file","b.c"); await p.evaluate(()=>window.requestExit());
  await p.reload(); await p.locator(".view-lines").waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),3);
  assert.deepEqual(await p.evaluate(()=>[mock.connections||[],mock.operations||[],mock.calls.filter(q=>q.op==="start")]),[[],[],[]]);
  await p.evaluate(()=>localStorage.setItem('dock.v1.["","/A"]','{"source":{"tabs":["missing"],"active":"missing"}}'));
  await p.reload(); await p.locator('[data-action=file][data-value="a.c"]').waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),1);
});
test("dock two independent logs keep serial text, filters, pause state and the original send target",async t=>{
  const ui=await app(t), {p,open,click,release,waiting}=ui;
  await open(); await dockThree(p);
  await click("ports"); await p.locator("dialog [type=submit]").click();
  await waiting("connect"); await release("connect");
  await click("serialBar");
  await p.fill("#line","设备状态"); await p.selectOption("#eol","LF");
  await p.evaluate(()=>mock.channels[0].onmessage(btoa("uart before\n")));
  await pendingTask(ui);
  await p.fill("#serialFilter","uart");
  await p.fill("#buildFilter","ok");
  await p.locator("#serialPane [data-action=pause]").click();
  await p.evaluate(()=>mock.channels[0].onmessage(btoa("uart after\n")));
  await release("poll");
  assert.match(await p.innerText("#buildPane .logOutput"),/ok/);
  assert.doesNotMatch(await p.innerText("#serialPane .logOutput"),/after/);
  await p.locator("#serialPane [data-action=pause]").click();
  await p.waitForFunction(()=>document.querySelector("#serialPane .logOutput").textContent.includes("uart after"));
  assert.doesNotMatch(await p.innerText("#buildPane .logOutput"),/uart/);
  await click("hide","serial");
  await dragPane(p,scene(p,"serial"),pane(p,"shell"),.5,.1);
  assert.equal(await p.inputValue("#line"),"设备状态");
  assert.equal(await p.inputValue("#serialFilter"),"uart");
  assert.equal(await p.inputValue("#buildFilter"),"ok");
  await click("send");
  assert.deepEqual(await p.evaluate(()=>mock.keys),[[await p.evaluate(()=>mock.connections[0].id),"设备状态\n"]]);
  assert.deepEqual(await p.evaluate(()=>[mock.connections.length,mock.calls.filter(q=>q.op==="start").length]),[1,1]);
});
test("dock cancelled gesture is inert and stale file or port responses cannot take over",async t=>{
  const {p,open,hold,waiting,click,release}=await app(t);
  await open(); await click("file","a.c");
  const nav=scene(p,"serial");
  await nav.hover();await p.mouse.down();await p.mouse.move(1230,340,{steps:8});
  assert.ok(await p.isVisible("#dropHint"));
  await p.keyboard.press("Escape");await p.mouse.up();
  assert.ok(!await pane(p,"serial").isVisible());
  await hold("late",{op:"read",path:"b.c"});await click("file","b.c");await waiting("late");
  await dragPane(p,nav,pane(p,"source"),.9,.5);
  await release("late");
  assert.match(await p.innerText("#crumb"),/a.c/);
  await p.evaluate(()=>mock.holdPorts=true);await click("ports");await waiting("ports");
  await click("hide","serial");await release("ports");
  assert.ok(!await p.isVisible("dialog"));
});
test("dock terminal reconnect is explicit and a live session survives a move and a scene switch",async t=>{
  const {p,open,click,release}=await app(t); await open();await click("file","a.c");
  await dragPane(p,scene(p,"shell"),pane(p,"source"),.5,.92);
  assert.deepEqual(await p.evaluate(()=>mock.connections||[]),[]);
  await click("newShell");await release("connect");await p.keyboard.type("x");
  await dragPane(p,strip(p,"shell").locator(".on"),pane(p,"source"),.92,.5);
  const r=await pane(p,"shell").boundingBox(), source=await pane(p,"source").boundingBox();
  assert.ok(r.x>source.x && Math.abs(r.y-source.y)<1);
  await scene(p,"serial").click();await scene(p,"source").click();
  await p.locator(".xterm-helper-textarea").focus();await p.keyboard.type("y");
  const id=await p.evaluate(()=>mock.connections[0].id);
  assert.deepEqual(await p.evaluate(()=>mock.keys),[[id,"x"],[id,"y"]]);
  assert.equal(await p.evaluate(()=>mock.connections.length),1);
});


test("dock restored Git beside source keeps code visible, draft stable and previews reachable",async t=>{
  const {p,open,click}=await app(t);
  await open(); await p.evaluate(()=>mock.gitDirs=["."]);
  await click("file","a.c");
  await dragPane(p,scene(p,"git"),pane(p,"source"),.91,.45);
  await p.locator("#gitMessage").waitFor();
  await p.fill("#gitMessage","驱动修改");
  await p.evaluate(()=>mock.msg=document.querySelector("#gitMessage"));
  await dragPane(p,scene(p,"serial"),pane(p,"source"),.5,.9);
  assert.ok(await p.evaluate(()=>mock.msg===document.querySelector("#gitMessage") && mock.msg.value==="驱动修改"));
  await click("zoom","git");await click("work");
  await p.waitForFunction(()=>document.querySelector(".view-lines")?.textContent.replace(/\s/g,"").includes("workingdelta"));
  assert.ok(await pane(p,"source").isVisible());
  await click("tab","0");
  await p.evaluate(()=>window.requestExit());await p.reload();
  await p.locator(".view-lines").waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),3);
  assert.ok(await pane(p,"git").isVisible());
});
test("dock theme, keyboard layout controls and narrow window preserve input visibility",async t=>{
  const ui=await app(t),{p,click,release}=ui;
  await p.setViewportSize({width:860,height:560});
  await startSerial(ui); await release("connect");
  await dragPane(p, scene(p,"serial"), pane(p,"source"), .94, .5);
  await click("palette");
  assert.ok(await p.evaluate(()=>document.body.classList.contains("ocean")));
  await click("serialBar");
  await p.fill("#line","串口草稿");
  const divider=p.locator(".dockDivider");
  await divider.focus(); await p.keyboard.press("ArrowRight");
  assert.equal(await divider.getAttribute("aria-valuenow"),"54");
  for (const selector of ["#line","#eol","#send button","#serialFilter","#tools [data-drag=shell]"]) {
    assert.ok(await p.locator(selector).evaluate(e=>{
      const r=e.getBoundingClientRect(), box=e.closest("[data-pane],nav").getBoundingClientRect();
      return r.width>0 && r.left>=box.left && r.right<=box.right && r.bottom<=box.bottom;
    }),selector);
  }
  await click("theme");
  assert.equal(await p.inputValue("#line"),"串口草稿");
});
test("dock outside window, return live serial by closing popup and preserve draft without a new connection",async t=>{
  const ui=await app(t),{p,click,release}=ui;
  await startSerial(ui);await release("connect");
  await click("serialBar");
  await p.fill("#line","before");
  const ready=p.waitForEvent("popup");
  await strip(p,"serial").locator(".on").hover();
  await p.mouse.down(); await p.mouse.move(1400,460,{steps:10}); await p.mouse.up();
  const pop=await ready;
  pop.setDefaultTimeout(3000);
  await pop.locator("#line").waitFor();
  assert.equal(await pop.inputValue("#line"),"before");
  await pop.fill("#line","after");
  await p.evaluate(()=>mock.channels[0].onmessage(btoa("window uart\n")));
  await pop.waitForFunction(()=>document.querySelector(".serialTerm .xterm-rows")?.textContent.includes("window uart"));
  await click("palette");
  assert.ok(await pop.evaluate(()=>document.body.classList.contains("ocean")));
  await pop.close();
  await p.locator("#line").waitFor();
  assert.equal(await p.inputValue("#line"),"after");
  assert.deepEqual(await p.evaluate(()=>[mock.connections.length,mock.keys||[]]),[1,[]]);
});

test("serial defaults to interactive xterm console with direct typing, control keys and filter-on-demand", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await startSerial(ui);
  await release("connect");
  assert.equal(await p.isVisible("#serialPane .serialTerm"), true);
  assert.equal(await p.isVisible("#send"), false);
  assert.equal(await p.isVisible("#serialPane .logAside"), true);
  assert.equal(await p.locator("#serialPane .portDetail").count(), 0);
  assert.equal(await p.locator('#serialPane [data-action="serialMode"]').count(), 0);
  await p.keyboard.type("ls");
  await p.keyboard.press("Tab");
  await p.keyboard.press("Enter");
  await p.keyboard.press("Control+c");
  const id = await p.evaluate(() => mock.connections[0].id);
  const sent = await p.evaluate(() => (mock.keys || []).map(([, text]) => text).join(""));
  assert.equal(sent, "ls\t\r\x03");
  assert.ok(await p.evaluate((connId) => mock.keys.every(([k]) => k === connId), id));
  await p.evaluate(() => mock.channels[0].onmessage(btoa("\x1b[32mconsole:/ #\x1b[0m ok\nkernel panic: camera error\n")));
  await p.waitForFunction(() => document.querySelector("#serialPane .serialTerm .xterm-rows")?.textContent.includes("console:/ #"));
  await p.fill("#serialFilter", "panic");
  assert.equal(await p.isVisible("#serialPane .logOutput"), true);
  assert.equal(await p.isVisible("#serialPane .serialTerm"), false);
  await p.waitForFunction(() => document.querySelector("#serialPane .logOutput .logError")?.textContent.includes("kernel panic"));
  await click("clearSerialFilter");
  assert.equal(await p.inputValue("#serialFilter"), "");
  assert.equal(await p.isVisible("#serialPane .serialTerm"), true);
  await click("serialClear");
  await p.waitForFunction(() => !document.querySelector("#serialPane .serialTerm .xterm-rows")?.textContent.includes("console:/ #"));
  await p.fill("#serialFilter", "panic");
  assert.match(await p.innerText("#serialPane .logOutput"), /kernel panic/);
  await p.focus("#serialFilter");
  await p.keyboard.press("Escape");
  assert.equal(await p.isVisible("#serialPane .serialTerm"), true);
});

test("serial read-only lock, cross-project terminal confirm, one-click reconnect and custom quick commands", async t => {
  const ui = await app(t), { p, click, open, release } = ui;
  await startSerial(ui);
  await release("connect");
  await click("serialLock");
  assert.match(await p.innerText("#serialPane .logState"), /只读/);
  await p.locator("#serialPane .serialTerm .xterm-helper-textarea").focus();
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => mock.keys || []), []);
  await click("serialLock");
  await p.keyboard.type("a");
  assert.equal(await p.evaluate(() => mock.keys.map(([, text]) => text).join("")), "a");
  await open("/boardB");
  await click("serial");
  await p.locator("#serialPane .serialTerm .xterm-helper-textarea").focus();
  await p.keyboard.type("b");
  assert.match(await p.innerText("dialog"), /boardA.*TEST-1/);
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(() => mock.keys.map(([, text]) => text).join("")), "a");
  await p.locator("#serialPane .serialTerm .xterm-helper-textarea").focus();
  await p.keyboard.type("b");
  await p.locator("dialog button[type=submit]").click();
  await p.keyboard.type("c");
  assert.equal(await p.evaluate(() => mock.keys.map(([, text]) => text).join("")), "abc");
  assert.equal(await p.isVisible("#serialPane .logAside"), true);
  await p.locator('#serialPane [data-action="runSerial"]').first().click();
  assert.equal(await p.evaluate(() => mock.keys.map(([, text]) => text).join("")), "abcdmesg | grep -i camera\r");
  await click("addSerialCmd");
  await p.fill('dialog [name="cmd"]', "logcat -d");
  await p.locator("dialog button[type=submit]").click();
  await p.locator('#serialPane [data-action="runSerial"][data-value="logcat -d"]').click();
  assert.match(await p.evaluate(() => mock.keys.map(([, text]) => text).join("")), /logcat -d\r$/);
  await p.evaluate(() => mock.channels[0].onmessage(""));
  assert.equal(await p.isVisible('#serialPane [data-action="serialReconnect"]'), true);
  await click("serialReconnect");
  await release("connect");
  assert.equal(await p.isVisible('#serialPane [data-action="serialReconnect"]'), false);
  await p.keyboard.type("z");
  const lastId = await p.evaluate(() => mock.connections.at(-1).id);
  assert.deepEqual(await p.evaluate(() => mock.keys.at(-1)), [lastId, "z"]);
});

test("serial inline quick-connect and triple-click drag from xterm into temporary scratchpad", async t => {
  const ui = await app(t), { p, click, release } = ui;
  await p.evaluate(() => { mock.extraPort = true; });
  await scene(p, "serial").click();
  await p.waitForFunction(() => document.querySelector("#serialPort")?.value === "TEST-1");
  assert.equal(await p.locator("dialog[open]").count(), 0);
  assert.equal(await p.isVisible("#serialScratch"), true);
  await p.selectOption("#serialPort", "TEST-2");
  await p.fill("#serialBaud", "921600");
  await click("serialQuickConnect");
  await release("connect2");
  assert.equal(await p.locator("dialog[open]").count(), 0);
  assert.equal(await p.isVisible("#serialPane .serialTerm"), true);
  assert.match(await p.innerText("#serialPane .logState"), /TEST-2.*921600/);
  await p.evaluate(() =>
    mock.channels[0].onmessage(
      btoa("12-24 16:59:52.336 LocSvc_HIDL_Gnss: first clue\n12-24 16:59:52.400 LocSvc_IzatApiV02: second clue\n"),
    ),
  );
  await p.waitForFunction(() =>
    document.querySelector("#serialPane .serialTerm .xterm-rows")?.textContent.includes("second clue"),
  );
  const screen = await p.locator("#serialPane .serialTerm .xterm-screen").boundingBox();
  const pad = await p.locator("#serialScratch").boundingBox();
  // Triple-click first line in xterm, then drag that selected line into the bottom-right notepad
  const line1X = screen.x + 80, line1Y = screen.y + 10;
  await p.mouse.click(line1X, line1Y, { clickCount: 3 });
  await p.mouse.move(line1X, line1Y);
  await p.mouse.down();
  await p.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2, { steps: 8 });
  await p.mouse.up();
  assert.match(await p.inputValue("#serialScratch"), /LocSvc_HIDL_Gnss: first clue/);
  // Triple-click second line and drag into notepad -> appends on a new line
  const line2Y = screen.y + 30;
  await p.mouse.click(line1X, line2Y, { clickCount: 3 });
  await p.mouse.move(line1X, line2Y);
  await p.mouse.down();
  await p.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 2, { steps: 8 });
  await p.mouse.up();
  const lines = (await p.inputValue("#serialScratch")).split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /first clue/);
  assert.match(lines[1], /second clue/);
  // Notepad is freely editable and clearable
  await p.locator("#serialScratch").focus();
  await p.keyboard.type("\nmy note");
  assert.match(await p.inputValue("#serialScratch"), /my note/);
  await click("clearSerialScratch");
  assert.equal(await p.inputValue("#serialScratch"), "");
});
test("dock floating source retains its model, edit position and undo history",async t=>{
  const {p,open,click}=await app(t);await open();await click("file","a.c");
  await dragPane(p,scene(p,"shell"),pane(p,"source"),.9,.5);
  const ready=p.waitForEvent("popup");
  await strip(p,"source").locator("[data-dock=out]").click();
  const pop=await ready;
  pop.setDefaultTimeout(3200);
  await pop.locator(".view-lines").click();await pop.keyboard.press("Control+Home");
  await pop.keyboard.type("draft");
  await pop.waitForFunction(()=>document.querySelector("#tabs .dirtyMark"));
  await pop.locator("[data-action=dockBack]").click({noWaitAfter:true});
  await p.locator(".view-lines").waitFor();
  await p.bringToFront();
  await p.waitForFunction(()=>document.querySelector(".view-lines").textContent.startsWith("draft//"));
  await p.locator(".view-lines").click();
  await p.keyboard.press("Control+z");
  await p.locator("#tabs .dirtyMark").waitFor({state:"detached"});
  await p.waitForFunction(() => document.querySelector(".view-lines")?.textContent?.startsWith("//"));
  assert.ok((await p.locator(".view-lines").textContent()).startsWith("//"));
});

test("dock changing the host while keeping the same root uses a different layout", async t=>{
  const {p,open}=await app(t);
  await open("/same"); await dockThree(p);
  await p.evaluate(()=>localStorage.setItem("lastProject",JSON.stringify({host:"lab-a",root:"/same",name:"board"})));
  await p.reload();
  await p.locator('[data-action=file][data-value="a.c"]').waitFor();
  assert.match(await p.innerText("#top"),/lab-a/);
  assert.equal(await p.locator("[data-pane]:visible").count(),1);
  await open("/same");
  assert.equal(await p.locator("[data-pane]:visible").count(),3);
});
test("dock does not restore obsolete build tabs or re-run a finished task", async t=>{
  const ui=await app(t),{p,open,release}=ui;
  await open(); await pendingTask(ui); await release("poll");
  await p.waitForFunction(()=>document.querySelector("#buildPane .logOutput").textContent.includes("ok"));
  await p.evaluate(()=>localStorage.setItem('dock.v1.["","/boardA"]',JSON.stringify({
    source:{axis:"x",ratio:.5,a:{tabs:["source"],active:"source"},b:{tabs:["build"],active:"build"}}
  })));
  await p.reload();
  await p.locator('[data-action=file]').first().waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),1);
  assert.ok(await pane(p,"source").isVisible());
  assert.equal(await p.evaluate(()=>mock.calls.some(q=>["start","poll"].includes(q.op))),false);
  assert.equal(await p.evaluate(()=>JSON.parse(localStorage.tasks)[0].code),0);
});
test("dock floating Git previews in the main editor and returns its draft on close", async t=>{
  const {p,open,click}=await app(t);
  await open();await p.evaluate(()=>mock.gitDirs=["."]);
  await click("file","a.c");await scene(p,"git").click();
  await p.fill("#gitMessage","保存草稿");
  const ready=p.waitForEvent("popup");
  await strip(p,"git").locator("[data-dock=out]").click();
  const pop=await ready;pop.setDefaultTimeout(3000);
  await pop.locator(".floatTitle [data-action=refresh]").waitFor();
  assert.equal(await pop.locator("#panel:visible").count(), 0);
  await pop.locator("[data-action=branchPicker]").first().click();
  await pop.locator("#gitPopup input").waitFor();
  await pop.keyboard.press("Escape");
  await pop.locator("#gitMessage").focus();
  await pop.locator("[data-action=work]").first().click();
  await p.waitForFunction(()=>document.querySelector(".view-lines").textContent.replace(/\s/g,"").includes("workingdelta"));
  await pop.close();
  await p.locator("#gitMessage").waitFor();
  assert.equal(await p.inputValue("#gitMessage"),"保存草稿");
});

test("dock quick reopen reuses a saved serial split after hiding the serial scene", async t=>{
  const ui=await app(t), {p,click,open,release}=ui;
  await open();
  await dragPane(p,scene(p,"serial"),pane(p,"source"),.94,.5);
  await click("ports");await p.locator("dialog [type=submit]").click();
  await release("connect");await scene(p,"serial").click();
  await click("hide","serial");await click("serial");
  assert.equal(await p.locator(".dockStrip[data-drag=serial]").count(),1);
  assert.equal(await p.locator(".dockDivider").count(),1);
  assert.equal(await p.locator(".dockDivider").getAttribute("data-axis"),"x");
  assert.equal(await p.evaluate(()=>mock.connections.length),1);
});

test("Git latency marks pending clicks, shares A-B-A, refreshes mutable diffs and clears on scan", async t => {
  const { p, open, click, get, hold, waiting, release, current } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.commits = ["a","b"].map(id => id.repeat(40) + "\t2026-12-24\tDev\t" + id);
  });
  await click("git");
  const calls = op => p.evaluate(op => mock.calls.filter(q => q.op === op).length, op);
  await hold("first", {op:"show"});
  await click("recentCommit","0");
  await waiting("first");
  assert.equal(await get("recentCommit","0").getAttribute("aria-busy"), "true");
  await click("recentCommit","1");
  assert.match(await current(), /bbbbbbbb/);
  assert.equal(await get("recentCommit","0").getAttribute("aria-busy"), null);
  await click("recentCommit","0");
  assert.equal(await calls("show"), 2);
  await release("first");
  assert.match(await current(), /aaaaaaaa/);
  await click("recentCommit","1");
  assert.equal(await calls("show"), 2);
  await click("work");
  const patch = await p.evaluate(() => {
    mock.gitDiff = "+added\n-deleted";
    return monaco.editor.getEditors()[0].getModel().id;
  });
  await click("work");
  assert.equal(await calls("diff"), 2);
  assert.deepEqual(await p.evaluate(() => {
    const m = monaco.editor.getEditors()[0].getModel();
    return [m.id, m.getValue(), m.getAllDecorations().filter(d => d.options.className?.startsWith("gitDiff")).length];
  }), [patch, "+added\n-deleted", 2]);
  await click("recentCommit","1");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getModel().getAllDecorations()
    .some(d => d.options.className?.startsWith("gitDiff"))), false);
  await click("refresh");
  await click("recentCommit","1");
  assert.equal(await calls("show"), 3);
});

test("Git large commit reopens without a second show and highlights only near the viewport", async t => {
  const {p,open,click,get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.commits = ["a","b"].map(id => id.repeat(40) + "\t2026-12-24\tDev\t" + id);
    mock.gitShow = "diff --git a/a.c b/a.c\n--- a/a.c\n+++ b/a.c\n@@ -1,44000 +1,44000 @@\n" +
      ("-" + "a".repeat(42) + "\n+" + "b".repeat(42) + "\n").repeat(43999) + "-old\n+unique_last_line\n";
  });
  await click("git");
  await click("recentCommit","0");
  await get("gitSource").waitFor();
  await p.evaluate(() => { mock.gitShow = "small"; });
  await click("recentCommit","1");
  await click("recentCommit","0");
  assert.equal(await p.evaluate(() => mock.calls.filter(q=>q.op==="show").length), 2);
  const state = () => p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0], m = ed.getModel();
    const marks = m.getAllDecorations().filter(d => d.options.className?.startsWith("gitDiff"));
    return [m.getLineCount(), marks.length, marks[0]?.range.startLineNumber, marks.at(-1)?.range.endLineNumber];
  });
  const [lines, count, start] = await state();
  assert.equal(lines, 88005);
  assert.ok(count > 0 && count < 1000);
  assert.equal(start, 4);
  await p.keyboard.press("Control+f");
  await p.locator(".find-widget :focus").fill("unique_last_line");
  await p.waitForFunction(() => monaco.editor.getEditors()[0].getPosition().lineNumber === 88004);
  await p.keyboard.press("Escape");
  await p.waitForFunction(() => monaco.editor.getEditors()[0].getModel().getLineDecorations(88004)
    .some(d=>d.options.className==="gitDiffAddedLine"));
  const [,lastCount, first, end] = await state();
  assert.ok(first > 87000 && lastCount < 1000);
  assert.equal(end, 88004);
  await click("recentCommit","1");
  assert.equal((await state())[1], 0);
});

test("Git latency keeps branch snapshots short lived and scoped to a repository", async t => {
  const {p, open, click} = await app(t);
  await open();
  await click("git");
  await p.clock.setFixedTime(new Date("2026-01-01T00:00:00Z"));
  const list = async () => {
    await click("branchPicker");
    await p.locator("#gitPopup [data-branch]").first().waitFor();
    await p.press("#gitPopup input", "Escape");
    return p.evaluate(() => mock.calls.filter(q => q.op === "branches").map(q => q.path));
  };
  await list();
  assert.deepEqual(await list(), ["kernel"]);
  await p.clock.setFixedTime(new Date("2026-01-01T00:00:06Z"));
  assert.deepEqual(await list(), ["kernel","kernel"]);
  await click("repoPicker");
  await click("chooseRepo", "1");
  assert.deepEqual(await list(), ["kernel","kernel","vendor"]);
});

test("Git latency bounds a thousand-repository overview and searches outside the current page", async t => {
  const {p,click,get} = await gitBatchApp(t, 1000);
  await p.evaluate(() => {
    mock.gitStatus = Object.fromEntries(mock.gitDirs.map(name => [name, []]));
    mock.gitStatus.repo999 = [{state:" M",name:"uart.c",old:""}];
  });
  await click("git");
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  await click("gitOverview");
  const rows = p.locator("#gitRepos .gitRepo");
  assert.equal(await rows.count(), 32);
  await click("gitPage","1");
  assert.equal(await rows.first().getAttribute("id"), "repo-32");
  await click("gitPage","-1");
  assert.equal(await rows.first().getAttribute("id"), "repo-0");
  await p.fill("#gitRepoFilter", "REPO999");
  assert.equal(await rows.count(), 1);
  assert.match(await rows.innerText(), /uart\.c/);
  await p.fill("#gitRepoFilter", "");
  await click("gitFilter");
  assert.equal(await rows.count(), 1);
  await rows.locator("[data-action=chooseRepo]").click();
  assert.match(await get("repoPicker").innerText(), /repo999/);
});

test("Git external edits appear on returning to an open SSH panel without losing the draft", async t => {
  const ui = await app(t), { p, click, get } = ui;
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".": [{name:".gitignore", state:" M"}]};
  });
  await enterRemote(ui);
  await click("git");
  await get("work", "0,0").waitFor();
  await p.fill("#gitMessage", "网络调整");
  await p.clock.setFixedTime(new Date(Date.now() + 5000));
  const start = await p.evaluate(() => {
    mock.gitStatus["."] = [...mock.gitStatus["."], {name:"frameworks/base/ConnectivityService.java", state:" M"}];
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    return mock.calls.filter(q => q.op === "repos" || q.op === "history").length;
  });
  await p.locator(".gitChanges").getByText("ConnectivityService.java", {exact:false}).first().waitFor({timeout:2000});
  assert.equal(await p.inputValue("#gitMessage"), "网络调整");
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "repos" || q.op === "history").length), start);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op === "status" && q.trackedOnly === false).length), 2);
});

test("Git external edits refresh only the selected foreground checkout and recheck on panel entry", async t => {
  const { p, open, click, get } = await app(t);
  await p.clock.install();
  await p.reload();
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["kernel","vendor"];
    mock.gitStatus = {kernel:[], vendor:[]};
  });
  await click("git");
  await p.locator(".gitClean").waitFor();
  await p.evaluate(() => { mock.gitStatus.kernel = [{name:"outside.c", state:"??"}]; });
  await p.clock.fastForward(20000);
  await p.locator(".gitChanges").getByText("outside.c").waitFor();
  const paths = () => p.evaluate(() => mock.calls.filter(q => q.op === "status").map(q => q.path));
  assert.deepEqual(await paths(), ["kernel","vendor","kernel"]);
  await click("tree");
  await p.evaluate(() => { mock.gitStatus.kernel = [{name:"hidden.c", state:" M"}]; });
  await p.clock.fastForward(30000);
  assert.equal((await paths()).length, 3);
  await click("git");
  await get("work").waitFor();
  assert.match(await p.innerText(".gitChanges"), /hidden\.c/);
  assert.deepEqual(await paths(), ["kernel","vendor","kernel","kernel"]);
});

test("Git external edits cannot replace a newer stage result or block staging", async t => {
  const {p, open, click, get, hold, waiting, release} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".":[{state:" M",name:"a.c"}]};
    mock.gitWrites = [{op:"stageFiles",items:[{state:"M ",name:"a.c"}]}];
  });
  await click("git");
  await get("stageFiles").waitFor();
  await hold("background",{op:"status",interactive:false});
  await p.clock.setFixedTime(new Date(Date.now() + 5000));
  await p.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waiting("background");
  assert.ok(await get("stageFiles").isEnabled());
  await click("stageFiles");
  await p.locator("[data-action=unstageFiles]:enabled").first().waitFor();
  await p.evaluate(() => { mock.gitStatus["."] = []; });
  await release("background");
  assert.ok(await get("unstageFiles").isEnabled());
  assert.equal(await get("stage").count(), 1);
});

test("Git external edits keep the old list read-only when an automatic check fails", async t => {
  const {p, open, click, get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".":[{state:" M",name:"old.c"}]};
  });
  await click("git");
  await get("stageFiles").waitFor();
  await p.clock.setFixedTime(new Date(Date.now() + 5000));
  await p.evaluate(() => {
    mock.gitError = {op:"status",message:"disconnected"};
    window.dispatchEvent(new Event("focus"));
  });
  await get("retry").waitFor();
  assert.match(await p.innerText(".gitChanges"), /自动核对工作区失败.*disconnected/);
  assert.match(await p.innerText(".gitChanges"), /old\.c/);
  assert.ok(await get("stageFiles").isDisabled());
  await p.evaluate(() => {
    mock.gitError = null;
    mock.gitStatus["."] = [{state:" M",name:"new.c"}];
  });
  await click("retry");
  await p.locator(".gitChanges").getByText("new.c").waitFor();
  assert.ok(await get("stageFiles").isEnabled());
});

test("Git feedback shows unsaved, saving and provisional changes before a full local status", async t => {
  const {p, open, click, get, hold, waiting, release} = await app(t);
  await open();
  await p.evaluate(() => { mock.gitDirs=["."]; mock.gitStatus={".":[]}; });
  await click("file","a.c");
  await click("git");
  await p.locator("#gitMessage").waitFor();
  await p.locator("#tabs .tab.on [data-action=tab]").click();
  await p.keyboard.type("modified");
  assert.match(await p.innerText("#gitDraftHint"), /未保存.*a\.c/);
  assert.equal(await get("stageFiles").count(), 0);
  await hold("save",{op:"save"});
  await hold("all",{op:"status",trackedOnly:false});
  await p.keyboard.press("Control+s");
  await waiting("save");
  assert.match(await p.innerText("#gitDraftHint"), /正在保存.*a\.c/);
  await p.evaluate(() => { mock.gitStatus["."]=[{name:"a.c",state:" M"}]; });
  await release("save");
  await waiting("all");
  assert.equal(await p.innerText("#gitDraftHint"), "");
  assert.match(await p.innerText(".gitChanges"), /已保存.*a\.c/);
  assert.ok(await get("stageFiles").isDisabled());
  await release("all");
  assert.ok(await get("stageFiles").isEnabled());
});

test("Git feedback immediately shows a labelled snapshot and rechecks work and stage independently", async t => {
  const {p, open, click, hold, waiting, release, get} = await app(t);
  await open();
  await click("git");
  const text = () => p.evaluate(() => monaco.editor.getEditors()[0].getValue());
  await click("work");
  await click("stage");
  assert.equal(await text(), "staged delta");
  await hold("work",{op:"diff",stage:false});
  await click("work");
  await waiting("work");
  assert.equal(await text(), "working delta");
  assert.match(await p.innerText("#gitSnapshot"), /核对中/);
  assert.equal(await get("gitSource").count(),0);
  await p.evaluate(() => { mock.gitDiff="external change"; });
  await release("work");
  assert.equal(await text(), "external change");
  assert.equal(await p.locator("#gitSnapshot").count(),0);
  await hold("stage",{op:"diff",stage:true});
  await click("stage");
  await waiting("stage");
  assert.equal(await text(), "staged delta");
  await p.evaluate(() => { mock.gitError={op:"diff",message:"disconnected"}; });
  await release("stage");
  assert.match(await p.innerText("#gitSnapshot"), /未核实/);
  assert.match(await p.innerText("#toast"), /disconnected/);
});

test("Git feedback updates staged row after acknowledgement before slow whole-tree verification", async t => {
  const {p, open, click, hold, waiting, release, get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs=["."];
    mock.gitStatus={".":[{state:" M",name:"a.c"}]};
    mock.gitWrites=[{op:"stageFiles",items:[{state:"M ",name:"a.c"}]}];
  });
  await click("git");
  await hold("adding",{op:"stageFiles"});
  await hold("full",{op:"status",trackedOnly:false});
  await click("stageFiles");
  await waiting("adding");
  assert.match(await p.innerText(".gitChanges"), /正在暂存.*a\.c/);
  assert.equal(await get("stage").count(),0);
  await release("adding");
  await waiting("full");
  assert.ok(await get("stage").isVisible());
  assert.ok(await get("unstageFiles").isDisabled());
  await release("full");
  assert.ok(await get("unstageFiles").isEnabled());
});

test("Git feedback shares an in-flight hover with a click without navigating on hover", async t => {
  const {p, open, click, hold, waiting, release, get, current} = await app(t);
  await open();
  await click("file","a.c");
  await click("git");
  await hold("hover",{op:"diff",prefetch:true});
  await get("work").hover();
  await waiting("hover");
  assert.equal(await current(), "a.c");
  await click("work");
  await release("hover");
  assert.match(await current(), /未暂存/);
  assert.equal(await p.evaluate(() => mock.calls.filter(q => q.op==="diff").length),1);
});

test("Git feedback a second save during verification invalidates the previous full status", async t => {
  const {p,open,click,hold,waiting,release,get} = await app(t);
  await open();
  await p.evaluate(() => { mock.gitDirs=["."]; mock.gitStatus={".":[]}; });
  await click("file","a.c");
  await click("git");
  await p.locator(".gitClean").waitFor();
  await p.locator("#tabs .tab.on [data-action=tab]").click();
  await p.keyboard.type("first");
  await p.evaluate(() => { mock.gitStatus["."]=[{name:"a.c",state:" M"}]; });
  await hold("first",{op:"status",trackedOnly:false});
  await p.keyboard.press("Control+s");
  await waiting("first");
  await p.keyboard.type("second");
  await hold("second",{op:"status",trackedOnly:false});
  await p.keyboard.press("Control+s");
  await p.waitForFunction(()=>mock.calls.filter(q=>q.op==="save").length===2);
  await release("first");
  await waiting("second");
  assert.ok(await get("stageFiles").isDisabled());
  await p.evaluate(()=>{mock.gitStatus["."]=[];});
  await release("second");
  await p.locator(".gitClean").waitFor();
  assert.equal(await get("stageFiles").count(),0);
});

test("Git file history popup lists scoped commits and opens commit preview", async t => {
  const {p, open, click} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.commits = [
      "1".repeat(40) + "\t2026-12-24\tBob\tfix camera probe",
      "2".repeat(40) + "\t2026-12-20\tAlice\tadd sensor driver",
    ];
    mock.gitShow = "commit " + "1".repeat(40) + "\ndiff --git a/a.c b/a.c\n@@ -1,1 +1,1 @@\n-old\n+new\n";
  });
  await click("file", "a.c");
  await p.locator('#crumb [data-action="fileHistory"]').click();
  await p.locator('#gitPopup [data-action="fileHistoryCommit"]').first().waitFor();
  assert.match(await p.innerText("#gitPopup"), /fix camera probe/);
  await p.locator('#gitPopup [data-action="fileHistoryCommit"]').first().click();
  await p.waitForFunction(() => document.querySelector("#crumb")?.textContent?.includes("11111111"));
  assert.equal(await p.evaluate(() => mock.calls.find(q => q.op === "history" && q.file === "a.c")?.file), "a.c");
});

test("Git inline Blame displays current line author and opens commit detail on click", async t => {
  const {p, open, click} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitBlame = {
      commits: [["c".repeat(40), "Carol", "2026-12-22", "tune mipi clock"]],
      lines: [0, 0],
    };
    mock.gitShow = "commit " + "c".repeat(40) + "\ndiff --git a/a.c b/a.c\n@@ -1,1 +1,1 @@\n-a\n+b\n";
  });
  await click("file", "a.c");
  await p.locator('#crumb [data-action="fileBlame"]').click();
  await p.locator('#blameBar .blameHash').waitFor({ state: 'visible' });
  assert.match(await p.innerText("#blameBar"), /cccccccc[\s\S]*Carol[\s\S]*tune mipi clock/);
  await p.locator('#blameBar .blameHash').click();
  await p.waitForFunction(() => document.querySelector("#crumb")?.textContent?.includes("cccccccc"));
});

test("transfer displays verified SHA-256 digest and copy button for single-file artifacts", async t => {
  const {p, click} = await buildWorkspace(t);
  await p.evaluate(() => {
    mock.outputs = [["boot.img", false, 8388608]];
    mock.transferHash = "a1b2c3d4e5f6".padEnd(64, "0");
    mock.browseDir = "D:\\downloads";
  });
  await click("bspFiles", "artifacts");
  await p.locator('.buildFiles [data-action="bspEntry"]').first().click();
  await p.locator('dialog [type=submit]').click();
  await scene(p, "transfer").click();
  await p.locator('.txJob [data-action="transferCopyHash"]').waitFor({ state: 'visible' });
  assert.match(await p.innerText(".txJob .txStat"), /SHA-256 a1b2c3d4e5f6 ✓/);
});

test("source outline lists C functions/structs and jumps to selected line", async t => {
  const {p, open, click} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.longFile = "struct cam_dev {\n  int id;\n};\n\nstatic int cam_probe(void) {\n  return 0;\n}\n";
  });
  await click("file", "a.c");
  await p.locator('#crumb [data-action="outline"]').click();
  await p.locator('#gitPopup [data-action="outlineJump"]').first().waitFor();
  assert.match(await p.innerText("#gitPopup"), /cam_dev[\s\S]*cam_probe/);
  await p.locator('#gitPopup [data-action="outlineJump"]').nth(1).click();
  await p.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("行 5"));
});

test("serial timestamp toggle and custom keyword highlight rules format incoming log lines", async t => {
  const ui = await app(t), {p, release} = ui;
  await startSerial(ui);
  await release("connect");
  await p.locator('[data-action="serialTimestamp"]').click();
  await p.locator('[data-action="serialHighlights"]').click();
  await p.locator('[data-action="serialHighlightPreset"]').click();
  await p.locator('dialog [type=submit]').click();
  await p.evaluate(() => mock.channels[0].onmessage(btoa("camera avc: denied timeout\n")));
  await p.fill("#serialFilter", "camera");
  await p.locator("#serialPane .logOutput mark.hl-red").waitFor({ state: "visible" });
  const text = await p.innerText("#serialPane .logOutput");
  assert.match(text, /^\[\d{1,2}:\d{2}:\d{2}\] camera avc: denied timeout/);
  assert.equal(await p.locator('[data-action="serialTimestamp"]').getAttribute("aria-pressed"), "true");
  assert.equal(await p.innerText("#serialPane .logOutput mark.hl-red"), "avc: denied");
  assert.equal(await p.innerText("#serialPane .logOutput mark.hl-amber"), "timeout");
});

test("diagnostics panel reports active workspaces, models, caches and reclaims idle workspaces", async t => {
  const {p, open, click} = await app(t);
  await open("/boardA");
  await click("file", "a.c");
  await open("/boardB");
  await click("file", "a.c");
  await p.locator('#top [data-action="diagnostics"]').click();
  await p.locator("dialog .diagGrid").waitFor({ state: "visible" });
  const before = await p.innerText("dialog");
  assert.match(before, /2 工程/);
  assert.match(before, /Git 共享缓存/);
  assert.match(before, /操作耗时 · 目录：最近 \d+ ms · 中位 \d+ ms/);
  assert.match(before, /操作耗时 · 读文件：最近 \d+ ms/);
  await p.locator('dialog [type=submit]').click();
  assert.match(await p.innerText("#toast"), /已清理：释放 1 个闲置工程/);
});

test("build collects all diagnostics list, remembers custom command history and cleans finished logs", async t => {
  const ui = await app(t), {p, open, release, current} = ui;
  await open();
  await p.evaluate(() => {
    mock.buildResult = {
      offset: 100,
      chunk: btoa("b.c:3:1: warning: unused\na.c:1:1: error: first\nb.c:2:1: error: second\n"),
      code: 1,
    };
  });
  await pendingTask(ui, "poll");
  await release("poll");
  await p.locator('[data-action="toggleIssues"]').waitFor({ state: "visible" });
  assert.match(await p.innerText('[data-action="toggleIssues"]'), /2 错 \/ 1 警/);
  await p.locator('[data-action="toggleIssues"]').click();
  assert.equal(await p.locator(".issueRow").count(), 3);
  await p.locator('[data-action="filterIssues"]').click();
  assert.equal(await p.locator(".issueRow").count(), 2);
  await p.locator(".issueRow").nth(1).click();
  assert.equal(await current(), "b.c");
  // Reopen custom build dialog and verify remembered command chip
  await scene(p, "build").click();
  await p.locator('#buildPane .logBar [data-action="build"]').click();
  await p.locator('[data-action="pickBuildCmd"]').first().waitFor({ state: "visible" });
  await p.locator('[data-action="pickBuildCmd"]').first().click();
  assert.equal(await p.inputValue('dialog [name="command"]'), "fixture");
  await p.keyboard.press("Escape");
  // Clean finished logs
  await p.locator('[data-action="cleanBuilds"]').click();
  await p.locator('dialog [type=submit]').click();
  await p.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("已清理 1 条"));
  assert.equal(await p.locator(".taskRow").count(), 0);
});

test("serial shows friendly port labels, streams disk recording and auto-reconnects after drop", async t => {
  const ui = await app(t), {p, release} = ui;
  await p.evaluate(() => {
    mock.portLabels = { "TEST-1": "CP210x UART Bridge" };
    mock.saveLogPath = "D:\\logs\\board-boot.log";
  });
  await scene(p, "serial").click();
  await p.waitForFunction(() =>
    document.querySelector("#serialPort option")?.textContent?.includes("CP210x UART Bridge")
  );
  await p.locator('[data-action="serialQuickConnect"]').click();
  await release("connect");
  // Start live recording
  await p.locator('[data-action="serialRecord"]').click();
  await p.waitForFunction(() =>
    document.querySelector("#serialPane .logState")?.textContent?.includes("录制中")
  );
  // Enable auto-reconnect and simulate unexpected drop
  await p.locator('[data-action="serialAutoReconnect"]').click();
  assert.equal(await p.locator('[data-action="serialAutoReconnect"]').getAttribute("aria-pressed"), "true");
  await p.evaluate(() => mock.channels[0].onmessage(""));
  await p.waitForFunction(() =>
    document.querySelector("#serialPane .logState")?.textContent?.includes("等待自动重连")
  );
  // Wait for auto-reconnect to fire connect and release it
  await p.waitForFunction(() => !!mock.waiting.connect, null, { timeout: 4000 });
  await release("connect");
  await p.waitForFunction(() => {
    const s = document.querySelector("#serialPane .logState")?.textContent || "";
    return s.includes("录制中") && !s.includes("已断开") && !s.includes("等待自动重连");
  });
  // Verify recording resumed automatically after reconnect and can be stopped cleanly
  const starts = await p.evaluate(() => mock.recordings.filter(r => r.op === "start").length);
  assert.equal(starts, 2);
  await p.locator('[data-action="serialRecord"]').click();
  await p.waitForFunction(() => !document.querySelector("#serialPane .logState")?.textContent?.includes("录制中"));
  const stops = await p.evaluate(() => mock.recordings.filter(r => r.op === "stop").length);
  assert.equal(stops, 1);
});

test("editor supports Ctrl+G go-to-line, Alt+Z word wrap, font zoom, Ctrl+W close tab and F8 build diagnostic stepping", async t => {
  const ui = await app(t), {p, open, click, release, current} = ui;
  await open();
  await p.evaluate(() => {
    mock.longFile = Array.from({ length: 30 }, (_, i) => "int line_" + (i + 1) + ";").join("\n") + "\n";
  });
  await click("file", "a.c");
  // Click #crumbPos or press Ctrl+G to jump to line 18:5
  await p.locator("#crumbPos").waitFor({ state: "visible" });
  await p.locator("#crumbPos").click();
  await p.fill('dialog [name="pos"]', "18:5");
  await p.locator('dialog [type=submit]').click();
  await p.waitForFunction(() => document.querySelector("#crumbPos")?.textContent?.includes("行 18, 列 5"));
  // Alt+Z toggles word wrap
  await p.keyboard.press("Alt+z");
  assert.match(await p.innerText("#toast"), /已开启自动换行/);
  assert.equal(await p.evaluate(() => localStorage.getItem("editorWordWrap")), "true");
  // Ctrl+= and Ctrl+0 adjust font size
  await p.keyboard.press("Control+=");
  assert.match(await p.innerText("#toast"), /字体大小：17px/);
  await p.keyboard.press("Control+0");
  assert.match(await p.innerText("#toast"), /字体大小：16px/);
  // Ctrl+W closes active tab cleanly
  await p.keyboard.press("Control+w");
  assert.equal(await p.locator("#tabs .tab").count(), 0);
  // F8 steps through build diagnostics (including DTC and Soong errors)
  await p.evaluate(() => {
    mock.buildResult = {
      offset: 120,
      chunk: btoa("Error: a.c:4.2-8 syntax error\nerror: b.c:2:1: boom\n"),
      code: 1,
    };
  });
  await pendingTask(ui, "poll");
  await release("poll");
  await scene(p, "source").click();
  await p.keyboard.press("F8");
  await p.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("编译诊断 1 / 2"));
  assert.equal(await current(), "a.c");
  await p.keyboard.press("F8");
  await p.waitForFunction(() => document.querySelector("#toast")?.textContent?.includes("编译诊断 2 / 2"));
  assert.equal(await current(), "b.c");
});

test("terminal clear button and serial RX byte counter work cleanly", async t => {
  const ui = await app(t), {p, open, release} = ui;
  await open();
  await scene(p, "shell").click();
  await release("connect");
  await p.locator('#bar [data-action="clearShell"]').waitFor({ state: "visible" });
  await p.locator('#bar [data-action="clearShell"]').click();
  // Serial RX byte counter appears after incoming bytes and resets on clear
  await scene(p, "serial").click();
  await p.waitForFunction(() => !!document.querySelector("#serialPort")?.value);
  await p.locator('[data-action="serialQuickConnect"]').click();
  await release("connect");
  await p.evaluate(() => mock.channels[1].onmessage(btoa("hello board boot log\n")));
  await p.waitForFunction(() => document.querySelector("#serialPane .logState")?.textContent?.includes("RX "));
  await p.locator('[data-action="serialClear"]').click();
  await p.waitForFunction(() => !document.querySelector("#serialPane .logState")?.textContent?.includes("RX "));
});

test("tab middle-click closes tabs and shells, Ctrl+Tab cycles tabs and serial TX echo records sent lines", async t => {
  const ui = await app(t), {p, open, click, release, current} = ui;
  await open();
  await click("file", "a.c");
  await click("file", "b.c");
  assert.equal(await current(), "b.c");
  // Ctrl+Tab cycles open source tabs
  await p.keyboard.press("Control+Tab");
  assert.equal(await current(), "a.c");
  // Middle-click closes source tab
  await p.locator("#tabs .tab").nth(1).click({ button: "middle" });
  assert.equal(await p.locator("#tabs .tab").count(), 1);
  // Middle-click closes terminal session tab
  await scene(p, "shell").click();
  await release("connect");
  assert.equal(await p.locator("#bar .sessionTab").count(), 1);
  await p.locator("#bar .sessionTab").first().click({ button: "middle" });
  await p.waitForFunction(() => document.querySelectorAll("#bar .sessionTab").length === 0);
  // Serial TX local echo logs sent lines into buffer when enabled
  await scene(p, "serial").click();
  await p.waitForFunction(() => !!document.querySelector("#serialPort")?.value);
  await p.locator('[data-action="serialQuickConnect"]').click();
  await release("connect");
  await p.locator('[data-action="serialBar"]').click();
  await p.check("#serialEcho");
  await p.fill("#line", "setenv bootdelay 0");
  await p.locator('[data-action="send"]').click();
  await p.fill("#serialFilter", "[TX]");
  await p.waitForFunction(() =>
    document.querySelector("#serialPane .logOutput")?.textContent?.includes("[TX] setenv bootdelay 0")
  );
});

test("docking terminal below source keeps full-height file sidebar uncovered beside code area", async t => {
  const {p, open, click} = await app(t);
  await open();
  await click("file", "a.c");
  // Dragging solo source onto itself does not show a misleading drop hint
  await dragPane(p, scene(p, "shell"), pane(p, "source"), 0.5, 0.9);
  const srcBox = await pane(p, "source").boundingBox();
  const shellBox = await pane(p, "shell").boundingBox();
  const sideBox = await p.locator("#sidebar").boundingBox();
  assert.ok(sideBox && sideBox.width >= 200 && sideBox.height > srcBox.height + 100);
  // Terminal stays strictly under code area and never covers the right-hand file sidebar
  assert.ok(shellBox.x + shellBox.width <= sideBox.x + 2, `shell=${JSON.stringify(shellBox)} side=${JSON.stringify(sideBox)}`);
  assert.ok(Math.abs(srcBox.width - shellBox.width) <= 2);
  // File sidebar spans full height down to the bottom of the terminal
  assert.ok(Math.abs((sideBox.y + sideBox.height) - (shellBox.y + shellBox.height)) <= 3);
  // Switching to solo build scene hides the file sidebar, returning to source restores it full-height
  await scene(p, "build").click();
  assert.equal(await p.locator("#sidebar").isVisible(), false);
  await scene(p, "source").click();
  assert.equal(await p.locator("#sidebar").isVisible(), true);
});

test("Git and full-height file sidebar coexist side-by-side and toggle/refresh independently", async t => {
  const {p, open, click} = await app(t);
  await open();
  await click("file", "a.c");
  // Switch to Git scene: source + Git panel + full-height file sidebar all visible together!
  await scene(p, "git").click();
  await p.locator("#gitList .gitSplit").waitFor({ state: "visible" });
  assert.equal(await pane(p, "source").isVisible(), true);
  assert.equal(await pane(p, "git").isVisible(), true);
  assert.equal(await p.locator("#sidebar").isVisible(), true);
  assert.equal(await p.locator('#list [data-action="file"][data-value="a.c"]').isVisible(), true);
  const gitBox = await pane(p, "git").boundingBox();
  const sideBox = await p.locator("#sidebar").boundingBox();
  assert.ok(gitBox.x + gitBox.width <= sideBox.x + 2, `git=${JSON.stringify(gitBox)} side=${JSON.stringify(sideBox)}`);
  // Ctrl+B toggles only the file sidebar while keeping Git panel open!
  await p.keyboard.press("Control+b");
  assert.equal(await p.locator("#sidebar").isVisible(), false);
  assert.equal(await pane(p, "git").isVisible(), true);
  await p.keyboard.press("Control+b");
  assert.equal(await p.locator("#sidebar").isVisible(), true);
  assert.equal(await pane(p, "git").isVisible(), true);
});

test("Git source jump paints right overview ruler markers, updates on theme change, and steps between hunks", async t => {
  const {p, open, click, get} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".": [{state: " M", name: "a.c"}]};
    mock.gitWrites = [{op: "stageFiles", items: [{state: "M ", name: "a.c"}]}];
    mock.longFile = [
      "l1", "l2_mod", "l3", "l4", "l5",
      "l6_add", "l7", "l8", "l9", "l10"
    ].join("\n");
    mock.gitDiff = [
      "@@ -1,3 +1,3 @@", " l1", "-l2_old", "+l2_mod", " l3",
      "@@ -5,2 +5,3 @@", " l5", "+l6_add", " l7",
      "@@ -9,3 +10,1 @@", " l10", "-l11_del", "-l12_del", ""
    ].join("\n");
  });
  await click("git");
  await click("work");
  await click("gitSource");
  const getOverview = () => p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    const css = getComputedStyle(document.body);
    return {
      addVar: css.getPropertyValue("--git-add-edge").trim(),
      delVar: css.getPropertyValue("--git-del-edge").trim(),
      canvas: !!document.querySelector("#editor canvas.decorationsOverviewRuler")?.width,
      marks: ed.getModel().getAllDecorations()
        .filter(d => d.options.linesDecorationsClassName?.startsWith("gitSource"))
        .map(d => ({
          line: d.range.startLineNumber,
          cls: d.options.linesDecorationsClassName,
          color: d.options.overviewRuler?.color || "",
          pos: d.options.overviewRuler?.position || 0,
        }))
        .sort((a, b) => a.line - b.line || a.cls.localeCompare(b.cls)),
    };
  });
  const first = await getOverview();
  assert.equal(first.canvas, true);
  assert.deepEqual(first.marks, [
    { line: 2, cls: "gitSourceAdded", color: first.addVar, pos: 1 },
    { line: 2, cls: "gitSourceDeleted", color: first.delVar, pos: 4 },
    { line: 6, cls: "gitSourceAdded", color: first.addVar, pos: 7 },
    { line: 10, cls: "gitSourceDeletedEnd", color: first.delVar, pos: 7 },
  ]);
  await p.locator("#crumbGitNav").waitFor({ state: "visible" });
  assert.equal(await p.innerText("#crumbGitCount"), "1/3 处修改");
  // Step forward across all 3 hunks and wrap back
  await click("nextGitChange");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getPosition().lineNumber), 6);
  assert.equal(await p.innerText("#crumbGitCount"), "2/3 处修改");
  await p.keyboard.press("Alt+F5");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getPosition().lineNumber), 10);
  assert.equal(await p.innerText("#crumbGitCount"), "3/3 处修改");
  await p.keyboard.press("Shift+Alt+F5");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getPosition().lineNumber), 6);
  // Toggling light/dark theme refreshes overview ruler colors to the new CSS tokens
  await click("theme");
  const afterTheme = await getOverview();
  assert.notEqual(afterTheme.addVar, first.addVar);
  assert.equal(afterTheme.marks[0].color, afterTheme.addVar);
  assert.equal(afterTheme.marks[1].color, afterTheme.delVar);
  // Staging clears both overview ruler markers and hunk navigation pill
  await click("stageFiles");
  await get("unstageFiles").waitFor();
  assert.equal(await p.locator("#crumbGitNav").count(), 0);
  assert.deepEqual((await getOverview()).marks, []);
});

test("dark theme selection stays legible over Git diff lines and full-file diff toggles VS Code side-by-side view", async t => {
  const {p, open, click, current} = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {".": [{state: " M", name: "a.c"}]};
    mock.longFile = "int keep1 = 1;\nint keep2 = 2;\nint changed = 42;\nint keep4 = 4;\n";
    mock.gitDiff = [
      "@@ -1,4 +1,4 @@",
      " int keep1 = 1;",
      " int keep2 = 2;",
      "-int changed = 0;",
      "+int changed = 42;",
      " int keep4 = 4;",
      ""
    ].join("\n");
    mock.gitFullDiff = {
      original: "int keep1 = 1;\nint keep2 = 2;\nint changed = 0;\nint keep4 = 4;\n",
      modified: "int keep1 = 1;\nint keep2 = 2;\nint changed = 42;\nint keep4 = 4;\n",
      originalLabel: "HEAD",
      modifiedLabel: "工作区",
    };
  });
  // Ensure dark contrast mode (hc-black base) is active and open Git diff tab
  if (!(await p.evaluate(() => document.body.classList.contains("dark")))) await click("theme");
  await click("git");
  await click("work");
  // Select across normal, deleted and added diff lines and verify text is NOT forced to black & selection sits on top
  await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setSelection(new monaco.Selection(2, 1, 5, 10));
  });
  await p.locator("#editor .selected-text").first().waitFor({ state: "attached" });
  const selCheck = await p.evaluate(() => {
    const overlays = document.querySelector("#editor .view-overlays");
    const selEl = document.querySelector("#editor .selected-text");
    const inlineSelRule = [...document.styleSheets].flatMap(s => {
      try { return [...s.cssRules]; } catch { return []; }
    }).find(r => r.selectorText?.includes("inline-selected-text"));
    return {
      hasDark: document.body.classList.contains("dark"),
      overlaysIsolation: overlays ? getComputedStyle(overlays).isolation : "",
      selZ: selEl ? Number(getComputedStyle(selEl).zIndex) : 0,
      hasForcedSelectionFg: !!inlineSelRule,
    };
  });
  assert.equal(selCheck.hasDark, true);
  assert.equal(selCheck.overlaysIsolation, "isolate");
  assert.ok(selCheck.selZ >= 1, `expected selected-text z-index >= 1, got ${selCheck.selZ}`);
  assert.equal(selCheck.hasForcedSelectionFg, false);

  // Toggle single-column inline full-file diff via button next to 转到源码
  await p.locator('#crumb [data-action="toggleFullDiff"]').waitFor({ state: "visible" });
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  const diffState = await p.evaluate(() => {
    const mod = monaco.editor.getEditors().find(e => e.getDomNode()?.closest("#diffEditorHost") && e.getModel()?.getValue().includes("42"));
    const orig = monaco.editor.getEditors().find(e => e.getDomNode()?.closest("#diffEditorHost") && e.getModel()?.getValue().includes("= 0;"));
    const origBox = orig?.getDomNode()?.getBoundingClientRect();
    return {
      hostHidden: document.querySelector("#diffEditorHost").hidden,
      toggleOn: document.querySelector('#crumb [data-action="toggleFullDiff"]')?.classList.contains("on"),
      navText: document.querySelector("#crumbGitNav")?.textContent?.trim() || "",
      origVal: orig?.getValue() || "",
      modVal: mod?.getValue() || "",
      origWidth: origBox ? origBox.width : 0,
      modWidth: mod?.getDomNode()?.getBoundingClientRect()?.width || 0,
      lang: mod?.getModel()?.getLanguageId() || "",
      line: mod?.getPosition()?.lineNumber || 0,
    };
  });
  assert.equal(diffState.hostHidden, false);
  assert.equal(diffState.toggleOn, true);
  assert.match(diffState.navText, /HEAD ↔ 工作区/);
  assert.match(diffState.origVal, /int changed = 0;/);
  assert.match(diffState.modVal, /int changed = 42;/);
  assert.ok(diffState.origWidth < 80 && diffState.modWidth > diffState.origWidth * 4,
    `expected inline single-column diff, got orig=${diffState.origWidth} mod=${diffState.modWidth}`);
  assert.equal(diffState.lang, "cpp");
  assert.equal(diffState.line, 3);

  // Clicking 转到源码 from full-file diff opens editable source at the exact modified line with overview markers
  await click("gitSource");
  assert.equal(await current(), "a.c");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getPosition().lineNumber), 3);
  assert.equal(await p.evaluate(() => document.querySelector("#diffEditorHost").hidden), true);

  // Returning to the diff tab restores full-file diff, and toggling off returns to unified patch mode
  await p.keyboard.press("Alt+ArrowLeft");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  await click("toggleFullDiff");
  assert.equal(await p.evaluate(() => document.querySelector("#diffEditorHost").hidden), true);
  assert.equal(await p.evaluate(() => document.querySelector('#crumb [data-action="toggleFullDiff"]')?.classList.contains("on")), false);
});

test("file sidebar moves left/right freely and accepts Git on its right edge or merged inside as tabs", async t => {
  const {p, open, click} = await app(t);
  await open();
  await click("file", "a.c");
  await scene(p, "git").click();
  await p.locator("#gitList .gitSplit").waitFor({ state: "visible" });

  // 1. Drag empty area of #panel header (not just the text "文件") to the left -> moves file sidebar to the left
  await dragPane(p, p.locator("#panel"), p.locator("#workspaceShell"), 0.12, 0.5);
  let sideBox = await p.locator("#sidebar").boundingBox();
  let wsBox = await p.locator("#workspace").boundingBox();
  assert.ok(sideBox.x + sideBox.width <= wsBox.x + 8, `expected sidebar left of workspace: side=${JSON.stringify(sideBox)} ws=${JSON.stringify(wsBox)}`);

  // Drag file sidebar between source and right-hand Git -> [source | files | Git]
  const srcBefore = await pane(p, "source").boundingBox();
  const gitBefore = await pane(p, "git").boundingBox();
  const panelMid = await p.locator("#panel").boundingBox();
  await p.mouse.move(panelMid.x + panelMid.width * 0.5, panelMid.y + panelMid.height / 2);
  await p.mouse.down();
  await p.mouse.move((srcBefore.x + srcBefore.width + gitBefore.x) / 2, srcBefore.y + srcBefore.height / 2, { steps: 8 });
  await p.mouse.up();
  await p.locator("#gitSideHost").waitFor({ state: "visible" });
  sideBox = await p.locator("#sidebar").boundingBox();
  let gitSideBox = await p.locator("#gitSideHost").boundingBox();
  let srcBoxNow = await pane(p, "source").boundingBox();
  assert.ok(srcBoxNow.x + srcBoxNow.width <= sideBox.x + 8 && sideBox.x + sideBox.width <= gitSideBox.x + 8,
    `expected [source | files | Git]: src=${JSON.stringify(srcBoxNow)} side=${JSON.stringify(sideBox)} git=${JSON.stringify(gitSideBox)}`);

  // While Git is on the right of files ([source | files | Git]), dragging files to the left of source keeps Git on the RIGHT -> [files | source | Git]
  await dragPane(p, p.locator("#panel"), p.locator("#workspaceShell"), 0.12, 0.5);
  sideBox = await p.locator("#sidebar").boundingBox();
  srcBoxNow = await pane(p, "source").boundingBox();
  gitSideBox = await p.locator("#gitSideHost").boundingBox();
  assert.ok(sideBox.x + sideBox.width <= srcBoxNow.x + 8 && srcBoxNow.x + srcBoxNow.width <= gitSideBox.x + 8,
    `expected Git to stay right when files moves left: side=${JSON.stringify(sideBox)} src=${JSON.stringify(srcBoxNow)} git=${JSON.stringify(gitSideBox)}`);

  // Move file sidebar back between source and Git -> [source | files | Git]
  await dragPane(p, p.locator("#panel"), p.locator("#sourcePane"), 0.92, 0.5);
  sideBox = await p.locator("#sidebar").boundingBox();
  gitSideBox = await p.locator("#gitSideHost").boundingBox();
  assert.ok(sideBox.x + sideBox.width <= gitSideBox.x + 8, `expected Git right of files: side=${JSON.stringify(sideBox)} git=${JSON.stringify(gitSideBox)}`);
  assert.equal(await p.locator("#gitList .gitSplit").isVisible(), true);

  // 3. Hovering right half of file list body shows right-split hint (not header tab slot); hovering header tab slot shows compact tab-slot hint and merges into [文件 | Git]
  const gitHeadBox = await p.locator('#gitSideHead [data-drag="git"]').boundingBox();
  const sbBox = await p.locator("#sidebar").boundingBox();
  const panelBox = await p.locator("#panel").boundingBox();
  const headingBox = await p.locator("#panel .fileHeading").boundingBox();
  await p.mouse.move(gitHeadBox.x + gitHeadBox.width / 2, gitHeadBox.y + gitHeadBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(sbBox.x + sbBox.width * 0.6, sbBox.y + sbBox.height * 0.4, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  const bodyHint = await p.locator("#dropHint").boundingBox();
  assert.ok(bodyHint.height > panelBox.height * 4, `expected full-height right-split hint on body, got ${JSON.stringify(bodyHint)}`);
  await p.mouse.move(headingBox.x + headingBox.width + 20, panelBox.y + panelBox.height / 2, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  const hintInfo = await p.evaluate(() => {
    const h = document.querySelector("#dropHint");
    const r = h.getBoundingClientRect();
    return { text: h.textContent, width: r.width, height: r.height, top: r.top, bottom: r.bottom };
  });
  assert.equal(hintInfo.text, "");
  assert.ok(hintInfo.height <= panelBox.height + 2 && hintInfo.top >= panelBox.y - 2 && hintInfo.width <= 90,
    `expected compact header tab-slot hint, got ${JSON.stringify(hintInfo)} vs panel ${JSON.stringify(panelBox)}`);
  await p.mouse.up();
  await p.locator('#panel .sidebarTab[data-value="git"]').waitFor({ state: "visible" });
  assert.equal(await p.locator("#gitSideHost").isVisible(), false);
  assert.equal(await p.locator("#gitList .gitSplit").isVisible(), true);
  assert.equal(await p.locator("#list").isVisible(), false);

  // Switch between 文件 and Git tabs inside the sidebar
  await p.locator('#panel .sidebarTab[data-value="tree"]').click();
  assert.equal(await p.locator("#list").isVisible(), true);
  assert.equal(await p.locator("#gitSidebar").isVisible(), false);
  await p.locator('#panel .sidebarTab[data-value="git"]').click();
  assert.equal(await p.locator("#gitSidebar").isVisible(), true);
  assert.equal(await p.locator("#list").isVisible(), false);

  // 4. Drag Git tab back out onto source left edge -> Git keeps compact ~300px sidebar width (not 50% of screen!)
  await dragPane(p, p.locator('#panel .sidebarTab[data-value="git"]'), pane(p, "source"), 0.1, 0.5);
  await p.locator('#panel .fileHeading').waitFor({ state: "visible" });
  assert.equal(await pane(p, "git").isVisible(), true);
  assert.equal(await p.locator("#list").isVisible(), true);
  const leftGitBox = await pane(p, "git").boundingBox();
  const rightSrcBox = await pane(p, "source").boundingBox();
  assert.ok(leftGitBox.width <= 380 && rightSrcBox.width > leftGitBox.width * 1.5,
    `expected compact Git width on left of source, got git=${JSON.stringify(leftGitBox)} source=${JSON.stringify(rightSrcBox)}`);
});
