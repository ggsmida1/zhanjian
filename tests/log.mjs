import {test} from "node:test";
import assert from "node:assert/strict";
import {bufferLog, exportLog} from "../web/log.mjs";
const task = () => ({lines:[],carry:""});
test("BSP build records the script log and final artifact paths for this configuration only",()=>{
  const t={...task(),spec:{folder:"/work/board/Linux"}};
  bufferLog(t,"日志 /work/board/Linux/logs/20261224-120000-full-123/build.log\n固件 /work/board/Linux/artifacts/");
  bufferLog(t,"version-1/20261224-120000-full-123\n固件 /work/other/artifacts/v/run\n",true);
  assert.deepEqual(t.outputs,{logs:"logs/20261224-120000-full-123",artifacts:"artifacts/version-1/20261224-120000-full-123"});
});
test("export preserves final newline and split CRLF",()=>{
  for(const raw of ["", "one", "one\n", "one\r\ntwo", "\n\n", "two\nthree\n"]) {
    const t=task();
    for(const c of raw) bufferLog(t,c);
    bufferLog(t,"",true);
    assert.equal(exportLog(t),raw.replaceAll("\r\n","\n"));
  }
});
test("long unterminated line is bounded without splitting Unicode",()=>{
  const t=task();
  for(let i=0;i<500;i++) bufferLog(t,"x".repeat(65536));
  bufferLog(t,"😀"+"y".repeat(65535));
  assert.equal(t.carry,"y".repeat(65535));
  assert.ok(t.trimmed);
});
test("log cap retains first diagnostic and recent output",()=>{
  const t=task();
  bufferLog(t,"a.c:2: error: test\n");
  for(let i=0;i<200;i++) bufferLog(t,"x".repeat(64000)+"\n");
  bufferLog(t,"end",true);
  assert.ok(t.trimmed);
  assert.equal(t.first,"a.c:2: error: test");
  assert.equal(t.lines.at(-1),"end");
  assert.equal(t.characters,t.lines.reduce((n,l)=>n+l.length+1,0));
  assert.ok(t.characters<=8388608);
});
test("collects deduplicated errors and warnings in issues while preserving first error",()=>{
  const t=task();
  bufferLog(t,"drv.c:10:2: warning: unused var\na.c:2:1: error: boom\na.c:2:1: error: boom\nb.c:7:4: error: fail2\n",true);
  assert.equal(t.first,"a.c:2:1: error: boom");
  assert.equal(t.issues.length,3);
  assert.deepEqual(t.issues.map(x=>[x.path,x.row,x.error]),[["drv.c",10,false],["a.c",2,true],["b.c",7,true]]);
});
test("strips CSI erase sequences and CR before matching build diagnostics",()=>{
  const t=task();
  bufferLog(t,"\x1b[K\rdrivers/cam.c:42:5: error: missing semicolon\n",true);
  assert.equal(t.first,"drivers/cam.c:42:5: error: missing semicolon");
  assert.equal(t.issues.length,1);
});
test("300+ warnings never starve out later fatal build errors from issues",()=>{
  const t=task();
  let chunk="";
  for(let i=1;i<=305;i++) chunk+=`drv.c:${i}:1: warning: unused ${i}\n`;
  chunk+="cam.c:99:3: error: fatal one\ncam.c:120:5: error: fatal two\n";
  bufferLog(t,chunk,true);
  assert.equal(t.issues.length,300);
  const errors=t.issues.filter(x=>x.error);
  assert.deepEqual(errors.map(x=>[x.path,x.row]),[["cam.c",99],["cam.c",120]]);
});
