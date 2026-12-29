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
    await click('newShell');
    await release('connect');
    assert.equal(await p.locator('#terms > div').count(), 5);
  }
  await p.evaluate(() => mock.failConnect = false);
  await click('newShell');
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

test("full terminal scene and source dock share a live session and preserve the dock size", async (t) => {
  const { p, click, open, release } = await app(t);
  await open();
  const full = p.locator('#tools .sceneButton[data-drag="shell"]');
  const toggle = p.locator('#tools .toolToggle[data-drag="shell"]');
  await full.click();
  await release("connect");
  const current = await p.evaluate(() => mock.live);
  assert.equal(await full.getAttribute("aria-pressed"), "true");
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  assert.equal(await p.locator("[data-pane]:visible").count(), 1);
  const large = await p.locator("#bottom").boundingBox();
  await p.keyboard.type("a");
  await toggle.click();
  assert.ok(await p.isVisible("#sourcePane"));
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  const small = await p.locator("#bottom").boundingBox();
  assert.ok(small.height < large.height && small.width < large.width);
  await p.keyboard.type("b");
  await full.click();
  assert.deepEqual(await p.locator("#bottom").boundingBox(), large);
  await p.keyboard.type("c");
  await click("scene", "source");
  assert.deepEqual(await p.locator("#bottom").boundingBox(), small);
  assert.deepEqual(await p.evaluate(() => [mock.connections.length, mock.keys]), [1, [[current,"a"],[current,"b"],[current,"c"]]]);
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
  await click("shell");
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
