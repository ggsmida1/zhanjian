// Run npm run ui first. Requires playwright-core on NODE_PATH and a local Chrome.
// Only the compiled UI is loaded. All host calls are simulated in memory.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const {test,before,after}=require('node:test');
let browser;
before(async()=>{browser=await chromium.launch({channel:'chrome',headless:true})});
after(async()=>{if(browser) await browser.close()});

function installMock(){
 const calls=[],queue=[],waiting={};
 window.mock={calls,queue,waiting};
 async function invoke(cmd,{q}={}){
   if(cmd!=='api')throw Error('Unexpected IPC: '+cmd)
   calls.push(q)
   const idx=queue.findIndex(x=>Object.entries(x.match).every(([k,v])=>q[k]===v))
   if(idx>=0){
     const {name}=queue.splice(idx,1)[0];
     await new Promise(ok=>waiting[name]=ok)
     delete waiting[name]
   }
   switch(q.op){
    case 'aliases':return ['lab-a','lab-b']
    case 'ls':
     if(q.root==='~')return {root:'/home',items:[['board',true]]}
     if(!q.path)return {root:q.root,items:[['src',true],['a.c',false],['b.c',false],['c.c',false]]}
     return {root:q.root,items:[['driver.c',false]]}
    case 'read': return {text:'// '+q.root+' '+q.path+'\nint line2;\nint line3;\n',hash:'fixture'}
    case 'save':return 'saved'
    case 'search':return {items:[['src/driver.c',3,'int line3;']],partial:false}
    case 'repos':return {dirs:['kernel','vendor'],scope:'fixture'}
    case 'status':return [{state:'MM',name:'a.c',old:''}]
    case 'history':return ['a'.repeat(40)+'\t2026-10-01\tTest\tCommit '+q.path]
    case 'diff':return q.stage?'staged delta':'working delta'
    default:throw Error('Unexpected operation: '+q.op)
   }
 }
 window.__TAURI__={core:{invoke,Channel:class{}}}
}
async function app(t){
 const p=await browser.newPage({viewport:{width:1300,height:800}});
 const errors=[];
 p.on('pageerror',e=>errors.push(e.message));
 t.after(async()=>{await p.close();assert.deepEqual(errors,[])});
 p.setDefaultTimeout(3000)
 await p.route('**/*',r=>{
  const url=new URL(r.request().url())
  if(url.origin!=='https://workbench.invalid'||!/^\/[a-zA-Z0-9_.-]+$/.test(url.pathname))return r.abort();
  return r.fulfill({path:path.join(__dirname,'../ui',url.pathname.slice(1))})
 })
 await p.addInitScript(installMock)
 await p.goto('https://workbench.invalid/index.html')
 const get=(a,v)=>p.locator('[data-action="'+a+'"]'+(v===undefined?'':'[data-value="'+v+'"]')+':visible').first()
 const click=(a,v)=>get(a,v).click()
 async function open(root='/boardA'){
  await click('projects');await p.locator('dialog [data-action=local]').click()
  await p.fill('dialog [name=root]',root)
  await p.locator('dialog button[type=submit]').click()
  await p.locator('dialog').waitFor({state:'hidden'})
  await get('file','a.c').waitFor()
 }
 const hold=(name,match)=>p.evaluate(x=>window.mock.queue.push(x),{name,match})
 const waiting=name=>p.waitForFunction(name=>!!window.mock.waiting[name],name)
 const release=async name=>{
   await waiting(name)
   await p.evaluate(async name=>{
    window.mock.waiting[name]()
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
   },name)
 }
 const current=()=>p.locator('#tabs .tab.on [data-action=tab]').getAttribute('title')
 return {p,click,get,open,hold,release,waiting,current}
}
test('closing a tab during reload preserves unrelated unsaved files',async t=>{
 const {p,click,open,hold,waiting,release,current}=await app(t);await open()
 await click('file','a.c');await click('file','b.c')
 await p.keyboard.press('Control+End');await p.keyboard.type('draft')
 assert.match(await p.locator('#tabs').innerText(),/draft|•/)
 await click('tab','0')
 await hold('refresh',{op:'read',path:'a.c'})
 await click('reload');await waiting('refresh')
 await click('untab','0')
 await release('refresh')
 assert.deepEqual(await p.locator('#tabs [data-action=tab]').allTextContents(),['b.c •'])
 assert.equal(await current(),'b.c')
 await click('save')
 assert.match(await p.evaluate(()=>mock.calls.find(x=>x.op==='save'&&x.path==='b.c')?.text),/draft/)
})
test('late read must not steal focus from a selected tab',async t=>{
 const {open,click,hold,release,current}=await app(t);await open()
 await click('file','a.c');await click('file','b.c')
 await hold('slow',{op:'read',path:'c.c'})
 await click('file','c.c');await click('tab','0')
 await release('slow')
 assert.equal(await current(),'a.c')
})
test('late diff must not switch away from newer source selection',async t=>{
 const {open,click,hold,release,current}=await app(t);await open()
 await click('file','a.c');await click('git');await hold('slow',{op:'diff'})
 await click('work');await click('tree');await click('file','b.c')
 await release('slow')
 assert.equal(await current(),'b.c')
})
test('history keeps the latest selected repository',async t=>{
 const {open,click,hold,release,p}=await app(t);await open()
 await click('git');await hold('history',{op:'history',path:'kernel'})
 await click('history','0');await click('history','1')
 await release('history')
 assert.match(await p.locator('#list').innerText(),/Commit vendor/)
})
test('folder collapse, pending requests and cache reuse',async t=>{
 const {p,open,click,get,hold,release}=await app(t);await open()
 await hold('dir',{op:'ls',path:'src'});await click('dir','src')
 assert.equal(await get('dir','src').getAttribute('aria-expanded'),'true')
 await click('dir','src');await release('dir')
 assert.equal(await get('file','src/driver.c').count(),0)
 await click('dir','src')
 assert.equal(await get('file','src/driver.c').count(),1)
 assert.equal(await p.evaluate(()=>mock.calls.filter(x=>x.op==='ls'&&x.path==='src').length),1)
})
test('content search navigates to the matched line and returns to previous file',async t=>{
 const {p,open,click,current}=await app(t);await open()
 await click('file','a.c');await click('search')
 await p.selectOption('dialog select','body');await p.fill('dialog [name=term]','line3')
 await p.locator('dialog [type=submit]').click();await click('result')
 assert.equal(await current(),'src/driver.c')
 assert.match(await p.locator('#status').innerText(),/行\s*3/)
 await click('back')
 assert.equal(await current(),'a.c')
})
test('a stale project response cannot change the active editor',async t=>{
 const {open,click,hold,release,p,current}=await app(t);await open()
 await hold('read',{op:'read',path:'a.c'});await click('file','a.c')
 await open('/boardB');await click('file','b.c')
 await release('read')
 assert.equal(await current(),'b.c')
 assert.match(await p.locator('#crumb').innerText(),/boardB/)
})
test('remote folder browser works with aliases only',async t=>{
 const {click,p}=await app(t)
 await click('remote');await click('alias','lab-a');await click('browseDir','/home/board');await click('useFolder')
 assert.match(await p.locator('#top').innerText(),/lab-a/)
 assert.match(await p.locator('#top').innerText(),/\/home\/board/)
})
