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
  await p.keyboard.press('Escape'); await click('session','0'); await p.keyboard.type('y');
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
  await p.keyboard.press('Escape'); await click('session','0'); await p.keyboard.type('y');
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
  await p.keyboard.press('Escape'); await click('session','0'); await p.keyboard.type('y'); await release('connect');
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
