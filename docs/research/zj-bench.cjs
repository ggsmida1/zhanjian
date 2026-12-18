// Run with Node 22+ and Git. Only writes to a new temporary directory.
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {execFileSync,execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'zj-bench-'));
const git=(cwd,...args)=>execFileSync('git',args,{cwd,windowsHide:true}).toString();
const repos=[];
async function trial(n,mode){
 let next=0,first,bytes=0,rows=0;
 const start=performance.now();
 async function worker(){
  while(next<repos.length){
   const cwd=repos[next++];
   const {stdout}=await run('git',['--no-optional-locks','status','--porcelain=v2','-z','--untracked-files='+mode],{cwd,windowsHide:true});
   first??=performance.now()-start;
   bytes+=Buffer.byteLength(stdout);
   rows+=stdout.split('\0').length-1;
  }
 }
 await Promise.all(Array.from({length:n},worker));
 if(rows!==(mode==='no'?8:16))throw Error('unexpected rows '+rows);
 return [Math.round(first),Math.round(performance.now()-start),rows,bytes]
}
(async()=>{
try{
 console.log(process.version,process.platform,git(root,'--version').trim());
 for(let j=0;j<8;j++){
  const cwd=path.join(root,'p'+j);repos.push(cwd);fs.mkdirSync(cwd);git(cwd,'init','-q');
  for(let i=0;i<256;i++)fs.writeFileSync(path.join(cwd,'f'+i+'.c'),'int a;\n');
  git(cwd,'add','-f','.');
  git(cwd,'-c','user.name=Preview','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=.git/empty-hooks','commit','-qm','fixture');
  fs.appendFileSync(path.join(cwd,'f0.c'),'int b;\n');fs.writeFileSync(path.join(cwd,'new file.c'),'int c;\n');
 }
 const cases=[[1,'normal'],[2,'normal'],[4,'normal'],[2,'no']];
 const samples=cases.map(()=>[]);
 for(let round=0;round<8;round++)for(let j=0;j<4;j++){
  const i=(round+j)%4,res=await trial(...cases[i]);if(round)samples[i].push(res)
 }
 for(let i=0;i<4;i++)console.log(...cases[i],JSON.stringify(samples[i]));
}finally{fs.rmSync(root,{recursive:true,force:true})}
})()
