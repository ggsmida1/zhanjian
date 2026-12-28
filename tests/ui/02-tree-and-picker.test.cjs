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
  const hint = p.locator('.dockStrip[data-drag="files"] [role=status]');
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
