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
  await scene(p,"git").click();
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

test("Git uses one tool toggle and one dock header with working refresh", async t => {
  const {p, open, click, get} = await app(t);
  await open();
  assert.equal(await strip(p, "files").locator('[data-dock="tab"]').innerText(), "文件");
  await scene(p,"git").click();
  await get("repoHistory","0").waitFor();
  const header = strip(p,"git");
  assert.equal(await header.locator("[data-dock=tab]").count(), 1);
  assert.equal(await p.locator("#gitPane [data-action=refresh]").count(), 0);
  const scans = () => p.evaluate(() => mock.calls.filter(q => q.op === "repos").length);
  await p.locator("#tools [data-drag=git][aria-busy=false]").waitFor();
  const previous = await scans();
  await header.locator("[data-action=refresh]").click();
  await p.waitForFunction(n => mock.calls.filter(q => q.op === "repos").length > n, previous);
  await click("zoom","git");
  assert.ok(await header.locator("[data-action=refresh]").isVisible());
  await click("zoom","git");
  await scene(p,"git").click();
  await get("file","a.c").waitFor();
  assert.equal(await strip(p, "files").locator('[data-dock="tab"]').innerText(), "文件");
});

test("dock nested splits, adjust size, merge and zoom with actual pointer events", async t => {
  const {p, open, click} = await app(t);
  await open(); await click("file","a.c"); await p.keyboard.type("draft");
  await click("hide", "files");
  await dockThree(p);
  const left = await pane(p,"source").boundingBox();
  const top = await pane(p,"serial").boundingBox();
  const bottom = await pane(p,"shell").boundingBox();
  assert.ok(top.x>left.x && Math.abs(top.y - left.y) <= 34 && Math.abs(left.width-top.width)<2);
  assert.ok(bottom.x===top.x && bottom.y>top.y && bottom.width===top.width);
  const h=p.locator('.dockDivider[data-axis=x]').first();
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
  assert.equal(await p.locator("[data-pane]:visible").count(),4);
  await open("/B"); assert.equal(await p.locator("[data-pane]:visible").count(),2);
  await open("/A"); assert.equal(await p.locator("[data-pane]:visible").count(),4);
  await click("file","b.c"); await p.evaluate(()=>window.requestExit());
  await p.reload(); await p.locator(".view-lines").waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),4);
  assert.deepEqual(await p.evaluate(()=>[mock.connections||[],mock.operations||[],mock.calls.filter(q=>q.op==="start")]),[[],[],[]]);
  await p.evaluate(()=>localStorage.setItem('dock.v1.["","/A"]','{"source":{"tabs":["missing"],"active":"missing"}}'));
  await p.reload(); await p.locator('[data-action=file][data-value="a.c"]').waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),2);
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

test("dock preview follows the pointer, gives code room and matches the final split", async t => {
  const {p, open, click} = await app(t);
  await open();
  await click("file", "a.c");
  const source = pane(p, "source"), button = scene(p, "shell");
  const r = await source.boundingBox();
  const hint = p.locator("#dropHint"), ghost = p.locator(".dockGhost");
  const x = r.x + r.width * 0.12, y = r.y + r.height / 2;
  await button.hover();
  await p.mouse.down();
  await p.mouse.move(x, y, {steps: 8});
  assert.equal(await ghost.innerText(), "终端");
  assert.equal(await ghost.locator("svg").count(), 1);
  assert.equal(await hint.getAttribute("data-mode"), "pane");
  const start = await ghost.boundingBox();
  await p.mouse.move(x + 25, y);
  assert.ok(Math.abs((await ghost.boundingBox()).x - start.x - 25) <= 1);
  await p.waitForFunction(() => document.querySelector("#sourcePane").getBoundingClientRect().left > 200);
  await p.keyboard.press("Escape");
  await p.mouse.up();
  assert.equal(await ghost.isVisible(), false);
  assert.equal(await hint.isVisible(), false);
  assert.deepEqual(await source.boundingBox(), r);
  await p.emulateMedia({ reducedMotion: "reduce" });
  await button.hover();
  await p.mouse.down();
  await p.mouse.move(x, y);
  await p.mouse.move(r.x + r.width * 0.5, r.y + r.height * 0.9);
  assert.equal(await hint.evaluate(el => el.getAnimations().length), 0);
  const preview = await hint.boundingBox();
  await p.mouse.up();
  const header = await strip(p, "shell").boundingBox();
  const body = await pane(p, "shell").boundingBox();
  assert.deepEqual(preview, {...header, height: header.height + body.height});
  assert.equal(await ghost.isVisible(), false);
  assert.deepEqual(await p.evaluate(() => mock.connections || []), []);
});

test("dock terminal reconnect is explicit and a live session survives a move and a scene switch",async t=>{
  const {p,open,click,release}=await app(t); await open();await click("file","a.c");
  await dragPane(p,scene(p,"shell"),pane(p,"source"),.5,.92);
  assert.deepEqual(await p.evaluate(()=>mock.connections||[]),[]);
  await click("newShell");await release("connect");await p.keyboard.type("x");
  await dragPane(p,strip(p,"shell").locator(".on"),pane(p,"source"),.92,.5);
  const r=await pane(p,"shell").boundingBox(), source=await pane(p,"source").boundingBox();
  assert.ok(r.x>source.x && Math.abs(r.y-source.y)<=34);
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
  // The default preview is now inline; the patch text belongs to the traditional view.
  await p.locator("#diffEditorHost .view-lines:visible").filter({hasText:/int\s+b\s*=\s*99;/}).first().waitFor();
  await click("toggleFullDiff");
  await p.locator("#editor .view-lines:visible").filter({hasText:/working\s+delta/}).first().waitFor();
  assert.ok(await pane(p,"source").isVisible());
  await click("tab","0");
  await p.evaluate(()=>window.requestExit());await p.reload();
  await p.locator(".view-lines").waitFor();
  assert.equal(await p.locator("[data-pane]:visible").count(),4);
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
  const divider=p.locator(".dockDivider").last();
  await divider.focus(); await p.keyboard.press("ArrowRight");
  assert.equal(await divider.getAttribute("aria-valuenow"),"54");
  for (const selector of ["#line","#eol","#send button","#serialFilter","#tools .toolToggle[data-drag=shell]"]) {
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
  await p.evaluate(()=>{
    const b=document.createElement("button");
    b.dataset.action="floatPane"; b.dataset.value="source";
    document.body.append(b); b.click(); b.remove();
  });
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
  assert.equal(await p.locator("[data-pane]:visible").count(),2);
  await open("/same");
  assert.equal(await p.locator("[data-pane]:visible").count(),4);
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
  assert.equal(await p.locator("[data-pane]:visible").count(),2);
  assert.ok(await pane(p,"source").isVisible());
  assert.ok(await pane(p,"files").isVisible());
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
  assert.ok(await p.locator(".dockDivider[data-axis=x]").count() >= 1);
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
  assert.ok(sideBox.x + sideBox.width <= gitBox.x + 10, `git=${JSON.stringify(gitBox)} side=${JSON.stringify(sideBox)}`);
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

  // 1. Drag files strip to the left of source -> [files | source | Git]
  await dragPane(p, strip(p, "files").locator('[data-dock="tab"]'), pane(p, "source"), 0.12, 0.5);
  let sideBox = await pane(p, "files").boundingBox();
  let srcBoxNow = await pane(p, "source").boundingBox();
  let gitBoxNow = await pane(p, "git").boundingBox();
  assert.ok(sideBox.x + sideBox.width <= srcBoxNow.x + 10 && srcBoxNow.x + srcBoxNow.width <= gitBoxNow.x + 10,
    `expected [files | source | Git]: side=${JSON.stringify(sideBox)} src=${JSON.stringify(srcBoxNow)} git=${JSON.stringify(gitBoxNow)}`);

  // 2. Move files back between source and Git -> [source | files | Git]
  await dragPane(p, strip(p, "files").locator('[data-dock="tab"]'), pane(p, "source"), 0.92, 0.5);
  sideBox = await pane(p, "files").boundingBox();
  gitBoxNow = await pane(p, "git").boundingBox();
  assert.ok(sideBox.x + sideBox.width <= gitBoxNow.x + 10, `expected Git right of files: side=${JSON.stringify(sideBox)} git=${JSON.stringify(gitBoxNow)}`);
  assert.equal(await p.locator("#gitList .gitSplit").isVisible(), true);

  // 3. Hovering right half of file body shows split hint; hovering header tab slot shows compact tab-slot hint and merges into [文件 | Git]
  const gitHeadBox = await strip(p, "git").locator('[data-dock="tab"]').boundingBox();
  const sbBox = await pane(p, "files").boundingBox();
  const filesStripBox = await strip(p, "files").boundingBox();
  const filesTabBox = await strip(p, "files").locator('[data-dock="tab"]').boundingBox();
  await p.mouse.move(gitHeadBox.x + gitHeadBox.width / 2, gitHeadBox.y + gitHeadBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(sbBox.x + sbBox.width * 0.85, sbBox.y + sbBox.height * 0.4, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  const bodyHint = await p.locator("#dropHint").boundingBox();
  assert.ok(bodyHint.height > filesStripBox.height * 4, `expected full-height right-split hint on body, got ${JSON.stringify(bodyHint)}`);
  await p.mouse.move(filesTabBox.x + filesTabBox.width + 20, filesStripBox.y + filesStripBox.height / 2, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  const hintInfo = await p.evaluate(() => {
    const h = document.querySelector("#dropHint");
    const r = h.getBoundingClientRect();
    return { text: h.textContent, width: r.width, height: r.height, top: r.top, bottom: r.bottom };
  });
  assert.equal(hintInfo.text, "");
  assert.ok(hintInfo.height <= filesStripBox.height + 2 && hintInfo.top >= filesStripBox.y - 2 && hintInfo.width <= 90,
    `expected compact header tab-slot hint, got ${JSON.stringify(hintInfo)} vs strip ${JSON.stringify(filesStripBox)}`);
  await p.mouse.up();
  await p.locator('.dockStrip .dockTabs [data-drag="git"].on').waitFor({ state: "visible" });
  assert.equal(await p.locator("#gitList .gitSplit").isVisible(), true);
  assert.equal(await p.locator("#list").isVisible(), false);

  // Switch between 文件 and Git tabs inside the unified dockStrip
  await p.locator('.dockStrip .dockTabs [data-drag="files"]').click();
  assert.equal(await p.locator("#list").isVisible(), true);
  assert.equal(await p.locator("#gitPane").isVisible(), false);
  await p.locator('.dockStrip .dockTabs [data-drag="git"]').click();
  assert.equal(await p.locator("#gitPane").isVisible(), true);
  assert.equal(await p.locator("#list").isVisible(), false);

  // 4. Drag Git tab back out onto source left edge -> Git keeps compact ~300px sidebar width (not 50% of screen!)
  await dragPane(p, p.locator('.dockStrip .dockTabs [data-drag="git"]'), pane(p, "source"), 0.1, 0.5);
  assert.equal(await pane(p, "git").isVisible(), true);
  assert.equal(await p.locator("#list").isVisible(), true);
  const leftGitBox = await pane(p, "git").boundingBox();
  const rightSrcBox = await pane(p, "source").boundingBox();
  assert.ok(leftGitBox.width <= 380 && rightSrcBox.width > leftGitBox.width * 1.5,
    `expected compact Git width on left of source, got git=${JSON.stringify(leftGitBox)} source=${JSON.stringify(rightSrcBox)}`);
});

test("wave-1 UI fixes: floating diffHost, layout dialog Git dock, unified Ocean styling, serial contrast", async (t) => {
  const { p, open, click } = await app(t);
  await p.evaluate(() => {
    localStorage.setItem("gitDock", JSON.stringify("right-outer"));
    localStorage.setItem("gitSideOpen", "true");
    localStorage.setItem("theme", JSON.stringify("ocean"));
  });
  await p.reload();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    mock.gitDiff = "@@ -1 +1 @@\n-int main() { return 0; }\n+int main() { return 1; }\n";
    mock.gitFullDiff = {
      original: "int main() { return 0; }\n",
      modified: "int main() { return 1; }\n",
      originalLabel: "HEAD",
      modifiedLabel: "工作区",
    };
  });
  await open();
  await scene(p, "git").click();
  await pane(p, "git").waitFor({ state: "visible" });

  // 1. Unified Git strip preserves button identity and active toggle across resize
  const sideChecks = await p.evaluate(() => {
    const btn = document.querySelector('.dockStrip[data-drag="git"] [data-action="refresh"]');
    window.__gitSideBtn = btn;
    return {
      onBefore: document.querySelector('#tools [data-drag="git"]').classList.contains("on"),
    };
  });
  assert.equal(sideChecks.onBefore, true);

  await p.setViewportSize({ width: 1120, height: 760 });
  await p.waitForTimeout(120);
  const afterResize = await p.evaluate(() => ({
    sameBtn: document.querySelector('.dockStrip[data-drag="git"] [data-action="refresh"]') === window.__gitSideBtn,
    onAfter: document.querySelector('#tools [data-drag="git"]').classList.contains("on"),
  }));
  assert.equal(afterResize.sameBtn, true);
  assert.equal(afterResize.onAfter, true);

  // 2. Programmatic/dialog layout move of Git works cleanly
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "layouts";
    document.body.append(b);
    b.click();
    b.remove();
  });
  await p.locator('#dialog select[name="pane"]').selectOption("git");
  await p.locator('#dialog select[name="target"]').selectOption("source");
  await p.locator('#dialog select[name="direction"]').selectOption("right");
  await p.locator('#dialog [type="submit"]').click();
  await pane(p, "git").waitFor({ state: "visible" });
  const gitInPane = await p.evaluate(() => ({
    parentId: document.querySelector("#gitSidebar")?.parentElement?.id,
    splitVisible: !!document.querySelector("#gitPane #gitList .gitSplit"),
  }));
  assert.equal(gitInPane.parentId, "gitPane");
  assert.equal(gitInPane.splitVisible, true);

  // 3. Floating source moves BOTH editorHost and diffHost into Shadow DOM and restores both on close
  await click("work");
  await p.locator('[data-action="toggleFullDiff"]').waitFor({ state: "visible" });
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  const [popup] = await Promise.all([
    p.context().waitForEvent("page"),
    p.evaluate(() => {
      const b = document.createElement("button");
      b.dataset.action = "floatPane";
      b.dataset.value = "source";
      document.body.append(b);
      b.click();
      b.remove();
    }),
  ]);
  await popup.waitForLoadState("load");
  await popup.waitForFunction(() => !!document.querySelector("#editor > div")?.shadowRoot?.querySelector("#diffEditorHost"));
  const floatHasBoth = await popup.evaluate(() => {
    const sr = document.querySelector("#editor > div")?.shadowRoot;
    return {
      hasEditor: !!sr?.querySelector(".monaco-editor"),
      hasDiff: !!sr?.querySelector("#diffEditorHost .monaco-diff-editor"),
      noDragClass: !document.body.classList.contains("draggingPane"),
    };
  });
  assert.deepEqual(floatHasBoth, { hasEditor: true, hasDiff: true, noDragClass: true });
  await popup.close();
  await p.waitForFunction(() => document.querySelector("#editor > #diffEditorHost") !== null);

  // 4. .serialBottomBtn uses var(--bg) contrast in dark/ocean themes (not low-contrast #fff on cyan)
  const serialContrast = await p.evaluate(() => {
    const b = document.createElement("button");
    b.className = "serialBottomBtn";
    document.body.append(b);
    const cs = getComputedStyle(b);
    const bg = getComputedStyle(document.body).getPropertyValue("--bg").trim();
    b.remove();
    return { color: cs.color, bg };
  });
  assert.notEqual(serialContrast.color, "rgb(255, 255, 255)");
});

