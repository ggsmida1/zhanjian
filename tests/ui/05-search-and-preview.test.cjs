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
      edge: getComputedStyle(document.querySelector('#sidebar')).borderRightColor,
      ui: getComputedStyle(document.querySelector('.dockStrip[data-drag="files"]')).fontFamily,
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
