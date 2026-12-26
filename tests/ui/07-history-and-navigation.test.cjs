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