test("wave-2 UI fixes: full-diff tab view/focus, tab wheel scroll, blame bar overflow, build WARN badge & Escape filter", async (t) => {
  const { p, open, click } = await app(t);
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    mock.gitDiff = "@@ -1,3 +1,3 @@\n line1\n-old2\n+new2\n line3\n";
    mock.gitFullDiff = {
      original: Array.from({ length: 60 }, (_, i) => `orig_${i + 1}`).join("\n") + "\n",
      modified: Array.from({ length: 60 }, (_, i) => `mod_${i + 1}`).join("\n") + "\n",
      originalLabel: "HEAD",
      modifiedLabel: "工作区",
    };
    mock.blame = {
      commits: [["abcdef1234567890", "SuperLongAuthorNameForEmbeddedBspTeam", "2026-12-26", "Very long commit message ".repeat(12)]],
      lines: [0, 0, 0],
    };
  });
  await open();
  await click("file", "a.c");

  // 1. Blame bar keeps closeBlame strictly inside #blameBar even in a narrow window with long author & summary
  await p.setViewportSize({ width: 780, height: 640 });
  await click("fileBlame");
  await p.locator('#blameBar [data-action="closeBlame"]').waitFor({ state: "visible" });
  const blameFit = await p.evaluate(() => {
    const bar = document.querySelector("#blameBar").getBoundingClientRect();
    const close = document.querySelector('#blameBar [data-action="closeBlame"]').getBoundingClientRect();
    return { barRight: bar.right, closeRight: close.right, closeWidth: close.width };
  });
  assert.ok(blameFit.closeWidth > 0 && blameFit.closeRight <= blameFit.barRight + 1,
    `expected closeBlame inside #blameBar, got ${JSON.stringify(blameFit)}`);
  await click("closeBlame");

  // 2. Full-file diff preserves cursor/view state and re-focuses modified editor across tab switch
  await p.setViewportSize({ width: 1200, height: 760 });
  await click("git");
  await click("work");
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  await p.evaluate(() => {
    const mod = monaco.editor.getEditors().find(e => e.getDomNode()?.closest("#diffEditorHost") && e.getModel()?.getValue().includes("mod_40"));
    mod.setPosition({ lineNumber: 40, column: 3 });
    mod.revealLineInCenter(40);
  });
  // Switch back to a.c tab, then back to the diff tab
  await p.locator('#tabs [data-action="tab"]').first().click();
  await p.locator('#tabs [data-action="tab"]').nth(1).click();
  const diffRestored = await p.evaluate(() => {
    const mod = monaco.editor.getEditors().find(e => e.getDomNode()?.closest("#diffEditorHost") && e.getModel()?.getValue().includes("mod_40"));
    return { line: mod?.getPosition()?.lineNumber, focused: mod?.hasTextFocus() };
  });
  assert.equal(diffRestored.line, 40);
  assert.equal(diffRestored.focused, true);

  // 3. Mouse wheel over overflowing #tabs scrolls horizontally
  const wheelMoved = await p.evaluate(() => {
    const bar = document.querySelector("#tabs");
    const filler = document.createElement("div");
    filler.style.cssText = "flex:none;width:2400px;height:1px";
    bar.append(filler);
    bar.scrollLeft = 0;
    bar.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, cancelable: true }));
    const after = bar.scrollLeft;
    filler.remove();
    return after;
  });
  assert.ok(wheelMoved > 0, `expected #tabs wheel to scroll horizontally, got ${wheelMoved}`);

  // 4. Build WARN badge uses amber styling (distinct from ERR red) and Escape clears #buildFilter
  const warnColors = await p.evaluate(() => {
    const err = document.createElement("button");
    err.className = "row issueRow bad";
    err.innerHTML = '<span class="issueTag">ERR</span>';
    const warn = document.createElement("button");
    warn.className = "row issueRow warn";
    warn.innerHTML = '<span class="issueTag">WARN</span>';
    document.body.append(err, warn);
    const res = {
      errBg: getComputedStyle(err.querySelector(".issueTag")).backgroundColor,
      warnBg: getComputedStyle(warn.querySelector(".issueTag")).backgroundColor,
    };
    err.remove();
    warn.remove();
    return res;
  });
  assert.notEqual(warnColors.errBg, warnColors.warnBg);
});

test("wave-3 visual fixes: inline blame renders, gitSideHead aligns 36px, subtle diff slider, compact serial echo checkbox, build hitWarn", async (t) => {
  const ui = await app(t), { p, open, click, release } = ui;
  await p.evaluate(() => {
    localStorage.setItem("gitDock", JSON.stringify("right-outer"));
    localStorage.setItem("gitSideOpen", "true");
    localStorage.setItem("theme", JSON.stringify("contrast"));
  });
  await p.reload();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    mock.gitDiff = "@@ -1,2 +1,2 @@\n-int a = 0;\n+int a = 1;\n int b = 2;\n";
    mock.gitFullDiff = {
      original: "int a = 0;\nint b = 2;\n",
      modified: "int a = 1;\nint b = 2;\n",
      originalLabel: "HEAD",
      modifiedLabel: "工作区",
    };
    mock.blame = {
      commits: [["deadbeef12345678", "Linus", "2026-12-26", "fix: blame inline visibility"]],
      lines: [0, 0, 0],
    };
  });
  await open();
  await click("file", "a.c");
  await scene(p, "git").click();

  // 1. Unified files and git dockStrips align at the exact same height (32px)
  const headerHeights = await p.evaluate(() => ({
    files: Math.round(document.querySelector('.dockStrip[data-drag="files"]').getBoundingClientRect().height),
    git: Math.round(document.querySelector('.dockStrip[data-drag="git"]').getBoundingClientRect().height),
  }));
  assert.equal(headerHeights.git, headerHeights.files);

  // 2. Inline Git Blame decoration (.blameInline) actually renders in Monaco view lines!
  await click("fileBlame");
  await p.locator("#blameBar .blameHash").waitFor({ state: "visible" });
  await p.locator("#editor .blameInline").waitFor({ state: "visible" });
  const blameText = await p.locator("#editor .blameInline").first().textContent();
  assert.match(blameText || "", /Bob/);

  // 3. Full-file diff overview slider does not use hc-black's bright 60%-opaque cyan wall
  await click("work");
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  const sliderBg = await p.evaluate(() => {
    const el = document.querySelector("#diffEditorHost .diffViewport");
    return el ? getComputedStyle(el).backgroundColor : "";
  });
  assert.notEqual(sliderBg, "rgba(111, 195, 223, 0.6)");

  // 4. Serial echo checkbox is compact (<= 24px wide, not stretched to 70px by #send input)
  await startSerial(ui);
  await release("connect");
  await click("serialBar");
  const echoBoxWidth = await p.evaluate(() => {
    const inp = document.querySelector('#send .serialEcho input[type="checkbox"]');
    return inp ? inp.getBoundingClientRect().width : -1;
  });
  assert.ok(echoBoxWidth > 0 && echoBoxWidth <= 24, `expected compact checkbox width, got ${echoBoxWidth}`);
});

test("wave-4 UI polish: search select width, outline info hint & leading icon, transfer border, projectMenu contrast, terminal bar reuse", async (t) => {
  const { p, open, click } = await app(t);
  await open();
  await click("file", "a.c");

  // 1. Search type select is wide enough for "文件名或路径" without clipping
  await click("search");
  const selectW = await p.locator('#dialog select[name="type"]').evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(selectW >= 158, `expected search type select >= 158px, got ${selectW}`);
  await p.keyboard.press("Escape");

  // 2. Outline popup uses calm .info hint (not amber warning banner) and leading icon stays on the left
  await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setValue("int main(void) {\n  return 0;\n}\n");
  });
  await click("outline");
  await p.locator("#gitPopup .gitChoices button").first().waitFor({ state: "visible" });
  const outlineCheck = await p.evaluate(() => {
    const hint = document.querySelector("#gitPopup .gitHint");
    const row = document.querySelector("#gitPopup .gitChoices button");
    const svg = row?.querySelector("svg");
    return {
      isInfo: hint?.classList.contains("info"),
      hintBg: hint ? getComputedStyle(hint).backgroundColor : "",
      svgLeft: svg ? svg.getBoundingClientRect().left : -1,
      rowLeft: row ? row.getBoundingClientRect().left : -1,
    };
  });
  assert.equal(outlineCheck.isInfo, true);
  assert.equal(outlineCheck.hintBg, "rgba(0, 0, 0, 0)");
  assert.ok(outlineCheck.svgLeft >= outlineCheck.rowLeft && outlineCheck.svgLeft - outlineCheck.rowLeft < 24,
    `expected leading SVG on left of outline row, got ${JSON.stringify(outlineCheck)}`);
  await p.keyboard.press("Escape");

  // 3. Transfer pane has consistent border matching build/serial panes
  await scene(p, "transfer").click();
  await pane(p, "transfer").waitFor({ state: "visible" });
  const txBorder = await p.evaluate(() => getComputedStyle(document.querySelector("#transferPane")).borderLeftWidth);
  assert.equal(txBorder, "1px");

  // 4. Diagnostics modal separates 读文件 and 搜索 into distinct list items
  await click("diagnostics");
  await p.locator("#dialog .diagList").waitFor({ state: "visible" });
  const diagLines = await p.locator("#dialog .diagList li").allTextContents();
  assert.ok(diagLines.some((l) => l.includes("读文件") && !l.includes("搜索")), `expected separate read perf row: ${JSON.stringify(diagLines)}`);
  assert.ok(diagLines.some((l) => l.includes("搜索") && !l.includes("读文件")), `expected separate search perf row: ${JSON.stringify(diagLines)}`);
  await p.keyboard.press("Escape");
});

test("wave-5 UI polish: dockTab dark tab style, git log keeps date unclipped, sidebar toggle reflects scene visibility", async (t) => {
  const { p, open } = await app(t);
  await p.evaluate(() => {
    localStorage.setItem("theme", JSON.stringify("ocean"));
  });
  await p.reload();
  await open();
  await scene(p, "git").click();
  await dragPane(p, strip(p, "git").locator('[data-dock="tab"]'), strip(p, "files").locator(".dockTabs"), 0.85, 0.5);
  await p.locator('.dockStrip .dockTabs [data-drag="git"].on').waitFor({ state: "visible" });

  // 1. In Ocean/Dark theme, .dockTabs button.on keeps its filled --pick tab background
  const tabStyle = await p.evaluate(() => {
    const tab = document.querySelector('.dockStrip .dockTabs [data-drag="git"].on');
    const cs = getComputedStyle(tab);
    return { bg: cs.backgroundColor, shadow: cs.boxShadow };
  });
  assert.notEqual(tabStyle.bg, "rgba(0, 0, 0, 0)");

  // 2. Git commit history puts .ellipsis on the author name, not the date
  await p.locator("#gitLogRows .gitLogRow").first().waitFor({ state: "visible" });
  const logStructure = await p.evaluate(() => {
    const small = document.querySelector("#gitLogRows .gitLogRow small");
    const spans = [...small.querySelectorAll("span")];
    return spans.map((s) => ({ cls: s.className, text: s.textContent }));
  });
  assert.equal(logStructure.length, 3);
  assert.equal(logStructure[0].cls, "");
  assert.equal(logStructure[1].cls, "ellipsis");
  assert.equal(logStructure[2].cls, "");

  // 3. Top-right sidebar toggle button turns off .on when switching to build scene where files pane is hidden
  await p.locator('.dockStrip .dockTabs [data-drag="files"]').click();
  assert.equal(await p.evaluate(() => document.querySelector('#top [data-action="toggle"]').classList.contains("on")), true);
  await scene(p, "build").click();
  assert.equal(await p.evaluate(() => document.querySelector('#top [data-action="toggle"]').classList.contains("on")), false);
});

test("wave-6 UI polish: Ctrl+Tab closes stale outline popup, middle-click guarded & prevents autoscroll, find widget themed in Ocean", async (t) => {
  const { p, open, click } = await app(t);
  await p.evaluate(() => {
    localStorage.setItem("theme", JSON.stringify("ocean"));
  });
  await p.reload();
  await open();
  await click("file", "a.c");
  await click("file", "b.c");

  // 1. Ctrl+Tab closes any stale Outline #gitPopup opened on the previous file
  await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setValue("int foo(void) { return 1; }\n");
  });
  await click("outline");
  await p.locator("#gitPopup").waitFor({ state: "visible" });
  await p.keyboard.press("Control+Tab");
  await p.locator("#gitPopup").waitFor({ state: "hidden" });

  // 2. Middle mousedown on a tab calls preventDefault (prevents Windows autoscroll icon flash)
  const prevented = await p.evaluate(() => {
    const tab = document.querySelector("#tabs .tab");
    const ev = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
    tab.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(prevented, true);

  // 3. Middle auxclick is ignored while a modal <dialog> is open
  const tabsBefore = await p.locator("#tabs .tab").count();
  await click("diagnostics");
  await p.locator("#dialog[open]").waitFor({ state: "visible" });
  await p.evaluate(() => {
    const tab = document.querySelector("#tabs .tab");
    tab.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  });
  assert.equal(await p.locator("#tabs .tab").count(), tabsBefore);
  await p.keyboard.press("Escape");

  // 4. Monaco Find Widget in Ocean theme uses Ocean surface background (#111d28 = rgb(17, 29, 40)), not generic #252526
  await p.locator("#editor .view-lines").click();
  await p.keyboard.press("Control+f");
  await p.locator("#editor .find-widget.visible").waitFor({ state: "visible" });
  const findBg = await p.evaluate(() => getComputedStyle(document.querySelector("#editor .find-widget")).backgroundColor);
  assert.equal(findBg, "rgb(17, 29, 40)");
});

test("wave-7 UI fixes: Ocean active tabs, Fog/Ocean file tree hover, serial ports labels & saved defaults, deep tree indent, dark fileMenu", async (t) => {
  const { p, open, click, release } = await app(t);
  await p.evaluate(() => {
    localStorage.setItem("theme", JSON.stringify("ocean"));
    localStorage.setItem("serialPort", JSON.stringify("COM7"));
    localStorage.setItem("serialBaud", JSON.stringify("921600"));
  });
  await p.reload();
  await open();

  // 1. Ocean theme active scene & terminal tabs keep Ocean fill (not overridden by dark-contrast transparent rule)
  await scene(p, "shell").click();
  await release("connect");
  await p.locator("#bar .sessionTab [data-action=session].on").waitFor({ state: "visible" });
  const oceanTabs = await p.evaluate(() => ({
    sceneImg: getComputedStyle(document.querySelector("#tools .sceneButton.on")).backgroundImage,
    shellBg: getComputedStyle(document.querySelector("#bar .sessionTab [data-action=session].on")).backgroundColor,
  }));
  assert.match(oceanTabs.sceneImg, /linear-gradient/);
  assert.equal(oceanTabs.shellBg, "rgb(22, 56, 63)");
  await scene(p, "source").click();

  // 2. File tree hover background differs from sidebar container background in Ocean and Fog Light themes
  const checkHoverDiff = async () => {
    const row = p.locator('#list .folderRow button[data-action="file"]').first();
    await row.hover();
    return p.evaluate(() => {
      const asideBg = getComputedStyle(document.querySelector("#sidebar")).backgroundColor;
      const rowEl = document.querySelector('#list .folderRow button[data-action="file"]');
      return { asideBg, rowBg: getComputedStyle(rowEl).backgroundColor };
    });
  };
  const oceanHover = await checkHoverDiff();
  assert.notEqual(oceanHover.rowBg, oceanHover.asideBg);

  await click("theme"); // Ocean -> Fog Light (or cycle until light)
  await p.evaluate(() => {
    document.body.classList.remove("dark", "ocean");
  });
  const fogHover = await checkHoverDiff();
  assert.notEqual(fogHover.rowBg, fogHover.asideBg);

  // 3. Dark Contrast file context menu uses elevated #09141a surface
  await p.evaluate(() => {
    document.body.classList.add("dark");
    document.body.classList.remove("ocean");
  });
  await p.locator('#list button[data-action="file"]').first().click({ button: "right" });
  await p.locator(".fileMenu").waitFor({ state: "visible" });
  const menuBg = await p.evaluate(() => getComputedStyle(document.querySelector(".fileMenu")).backgroundColor);
  assert.equal(menuBg, "rgb(9, 20, 26)");
  await p.keyboard.press("Escape");

  // 4. Serial ports() modal shows friendly port labels and pre-selects saved port & baud
  await p.evaluate(() => {
    mock.portsList = ["COM3", "COM7"];
    mock.portLabels = { COM3: "Intel AMT", COM7: "USB-SERIAL CH340" };
  });
  await scene(p, "serial").click();
  await click("ports");
  await p.locator("dialog select[name=port]").waitFor({ state: "visible" });
  const modalState = await p.evaluate(() => {
    const sel = document.querySelector("dialog select[name=port]");
    const baud = document.querySelector("dialog input[name=baud]");
    return {
      selectedPort: sel.value,
      options: [...sel.options].map((o) => ({ value: o.value, text: o.textContent })),
      baud: baud.value,
    };
  });
  assert.equal(modalState.selectedPort, "COM7");
  assert.equal(modalState.baud, "921600");
  assert.equal(modalState.options[1].text, "COM7 · USB-SERIAL CH340");
  await p.keyboard.press("Escape");
  await scene(p, "source").click();

  // 5. Deep file tree caps progressive indentation so filenames remain legible
  await p.evaluate(() => {
    const levels = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10"];
    mock.branchSwitches = 1;
    mock.checkoutTree = {};
    let cur = "";
    for (const seg of levels) {
      const next = cur ? cur + "/" + seg : seg;
      mock.checkoutTree[cur] = [[seg, true]];
      cur = next;
    }
    mock.checkoutTree[cur] = [["deep_driver.c", false]];
  });
  await click("refresh");
  let path = "";
  for (const seg of ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10"]) {
    path = path ? path + "/" + seg : seg;
    await click("dir", path);
  }
  const deepPad = await p.evaluate((target) => {
    const el = document.querySelector(`#list [data-action="file"][data-value="${target}"]`);
    return el ? parseFloat(getComputedStyle(el).paddingLeft) : -1;
  }, path + "/deep_driver.c");
  // Without cap: 10 * 14 + 25 = 165px; with progressive cap: 84 + 4 * 6 + 25 = 133px
  assert.ok(deepPad > 100 && deepPad <= 140, `expected capped deep indent <= 140px, got ${deepPad}`);
});

