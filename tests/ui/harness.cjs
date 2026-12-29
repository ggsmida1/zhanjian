// Shared Playwright + mocked Tauri IPC harness for Workbench UI tests.
// Run `npm run ui` first. Requires `playwright-core` on NODE_PATH and local Chrome.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const path = require("node:path");
const { test, before, after } = require("node:test");

let browser;
let registered = false;
function ensureBrowserHooks() {
  if (registered) return;
  registered = true;
  before(async () => {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  });
  after(async () => {
    if (browser) await browser.close();
  });
}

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
    if (cmd === "flash") {
      (mock.flashCalls ??= []).push(q);
      const live = mock.flashLive ??= {};
      if (q.op === "pick") return mock.pickTool;
      if (q.op === "list") return mock.tools || [];
      if (q.op === "save") return mock.tools = q.tools;
      if (q.op === "close") {
        const tool = live[q.id];
        if (!tool || q.pid !== tool.pid) throw Error("工具已切换，请重新操作");
        if (tool.activity === "busy") throw Error("检测到烧录活动，请等待完成后再操作");
        if (tool.activity === "unknown") throw Error("未能识别烧录状态，请在工具内退出");
        delete live[q.id];
      }
      if (q.op === "exitPlan") {
        const confirmed = {};
        let busy = 0;
        for (const [id, tool] of Object.entries(live)) {
          if (tool.mode !== "embedded" || tool.activity === "unknown") continue;
          confirmed[id] = tool.pid;
          if (tool.activity === "busy") busy++;
        }
        return { confirmed, busy };
      }
      if (q.op === "prepareExit") {
        if (mock.flashExitError) throw Error(mock.flashExitError);
        for (const [id, tool] of Object.entries(live)) {
          if (tool.mode === "external") continue;
          if (q.keep) tool.mode = "external";
          else if (q.confirmed[id] === tool.pid) {
            if (tool.activity === "busy") throw Error("检测到烧录活动，请保留工具运行或稍后再退出");
            delete live[id];
          }
        }
      }
      if (q.op === "start") {
        const t = mock.tools.find(x => x.id === q.id);
        live[q.id] ??= {pid: 101, mode: t.external ? "external" : "embedded"};
      }
      if (q.op === "mode") live[q.id].mode = q.external ? "external" : "embedded";
      // Activity is probed natively at action time, not part of the sync response.
      const sessions = structuredClone(live);
      for (const tool of Object.values(sessions)) delete tool.activity;
      return sessions;
    }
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
        if (mock.fileMap && q.path in mock.fileMap) {
          return { text: mock.fileMap[q.path], hash: mock.fileHash || "fixture-" + q.path };
        }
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
      case "show":
        if (q.full) {
          if (mock.gitShowFullError) throw Error(mock.gitShowFullError);
          if (typeof mock.gitShowFull === "function") return mock.gitShowFull(q);
          if (mock.gitShowFull !== undefined) {
            if (mock.gitShowFull && typeof mock.gitShowFull === "object" && !("original" in mock.gitShowFull)) {
              const key = q.file || q.old || "";
              if (key in mock.gitShowFull) return mock.gitShowFull[key];
            } else {
              return mock.gitShowFull;
            }
          }
          const short = String(q.commit || "").slice(0, 8) || "commit";
          return {
            original: "line1\nold line\nline3\n",
            modified: q.deleted ? "" : "line1\nnew line\nline3\n",
            originalLabel: short + "^",
            modifiedLabel: q.deleted ? "已删除" : short,
          };
        }
        return mock.gitShow || "commit delta";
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
  p.setDefaultTimeout(5000);
  await p.context().route("**/*", (r) => {
    const url = new URL(r.request().url());
    if (
      url.origin !== "https://workbench.invalid" ||
      !/^\/[a-zA-Z0-9_.-]+$/.test(url.pathname)
    )
      return r.abort();
    return r.fulfill({
      path: path.join(__dirname, "../../ui", url.pathname.slice(1)),
    });
  });
  await p.addInitScript(installMock);
  await p.goto("https://workbench.invalid/index.html", { timeout: 15000 });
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
    if (a === "serial") return scene(p, "serial").click({button:"right"});
    if (a === "git") return scene(p, "git").click();
    if (a === "tree") {
      if (await pane(p, "git").isVisible()) await scene(p, "git").click();
      if (!await pane(p, "files").isVisible()) await scene(p, "files").click();
      return;
    }
    if (a === "refresh" && await p.locator('.dockStrip[data-drag="git"] [data-action="refresh"]:visible').count()) {
      return p.locator('.dockStrip[data-drag="git"] [data-action="refresh"]:visible').first().click();
    }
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

async function largeTree(t) {
  const ui = await app(t);
  await ui.open();
  await ui.p.evaluate(() => (mock.large = true));
  await ui.click("dir", "src");
  await ui.get("moreFiles").waitFor();
  return ui;
}

async function startSerial(ui) {
  const { p, open, click, waiting } = ui;
  await open();
  await click("serial");
  await p.locator("dialog button[type=submit]").click();
  await waiting("connect");
}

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

async function pendingTask(ui, delay = 'poll') {
  const {p, click, hold, waiting} = ui;
  await hold(delay,{op:delay});
  await p.locator('#buildPane .logBar [data-action=build]').evaluate(button => button.click());
  await p.fill('dialog [name=command]', 'fixture');
  await p.locator('dialog [type=submit]').click();
  await waiting(delay);
}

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

async function searchFor(ui, hits, pick = 0) {
  const { p, click } = ui;
  await p.evaluate((items) => mock.hits = items, hits);
  await click("search");
  await p.fill("dialog [name=term]", hits[0][0].split("/").pop());
  await p.keyboard.press("Enter");
  await click("result", String(pick));
}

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

// Count the real editor models, including hidden projects. Enable the global API in the mock only.
const modelCount = p => p.evaluate(() => monaco.editor.getModels().length);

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

async function previewHistory(t) {
  const ui = await app(t);
  await ui.open();
  await ui.click('file','a.c');
  await previewFile(ui,'b.c');
  await previewFile(ui,'c.c');
  return ui;
}

async function pendingProject(t) {
  const ui = await remoteFileTree(t);
  await ui.p.evaluate(() => mock.folderLists = {"/":["boardA","boardB"]});
  await ui.hold('cold', {op:'ls', root:'/boardB'});
  return ui;
}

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

const pane = (p, id) => p.locator('[data-pane="' + id + '"]');

const scene = (p, id) => p.locator('#tools ' + (id === "shell" ? ".toolToggle" : "") + '[data-drag="' + id + '"]');

const strip = (p, id) => p.locator('.dockStrip[data-drag="' + id + '"]');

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

module.exports = {
  assert,
  path,
  test,
  ensureBrowserHooks,
  installMock,
  app,
  chooseSshProject,
  confirmProjectPath,
  chooseProjectPath,
  pathApp,
  rootGitScan,
  gitBatchApp,
  queuedTree,
  draft,
  largePicker,
  largeTree,
  startSerial,
  buildWorkspace,
  pendingTask,
  remoteFileTree,
  enterRemote,
  slowPreviews,
  searchFor,
  slowStartup,
  remotePages,
  jumpPage,
  previewFile,
  dragTreeFile,
  modelCount,
  browseProjects,
  previewHistory,
  pendingProject,
  failHistoryRead,
  remoteHistory,
  historyFiles,
  pane,
  scene,
  strip,
  dragPane,
  startSplitTerminal,
  dockThree,
};
