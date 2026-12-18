import {test} from "node:test";
import assert from "node:assert/strict";
import {bufferLog, exportLog} from "../web/log.mjs";
const task = () => ({lines:[],carry:""});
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
