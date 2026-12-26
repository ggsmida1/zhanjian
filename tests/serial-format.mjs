import assert from "node:assert/strict";
import { test } from "node:test";
import { createSerialFormatter, highlightHtml, buildMatcher } from "../web/serial-format.mjs";

test("prepends receive timestamps cleanly across split line chunks", () => {
  const fixed = () => new Date(2026, 11, 25, 8, 5, 9, 42);
  const fmt = createSerialFormatter({ timestamps: true, now: fixed });
  const a = fmt.transform("boot ");
  assert.equal(a.plain, "[08:05:09.042] boot ");
  const b = fmt.transform("done\nnext line\n");
  assert.equal(b.plain, "done\n[08:05:09.042] next line\n");
  assert.ok(b.term.includes("\x1b[90m[08:05:09.042] \x1b[0mnext line\n"));
});

test("highlights keywords in ANSI and HTML without breaking escape codes", () => {
  const rules = [
    { keyword: "avc: denied", color: "red" },
    { keyword: "timeout", color: "amber" },
  ];
  const fmt = createSerialFormatter({ timestamps: false, rules });
  const out = fmt.transform("\x1b[32mOK\x1b[0m avc: denied on i2c timeout\n");
  assert.ok(out.term.includes("\x1b[32mOK\x1b[0m"));
  assert.ok(out.term.includes("\x1b[1;31mavc: denied\x1b[0m"));
  assert.ok(out.term.includes("\x1b[1;33mtimeout\x1b[0m"));
  assert.equal(out.plain, "\x1b[32mOK\x1b[0m avc: denied on i2c timeout\n");

  const esc = (s) => s.replace(/</g, "&lt;");
  const html = highlightHtml("<err> avc: denied", buildMatcher(rules), esc);
  assert.equal(html, '&lt;err> <mark class="hl-red">avc: denied</mark>');
});

test("does not prepend timestamp to bare CR when CRLF splits across chunks", () => {
  const fixed = () => new Date(2026, 11, 25, 8, 5, 9, 42);
  const fmt = createSerialFormatter({ timestamps: true, now: fixed });
  const a = fmt.transform("\r");
  assert.equal(a.plain, "\r");
  const b = fmt.transform("\nhello\r\n");
  assert.equal(b.plain, "\n[08:05:09.042] hello\r\n");
});

test("preserves OSC window title sequences containing highlight keywords", () => {
  const fmt = createSerialFormatter({
    timestamps: false,
    rules: [{ keyword: "ERROR", color: "red" }],
  });
  const osc = "\x1b]0;root@rk3576:/home/ERROR\x07";
  const out = fmt.transform(osc + "ERROR happened\n");
  assert.ok(out.term.startsWith(osc), "OSC title sequence must stay intact");
  assert.ok(out.term.endsWith("\x1b[1;31mERROR\x1b[0m happened\n"));
});
