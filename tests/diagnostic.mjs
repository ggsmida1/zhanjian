import { diagnostic, fileQuery, directQuery } from "../web/diagnostic.mjs";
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
test("recognizes DTC and Soong Android.bp errors and warnings", () => {
  assert.deepEqual(
    diagnostic("Error: arch/arm64/boot/dts/rockchip/rk3576.dtsi:123.4-12 syntax error"),
    { path: "arch/arm64/boot/dts/rockchip/rk3576.dtsi", line: 123, column: 4, error: true },
  );
  assert.deepEqual(
    diagnostic("error: vendor/qcom/cam/Android.bp:45:12: unrecognized property"),
    { path: "vendor/qcom/cam/Android.bp", line: 45, column: 12, error: true },
  );
  assert.deepEqual(
    diagnostic("warning: hardware/interfaces/Android.bp:12:4: deprecated"),
    { path: "hardware/interfaces/Android.bp", line: 12, column: 4, error: false },
  );
});
test("recognizes GNU Make, Kconfig, and Rustc arrow diagnostics", () => {
  assert.deepEqual(
    diagnostic("Makefile:42: *** missing separator.  Stop."),
    { path: "Makefile", line: 42, column: 1, error: true },
  );
  assert.deepEqual(
    diagnostic("drivers/gpu/Kconfig:18: warning: choice value used outside its choice group"),
    { path: "drivers/gpu/Kconfig", line: 18, column: 1, error: false },
  );
  assert.deepEqual(
    diagnostic("  --> src/remote/ssh.rs:108:15"),
    { path: "src/remote/ssh.rs", line: 108, column: 15, error: false },
  );
  assert.equal(diagnostic("12:34:56: info: timestamp"), null);
});
test("file query keeps spaces and Unicode, and resolves Windows roots case-insensitively", () => {
  assert.deepEqual(fileQuery("e:\\BSP\\驱动 程序\\camera driver.cpp:82:5:", "E:/bsp/", "驱动 程序"),
    {term:"驱动 程序/camera driver.cpp", line:82, column:5});
  assert.deepEqual(fileQuery("D:/main.c:1", "d:\\"), {term:"main.c", line:1, column:1});
  assert.deepEqual(fileQuery("src\\a.h:8:", "D:/bsp"), {term:"src/a.h", line:8, column:1});
});
test("file query enforces the SSH root and selected directory boundaries", () => {
  assert.deepEqual(fileQuery("/src/a.c:4:6", "/", "src"), {term:"src/a.c", line:4, column:6});
  assert.deepEqual(fileQuery("/board/src/a.c:4", "/board", "src"), {term:"src/a.c", line:4, column:1});
  for (const term of ["/Board/a.c:1", "/board2/a.c:2", "/board/../a.c:3", "D:/board/a.c:1"]) {
    assert.throws(() => fileQuery(term, "/board"), /当前工程/);
  }
  assert.throws(() => fileQuery("/board/src2/a.c:1", "/board", "src"), /当前目录/);
});
test("direct opening normalizes only known prefixes and preserves explicit limits", () => {
  for(const value of ["./driver.c:2:6", "src/driver.c:2:6", "/board/src/driver.c:2:6"]) {
    assert.deepEqual(directQuery(value, "/board", "src"), {path:"src/driver.c",line:2,column:6});
  }
  assert.equal(directQuery('"E:\\BSP\\test dir\\Makefile"', "e:/bsp").path, "test dir/Makefile");
  assert.equal(directQuery("/Makefile", "/").path, "Makefile");
  assert.equal(directQuery("src\\driver.c", "E:\\board", "src").path, "src/driver.c");
  for(const bad of ["", "./", "../b.c", "src//a.c", "src/.git/HEAD", "src/target/x", "b.c:0", "e:/board2/b.c", "E:/board/SRC/b.c:2"]) {
    assert.throws(() => directQuery(bad,"E:/board","src"));
  }
});
test("file query preserves literal names, quotes and invalid coordinates", () => {
  assert.deepEqual(fileQuery('"a.c:2:3"', "/"), {term:"a.c:2:3"});
  for (const term of ["Makefile:1", "a.c:0", "a.c:-2", "a.c:2:0", "a.h:1000000000", "a.c:1:2:3", "a.c:1: warning"]) {
    assert.deepEqual(fileQuery(term, "/"), {term});
  }
});
