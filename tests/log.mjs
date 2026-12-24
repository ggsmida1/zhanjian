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
