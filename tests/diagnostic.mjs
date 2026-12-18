import { diagnostic } from "../web/diagnostic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("space in clang path and ninja prefix", () => {
  assert.deepEqual(diagnostic("[1/9] /work dir/测试.c:22:9: fatal error: bad"), {path:"/work dir/测试.c",line:22,column:9,error:true});
});
test("MSVC location", () => {
  assert.deepEqual(diagnostic("D:\\board x\\camera.cpp(8,2): error C1234"), {path:"D:\\board x\\camera.cpp",line:8,column:2,error:true});
});
test("warning containing error is not the first error", () => {
  assert.deepEqual(diagnostic("error.c:4: warning: error code"), {path:"error.c",line:4,column:1,error:false});
  assert.equal(diagnostic("ninja: build stopped"),null);
});