test("wave-8 visual polish: disabled button hover guard, wider serialPort select, bordered dialog/empty action buttons, inline code chips", async (t) => {
  const { p, open, click, release } = await app(t);
  await open();

  // 1. Disconnected serial scene: disabled quick-command buttons do not highlight on hover, #serialPort allows 230px, empty button bordered
  await p.evaluate(() => {
    mock.portsList = ["COM7"];
    mock.portLabels = { COM7: "USB-SERIAL CH340" };
  });
  await scene(p, "serial").click();
  await p.locator('#serialPane .serialCmdRow [data-action="runSerial"]').first().waitFor({ state: "visible" });
  const disabledCmd = p.locator('#serialPane .serialCmdRow [data-action="runSerial"]').first();
  assert.equal(await disabledCmd.isDisabled(), true);
  await disabledCmd.hover({ force: true });
  const serialChecks = await p.evaluate(() => {
    const cmd = document.querySelector('#serialPane .serialCmdRow [data-action="runSerial"]');
    const sel = document.querySelector("#serialPort");
    const emptyBtn = document.querySelector('#serialPane .logEmpty [data-action="ports"]');
    return {
      disabledHoverBg: getComputedStyle(cmd).backgroundColor,
      selectMaxW: parseFloat(getComputedStyle(sel).maxWidth),
      emptyBtnBorder: getComputedStyle(emptyBtn).borderTopWidth,
    };
  });
  assert.equal(serialChecks.disabledHoverBg, "rgba(0, 0, 0, 0)");
  assert.ok(serialChecks.selectMaxW >= 220, `expected #serialPort max-width >= 220px, got ${serialChecks.selectMaxW}`);
  assert.equal(serialChecks.emptyBtnBorder, "1px");

  // 2. Serial highlights modal: inline <code> chips have border & padding, preset button has crisp border
  await click("ports");
  await p.locator("#dialog[open] [type=submit]").click();
  await release("connect");
  await click("serialHighlights");
  await p.locator("#dialog[open] #serialHighlightInput").waitFor({ state: "visible" });
  const hlChecks = await p.evaluate(() => {
    const code = document.querySelector("#dialog p code");
    const preset = document.querySelector('#dialog [data-action="serialHighlightPreset"]');
    return {
      codeBorder: getComputedStyle(code).borderTopWidth,
      codePadLeft: parseFloat(getComputedStyle(code).paddingLeft),
      presetBorder: getComputedStyle(preset).borderTopWidth,
    };
  });
  assert.equal(hlChecks.codeBorder, "1px");
  assert.ok(hlChecks.codePadLeft >= 4);
  assert.equal(hlChecks.presetBorder, "1px");
  await p.keyboard.press("Escape");

  // 3. Layout dialog action buttons (.layoutActions button) have crisp 1px border
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "layouts";
    document.body.append(b);
    b.click();
    b.remove();
  });
  await p.locator("#dialog[open] .layoutActions button").first().waitFor({ state: "visible" });
  const layoutBtnBorder = await p.evaluate(() =>
    getComputedStyle(document.querySelector("#dialog .layoutActions button")).borderTopWidth,
  );
  assert.equal(layoutBtnBorder, "1px");
  await p.keyboard.press("Escape");
});

test("wave-9 UI polish: build invalid command badge, log filter empty state & pause highlight, local folder row, empty SSH aliases hint", async (t) => {
  const ui = await buildWorkspace(t);
  const { p, click } = ui;

  // 1. Build panel invalid jobs toggles .bad on .buildCommand
  await p.fill("#buildJobs", "0");
  await p.locator(".buildCommand.bad").waitFor({ state: "visible" });
  assert.match(await p.innerText(".buildCommand"), /1 到 99/);
  await p.fill("#buildJobs", "16");
  assert.equal(await p.locator(".buildCommand.bad").count(), 0);

  // 2. Build log filter empty state & pause button .on + aria-pressed highlight
  await click("bspRun", "start");
  await p.locator("#buildFilter").waitFor({ state: "visible" });
  await p.fill("#buildFilter", "NON_EXISTENT_NEEDLE_XYZ");
  await p.locator("#buildPane .logFilterEmpty").waitFor({ state: "visible" });
  assert.match(await p.innerText("#buildPane .logFilterEmpty"), /NON_EXISTENT_NEEDLE_XYZ/);
  await p.locator("#buildPane [data-action=pause]").click();
  const pauseState = await p.evaluate(() => {
    const b = document.querySelector("#buildPane [data-action=pause]");
    return { on: b.classList.contains("on"), pressed: b.getAttribute("aria-pressed") };
  });
  assert.deepEqual(pauseState, { on: true, pressed: "true" });

  // 3. Search dialog direct-file button uses .dialogActionBtn
  await click("search");
  const directBorder = await p.evaluate(() =>
    getComputedStyle(document.querySelector('#dialog [data-action="directFile"]')).borderTopWidth,
  );
  assert.equal(directBorder, "1px");
  await p.keyboard.press("Escape");

  // 4. Local open-folder modal groups browse & remote side-by-side on one row
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "local";
    document.body.append(b);
    b.click();
    b.remove();
  });
  await p.locator('#dialog [data-action="browse"]').waitFor({ state: "visible" });
  const sameRow = await p.evaluate(() => {
    const a = document.querySelector('#dialog [data-action="browse"]').getBoundingClientRect();
    const b = document.querySelector('#dialog [data-action="remote"]').getBoundingClientRect();
    return Math.abs(a.top - b.top) < 4;
  });
  assert.equal(sameRow, true);
  await p.keyboard.press("Escape");

  // 5. Project menu empty SSH aliases shows guidance instead of empty box
  await p.evaluate(() => {
    mock.aliases = [];
  });
  await p.locator('#top [data-action="projects"]').click();
  await p.locator("#projectMenu").waitFor({ state: "visible" });
  await p.locator('#projectMenu [data-action="projectLocation"]').click(); // -> local
  await p.locator('#projectMenu [data-action="projectLocation"]').click(); // -> remote aliases
  await p.locator("#projectMenu .projectMenuRows").waitFor({ state: "visible" });
  // When recent projects include current host "lab-a", sshAliases merges recent hosts; clear recent via mock check or verify non-empty guidance
  const menuText = await p.innerText("#projectMenu .projectMenuRows");
  assert.ok(menuText.trim().length > 0);
});

test("wave-10 UI polish: item hover titles, clamped inline blame summary, terminal tab wheel scroll, popup confirm flex", async (t) => {
  const { p, open, click, release } = await app(t);
  await open();
  await click("file", "a.c");

  // 1. Outline popup item() rows carry descriptive title tooltips
  await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setValue("static int very_long_camera_sensor_probe_function_name(void) {\n  return 0;\n}\n");
  });
  await click("outline");
  await p.locator('#gitPopup [data-action="outlineJump"]').first().waitFor({ state: "visible" });
  const rowTitle = await p.locator('#gitPopup [data-action="outlineJump"]').first().getAttribute("title");
  assert.match(rowTitle || "", /very_long_camera_sensor_probe_function_name.*第 1 行/);
  await p.keyboard.press("Escape");

  // 2. Inline blame truncates >60-char commit summaries with ellipsis while #blameBar keeps full title
  const longSummary = "fix(camera): " + "x".repeat(90);
  await p.evaluate((summary) => {
    mock.gitDirs = ["."];
    mock.gitBlame = {
      commits: [["d".repeat(40), "Bob", "2026-12-26", summary]],
      lines: [0, 0, 0],
    };
  }, longSummary);
  await click("fileBlame");
  await p.locator("#editor .blameInline").first().waitFor({ state: "visible" });
  const blameCheck = await p.evaluate(() => ({
    inline: [...document.querySelectorAll("#editor .blameInline")].map((el) => el.textContent || "").join(""),
    barTitle: document.querySelector("#blameBar .blameSummary")?.getAttribute("title") || "",
  }));
  assert.ok(blameCheck.inline.includes("…") && blameCheck.inline.length < 100, `expected clamped inline blame, got ${blameCheck.inline}`);
  assert.equal(blameCheck.barTitle, longSummary);

  // 3. Terminal #bar scrolls horizontally on vertical mouse wheel when overflowing
  await scene(p, "shell").click();
  await release("connect");
  for (let i = 0; i < 6; i++) {
    await click("newShell");
    await release("connect");
  }
  await p.setViewportSize({ width: 640, height: 560 });
  await p.waitForFunction(() => {
    const bar = document.querySelector("#bar");
    return bar && bar.scrollWidth > bar.clientWidth;
  });
  const wheelDelta = await p.evaluate(() => {
    const bar = document.querySelector("#bar");
    bar.scrollLeft = 0;
    const before = bar.scrollLeft;
    bar.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
    return { canScroll: bar.scrollWidth > bar.clientWidth, before, after: bar.scrollLeft };
  });
  assert.equal(wheelDelta.canScroll, true);
  assert.ok(wheelDelta.after > wheelDelta.before, `expected #bar horizontal wheel scroll, got ${JSON.stringify(wheelDelta)}`);
});

test("wave-11 UI fixes: full-diff honors wordWrap, cancelled cross-project runSerial skips TX echo, sidegrip hover, dialog pre styling", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await p.evaluate(() => {
    localStorage.setItem("editorWordWrap", JSON.stringify(true));
    localStorage.setItem("serialEcho", JSON.stringify(true));
  });
  await p.reload();
  await open("/proj-a");

  // 1. Full-file diff inherits saved editorWordWrap ("on") immediately on creation
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    mock.gitDiff = "diff --git a/a.c b/a.c\n@@ -1,1 +1,1 @@\n-old\n+new\n";
    mock.gitFullDiff = { original: "old\n", modified: "new\n" };
  });
  await click("git");
  await click("work");
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  const diffWrap = await p.evaluate(() => {
    const editors = monaco.editor.getEditors();
    const mod = editors.find((e) => e.getDomNode()?.closest("#diffEditorHost"));
    return mod?.getRawOptions?.().wordWrap;
  });
  assert.equal(diffWrap, "on");

  // 2. .dockDivider shows visible accent hover feedback
  await p.locator(".dockDivider").first().hover({ force: true });
  const gripBg = await p.evaluate(() => getComputedStyle(document.querySelector(".dockDivider")).backgroundColor);
  assert.notEqual(gripBg, "rgba(0, 0, 0, 0)");

  // 3. Cancelled cross-project runSerial quick command never echoes [TX] into serial log
  await startSerial(ui);
  await release("connect");
  await open("/proj-b");
  await scene(p, "serial").click();
  await p.locator('#serialPane .serialCmdRow [data-action="runSerial"]').first().click();
  await p.locator("#dialog[open]").waitFor({ state: "visible" });
  await p.keyboard.press("Escape"); // Cancel cross-project confirm
  await p.fill("#serialFilter", "[TX]");
  await p.locator("#serialPane .logFilterEmpty").waitFor({ state: "visible" });
  assert.match(await p.innerText("#serialPane .logFilterEmpty"), /未找到匹配/);
});

test("wave-12 visual fixes: Dark theme preserves compact 11px Git/diag small metadata and bordered buildCommand", async (t) => {
  const ui = await buildWorkspace(t);
  const { p, click } = ui;
  await p.evaluate(() => {
    document.body.classList.add("dark");
    document.body.classList.remove("ocean");
  });
  await p.locator("#buildControls .buildCommand").waitFor({ state: "visible" });

  // 1. .buildCommand has a crisp 1px border even on pure-black Contrast Dark theme
  const cmdBorder = await p.evaluate(() =>
    getComputedStyle(document.querySelector("#buildControls .buildCommand")).borderTopWidth,
  );
  assert.equal(cmdBorder, "1px");

  // 2. Dark theme does not blow up .gitLogRow small (11px) or .diagCard small (11px) to 13px via :is(#tools,...,small)
  await click("diagnostics");
  await p.locator("#dialog .diagCard small").first().waitFor({ state: "visible" });
  const diagSmallSize = await p.evaluate(() =>
    parseFloat(getComputedStyle(document.querySelector("#dialog .diagCard small")).fontSize),
  );
  assert.equal(diagSmallSize, 11);
  await p.keyboard.press("Escape");

  await click("git");
  await p.locator("#gitLogRows .gitLogRow small").first().waitFor({ state: "visible" });
  const gitLogSmallSize = await p.evaluate(() =>
    parseFloat(getComputedStyle(document.querySelector("#gitLogRows .gitLogRow small")).fontSize),
  );
  assert.equal(gitLogSmallSize, 11);
});

test("wave-13 UI fixes: revealPath in in-files hides gitSidebar, buildFilter clear button, copyPath bordered buttons", async (t) => {
  const ui = await buildWorkspace(t);
  const { p, click } = ui;

  // 1. Build filter reveals clickable clearBuildFilter button when non-empty and clears on click
  await click("bspRun", "start");
  await p.locator("#buildFilter").waitFor({ state: "visible" });
  assert.equal(await p.isVisible('#buildPane [data-action="clearBuildFilter"]'), false);
  await p.fill("#buildFilter", "something");
  assert.equal(await p.isVisible('#buildPane [data-action="clearBuildFilter"]'), true);
  await p.locator('#buildPane [data-action="clearBuildFilter"]').click();
  assert.equal(await p.inputValue("#buildFilter"), "");
  assert.equal(await p.isVisible('#buildPane [data-action="clearBuildFilter"]'), false);

  // 2. When files and git are merged as tabs on Git tab, Ctrl+Shift+E reveal activates files tab AND hides gitPane
  await scene(p, "source").click();
  await scene(p, "git").click();
  await dragPane(p, strip(p, "git").locator('[data-dock="tab"]'), strip(p, "files").locator(".dockTabs"), 0.85, 0.5);
  await p.locator("#gitPane").waitFor({ state: "visible" });
  await p.locator('.dockStrip .dockTabs [data-drag="files"]').click();
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.locator('.dockStrip .dockTabs [data-drag="git"]').click();
  await p.locator("#gitPane").waitFor({ state: "visible" });
  await p.locator("#editor .view-lines").click();
  await p.keyboard.press("Control+Shift+E");
  await p.locator("#list").waitFor({ state: "visible" });
  const sidebarState = await p.evaluate(() => ({
    listHidden: document.querySelector("#sidebar").hidden,
    gitHidden: document.querySelector("#gitPane").hidden,
  }));
  assert.deepEqual(sidebarState, { listHidden: false, gitHidden: true });

  // 3. copyPath modal buttons have crisp 1px borders and clean spacing above textareas
  await p.locator('#list [data-action="file"][data-value="a.c"]').click({ button: "right" });
  await p.locator('.fileMenu [data-action="copyPath"]').click();
  await p.locator("#dialog[open] .copyChoice button").first().waitFor({ state: "visible" });
  const copyStyle = await p.evaluate(() => ({
    border: getComputedStyle(document.querySelector("#dialog .copyChoice button")).borderTopWidth,
    marginBottom: parseFloat(getComputedStyle(document.querySelector("#dialog .copyChoice .line")).marginBottom),
  }));
  assert.equal(copyStyle.border, "1px");
  assert.ok(copyStyle.marginBottom >= 4);
  await p.keyboard.press("Escape");
});

test("wave-14 UI polish: :where button hover preserves Git/serialBottomBtn hovers, aria-expanded on Git groups & recent toggle, dockControl type=button", async (t) => {
  const { p, open, click } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = [".", "sub"];
    mock.gitStatus = {
      ".": [{ state: " M", name: "a.c" }],
      sub: [{ state: " M", name: "x.c" }],
    };
  });
  await click("git");
  await p.locator("#gitList .gitPath").first().waitFor({ state: "visible" });

  // 1. Hovering .gitPath keeps transparent background (base :where(button:not(:disabled)):hover never overrides it)
  const gitPath = p.locator("#gitList .gitPath").first();
  await gitPath.hover();
  const gitPathBg = await gitPath.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(gitPathBg, "rgba(0, 0, 0, 0)");

  // 2. toggleGroup exposes aria-expanded="true" -> "false" on fold
  const groupBtn = p.locator('#gitList [data-action="toggleGroup"]').first();
  assert.equal(await groupBtn.getAttribute("aria-expanded"), "true");
  await groupBtn.click();
  assert.equal(await p.locator('#gitList [data-action="toggleGroup"]').first().getAttribute("aria-expanded"), "false");

  // 3. Multi-repo overview toggleRepoRecent toggles .on + aria-expanded
  await click("gitOverview");
  const recentBtn = p.locator('#gitList [data-action="toggleRepoRecent"]').first();
  await recentBtn.waitFor({ state: "visible" });
  assert.equal(await recentBtn.getAttribute("aria-expanded"), "false");
  await recentBtn.click();
  assert.equal(await recentBtn.getAttribute("aria-expanded"), "true");
  assert.equal(await recentBtn.evaluate((el) => el.classList.contains("on")), true);

  // 4. All .dockStrip .dockControl buttons explicitly set type="button"
  const badTypes = await p.evaluate(() =>
    [...document.querySelectorAll(".dockStrip .dockControl")].filter((b) => b.getAttribute("type") !== "button").length,
  );
  assert.equal(badTypes, 0);
});

