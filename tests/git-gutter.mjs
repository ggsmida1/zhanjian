import {test} from "node:test";
import assert from "node:assert/strict";
import {sourceRanges} from "../web/git-gutter.mjs";

function ranges(diff, content) {
  const lines = content.split("\n");
  return sourceRanges(diff, {
    getLineCount: () => lines.length,
    getLineContent: line => lines[line - 1],
  });
}

test("zero-context deletions mark boundaries before, between and after lines", () => {
  assert.deepEqual(ranges("@@ -1 +0,0 @@\n-before\n@@ -3 +1,0 @@\n-middle\n@@ -5 +2,0 @@\n-tail\n", "a\nb"), [
    {line:1, added:0, deleted:1}, {line:2, added:0, deleted:1}, {line:3, added:0, deleted:1},
  ]);
  assert.deepEqual(ranges("@@ -1,2 +0,0 @@\n-a\n-b\n", ""), [{line:1, added:0, deleted:2}]);
});

test("CRLF, missing final newline, blank additions and header-like source lines", () => {
  const patch = ["diff --git a/a.c b/a.c", "--- a/a.c", "+++ b/a.c",
    "@@ -1 +1,3 @@ name", "-old", "\\ No newline at end of file", "+++ b/header", "+", "+last",
    "\\ No newline at end of file", ""].join("\r\n");
  assert.deepEqual(ranges(patch, "++ b/header\n\nlast"), [{line:1, added:3, deleted:1}]);
});

test("a stale, truncated or incomplete hunk invalidates the whole set", () => {
  const first = "@@ -0,0 +1 @@\n+one\n";
  for (const patch of [first + "@@ -2 +3 @@\n-old\n+wrong\n", first + "@@ -2,2 +3 @@\n-old\n+three\n",
    first + "@@ -2 +3,2 @@\n-old\n+three\n", "【差异内容超过 4 MiB，预览已截断。】\n" + first,
    first + "diff --git a/x b/x\n", first + "@@ -5 +6,0 @@\n-bad\n"]) {
    assert.deepEqual(ranges(patch, "one\ntwo\nthree"), []);
  }
});

test("relaxed mode matches shifted commit hunks and falls back to added lines", () => {
  const patch = "@@ -2,3 +2,4 @@\n ctx1\n-old\n+newA\n+newB\n ctx2\n";
  const shifted = ["extra1", "extra2", "ctx1", "newA", "newB", "ctx2"].join("\n");
  const model = {
    getLineCount: () => shifted.split("\n").length,
    getLineContent: line => shifted.split("\n")[line - 1],
  };
  assert.deepEqual(sourceRanges(patch, model), []);
  assert.deepEqual(sourceRanges(patch, model, { relaxed: true }), [
    { line: 4, added: 2, deleted: 1 },
  ]);

  const contextChanged = ["header", "other1", "newA", "newB", "other2"].join("\n");
  const model2 = {
    getLineCount: () => contextChanged.split("\n").length,
    getLineContent: line => contextChanged.split("\n")[line - 1],
  };
  assert.deepEqual(sourceRanges(patch, model2, { relaxed: true }), [
    { line: 3, added: 2, deleted: 1 },
  ]);
});
