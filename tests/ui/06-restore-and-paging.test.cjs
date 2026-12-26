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
  const searchPositions = JSON.parse(require('node:child_process').execFileSync('python', [path.join(__dirname, '../search_positions.py')], {encoding:'utf8'}));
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