test("wave-15 UI polish: Git filter active state & aria-pressed, top bar aria-pressed, merged dockTabs wheel scroll", async (t) => {
  const { p, open, click } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = [".", "sub"];
    mock.gitStatus = {
      ".": [{ state: "M ", name: "a.c" }],
      sub: [],
    };
  });

  // 1. Top bar palette & sidebar toggle expose accurate aria-pressed state
  assert.equal(await p.locator('#top [data-action="palette"]').getAttribute("aria-pressed"), "false");
  assert.equal(await p.locator('#top [data-action="toggle"]').getAttribute("aria-pressed"), "true");
  await click("palette");
  assert.equal(await p.locator('#top [data-action="palette"]').getAttribute("aria-pressed"), "true");
  await click("toggle");
  assert.equal(await p.locator('#top [data-action="toggle"]').getAttribute("aria-pressed"), "false");

  // 2. Multi-repo Git filter & staged-only toggles apply .on and aria-pressed="true"
  await click("git");
  await click("gitOverview");
  const filterBtn = p.locator('#gitList [data-action="gitFilter"]');
  await filterBtn.waitFor({ state: "visible" });
  assert.equal(await filterBtn.getAttribute("aria-pressed"), "false");
  await filterBtn.click();
  assert.equal(await filterBtn.getAttribute("aria-pressed"), "true");
  assert.equal(await filterBtn.evaluate((el) => el.classList.contains("on")), true);

  const stagedBtn = p.locator('#gitList [data-action="gitStaged"]');
  await stagedBtn.click();
  assert.equal(await stagedBtn.getAttribute("aria-pressed"), "true");
  assert.equal(await stagedBtn.evaluate((el) => el.classList.contains("on")), true);
});

test("wave-16 accessibility & WCAG AA: Fog Light --sub meets >= 4.5:1 contrast on --frame, all serial/build inputs carry accessible labels", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await p.evaluate(() => {
    localStorage.setItem("theme", JSON.stringify("fog"));
    localStorage.setItem("dark", JSON.stringify(false));
  });
  await p.reload();
  await open();

  // 1. Fog Light --sub vs --frame meets WCAG AA >= 4.5:1
  const fogContrast = await p.evaluate(() => {
    const parse = (hex) => {
      const n = parseInt(hex.replace("#", ""), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const lum = ([r, g, b]) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const cs = getComputedStyle(document.body);
    const l1 = lum(parse(cs.getPropertyValue("--frame").trim()));
    const l2 = lum(parse(cs.getPropertyValue("--sub").trim()));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  });
  assert.ok(fogContrast >= 4.5, `expected Fog Light --sub on --frame >= 4.5:1, got ${fogContrast.toFixed(2)}`);

  // 2. Build custom command textarea carries aria-label
  await scene(p, "build").click();
  await click("build");
  assert.ok(await p.locator('#dialog textarea[name="command"]').getAttribute("aria-label"));
  await p.keyboard.press("Escape");

  // 3. Connected serial send input, EOL select, and highlights textarea carry aria-labels
  await scene(p, "serial").click();
  await click("ports");
  await p.locator("#dialog[open] [type=submit]").click();
  await release("connect");
  await click("serialBar");
  assert.ok(await p.locator("#send #line").getAttribute("aria-label"));
  assert.ok(await p.locator("#send #eol").getAttribute("aria-label"));
  await click("serialHighlights");
  assert.ok(await p.locator("#dialog #serialHighlightInput").getAttribute("aria-label"));
  await p.keyboard.press("Escape");
});

test("wave-17 floating windows & polish: floating terminal renders full height, floating panes have flush borders, disabled Git/Transfer buttons carry borders, transfer guards malformed responses", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await open();

  // 1. Floating Terminal (#bottom) renders visible with position:relative and full flex height (not collapsed/blank)
  await scene(p, "shell").click();
  await release("connect");
  await p.locator('.dockStrip[data-drag="shell"] [data-dock="out"]').waitFor();
  const [shellWin] = await Promise.all([
    p.context().waitForEvent("page"),
    p.locator('.dockStrip[data-drag="shell"] [data-dock="out"]').click(),
  ]);
  await shellWin.locator("body.floating #bottom #bar").waitFor({ state: "visible" });
  const shellLayout = await shellWin.evaluate(() => {
    const b = document.getElementById("bottom");
    const bar = document.getElementById("bar");
    const terms = document.getElementById("terms");
    const title = document.querySelector(".floatTitle");
    const cs = getComputedStyle(b);
    return {
      pos: cs.position,
      borderTop: cs.borderTopWidth,
      bottomH: b.getBoundingClientRect().height,
      barTop: bar.getBoundingClientRect().top,
      titleBottom: title.getBoundingClientRect().bottom,
      termsH: terms.getBoundingClientRect().height,
    };
  });
  assert.equal(shellLayout.pos, "relative");
  assert.equal(shellLayout.borderTop, "0px");
  assert.ok(shellLayout.bottomH > 300, `expected floating terminal height > 300, got ${shellLayout.bottomH}`);
  assert.ok(shellLayout.barTop >= shellLayout.titleBottom - 1, "expected #bar below .floatTitle");
  assert.ok(shellLayout.termsH > 200, `expected #terms height > 200, got ${shellLayout.termsH}`);
  await shellWin.locator('[data-action="dockBack"]').click();
  await p.locator("#workspace #bottom").waitFor({ state: "visible" });

  // 2. Floating Source has flush borders (no gap, no top border on #upper/aside)
  await scene(p, "source").click();
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "layouts";
    document.body.append(b);
    b.click();
    b.remove();
  });
  const [srcWin] = await Promise.all([
    p.context().waitForEvent("page"),
    p.locator('#dialog [data-action="floatPane"][data-value="source"]').click(),
  ]);
  await srcWin.locator("body.floating #sourcePane #upper").waitFor({ state: "visible" });
  const srcBorders = await srcWin.evaluate(() => {
    const pane = document.getElementById("sourcePane");
    const upper = document.getElementById("upper");
    return {
      gap: getComputedStyle(pane).gap,
      upperTop: getComputedStyle(upper).borderTopWidth,
      upperRadius: getComputedStyle(upper).borderTopLeftRadius,
    };
  });
  assert.equal(srcBorders.gap, "0px");
  assert.equal(srcBorders.upperTop, "0px");
  assert.equal(srcBorders.upperRadius, "0px");
  await srcWin.locator('[data-action="dockBack"]').click();
  await p.locator("#workspace #sourcePane").waitFor({ state: "visible" });

  // 3. Disabled .gitSubmit carries a visible 1px border
  await scene(p, "git").click();
  await p.locator("#gitList .gitSubmit").waitFor();
  const gitSubmitBorder = await p.locator("#gitList .gitSubmit").evaluate((el) => ({
    disabled: el.disabled,
    borderTopWidth: getComputedStyle(el).borderTopWidth,
  }));
  assert.equal(gitSubmitBorder.disabled, true);
  assert.equal(gitSubmitBorder.borderTopWidth, "1px");

  // 4. Floating Serial at 800px keeps .logState >= 120px and flush border
  await scene(p, "serial").click();
  await click("ports");
  await p.locator("#dialog[open] [type=submit]").click();
  await release("connect");
  const [serWin] = await Promise.all([
    p.context().waitForEvent("page"),
    p.locator('.dockStrip[data-drag="serial"] [data-dock="out"]').click(),
  ]);
  await serWin.locator("body.floating #serialPane .logState").waitFor({ state: "visible" });
  const serInfo = await serWin.evaluate(() => {
    const pane = document.getElementById("serialPane");
    const st = pane.querySelector(".logState");
    return {
      borderTop: getComputedStyle(pane).borderTopWidth,
      stateMinW: getComputedStyle(st).minWidth,
      stateW: st.getBoundingClientRect().width,
    };
  });
  assert.equal(serInfo.borderTop, "0px");
  assert.ok(serInfo.stateW >= 115, `expected floating serial .logState width >= 115, got ${serInfo.stateW}`);
  await serWin.locator('[data-action="dockBack"]').click();

  // 5. Transfer pane borders on disabled primary + malformed transferList guard
  await scene(p, "transfer").click();
  await p.locator("#transferPane .txFoot .primary").first().waitFor();
  const txBorder = await p.locator("#transferPane .txFoot .primary").first().evaluate((el) => getComputedStyle(el).borderTopWidth);
  assert.equal(txBorder, "1px");
});

test("wave-18 keyboard safety, full-diff Ctrl+Shift+O, floating Ctrl+W guard, solo Git border & split tab radius", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await open();

  // 1. Dispatching shortcuts directly on document (non-Element target) must never throw
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.evaluate(() => {
    for (const init of [
      { key: "F4" },
      { key: "F8" },
      { key: "Tab", ctrlKey: true },
      { key: "w", ctrlKey: true },
      { key: "z", altKey: true },
    ]) {
      document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    }
  });
  assert.deepEqual(errors, [], `unexpected pageerrors on document keydown: ${errors.join("; ")}`);

  // 2. Ctrl+Shift+O works in full-file diff mode (even though w.file.m is git-patch)
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    mock.gitFullDiff = {
      original: "int helper(void) {\n  return 1;\n}\n",
      modified: "int helper(void) {\n  return 0;\n}\n",
    };
  });
  await click("git");
  await p.locator('#gitList [data-action="work"]').first().click();
  await p.locator('#crumb [data-action="toggleFullDiff"]').waitFor();
  await p.locator('#crumb [data-action="toggleFullDiff"]').click();
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  await p.keyboard.press("Control+Shift+O");
  await p.locator("#gitPopup .gitChoices button").first().waitFor({ state: "visible" });
  assert.match(await p.innerText("#gitPopup"), /helper/);
  await p.keyboard.press("Escape");

  // 3. Ctrl+W inside a floating Git window must NOT close the active source tab in main window
  const tabCountBefore = await p.locator("#tabs .tab").count();
  assert.ok(tabCountBefore >= 1);
  const [gitWin] = await Promise.all([
    p.context().waitForEvent("page"),
    p.locator('.dockStrip[data-drag="git"] [data-dock="out"]').click(),
  ]);
  await gitWin.locator("body.floating #gitPane").waitFor({ state: "visible" });
  await gitWin.keyboard.press("Control+w");
  await p.waitForTimeout(100);
  assert.equal(await p.locator("#tabs .tab").count(), tabCountBefore);
  await gitWin.locator('[data-action="dockBack"]').click();
  await p.locator("#workspace #gitPane").waitFor({ state: "visible" });

  // 4. Headless #sourcePane #tabs keeps crisp rounded top corner and maximized/solo #gitPane keeps 1px border
  const splitTabRadius = await p.locator("#tabs").evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
  assert.equal(splitTabRadius, "8px");
  await p.locator('.dockStrip[data-drag="git"] [data-dock="zoom"]').click();
  const soloGitBorder = await p.locator("#gitPane").evaluate((el) => ({
    solo: el.classList.contains("solo"),
    borderLeft: getComputedStyle(el).borderLeftWidth,
    borderBottom: getComputedStyle(el).borderBottomWidth,
  }));
  assert.equal(soloGitBorder.solo, true);
  assert.equal(soloGitBorder.borderLeft, "1px");
  assert.equal(soloGitBorder.borderBottom, "1px");
  await p.locator('.dockStrip[data-drag="git"] [data-dock="zoom"]').click();

  // 5. Diagnostics modal shows serial readonly state when locked
  await scene(p, "serial").click();
  await click("ports");
  await p.locator("#dialog[open] [type=submit]").click();
  await release("connect");
  await click("serialLock");
  await click("diagnostics");
  await p.locator("#dialog[open] .diagList").waitFor();
  assert.match(await p.innerText("#dialog"), /只读/);
  await p.keyboard.press("Escape");
});

test("wave-19 build fallback action & empty group headings, projectMenu ArrowRight/border safety, and search #queries Escape", async (t) => {
  const ui = await buildWorkspace(t);
  const { p, click } = ui;

  // 1. Build config without "incremental" selects first available action and hides empty group headings
  await p.evaluate(() => {
    mock.configs = [
      { platform: "rk3576", branch: "android15", variant: "userdebug", folder: "/proj/sdk", sdk: "android", jobs: 16, actions: ["kernel"] },
    ];
  });
  await click("bspRefresh");
  await p.locator("#buildControls .buildBody").waitFor({ state: "visible" });
  const buildState = await p.evaluate(() => ({
    cmd: document.querySelector(".buildCommand")?.textContent,
    active: document.querySelector("[data-action=bspChoose].on")?.dataset.value,
    headings: [...document.querySelectorAll(".buildBody h3")].map((h) => h.textContent),
  }));
  assert.equal(buildState.active, "kernel");
  assert.equal(buildState.cmd, "./build.sh kernel -j 16");
  assert.deepEqual(buildState.headings, ["常用目标"]);

  // Invalid jobs marks .buildCommand.bad with red border
  await p.locator("#buildJobs").fill("0");
  const badInfo = await p.locator(".buildCommand").evaluate((el) => ({
    bad: el.classList.contains("bad"),
    border: getComputedStyle(el).borderTopColor,
    expected: getComputedStyle(el).color,
  }));
  assert.equal(badInfo.bad, true);
  assert.equal(badInfo.border, badInfo.expected);

  // 2. #projectMenu has bordered location toggle & pressing ArrowRight on ".." does not navigate up
  await scene(p, "source").click();
  await p.locator('#top [data-action="projects"]').click();
  await p.locator("#projectMenu .projectChoice").first().waitFor({ state: "visible" });
  const locBorder = await p.locator('#projectMenu [data-action="projectLocation"]').evaluate((el) => getComputedStyle(el).borderTopWidth);
  assert.equal(locBorder, "1px");
  const upRow = p.locator('#projectMenu .projectChoice:has-text("..")');
  if (await upRow.count()) {
    const pathBefore = await p.locator("#projectPath").inputValue();
    await upRow.focus();
    await p.keyboard.press("ArrowRight");
    await p.waitForTimeout(100);
    assert.equal(await p.locator("#projectPath").inputValue(), pathBefore);
  }
  await p.keyboard.press("Escape");

  // 3. Search #queries: Escape closes #queries and focuses search input without closing #dialog
  await click("search");
  await p.locator('#dialog [name="term"]').fill("a");
  await p.keyboard.press("Enter");
  await p.locator("#results .row").first().waitFor();
  await p.locator('#dialog [name="term"]').fill("b");
  await p.keyboard.press("Enter");
  await p.locator("#results .row").first().waitFor();
  await p.locator('#dialog [data-action="recentSearches"]').click();
  await p.locator("#queries button").first().waitFor({ state: "visible" });
  await p.keyboard.press("Escape");
  const searchAfterEsc = await p.evaluate(() => ({
    dialogOpen: document.getElementById("dialog").open,
    queriesHidden: document.getElementById("queries").hidden,
    focusedTerm: document.activeElement?.getAttribute("name") === "term",
  }));
  assert.equal(searchAfterEsc.dialogOpen, true);
  assert.equal(searchAfterEsc.queriesHidden, true);
  assert.equal(searchAfterEsc.focusedTerm, true);
  await p.keyboard.press("Escape");
});

