const {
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
} = require("./harness.cjs");
ensureBrowserHooks();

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

test("workbench navigation uses unified tool toggles, preserves sessions and drops legacy build panes", async t => {
  const {p, open, click, release} = await app(t);
  await open("/A");
  await p.evaluate(() => localStorage.setItem('dock.v1.["","/A"]', JSON.stringify({
    source: {tabs:["source","build"], active:"build"},
    shell: {axis:"x",ratio:0.6,a:{tabs:["shell"],active:"shell"},b:{tabs:["serial"],active:"serial"}},
  })));
  await p.reload();
  await p.locator("[data-action=file]").first().waitFor();
  assert.deepEqual(await p.locator("#tools button").allTextContents(), ["源码", "编译", "传输", "烧录", "串口", "终端", "文件", "Git", "终端"]);
  assert.equal(await p.locator("[data-pane]:visible").count(), 2);
  assert.ok(await pane(p, "source").isVisible());
  assert.ok(await pane(p, "files").isVisible());
  await click("shell");
  await release("connect");
  assert.ok(await pane(p, "shell").isVisible());
  assert.ok(await pane(p, "source").isVisible());
  assert.equal(await scene(p,"shell").getAttribute("aria-pressed"), "true");
  await click("shell");
  assert.ok(!await pane(p, "shell").isVisible());
  await click("shell");
  await p.keyboard.type("x");
  assert.deepEqual(await p.evaluate(() => [mock.connections.length, mock.keys.at(-1)[1]]), [1, "x"]);
});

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