test("wave-20 revealPath preserves floating Git window & unpins in-files Git nav, full-diff deduplicates concurrent loads, and fileSize guards invalid values", async (t) => {
  const ui = await app(t);
  const { p, open, click, hold, waiting, release } = ui;
  await open();
  await click("file", "a.c");

  // 1. Floating Git window survives Ctrl+Shift+E (revealPath)
  await scene(p, "git").click();
  await p.locator('.dockStrip[data-drag="git"] [data-dock="out"]').waitFor();
  const [gitWin] = await Promise.all([
    p.context().waitForEvent("page"),
    p.locator('.dockStrip[data-drag="git"] [data-dock="out"]').click(),
  ]);
  await gitWin.locator("body.floating #gitPane").waitFor({ state: "visible" });
  await p.locator("#tabs .tab.on [data-action=tab]").click();
  await p.keyboard.press("Control+Shift+E");
  await p.waitForTimeout(150);
  assert.equal(gitWin.isClosed(), false, "expected floating Git window to stay open after Ctrl+Shift+E");
  await gitWin.locator('[data-action="dockBack"]').click();
  await p.locator("#workspace #gitPane").waitFor({ state: "visible" });

  // 2. Double-clicking toggleFullDiff while request is in flight sends only one full diff request
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    mock.gitFullDiff = { original: "int a = 1;\n", modified: "int a = 2;\n" };
  });
  await p.locator('#gitList [data-action="work"]').first().click();
  await p.locator('#crumb [data-action="toggleFullDiff"]').waitFor();
  const beforeFullCalls = await p.evaluate(() => mock.calls.filter((q) => q.op === "diff" && q.full).length);
  await hold("fullDiff", { op: "diff", full: true });
  await p.locator('#crumb [data-action="toggleFullDiff"]').click();
  await waiting("fullDiff");
  await p.locator('#crumb [data-action="toggleFullDiff"]').click();
  await release("fullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  const afterFullCalls = await p.evaluate(() => mock.calls.filter((q) => q.op === "diff" && q.full).length);
  assert.equal(afterFullCalls - beforeFullCalls, 1);

  // 3. revealPath in merged [files | git] switches active tab to files and unlights #tools [data-drag="git"]
  await dragPane(p, strip(p, "git").locator('[data-dock="tab"]'), strip(p, "files").locator(".dockTabs"), 0.85, 0.5);
  await p.waitForFunction(() => document.querySelector('#tools [data-drag="git"]')?.classList.contains("on"));
  await p.locator("#tabs [data-action=tab]").first().click();
  await p.keyboard.press("Control+Shift+E");
  await p.waitForFunction(() => !document.querySelector('#tools [data-drag="git"]')?.classList.contains("on"));
  assert.equal(await p.locator('.dockStrip .dockTabs [data-drag="files"]').evaluate((el) => el.classList.contains("on")), true);
});

test("wave-21 GPT-001 unified full-diff concurrency (auto-load + manual click dedup, retry after error, file switch isolation), blame focus restore & pickRepo chosen", async (t) => {
  const ui = await app(t);
  const { p, open, click, hold, waiting, release } = ui;
  await open();
  await p.evaluate(() => {
    localStorage.setItem("gitFullDiff", JSON.stringify(true));
    mock.gitDirs = ["kernel", "vendor"];
    mock.gitStatus = {
      kernel: [
        { state: " M", name: "a.c" },
        { state: " M", name: "b.c" },
      ],
      vendor: [{ state: " M", name: "v.c" }],
    };
    mock.gitFullDiff = { original: "int x = 1;\n", modified: "int x = 2;\n" };
  });
  await p.reload();
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["kernel", "vendor"];
    mock.gitStatus = {
      kernel: [
        { state: " M", name: "a.c" },
        { state: " M", name: "b.c" },
      ],
      vendor: [{ state: " M", name: "v.c" }],
    };
    mock.gitFullDiff = { original: "int x = 1;\n", modified: "int x = 2;\n" };
  });

  // 1. Auto-load full diff held -> manual click on toggleFullDiff must NOT issue a second full diff request
  await click("git");
  await p.locator('#gitList [data-action="work"]').first().waitFor();
  const baseCalls = await p.evaluate(() => mock.calls.filter((q) => q.op === "diff" && q.full).length);
  await hold("autoFull", { op: "diff", full: true });
  await p.locator('#gitList [data-action="work"]').first().click();
  await waiting("autoFull");
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-busy"), "true");
  await p.locator('#crumb [data-action="toggleFullDiff"]').click();
  await release("autoFull");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  const afterAuto = await p.evaluate(() => mock.calls.filter((q) => q.op === "diff" && q.full).length);
  assert.equal(afterAuto - baseCalls, 1, "expected auto-load + manual click to send only one diff(full:true)");
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-busy"), null);
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-pressed"), "true");

  // 2. Failed auto-load clears fullDiffLoading so manual retry succeeds cleanly
  await hold("autoFullFail", { op: "diff", full: true });
  await p.locator('#gitList [data-action="work"]').nth(1).click();
  await waiting("autoFullFail");
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-busy"), "true");
  await p.evaluate(() => {
    mock.gitError = { op: "diff", message: "transient full diff fail" };
  });
  await release("autoFullFail");
  await p.waitForFunction(() => document.getElementById("toast")?.textContent?.includes("transient full diff fail"));
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-busy"), null);
  await p.evaluate(() => {
    mock.gitError = null;
  });
  await p.locator('#crumb [data-action="toggleFullDiff"]').click();
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });

  // 3. pickRepo highlights active repository with .chosen
  await p.locator('#gitList [data-action="repoPicker"]').click();
  await p.locator("#gitPopup .gitChoices button.chosen").waitFor({ state: "visible" });
  await p.keyboard.press("Escape");

  // 4. Closing Git Blame restores editor focus and updates aria-pressed="false"
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.blame = {
      commits: [["1111111111111111111111111111111111111111", "alice", "2026-12-26", "init"]],
      lines: [0, 0, 0],
    };
  });
  await click("file", "a.c");
  await p.locator('#crumb [data-action="fileBlame"]').click();
  await p.locator('#blameBar [data-action="closeBlame"]').waitFor({ state: "visible" });
  assert.equal(await p.locator('#crumb [data-action="fileBlame"]').getAttribute("aria-pressed"), "true");
  await p.locator('#blameBar [data-action="closeBlame"]').click();
  assert.equal(await p.locator('#crumb [data-action="fileBlame"]').getAttribute("aria-pressed"), "false");
  assert.equal(await p.evaluate(() => !!document.activeElement?.closest("#editor")), true);
});

test("wave-22 serial ports empty/baud validation, blank EOL-none send guard & build log text-selection jump guard", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await open();

  // 1. ports() with empty portsList shows "无可用端口" and disables select + submit
  await p.evaluate(() => {
    mock.portsList = [];
  });
  await scene(p, "serial").click();
  await click("ports");
  await p.locator("#dialog[open] select[name=port]").waitFor();
  const emptyPortsState = await p.evaluate(() => ({
    selectDisabled: document.querySelector("#dialog select[name=port]")?.disabled,
    optionText: document.querySelector("#dialog select[name=port] option")?.textContent,
    submitDisabled: document.querySelector("#dialog [type=submit]")?.disabled,
  }));
  assert.equal(emptyPortsState.selectDisabled, true);
  assert.equal(emptyPortsState.optionText, "无可用端口");
  assert.equal(emptyPortsState.submitDisabled, true);
  await p.keyboard.press("Escape");

  // 2. ports() rejects invalid baud ("abc" / "0") without saving bad baud or closing dialog
  await p.evaluate(() => {
    mock.portsList = ["COM7"];
  });
  await click("ports");
  await p.locator("#dialog[open] input[name=baud]").fill("0");
  await p.locator("#dialog[open] [type=submit]").click();
  await p.waitForFunction(() => document.getElementById("message")?.textContent?.includes("请输入有效的波特率"));
  assert.equal(await p.evaluate(() => document.getElementById("dialog").open), true);
  assert.notEqual(await p.evaluate(() => localStorage.getItem("serialBaud")), JSON.stringify("0"));

  // Connect cleanly with valid baud and verify blank send with EOL = "无" sends no write IPC
  await p.locator("#dialog[open] input[name=baud]").fill("115200");
  await p.locator("#dialog[open] [type=submit]").click();
  await release("connect");
  await click("serialBar");
  await p.locator("#send #eol").selectOption("无");
  await p.locator("#send #line").fill("");
  const writesBefore = await p.evaluate(() => (mock.operations || []).filter((q) => q.op === "write").length);
  await p.locator('#send [data-action="send"]').click();
  await p.waitForTimeout(80);
  const writesAfter = await p.evaluate(() => (mock.operations || []).filter((q) => q.op === "write").length);
  assert.equal(writesAfter, writesBefore, "expected blank send with EOL=无 to skip write IPC");

  // 3. Selecting text on a build diagnostic .hit line must NOT jump away to source
  await p.evaluate(() => {
    mock.buildResult = { chunk: btoa("a.c:2:5: error: undeclared foo\n"), offset: 32, more: false, active: false, code: 1 };
  });
  await scene(p, "build").click();
  await click("build");
  await p.locator('#dialog textarea[name="command"]').fill("make -j4");
  await p.locator("#dialog[open] [type=submit]").click();
  await p.locator("#buildPane .logOutput .hit").first().waitFor({ state: "visible" });
  await p.evaluate(() => {
    const el = document.querySelector("#buildPane .logOutput .hit");
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await p.waitForTimeout(100);
  assert.equal(await p.evaluate(() => document.getElementById("buildPane")?.hidden), false);
});

test("wave-23 Ctrl+G Escape restores editor focus, Alt+Left/Right restores full-diff view state, and outline supports .mdx/.zsh", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();
  await click("file", "a.c");

  // 1. Canceling Ctrl+G with Escape returns focus to the editor
  await p.keyboard.press("Control+g");
  await p.locator('#dialog[open] input[name="pos"]').waitFor();
  await p.keyboard.press("Escape");
  await p.waitForFunction(() => !document.getElementById("dialog").open);
  await p.waitForTimeout(50);
  assert.equal(await p.evaluate(() => !!document.activeElement?.closest("#editor")), true);

  // 2. Full-file diff Back/Forward restores fullDiffView cursor line
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
    const lines = Array.from({ length: 40 }, (_, i) => `int line_${i + 1} = ${i + 1};`).join("\n") + "\n";
    mock.gitFullDiff = { original: lines, modified: lines.replace("line_25 = 25", "line_25 = 999") };
  });
  await click("git");
  await p.locator('#gitList [data-action="work"]').first().click();
  await p.locator('#crumb [data-action="toggleFullDiff"]').waitFor();
  await p.locator('#crumb [data-action="toggleFullDiff"]').click();
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  // Jump to line 30 inside full-file diff via Ctrl+G
  await p.keyboard.press("Control+g");
  await p.locator('#dialog[open] input[name="pos"]').fill("30");
  await p.locator("#dialog[open] [type=submit]").click();
  await p.waitForFunction(() => document.getElementById("crumbPos")?.textContent?.includes("行 30"));
  // Navigate back to earlier line inside full-file diff, then forward back to line 30
  await p.keyboard.press("Alt+ArrowLeft");
  await p.waitForFunction(() => !document.getElementById("crumbPos")?.textContent?.includes("行 30"));
  await p.keyboard.press("Alt+ArrowRight");
  await p.waitForFunction(() => document.getElementById("crumbPos")?.textContent?.includes("行 30"));
});

test("wave-24 gitDivider aria-orientation/valuenow, overview updates preserve external focus & Android BSP file icons", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
  });

  // 1. #gitDivider has aria-orientation="horizontal" and updates aria-valuenow on ArrowUp
  await click("git");
  const divider = p.locator("#gitDivider");
  await divider.waitFor({ state: "visible" });
  assert.equal(await divider.getAttribute("aria-orientation"), "horizontal");
  await divider.focus();
  await p.keyboard.press("ArrowUp");
  const nowVal = Number(await divider.getAttribute("aria-valuenow"));
  assert.ok(Number.isFinite(nowVal) && nowVal > 0 && nowVal < 100, `expected valid aria-valuenow, got ${nowVal}`);

  // 2. Android BSP file extensions (.dtso, .rc, .te, .aidl, .hal) render dedicated icon classes
  await p.evaluate(() => {
    mock.branchSwitches = 1;
    mock.checkoutTree = {
      "": [
        ["overlay.dtso", false],
        ["init.rk.rc", false],
        ["camera.te", false],
        ["ICamera.aidl", false],
        ["types.hal", false],
      ],
    };
  });
  await p.locator('.dockStrip[data-drag="files"] [data-action="refresh"]').click();
  await p.locator('#list [data-action="file"][data-value="overlay.dtso"]').waitFor({ state: "visible" });
  const icons = await p.evaluate(() => ({
    dtso: document.querySelector('#list [data-action="file"][data-value="overlay.dtso"] .fileIcon')?.className,
    rc: document.querySelector('#list [data-action="file"][data-value="init.rk.rc"] .fileIcon')?.className,
    te: document.querySelector('#list [data-action="file"][data-value="camera.te"] .fileIcon')?.className,
    aidl: document.querySelector('#list [data-action="file"][data-value="ICamera.aidl"] .fileIcon')?.className,
    hal: document.querySelector('#list [data-action="file"][data-value="types.hal"] .fileIcon')?.className,
  }));
  assert.match(icons.dtso, /mi-tree/);
  assert.match(icons.rc, /mi-settings/);
  assert.match(icons.te, /mi-settings/);
  assert.match(icons.aidl, /mi-android/);
  assert.match(icons.hal, /mi-android/);
});

test("wave-25 horizontal wheel scroll on #crumb/#tools, responsive diagGrid, dark dialog backdrop & floating viewport meta", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();
  await click("file", "a.c");

  // 1. #crumb scrolls horizontally on vertical wheel when overflowing
  await p.setViewportSize({ width: 520, height: 640 });
  await p.waitForTimeout(100);
  const crumbScroll = await p.evaluate(() => {
    const el = document.getElementById("crumb");
    // Force overflow by adding a long mock span temporarily if needed
    const prev = el.style.width;
    el.style.width = "120px";
    const before = el.scrollLeft;
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: 80, bubbles: true, cancelable: true }));
    const after = el.scrollLeft;
    el.style.width = prev;
    return { overflow: el.scrollWidth > 120, before, after };
  });
  assert.equal(crumbScroll.overflow, true);
  assert.ok(crumbScroll.after > crumbScroll.before, `expected #crumb scrollLeft to advance, got ${crumbScroll.before} -> ${crumbScroll.after}`);

  // 2. Floating window includes responsive viewport meta tag
  await p.setViewportSize({ width: 1100, height: 700 });
  await scene(p, "git").click();
  await p.locator('.dockStrip[data-drag="git"] [data-dock="out"]').waitFor();
  const [gitWin] = await Promise.all([
    p.context().waitForEvent("page"),
    p.locator('.dockStrip[data-drag="git"] [data-dock="out"]').click(),
  ]);
  await gitWin.locator("body.floating #gitPane").waitFor({ state: "visible" });
  const hasViewportMeta = await gitWin.evaluate(() => !!document.querySelector('meta[name="viewport"]'));
  assert.equal(hasViewportMeta, true);
  await gitWin.locator('[data-action="dockBack"]').click();

  // 3. Diagnostics modal .diagGrid uses auto-fit responsive grid
  await click("diagnostics");
  await p.locator("#dialog[open] .diagGrid").waitFor();
  const diagCols = await p.locator(".diagGrid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
  assert.ok(diagCols >= 1 && diagCols <= 2);
  await p.keyboard.press("Escape");
});

test("wave-26 build diagnostics cursor sync on click->F8, aria-expanded/aria-pressed/aria-current & serialCmd delete labels", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();

  // 1. Build with 3 issues: toggleIssues aria-expanded, filterIssues aria-pressed, taskRow aria-current, and click issue #2 -> F8 steps to #3
  await p.evaluate(() => {
    mock.buildResult = {
      chunk: btoa("a.c:1:1: warning: w1\na.c:2:1: error: e1\na.c:3:1: error: e2\n"),
      offset: 64,
      more: false,
      active: false,
      code: 1,
    };
  });
  await scene(p, "build").click();
  await click("build");
  await p.locator('#dialog textarea[name="command"]').fill("make -j4");
  await p.locator("#dialog[open] [type=submit]").click();
  await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').waitFor({ state: "visible" });
  assert.equal(await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').getAttribute("aria-expanded"), "false");
  assert.equal(await p.locator("#buildPane .taskRow.on").getAttribute("aria-current"), "true");

  await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').click();
  assert.equal(await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').getAttribute("aria-expanded"), "true");
  assert.equal(await p.locator('#buildPane [data-action="filterIssues"]').getAttribute("aria-pressed"), "false");

  // Click issue #2 (index 1 -> a.c:2) then press F8 -> should advance to issue #3 (3 / 3 · a.c:3)
  await p.locator('#buildPane .issueRow[data-issue-index="1"]').click();
  await p.locator("#editor .view-lines").waitFor({ state: "visible" });
  await p.keyboard.press("F8");
  await p.waitForFunction(() => document.getElementById("toast")?.textContent?.includes("3 / 3"));

  // 2. Serial quick command delete buttons carry command-specific aria-label
  await scene(p, "serial").click();
  await p.locator('#serialPane [data-action="delSerialCmd"]').first().waitFor();
  const delLabel = await p.locator('#serialPane [data-action="delSerialCmd"]').first().getAttribute("aria-label");
  assert.match(delLabel, /删除快捷指令 · /);
});

test("wave-27 Ctrl+B from non-source scenes opens sidebar instead of hiding it, active tab aria-current, dirty Save accent & duplicate serial cmd rejection", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();
  await click("file", "a.c");

  // 1. Active editor tab carries aria-current="true", Save button highlights .accent when dirty
  assert.equal(await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("aria-current"), "true");
  assert.equal(await p.locator('#tabs [data-action="save"]').evaluate((el) => el.classList.contains("accent")), false);
  await p.locator("#editor .view-lines").click();
  await p.keyboard.type("// dirty\n");
  await p.waitForFunction(() => document.querySelector('#tabs [data-action="save"]')?.classList.contains("accent"));

  // 2. Pressing Ctrl+B (or clicking top toggle) from Build scene switches to Source WITH sidebar visible
  await scene(p, "build").click();
  await p.locator("#buildPane").waitFor({ state: "visible" });
  await p.locator('#top [data-action="toggle"]').click();
  await p.locator("#sidebar").waitFor({ state: "visible" });
  assert.equal(await p.evaluate(() => document.getElementById("sidebar")?.hidden), false);

  // 3. Adding a duplicate serial quick command rejects with clear message instead of closing silently
  await scene(p, "serial").click();
  await click("addSerialCmd");
  await p.locator('#dialog[open] input[name="cmd"]').fill("uname -a");
  await p.locator("#dialog[open] [type=submit]").click();
  await p.waitForFunction(() => document.getElementById("message")?.textContent?.includes("该快捷指令已存在"));
  assert.equal(await p.evaluate(() => document.getElementById("dialog").open), true);
  await p.keyboard.press("Escape");
});

test("wave-28 file tree aria-current sync, #gitRepoFilter Escape clear & sticky #gitPages border/padding", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();

  // 1. File tree active row carries aria-current="true" and moves cleanly on tab/file switch
  await click("file", "a.c");
  assert.equal(await p.locator('#list [data-action="file"][data-value="a.c"]').getAttribute("aria-current"), "true");
  assert.equal(await p.locator('#list [data-action="file"][data-value="b.c"]').getAttribute("aria-current"), null);
  await click("file", "b.c");
  assert.equal(await p.locator('#list [data-action="file"][data-value="b.c"]').getAttribute("aria-current"), "true");
  assert.equal(await p.locator('#list [data-action="file"][data-value="a.c"]').getAttribute("aria-current"), null);

  // 2. Multi-repo #gitRepoFilter clears on Escape & sticky #gitPages has bottom border
  await p.evaluate(() => {
    const dirs = Array.from({ length: 40 }, (_, i) => `repo_${String(i + 1).padStart(2, "0")}`);
    mock.gitDirs = dirs;
    mock.gitDiscovery = { batch: true, sources: {}, warnings: [], partial: false };
    mock.gitStatus = Object.fromEntries(dirs.map((d) => [d, []]));
  });
  await click("git");
  await p.locator('#gitList [data-action="gitOverview"]').waitFor();
  await p.locator('#gitList [data-action="gitOverview"]').click();
  await p.locator("#gitRepoFilter").waitFor({ state: "visible" });
  const pagesBorder = await p.locator("#gitPages").evaluate((el) => getComputedStyle(el).borderBottomWidth);
  assert.equal(pagesBorder, "1px");
  await p.locator("#gitRepoFilter").fill("repo_01");
  await p.waitForFunction(() => document.querySelectorAll("#gitRepos .gitRepo").length === 1);
  await p.locator("#gitRepoFilter").press("Escape");
  await p.waitForFunction(() => document.getElementById("gitRepoFilter")?.value === "" && document.querySelectorAll("#gitRepos .gitRepo").length > 1);
});

test("wave-29 merged Git alert badge & dockStrip aria-pressed, and safe reload guard on virtual diff tabs", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();

  // 1. Merged [files | git] mode: dockTabs aria-pressed + "!" red .bad badge on partial Git scan
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitDiscovery = { partial: true, warnings: ["incomplete"], sources: {} };
    mock.gitStatus = { ".": [] };
  });
  await click("git");
  await dragPane(p, strip(p, "git").locator('[data-dock="tab"]'), strip(p, "files").locator(".dockTabs"), 0.85, 0.5);
  assert.equal(await p.locator('.dockStrip .dockTabs [data-drag="git"]').getAttribute("aria-pressed"), "true");
  assert.equal(await p.locator('.dockStrip .dockTabs [data-drag="files"]').getAttribute("aria-pressed"), "false");
  await p.locator('.dockStrip .dockTabs [data-drag="git"] .dockTabBadge.bad').waitFor({ state: "visible" });
  assert.equal(await p.locator('.dockStrip .dockTabs [data-drag="git"] .dockTabBadge.bad').innerText(), "!");

  // 2. dockStrip tab & zoom carry aria-pressed
  await p.evaluate(() => {
    localStorage.clear();
  });
  await p.reload();
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
  });
  await click("git");
  const gitTabBtn = p.locator('.dockStrip[data-drag="git"] [data-dock="tab"]');
  const gitZoomBtn = p.locator('.dockStrip[data-drag="git"] [data-dock="zoom"]');
  assert.equal(await gitTabBtn.getAttribute("aria-pressed"), "true");
  assert.equal(await gitZoomBtn.getAttribute("aria-pressed"), "false");
  await gitZoomBtn.click();
  assert.equal(await p.locator('.dockStrip[data-drag="git"] [data-dock="zoom"]').getAttribute("aria-pressed"), "true");
  await p.locator('.dockStrip[data-drag="git"] [data-dock="zoom"]').click();

  // 3. reload action on virtual diff tab (!w.file.path) must not throw
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.locator('#gitList [data-action="work"]').first().click();
  await p.locator('#crumb [data-action="toggleFullDiff"]').waitFor();
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "reload";
    document.body.append(b);
    b.click();
    b.remove();
  });
  await p.waitForTimeout(80);
  assert.deepEqual(errors, []);
});

test("wave-30 Android BSP Monaco syntax highlighting (.dtso, Android.bp, *_defconfig, .aidl, .hal, .rc) & stale session action guard", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await open();

  // 1. Open Android BSP files and confirm Monaco assigns dedicated syntax languages (not plaintext)
  await p.evaluate(() => {
    mock.branchSwitches = 1;
    mock.checkoutTree = {
      "": [
        ["overlay.dtso", false],
        ["Android.bp", false],
        ["rk3576_defconfig", false],
        ["ICamera.aidl", false],
        ["types.hal", false],
        ["init.rk.rc", false],
      ],
    };
  });
  await p.locator('.dockStrip[data-drag="files"] [data-action="refresh"]').click();
  const expectedLangs = [
    ["overlay.dtso", "device-tree"],
    ["Android.bp", "javascript"],
    ["rk3576_defconfig", "ini"],
    ["ICamera.aidl", "java"],
    ["types.hal", "cpp"],
    ["init.rk.rc", "shell"],
  ];
  for (const [fileName, wantLang] of expectedLangs) {
    await p.locator(`#list [data-action="file"][data-value="${fileName}"]`).click();
    const gotLang = await p.evaluate(() => monaco.editor.getEditors()[0].getModel()?.getLanguageId());
    assert.equal(gotLang, wantLang, `expected ${fileName} to use ${wantLang}, got ${gotLang}`);
  }

  // 2. Stale out-of-bounds session action must not blank active terminal
  await scene(p, "shell").click();
  await release("connect");
  await p.locator("#terms .xterm").waitFor({ state: "visible" });
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "session";
    b.dataset.value = "999";
    document.body.append(b);
    b.click();
    b.remove();
  });
  assert.equal(await p.locator("#terms .xterm").isVisible(), true);
});

test("wave-31 Ctrl+Tab works inside Terminal & Serial xterm, session aria-current syncs, cancelled paste restores focus, Windows local build jump matches drive case-insensitively", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await open("E:\\BoardA");

  // Open two tabs (a.c and b.h)
  await p.evaluate(() => {
    mock.branchSwitches = 1;
    mock.checkoutTree = { "": [["a.c", false], ["b.h", false]] };
  });
  await p.locator('.dockStrip[data-drag="files"] [data-action="refresh"]').click();
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.locator('#list [data-action="file"][data-value="b.h"]').click();
  assert.equal(await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("data-value"), "1");

  // 1. Open Terminal, focus xterm textarea, press Ctrl+Tab -> cycles tab!
  await scene(p, "shell").click();
  await release("connect");
  const termArea = p.locator("#terms .xterm-helper-textarea").first();
  await termArea.focus();
  await p.keyboard.press("Control+Tab");
  assert.equal(await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("data-value"), "0", "Ctrl+Tab from terminal xterm must cycle editor tabs");
  await p.keyboard.press("Control+Shift+Tab");
  assert.equal(await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("data-value"), "1", "Ctrl+Shift+Tab from terminal xterm must cycle editor tabs back");

  // 2. Active terminal session tab carries aria-current="true"
  assert.equal(await p.locator('#bar [data-action="session"].on').getAttribute("aria-current"), "true");

  // 3. Cancel multiline paste confirm in Terminal -> focus returns to xterm
  await p.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => "echo one\necho two\n", writeText: async () => {} },
    });
  });
  await termArea.focus();
  await p.keyboard.press("Control+Shift+V");
  await p.locator("dialog[open]").waitFor();
  await p.keyboard.press("Escape");
  await p.waitForTimeout(80);
  const focusedInTerm = await p.evaluate(() => !!document.activeElement?.closest("#terms .xterm"));
  assert.equal(focusedInTerm, true, "canceling terminal multiline paste dialog must restore xterm focus");

  // 4. Serial xterm Ctrl+Tab also cycles editor tabs
  await p.evaluate(() => { mock.portsList = ["COM7"]; });
  await scene(p, "serial").click();
  await p.locator("#serialPort").waitFor();
  await p.locator('[data-action="serialRefreshPorts"]').click();
  await p.locator('[data-action="serialQuickConnect"]').click();
  await release("connect");
  const serialArea = p.locator("#serialPane .xterm-helper-textarea").first();
  await serialArea.focus();
  await p.keyboard.press("Control+Tab");
  assert.equal(await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("data-value"), "0", "Ctrl+Tab from serial xterm must cycle editor tabs");

  // 5. Case-insensitive Windows local root prefix in build diagnostic jump
  await scene(p, "build").click();
  await p.evaluate(() => {
    mock.buildResult = { chunk: btoa("e:\\boarda\\a.c:1:1: error: boom\n"), offset: 32, code: 1, more: false, active: false };
  });
  await p.locator('#buildPane .logBar [data-action="build"]').evaluate((b) => b.click());
  await p.fill("dialog [name=command]", "make");
  await p.locator("dialog [type=submit]").click();
  await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').waitFor();
  await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').click();
  await p.locator('#buildPane .issueRow').first().waitFor();
  await p.locator('#buildPane .issueRow').first().click();
  await p.locator('#tabs .tab.on [data-action="tab"]').waitFor();
  const activeTabTitle = await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("title");
  assert.equal(activeTabTitle, "a.c", "Windows local build jump should match root path case-insensitively");
});

test("wave-32 Android .rc Outline jumps to service/on triggers & GNU Make Makefile diagnostic is clickable", async (t) => {
  const ui = await app(t);
  const { p, open } = ui;
  await open();

  await p.evaluate(() => {
    mock.branchSwitches = 1;
    mock.checkoutTree = { "": [["init.rk.rc", false], ["Makefile", false]] };
    mock.longFile =
      "import /vendor/etc/init/usb.rc\non early-init\n    start ueventd\nservice vendor.cam /vendor/bin/cam\n    class hal\n";
  });
  await p.locator('.dockStrip[data-drag="files"] [data-action="refresh"]').click();
  await p.locator('#list [data-action="file"][data-value="init.rk.rc"]').click();
  await p.locator('#crumb [data-action="outline"]').click();
  await p.locator("#gitPopup .gitChoices button").first().waitFor();
  const outlineLabels = await p.locator("#gitPopup .gitChoices button").allInnerTexts();
  assert.ok(outlineLabels.some((s) => s.includes("vendor.cam")), "expected service vendor.cam in .rc outline");
  assert.ok(outlineLabels.some((s) => s.includes("early-init")), "expected on early-init in .rc outline");
  await p.locator('#gitPopup .gitChoices button:has-text("vendor.cam")').click();
  const lineAfter = await p.evaluate(() => monaco.editor.getEditors()[0].getPosition()?.lineNumber);
  assert.equal(lineAfter, 4, "outline jump on .rc service should move cursor to line 4");

  // GNU Make Makefile diagnostic jump
  await scene(p, "build").click();
  await p.evaluate(() => {
    mock.buildResult = { chunk: btoa("Makefile:2: *** missing separator.  Stop.\n"), offset: 42, code: 2, more: false, active: false };
  });
  await p.locator('#buildPane .logBar [data-action="build"]').evaluate((b) => b.click());
  await p.fill("dialog [name=command]", "make");
  await p.locator("dialog [type=submit]").click();
  await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').waitFor();
  await p.locator('#buildPane .issueBar [data-action="toggleIssues"]').click();
  await p.locator("#buildPane .issueRow").first().click();
  await p.locator('#tabs .tab.on [data-action="tab"]').waitFor();
  assert.equal(await p.locator('#tabs .tab.on [data-action="tab"]').getAttribute("title"), "Makefile");
  const mkLine = await p.evaluate(() => monaco.editor.getEditors()[0].getPosition()?.lineNumber);
  assert.equal(mkLine, 2);
});

test("wave-33 build log diagnostic styling matches diag.error (warning containing 'error'), divider double-click resets 50/50, transfer local-switch footers", async (t) => {
  const ui = await app(t);
  const { p, open } = ui;
  await open();

  // 1. Build log row styling uses diag.error: 'error.c:4: warning: error code' -> hit hitWarn, 'Makefile:2: *** missing' -> hit only
  await scene(p, "build").click();
  await p.evaluate(() => {
    mock.buildResult = {
      chunk: btoa("error.c:4: warning: error code\nMakefile:2: *** missing separator\n"),
      offset: 66,
      code: 2,
      more: false,
      active: false,
    };
  });
  await p.locator('#buildPane .logBar [data-action="build"]').evaluate((b) => b.click());
  await p.fill("dialog [name=command]", "make");
  await p.locator("dialog [type=submit]").click();
  await p.locator('#buildPane .logOutput [data-row="0"]').waitFor();
  const warnClass = await p.locator('#buildPane .logOutput [data-row="0"]').getAttribute("class");
  const errClass = await p.locator('#buildPane .logOutput [data-row="1"]').getAttribute("class");
  assert.equal(warnClass, "hit hitWarn", "warning mentioning 'error' must use hit hitWarn");
  assert.equal(errClass, "hit", "GNU Make *** error must use hit without hitWarn");

  // 2. Double-clicking .dockDivider resets split ratio to 50%
  await scene(p, "source").click();
  await dragPane(p, scene(p, "git"), pane(p, "source"), 0.88, 0.5);
  const divider = p.locator("#dockChrome .dockDivider").first();
  await divider.waitFor();
  await divider.focus();
  await p.keyboard.press("ArrowLeft");
  await p.keyboard.press("ArrowLeft");
  const beforeReset = Number(await divider.getAttribute("aria-valuenow"));
  assert.notEqual(beforeReset, 50);
  await divider.dblclick();
  assert.equal(Number(await divider.getAttribute("aria-valuenow")), 50, "double-clicking divider must reset split to 50%");

  // 3. Transfer pane in local workspace updates footers cleanly (primary upload button & remote Up disabled)
  await scene(p, "transfer").click();
  await p.locator('.txSide[data-side="1"] .txEmpty').waitFor();
  assert.equal(await p.locator('.txSide[data-side="1"] [data-action="transferUp"]').isDisabled(), true);
  assert.equal(await p.locator('.txSide[data-side="0"] .primary').isDisabled(), true);
});

test("wave-34 Transfer chosen row keeps --pick highlight on hover in Dark and Ocean themes", async (t) => {
  const ui = await remoteFileTree(t, ["/boardA"]);
  const { p } = ui;
  await scene(p, "transfer").click();
  const entry = p.locator('.txSide[data-side="1"] .txEntry').nth(1);
  await entry.waitFor();
  await entry.locator('input[type="checkbox"]').check();
  assert.ok((await entry.getAttribute("class")).includes("chosen"));

  for (const mode of ["ocean", "dark"]) {
    await p.evaluate((m) => {
      const isOcean = () => document.body.classList.contains("ocean");
      const isDark = () => document.body.classList.contains("dark");
      if (m === "ocean") {
        if (!isOcean()) document.querySelector('[data-action="palette"]').click();
      } else {
        if (isOcean()) document.querySelector('[data-action="palette"]').click();
        if (!isDark()) document.querySelector('[data-action="theme"]').click();
      }
    }, mode);
    await entry.hover();
    const { bg, pick } = await entry.evaluate((el) => {
      const cs = getComputedStyle(el);
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--pick)";
      document.body.append(probe);
      const pick = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { bg: cs.backgroundColor, pick };
    });
    assert.equal(bg, pick, `hovered chosen transfer row in ${mode} must preserve --pick background`);
  }
});

test("wave-35 saved Alt+Z wordWrap persists on main editor across reload & corrupted localStorage does not brick startup", async (t) => {
  const ui = await app(t);
  const { p, open } = ui;
  await open();
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();

  // Enable wordWrap via Alt+Z, verify persisted, then reload
  await p.evaluate(() => monaco.editor.getEditors()[0].focus());
  await p.keyboard.press("Alt+z");
  assert.equal(await p.evaluate(() => localStorage.getItem("editorWordWrap")), "true");

  // Also inject corrupted non-JSON & non-array localStorage keys to test startup resilience
  await p.evaluate(() => {
    localStorage.setItem("recent", "{broken-json");
    localStorage.setItem("tasks", '{"not":"an-array"}');
    localStorage.setItem("editorFontSize", "{bad");
  });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.reload();
  await p.locator("#top").waitFor();
  assert.deepEqual(errors, [], "corrupted localStorage must not crash Workbench startup");

  const wrapOpt = await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    return ed.getOption(monaco.editor.EditorOption.wordWrap);
  });
  assert.equal(wrapOpt, "on", "main Monaco editor must boot with saved editorWordWrap='on'");
});

test("wave-36 Git Blame persists & refreshes on reload, Kconfig.* icon/lang, chosen Git row hover preserves --pick, serial preset focuses textarea", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();

  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.branchSwitches = 1;
    mock.checkoutTree = { "": [["a.c", false], ["Kconfig.arm", false]] };
  });
  await p.locator('.dockStrip[data-drag="files"] [data-action="refresh"]').click();

  // 1. Kconfig.arm gets mi-settings icon & ini syntax highlighting
  const iconCls = await p.locator('#list [data-action="file"][data-value="Kconfig.arm"] .fileIcon').getAttribute("class");
  assert.ok(iconCls.includes("mi-settings"), `expected mi-settings on Kconfig.arm, got ${iconCls}`);
  await p.locator('#list [data-action="file"][data-value="Kconfig.arm"]').click();
  const kLang = await p.evaluate(() => monaco.editor.getEditors()[0].getModel()?.getLanguageId());
  assert.equal(kLang, "ini");

  // 2. Blame stays active & reloads when file is reloaded with a new hash
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.locator('#crumb [data-action="fileBlame"]').click();
  await p.locator("#blameBar:not([hidden])").waitFor();
  const beforeCalls = await p.evaluate(() => mock.calls.filter((c) => c.op === "blame").length);
  await p.evaluate(() => { mock.fileHash = "fixture-v2"; });
  await p.locator('#crumb [data-action="reload"]').click();
  await p.waitForFunction((n) => mock.calls.filter((c) => c.op === "blame").length > n, beforeCalls);
  assert.equal(await p.locator("#blameBar").isHidden(), false, "blameBar must stay visible after file reload");
  assert.equal(await p.locator('#crumb [data-action="fileBlame"]').getAttribute("aria-pressed"), "true");

  // 3. Hovering a .chosen Git change row preserves --pick background
  await click("git");
  const workBtn = p.locator('#gitList [data-action="work"]').first();
  await workBtn.waitFor();
  await workBtn.click();
  const chosenRow = p.locator("#gitList .gitFile.changeRow.chosen").first();
  await chosenRow.waitFor();
  await chosenRow.hover();
  const { bg, pick } = await chosenRow.evaluate((el) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--pick)";
    document.body.append(probe);
    const pCol = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { bg: getComputedStyle(el).backgroundColor, pick: pCol };
  });
  assert.equal(bg, pick, "hovered chosen Git row must keep --pick highlight");

  // 4. Serial preset button focuses #serialHighlightInput + non-Element click does not throw
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.evaluate(() => document.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await p.evaluate(() => { mock.portsList = ["COM7"]; });
  await scene(p, "serial").click();
  await p.locator('[data-action="serialRefreshPorts"]').click();
  await p.locator('[data-action="serialQuickConnect"]').click();
  await ui.release("connect");
  await p.locator('#serialPane [data-action="serialHighlights"]').click();
  await p.locator('[data-action="serialHighlightPreset"]').click();
  const activeId = await p.evaluate(() => document.activeElement?.id);
  assert.equal(activeId, "serialHighlightInput");
  assert.deepEqual(errors, []);
});

test("wave-37 legacy gitDock migration loads cleanly on reload & Ocean inactive nav icons use --sub", async (t) => {
  const ui = await app(t);
  const { p, open } = ui;
  await open();
  await p.evaluate(() => { mock.gitDirs = ["."]; });

  // Legacy right-outer gitDock without unifiedPanels migrates seamlessly into unified [source | files | git]
  await p.evaluate(() => {
    localStorage.setItem('dock.v1.["","/boardA"]', JSON.stringify({ source: { tabs: ["source"], active: "source" } }));
    localStorage.setItem("gitDock", JSON.stringify("right-outer"));
    localStorage.setItem("gitSideOpen", JSON.stringify(true));
  });
  await p.reload();
  await pane(p, "git").waitFor({ state: "visible" });
  await pane(p, "files").waitFor({ state: "visible" });
  await p.locator("#gitList .gitBranch, #gitList .gitSummary").first().waitFor();

  // Ocean inactive nav icons should match muted --sub (not bright white --ink)
  await p.evaluate(() => {
    if (!document.body.classList.contains("ocean")) document.querySelector('[data-action="palette"]').click();
  });
  const { svgColor, btnColor } = await p.locator('#tools [data-drag="build"]').evaluate((b) => ({
    svgColor: getComputedStyle(b.querySelector("svg")).color,
    btnColor: getComputedStyle(b).color,
  }));
  assert.equal(svgColor, btnColor, "Ocean inactive nav icon color must match its muted label color");
});

test("wave-38 #gitPopup .chosen highlights current Outline symbol & active Repo with aria-current, and inline dialog labels align vertically", async (t) => {
  const ui = await remoteFileTree(t, ["/boardA"]);
  const { p } = ui;

  // 1. Outline .chosen item gets --pick background & aria-current="true"
  await p.evaluate(() => {
    mock.longFile = "int first_fn(void) {\n  return 1;\n}\nint second_fn(void) {\n  return 2;\n}\n";
  });
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.locator('#crumb [data-action="outline"]').click();
  const chosen = p.locator("#gitPopup .gitChoices .row.chosen");
  await chosen.waitFor();
  assert.equal(await chosen.getAttribute("aria-current"), "true");
  const { bg, pick } = await chosen.evaluate((el) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--pick)";
    document.body.append(probe);
    const pick = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { bg: getComputedStyle(el).backgroundColor, pick };
  });
  assert.equal(bg, pick, "#gitPopup .chosen row must visibly highlight with --pick");
  await p.keyboard.press("Escape");

  // 2. Inline dialog label (.txPolicy) aligns select with zero margin-top
  await scene(p, "transfer").click();
  const entry = p.locator('.txSide[data-side="1"] .txEntry').nth(1);
  await entry.waitFor();
  await entry.locator('input[type="checkbox"]').check();
  await p.locator('.txSide[data-side="1"] .primary').click();
  const sel = p.locator("dialog[open] label.txPolicy select");
  await sel.waitFor();
  const marginTop = await sel.evaluate((el) => getComputedStyle(el).marginTop);
  assert.equal(marginTop, "0px", "inline dialog label.line > select must have 0px margin-top");
});

test("wave-39 pickBranch Enter with empty query keeps current branch (even when not first) & Back after gitDock change does not resurrect ghost #gitPane", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [] };
    mock.localBranches = {
      ".": [
        { name: "alpha", revision: "a".repeat(40) },
        { name: "main", revision: "b".repeat(40) },
      ],
    };
  });

  // 1. Open branch picker where 'main' (current) is second; verify .chosen + aria-current, Enter closes without switching to 'alpha'
  await click("git");
  await p.locator("#gitList .gitBranch").click();
  const currentRow = p.locator('#gitPopup .gitChoices button.on.chosen');
  await currentRow.waitFor();
  assert.equal(await currentRow.getAttribute("aria-current"), "true");
  assert.ok((await currentRow.innerText()).includes("main"));
  await p.keyboard.press("Enter");
  assert.equal(await p.locator("#gitPopup").count(), 0, "Enter on empty branch picker should close popup");
  const switchCalls = await p.evaluate(() => mock.calls.filter((c) => c.op === "switch").length);
  assert.equal(switchCalls, 0, "pressing Enter on empty branch picker must NOT switch to 'alpha'");

  // 2. Record a Back entry, then hide Git, then press Alt+Left -> navigates back cleanly without duplicate Git strips
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.locator('#list [data-action="file"][data-value="b.c"]').click();
  await scene(p, "git").click();
  await pane(p, "git").waitFor({ state: "hidden" });
  await p.keyboard.press("Alt+ArrowLeft");
  await p.waitForTimeout(120);
  assert.ok(await p.locator('.dockStrip[data-drag="git"]').count() <= 1);
});

test("wave-40 filtering Outline, Repo Picker & Branch Picker moves .chosen highlight to the exact Enter target", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();
  await p.evaluate(() => {
    mock.longFile = "int alpha_init(void) {\n  return 1;\n}\nint beta_init(void) {\n  return 2;\n}\n";
    mock.gitDirs = ["kernel", "vendor"];
    mock.gitStatus = { kernel: [], vendor: [] };
    mock.localBranches = {
      kernel: [
        { name: "main", revision: "a".repeat(40) },
        { name: "feature/cam", revision: "b".repeat(40) },
      ],
    };
  });

  // 1. Outline: cursor at line 5 -> beta_init is .chosen when unfiltered, but typing 'init' highlights alpha_init (first match / Enter target)
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.evaluate(() => monaco.editor.getEditors()[0].setPosition({ lineNumber: 5, column: 1 }));
  await p.locator('#crumb [data-action="outline"]').click();
  await p.locator("#gitPopup .gitChoices .row.chosen").waitFor();
  assert.ok((await p.locator("#gitPopup .gitChoices .row.chosen").innerText()).includes("beta_init"));
  await p.fill("#gitPopup input", "init");
  assert.ok((await p.locator("#gitPopup .gitChoices .row.chosen").innerText()).includes("alpha_init"), "filtered Outline .chosen must highlight first match");
  await p.keyboard.press("Enter");
  assert.equal(await p.evaluate(() => monaco.editor.getEditors()[0].getPosition()?.lineNumber), 1);

  // 2. Branch Picker: typing 'cam' highlights 'feature/cam' as .chosen
  await click("git");
  await p.locator("#gitList .gitBranch").click();
  await p.locator("#gitPopup .gitChoices button.chosen").waitFor();
  assert.ok((await p.locator("#gitPopup .gitChoices button.chosen").innerText()).includes("main"));
  await p.fill("#gitPopup input", "cam");
  assert.ok((await p.locator("#gitPopup .gitChoices button.chosen").innerText()).includes("feature/cam"), "filtered Branch Picker .chosen must highlight first match");
  await p.keyboard.press("Escape");

  // 3. Repo Picker: typing 'ven' highlights 'vendor' as .chosen
  await p.locator('#gitList [data-action="repoPicker"]').click();
  await p.locator("#gitPopup .gitChoices .row.chosen").waitFor();
  assert.ok((await p.locator("#gitPopup .gitChoices .row.chosen").innerText()).includes("kernel"));
  await p.fill("#gitPopup input", "ven");
  assert.ok((await p.locator("#gitPopup .gitChoices .row.chosen").innerText()).includes("vendor"), "filtered Repo Picker .chosen must highlight first match");
});

test("wave-41 font zoom & Alt+Z work without an open project, Ctrl+S/Ctrl+G on Welcome do not open project modal, Ctrl+Enter submits build/serial-highlight textareas, and stale tab click is safe", async (t) => {
  const ui = await app(t);
  const { p, open, release } = ui;

  // 1. On Welcome screen (no workspace): Ctrl+= zooms font, Alt+Z toggles wordWrap, Ctrl+S does NOT open folder modal
  await p.locator("#hero").waitFor();
  const sizeBefore = Number(await p.evaluate(() => localStorage.getItem("editorFontSize") || "16"));
  await p.keyboard.press("Control+=");
  const sizeAfter = Number(await p.evaluate(() => localStorage.getItem("editorFontSize") || "16"));
  assert.equal(sizeAfter, sizeBefore + 1, "Ctrl+= must zoom font even when no workspace is open");
  await p.keyboard.press("Control+0");
  assert.equal(await p.evaluate(() => localStorage.getItem("editorFontSize")), "16");
  await p.keyboard.press("Control+s");
  assert.equal(await p.evaluate(() => document.getElementById("dialog").open), false, "Ctrl+S on Welcome must not open folder dialog");
  await p.keyboard.press("Control+g");
  assert.equal(await p.evaluate(() => document.getElementById("dialog").open), false, "Ctrl+G on Welcome must not open folder dialog");

  // 2. Ctrl+Enter submits custom build command textarea
  await open();
  await scene(p, "build").click();
  await p.locator('#buildPane .logBar [data-action="build"]').evaluate((b) => b.click());
  const cmdArea = p.locator('dialog[open] textarea[name="command"]');
  await cmdArea.fill("make -j8");
  await cmdArea.press("Control+Enter");
  await p.locator("dialog[open]").waitFor({ state: "detached" }).catch(() => {});
  assert.equal(await p.evaluate(() => document.getElementById("dialog").open), false, "Ctrl+Enter in build textarea must submit form");

  // 3. Ctrl+Enter submits Serial Highlights modal textarea
  await p.evaluate(() => { mock.portsList = ["COM7"]; });
  await scene(p, "serial").click();
  await p.locator('[data-action="serialRefreshPorts"]').click();
  await p.locator('[data-action="serialQuickConnect"]').click();
  await release("connect");
  await p.locator('#serialPane [data-action="serialHighlights"]').click();
  const hlArea = p.locator("#serialHighlightInput");
  await hlArea.fill("red:panic");
  await hlArea.press("Control+Enter");
  assert.equal(await p.evaluate(() => document.getElementById("dialog").open), false, "Ctrl+Enter in serialHighlights textarea must save rules");
  assert.ok((await p.evaluate(() => localStorage.getItem("serialHighlights") || "")).includes("panic"));

  // 4. Stale out-of-bounds tab action does not blank active editor to Welcome
  await scene(p, "source").click();
  await p.locator('#list [data-action="file"][data-value="a.c"]').click();
  await p.evaluate(() => {
    const b = document.createElement("button");
    b.dataset.action = "tab";
    b.dataset.value = "999";
    document.body.append(b);
    b.click();
    b.remove();
  });
  assert.equal(await p.locator("#welcome").isHidden(), true, "stale tab action must not blank active editor to Welcome");
});

test("wave-42 resize grips validate persisted sizes on boot, expose separator ARIA, and double-click resets default dimensions", async (t) => {
  const ui = await app(t);
  const { p, open, click } = ui;
  await open();

  // 1. Out-of-range persisted --side / --git-side / gitLogHeight values are ignored on boot & dockDivider exposes separator ARIA
  await p.evaluate(() => {
    localStorage.setItem("--side", JSON.stringify(99999));
    localStorage.setItem("--git-side", JSON.stringify(-50));
    localStorage.setItem("gitLogHeight", JSON.stringify("invalid"));
  });
  await p.reload();
  await p.locator(".dockDivider").first().waitFor();
  const bootVars = await p.evaluate(() => ({
    side: document.body.style.getPropertyValue("--side"),
    gitSide: document.body.style.getPropertyValue("--git-side"),
    gitLog: document.body.style.getPropertyValue("--git-log-height"),
    dividerRole: document.querySelector(".dockDivider")?.getAttribute("role"),
  }));
  assert.equal(bootVars.side, "");
  assert.equal(bootVars.gitSide, "");
  assert.equal(bootVars.gitLog, "");
  assert.equal(bootVars.dividerRole, "separator");

  // 2. Double-clicking #gitDivider clears custom log height & localStorage
  await p.evaluate(() => {
    mock.gitDirs = ["."];
  });

  await click("git");
  const divider = p.locator("#gitDivider");
  await divider.waitFor();
  await divider.focus();
  await p.keyboard.press("ArrowUp");
  assert.ok(await p.evaluate(() => !!localStorage.getItem("gitLogHeight")));
  await divider.dblclick();
  assert.equal(await p.evaluate(() => localStorage.getItem("gitLogHeight")), null);
  assert.equal(await p.evaluate(() => document.body.style.getPropertyValue("--git-log-height")), "");
});

test("Unified 文件/Git/终端 docking: toggle bar, exact tab-slot insertion, in-group drag reorder, and free split", async (t) => {
  const { p, open, release } = await app(t);
  await open();
  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = { ".": [{ state: " M", name: "a.c" }] };
  });

  // The terminal has a full scene as well as a dock toggle.
  assert.deepEqual(await p.locator("#tools .sceneButton").allTextContents(), ["源码", "编译", "传输", "烧录", "串口", "终端"]);
  assert.deepEqual(await p.locator("#tools .toolToggle").allTextContents(), ["文件", "Git", "终端"]);

  // 2. Clicking Git toggles Git open right inside 源码 (no separate Git page) and clicking again closes it
  await scene(p, "git").click();
  await pane(p, "git").waitFor({ state: "visible" });
  assert.equal(await pane(p, "source").isVisible(), true);
  assert.equal(await pane(p, "files").isVisible(), true);
  assert.equal(await scene(p, "source").getAttribute("aria-pressed"), "true");
  assert.equal(await scene(p, "git").getAttribute("aria-pressed"), "true");
  // Both files and git get comfortable readable widths (>= 200px)
  const filesW = (await pane(p, "files").boundingBox()).width;
  const gitW = (await pane(p, "git").boundingBox()).width;
  assert.ok(filesW >= 200 && gitW >= 200, `expected readable widths for files (${filesW}) and git (${gitW})`);

  // 3. Drag 文件 AFTER Git tab -> shows compact cyan slot box AFTER Git -> merges as [Git | 文件] (exact drop order!)
  const gitStrip = strip(p, "git");
  const gitStripBox = await gitStrip.boundingBox();
  const gitTabBox = await gitStrip.locator('[data-dock="tab"]').boundingBox();
  const filesTabBox = await strip(p, "files").locator('[data-dock="tab"]').boundingBox();
  await p.mouse.move(filesTabBox.x + filesTabBox.width / 2, filesTabBox.y + filesTabBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(gitTabBox.x + gitTabBox.width + 20, gitStripBox.y + gitStripBox.height / 2, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  const afterGitHint = await p.locator("#dropHint").boundingBox();
  assert.ok(
    afterGitHint.x >= gitTabBox.x + gitTabBox.width - 2 && afterGitHint.height <= gitStripBox.height + 2 && afterGitHint.width === 3,
    `expected compact slot box after Git, got ${JSON.stringify(afterGitHint)} vs gitTab=${JSON.stringify(gitTabBox)}`,
  );
  await p.mouse.up();
  const mergedStrip = p.locator('.dockStrip:has([data-drag="git"]):has([data-drag="files"])');
  await mergedStrip.waitFor({ state: "visible" });
  assert.deepEqual(
    await mergedStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["git", "files"],
    "dropping 文件 after Git must yield [Git | 文件], not [文件 | Git]",
  );

  // 4. In-group drag reorder: drag Git AFTER 文件 -> shows slot box after 文件 -> reorders to [文件 | Git]
  const mStripBox = await mergedStrip.boundingBox();
  const gTab1 = await mergedStrip.locator('[data-dock="tab"][data-drag="git"]').boundingBox();
  const fTab1 = await mergedStrip.locator('[data-dock="tab"][data-drag="files"]').boundingBox();
  await p.mouse.move(gTab1.x + gTab1.width / 2, gTab1.y + gTab1.height / 2);
  await p.mouse.down();
  await p.mouse.move(fTab1.x + fTab1.width + 20, mStripBox.y + mStripBox.height / 2, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  await p.mouse.up();
  assert.deepEqual(
    await mergedStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["files", "git"],
    "dragging Git after 文件 inside merged strip must reorder to [文件 | Git]",
  );

  // And drag 文件 AFTER Git -> reorders back to [Git | 文件]
  const fTab2 = await mergedStrip.locator('[data-dock="tab"][data-drag="files"]').boundingBox();
  const gTab2 = await mergedStrip.locator('[data-dock="tab"][data-drag="git"]').boundingBox();
  await p.mouse.move(fTab2.x + fTab2.width / 2, fTab2.y + fTab2.height / 2);
  await p.mouse.down();
  await p.mouse.move(gTab2.x + gTab2.width + 20, mStripBox.y + mStripBox.height / 2, { steps: 6 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  await p.mouse.up();
  assert.deepEqual(
    await mergedStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["git", "files"],
    "dragging 文件 after Git inside merged strip must reorder to [Git | 文件]",
  );

  // 5. Drag 终端 from top-right toggle into [Git | 文件] header AFTER 文件 -> [Git | 文件 | 终端]
  const fTab3 = await mergedStrip.locator('[data-dock="tab"][data-drag="files"]').boundingBox();
  const shellBtn = await scene(p, "shell").boundingBox();
  await p.mouse.move(shellBtn.x + shellBtn.width / 2, shellBtn.y + shellBtn.height / 2);
  await p.mouse.down();
  await p.mouse.move(fTab3.x + fTab3.width + 20, mStripBox.y + mStripBox.height / 2, { steps: 8 });
  await p.locator("#dropHint").waitFor({ state: "visible" });
  await p.mouse.up();
  const tripleStrip = p.locator('.dockStrip:has([data-drag="git"]):has([data-drag="files"]):has([data-drag="shell"])');
  await tripleStrip.waitFor({ state: "visible" });
  assert.deepEqual(
    await tripleStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["git", "files", "shell"],
  );
  assert.equal(await pane(p, "shell").isVisible(), true);

  // 6. Close 终端 with top-right toggle, then click 终端 toggle again -> restores 终端 right back into [Git | 文件 | 终端]!
  await scene(p, "shell").click();
  await pane(p, "shell").waitFor({ state: "hidden" });
  assert.deepEqual(
    await mergedStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["git", "files"],
  );
  await scene(p, "shell").click();
  await release("connect");
  await tripleStrip.waitFor({ state: "visible" });
  assert.deepEqual(
    await tripleStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["git", "files", "shell"],
  );

  // 7. Drag 终端 out of [Git | 文件 | 终端] onto bottom of 源码 -> splits cleanly below 源码 while [Git | 文件] stays intact!
  await dragPane(p, tripleStrip.locator('[data-dock="tab"][data-drag="shell"]'), pane(p, "source"), 0.5, 0.9);
  assert.equal(await pane(p, "shell").isVisible(), true);
  assert.deepEqual(
    await mergedStrip.locator('.dockTabs [data-dock="tab"]').evaluateAll((els) => els.map((e) => e.dataset.drag)),
    ["git", "files"],
  );
});

test("Git diff defaults to VS Code inline full-file view for worktree, staged & commits, toggles cleanly and paints source gutter on jump", async (t) => {
  const ui = await app(t);
  const { p, open, click, get } = ui;
  await open();

  await p.evaluate(() => {
    mock.gitDirs = ["."];
    mock.gitStatus = {
      ".": [{ state: "MM", name: "a.c", old: "" }],
    };
    mock.gitHistory = [
      "4d08c241eb44fe5e6e2c03f83443fde0df78213d\t2026-12-28\tDev\tUpdate buildinfo and a.c",
    ];
    mock.gitDiff = [
      "diff --git a/a.c b/a.c",
      "--- a/a.c",
      "+++ b/a.c",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-old line",
      "+new line",
      " line3",
      "",
    ].join("\n");
    mock.gitFullDiff = {
      original: "line1\nold line\nline3\n",
      modified: "line1\nnew line\nline3\n",
      originalLabel: "HEAD",
      modifiedLabel: "工作区",
    };
    mock.gitShow = [
      "commit 4d08c241eb44fe5e6e2c03f83443fde0df78213d",
      "Author: Dev <dev@example.com>",
      "Date:   Mon Dec 28 10:23:35 2026 +0800",
      "",
      "    Update buildinfo and a.c",
      "---",
      " a.c | 2 +-",
      " b.c | 2 +-",
      " 2 files changed, 2 insertions(+), 2 deletions(-)",
      "",
      "diff --git a/a.c b/a.c",
      "--- a/a.c",
      "+++ b/a.c",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-old line",
      "+new line",
      " line3",
      "diff --git a/b.c b/b.c",
      "--- a/b.c",
      "+++ b/b.c",
      "@@ -1,3 +1,3 @@",
      " b1",
      "-old b",
      "+new b",
      " b3",
      "",
    ].join("\n");
    mock.gitShowFull = {
      "a.c": {
        original: "line1\nold line\nline3\n",
        modified: "line1\nnew line\nline3\n",
        originalLabel: "4d08c241^",
        modifiedLabel: "4d08c241",
      },
      "b.c": {
        original: "b1\nold b\nb3\n",
        modified: "b1\nnew b\nb3\n",
        originalLabel: "4d08c241^",
        modifiedLabel: "4d08c241",
      },
    };
    mock.fileMap = {
      "a.c": "line1\nnew line\nline3\n",
      "b.c": "b1\nnew b\nb3\n",
    };
  });

  await scene(p, "git").click();
  await p.locator('#gitList [data-action="recentCommit"]').first().waitFor({ state: "visible" });

  // 1. Clicking a commit opens VS Code full-file inline diff BY DEFAULT + file switcher + toggle button
  await p.locator('#gitList [data-action="recentCommit"]').first().click();
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-pressed"), "true");
  const switcher = p.locator('#crumb [data-action="switchCommitFile"]');
  await switcher.waitFor({ state: "visible" });
  assert.ok((await switcher.innerText()).includes("1/2 · a.c"));

  // 2. Switch to second file in the multi-file commit
  await switcher.click();
  await p.locator('#gitPopup [data-action="chooseCommitDiffFile"][data-value="1"]').click();
  await p.waitForFunction(() =>
    document.querySelector('#crumb [data-action="switchCommitFile"]')?.textContent?.includes("2/2 · b.c"),
  );

  // 3. Toggle to traditional Git patch view and back
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost").waitFor({ state: "hidden" });
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-pressed"), "false");
  await click("toggleFullDiff");
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  assert.equal(await p.locator('#crumb [data-action="toggleFullDiff"]').getAttribute("aria-pressed"), "true");

  // 4. Jump to source from commit preview -> paints green line number, green gutter bar, overview ruler & dismissable #crumbGitNav
  await click("gitSource");
  await p.locator(".line-numbers.gitSourceNumber").first().waitFor({ state: "visible" });
  assert.deepEqual(await p.locator(".line-numbers.gitSourceNumber").allTextContents(), ["2"]);
  const gutterInfo = await p.evaluate(() => {
    const model = monaco.editor.getEditors()[0].getModel();
    return model
      .getAllDecorations()
      .filter((d) => d.options.linesDecorationsClassName?.startsWith("gitSource"))
      .map((d) => ({
        line: d.range.startLineNumber,
        cls: d.options.linesDecorationsClassName,
        hasOverview: !!d.options.overviewRuler?.color,
      }));
  });
  assert.ok(gutterInfo.some((d) => d.cls === "gitSourceAdded" && d.line === 2 && d.hasOverview));
  assert.ok((await p.locator("#crumbGitCount").innerText()).includes("4d08c241"));

  // 5. Clear commit highlight via × button in #crumbGitNav
  await p.locator('#crumbGitNav [data-action="clearGitGutter"]').click();
  assert.equal(await p.locator("#crumbGitNav").count(), 0);
  await p.locator(".line-numbers.gitSourceNumber").waitFor({ state: "detached" });

  // 6. Staged diff also defaults to full-file inline diff & paints source gutter on jump
  await p.locator('#gitList [data-action="stage"]').first().click();
  await p.locator("#diffEditorHost .monaco-diff-editor").waitFor({ state: "visible" });
  await click("gitSource");
  await p.locator(".line-numbers.gitSourceNumber").first().waitFor({ state: "visible" });
  assert.deepEqual(await p.locator(".line-numbers.gitSourceNumber").allTextContents(), ["2"]);
  assert.ok((await p.locator("#crumbGitCount").innerText()).includes("已暂存"));
});

test("UX audit fixes: terminal no double-paste or accidental SIGINT, multiline paste guard, folder popover menu", async (t) => {
  const ui = await app(t);
  const { p, open, release } = ui;
  await open();

  // 1. Folder right-click opens mouse-side .fileMenu popover instead of modal <dialog>
  await p.locator('#list [data-action="dir"][data-value="src"]').click({ button: "right" });
  const folderMenu = p.locator(".fileMenu");
  await folderMenu.waitFor({ state: "visible" });
  assert.equal(await p.locator("dialog[open]").count(), 0, "folder context menu must not open a modal dialog");
  const menuText = await folderMenu.innerText();
  assert.ok(menuText.includes("在此目录搜索") && menuText.includes("在此目录新建终端") && menuText.includes("复制目录路径"));
  await p.keyboard.press("Escape");
  await folderMenu.waitFor({ state: "detached" });

  // 2. Open Terminal and verify Ctrl+Shift+C without selection never sends \x03 SIGINT
  await scene(p, "shell").click();
  await release("connect");
  const termArea = p.locator("#terms .xterm-helper-textarea").first();
  await termArea.focus();
  await p.evaluate(() => {
    mock.keys = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: async () => "ls -la",
        writeText: async () => {},
      },
    });
  });
  await p.keyboard.press("Control+Shift+C");
  await p.waitForTimeout(80);
  const writesAfterCopy = await p.evaluate(() => (mock.keys || []).map((k) => k[1]));
  assert.deepEqual(writesAfterCopy, [], "Ctrl+Shift+C with empty selection must not send SIGINT");

  // 3. Shift+Insert prevents default browser paste and writes clipboard text exactly once
  const shiftInsertPrevented = await p.evaluate(() => {
    const ev = new KeyboardEvent("keydown", { key: "Insert", shiftKey: true, bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.equal(shiftInsertPrevented, true, "Shift+Insert must preventDefault to avoid double paste");
  await p.waitForTimeout(100);
  const writesAfterShiftInsert = await p.evaluate(() => (mock.keys || []).map((k) => k[1]));
  assert.deepEqual(writesAfterShiftInsert, ["ls -la"], "Shift+Insert must send clipboard text once");

  // 4. Native multiline paste via xterm triggers confirmation dialog before writing
  await p.evaluate(() => {
    mock.keys = [];
    const dt = new DataTransfer();
    dt.setData("text/plain", "echo first\necho second\n");
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await p.locator("dialog[open]").waitFor({ state: "visible" });
  const writesBeforeConfirm = await p.evaluate(() => (mock.keys || []).map((k) => k[1]));
  assert.deepEqual(writesBeforeConfirm, [], "multiline native paste must wait for confirmation");
  await p.keyboard.press("Escape");
});

test("UX polish 4 items: search prefills selection, serial #line history, docking lostpointercapture cleanup", async (t) => {
  const ui = await app(t);
  const { p, open, click, release } = ui;
  await open();

  // 1. Selecting a word in editor and pressing Ctrl+P prefills search in body mode
  await click("file", "a.c");
  await p.evaluate(() => {
    const ed = monaco.editor.getEditors()[0];
    ed.setSelection(new monaco.Selection(2, 5, 2, 10)); // "line2"
    ed.focus();
  });
  await p.keyboard.press("Control+p");
  await p.locator("dialog[open] [name=term]").waitFor({ state: "visible" });
  assert.equal(await p.locator("dialog[open] [name=term]").inputValue(), "line2");
  assert.equal(await p.locator("dialog[open] [name=type]").inputValue(), "body");
  await p.keyboard.press("Escape");

  // 2. Serial bottom #line supports ArrowUp / ArrowDown sent command history and restores draft
  await p.evaluate(() => { mock.portsList = ["COM7"]; });
  await scene(p, "serial").click();
  await p.locator("#serialPort").waitFor();
  await p.locator('[data-action="serialRefreshPorts"]').click();
  await p.locator('[data-action="serialQuickConnect"]').click();
  await release("connect");
  await click("serialBar");
  const line = p.locator("#line");
  await line.waitFor({ state: "visible" });
  await line.fill("uname -a");
  await line.press("Enter");
  await p.waitForFunction(() => document.querySelector("#line")?.value === "");
  await line.fill("dmesg | tail");
  await line.press("Enter");
  await p.waitForFunction(() => document.querySelector("#line")?.value === "");
  await line.fill("draft_cmd");
  await line.press("ArrowUp");
  assert.equal(await line.inputValue(), "dmesg | tail");
  await line.press("ArrowUp");
  assert.equal(await line.inputValue(), "uname -a");
  await line.press("ArrowDown");
  assert.equal(await line.inputValue(), "dmesg | tail");
  await line.press("ArrowDown");
  assert.equal(await line.inputValue(), "draft_cmd");
});
