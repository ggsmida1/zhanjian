const { app, assert, test, ensureBrowserHooks, scene, pane, dragPane } = require("./harness.cjs");
ensureBrowserHooks();

const tools = ["QFIL", "RKDevTool"].map((name) => ({
  id: name,
  name,
  path: "D:\\Tools\\" + name + ".exe",
  args: "",
  external: false,
}));
async function setup(t) {
  const ui = await app(t);
  await ui.open("/A");
  await ui.p.evaluate((tools) => (mock.tools = tools), tools);
  await scene(ui.p, "flash").click();
  await ui.p.locator(".flashTab.on").waitFor();
  return ui;
}

async function startTool(click, id) {
  await click("flashSelect", id);
  await click("flashStart", id);
}

test("flash tab selection, scene changes and project restore never start tools", async (t) => {
  const { p, click, open } = await setup(t);
  await click("flashSelect", "QFIL");
  await click("flashSelect", "RKDevTool");
  await p.locator(".flashTab.on").press("Enter");
  await scene(p, "source").click();
  await scene(p, "flash").click();
  await open("/B");
  await scene(p, "flash").click();
  await open("/A");
  await scene(p, "flash").click();
  assert.equal(await p.locator(".flashTab.on").innerText(), "RKDevTool");
  assert.equal(await p.locator(".flashTab i").count(), 0);
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "start")), false);
  await p.locator('.flashTab[data-value="QFIL"]').click({ button: "right" });
  await p.getByRole("menuitem", { name: "启动工具" }).click();
  await click("flashSelect", "RKDevTool");
  assert.deepEqual(await p.evaluate(() => Object.keys(mock.flashLive)), ["QFIL"]);
  assert.equal(await p.locator(".flashTab.on i").count(), 0);
});

test("flash showing an external window never starts a new instance", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "QFIL");
  await click("flashDetach");
  await click("flashSelect", "RKDevTool");
  await click("flashSelect", "QFIL");
  await click("flashShow");
  assert.deepEqual(await p.evaluate(() => mock.flashCalls.filter((q) => ["start", "activate"].includes(q.op))), [
    { op: "start", id: "QFIL" },
    { op: "activate", id: "QFIL" },
  ]);
});

test("flash add/edit/remove and drag reorder do not launch a program", async (t) => {
  const { p, click } = await setup(t);
  await p.evaluate(() => (mock.pickTool = "D:\\Local Tools\\Test.exe"));
  await click("flashAdd");
  await click("flashPick");
  assert.equal(await p.inputValue('dialog [name="name"]'), "Test");
  await p.selectOption("dialog [name=mode]", "external");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(await p.locator(".flashTab.on").innerText(), "Test");
  await p.locator(".flashTab.on").click({ button: "right" });
  await click("flashEdit");
  await p.fill('dialog [name="name"]', "Tool v2");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  const first = await p.locator(".flashTab").first().boundingBox();
  await p.locator(".flashTab.on").hover();
  await p.mouse.down();
  await p.mouse.move(first.x + 1, first.y + 10, { steps: 6 });
  await p.mouse.up();
  await p.waitForFunction(() => mock.tools[0].name === "Tool v2");
  assert.equal(await p.evaluate(() => mock.tools[0].external), true);
  await click("flashMenu");
  await click("flashRemove");
  assert.equal(await p.locator("dialog").isVisible(), false);
  await click("flashRemove");
  await p.waitForFunction(() => mock.tools.length === 2);
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "start")), false);
});

test("flash switches windows, remembers selection and closes idle tools without prompting", async (t) => {
  const { p, click, open } = await setup(t);
  await startTool(click, "RKDevTool");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.height > 200);
  await startTool(click, "QFIL");
  await click("flashSelect", "RKDevTool");
  await p.waitForFunction(() => mock.flashCalls.at(-1).id === "RKDevTool" && !!mock.flashCalls.at(-1).rect);
  await click("flashMenu");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.menu?.length === 4);
  assert.equal(await p.locator("dialog").isVisible(), false);
  await p.keyboard.press("Escape");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect && !mock.flashCalls.at(-1).rect.menu);
  await click("flashDetach");
  await click("flashEmbed");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.width > 500);
  await scene(p, "source").click();
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect === null);
  await open("/B");
  await scene(p, "flash").click();
  assert.equal(await p.locator(".flashTab.on").innerText(), "QFIL");
  await open("/A");
  await scene(p, "flash").click();
  assert.equal(await p.locator(".flashTab.on").innerText(), "RKDevTool");
  assert.equal(await p.evaluate(() => mock.flashCalls.filter((q) => q.op === "start").length), 2);
  await p.evaluate(() => window.requestExit());
  assert.equal(await p.locator("dialog").isVisible(), false);
  await p.waitForFunction(() => mock.quit);
  assert.deepEqual(await p.evaluate(() => mock.flashLive), {});
  assert.deepEqual(await p.evaluate(() => mock.flashCalls.find((q) => q.op === "prepareExit")), {
    op: "prepareExit",
    keep: false,
    confirmed: { QFIL: 101, RKDevTool: 101 },
  });
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "close")), false);
});

test("flash exit leaves independent tools alone and cancellation changes nothing", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "RKDevTool");
  await click("flashDetach");
  await startTool(click, "QFIL");
  await p.evaluate(() => (mock.flashLive.QFIL.activity = "busy"));
  await p.evaluate(() => window.requestExit());
  assert.match(await p.innerText("dialog"), /检测到烧录活动/);
  assert.equal(await p.isChecked("dialog [name=keepFlash]"), true);
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "prepareExit")), false);
  await p.evaluate(() => (mock.flashLive.QFIL.activity = "idle"));
  await p.evaluate(() => window.requestExit());
  assert.equal(await p.locator("dialog").isVisible(), false);
  await p.waitForFunction(() => mock.quit);
  assert.deepEqual(await p.evaluate(() => mock.flashLive), { RKDevTool: { pid: 101, mode: "external" } });
});

test("flash active writes are protected even if keep is unchecked", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "QFIL");
  await p.evaluate(() => {
    mock.flashLive.QFIL.activity = "busy";
    return window.requestExit();
  });
  await p.uncheck("dialog [name=keepFlash]");
  await p.locator("dialog [type=submit]").click();
  await p.locator("#message").filter({ hasText: "请保留工具运行" }).waitFor();
  assert.equal(await p.evaluate(() => !!mock.quit), false);
  await p.check("dialog [name=keepFlash]");
  await p.locator("dialog [type=submit]").click();
  await p.waitForFunction(() => mock.quit);
  assert.equal(await p.evaluate(() => mock.flashLive.QFIL.mode), "external");
});

test("flash idle close refusal leaves workbench open without an exit dialog", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "QFIL");
  await p.evaluate(() => {
    mock.flashExitError = "烧录工具尚未退出";
    return window.requestExit();
  });
  assert.equal(await p.locator("dialog").isVisible(), false);
  assert.equal(await p.evaluate(() => !!mock.quit), false);
  assert.match(await p.innerText("#toast"), /烧录工具尚未退出/);
});

test("flash external or unrecognized windows do not prompt or receive close requests", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "RKDevTool");
  await click("flashDetach");
  await startTool(click, "QFIL");
  await p.evaluate(() => {
    mock.flashLive.QFIL.activity = "unknown";
    return window.requestExit();
  });
  assert.equal(await p.locator("dialog").isVisible(), false);
  assert.equal(await p.evaluate(() => !!mock.quit), true);
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "prepareExit")), false);
});

test("flash idle tools do not add warnings to the unsaved draft prompt or close on cancel", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "QFIL");
  await scene(p, "source").click();
  await click("file", "a.c");
  await p.keyboard.type("unsaved");
  await p.evaluate(() => window.requestExit());
  assert.match(await p.innerText("dialog"), /未保存/);
  assert.doesNotMatch(await p.innerText("dialog"), /烧录/);
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "prepareExit")), false);
  assert.equal(await p.evaluate(() => !!mock.quit), false);
});

test("flash split with serial tracks exact inner host and does not auto launch", async (t) => {
  const { p, click } = await setup(t);
  await dragPane(p, scene(p, "serial"), pane(p, "flash"), 0.9, 0.5);
  assert.ok(await pane(p, "serial").isVisible());
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "start")), false);
  await click("flashStart");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.width > 100);
  const body = await p.locator(".flashHost").boundingBox();
  assert.deepEqual(await p.evaluate(() => mock.flashCalls.at(-1).rect), { ...body, left: 0, top: 0 });
  await p.setViewportSize({ width: 860, height: 560 });
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.width < 440);
  await click("hide", "flash");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect === null);
});

test("flash right click closes an idle RKDevTool in one click without affecting QFIL", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "RKDevTool");
  await startTool(click, "QFIL");
  await p.locator('.flashTab[data-value="RKDevTool"]').click({ button: "right" });
  await p.getByRole("menuitem", { name: "退出工具" }).click();
  await p.waitForFunction(() => !mock.flashLive.RKDevTool);
  assert.equal(await p.locator(".flashMenu, dialog[open]").count(), 0);
  assert.equal(await p.locator(".flashTab.on").innerText(), "QFIL");
  assert.equal(await p.evaluate(() => mock.flashLive.QFIL.mode), "embedded");
});

test("flash rechecks activity on menu click and leaves busy or unknown tools running", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "QFIL");
  for (const [state, action, message] of [
    ["busy", "flashRestart", "检测到烧录活动"],
    ["unknown", "flashClose", "未能识别烧录状态"],
  ]) {
    await click("flashMenu");
    await p.evaluate((state) => (mock.flashLive.QFIL.activity = state), state);
    await click(action);
    await p.locator("#toast").filter({ hasText: message }).waitFor();
    assert.equal(await p.locator(".flashMenu, dialog[open]").count(), 0);
    assert.equal(await p.evaluate(() => mock.flashLive.QFIL.mode), "embedded");
  }
  assert.equal(await p.evaluate(() => mock.flashCalls.filter((q) => q.op === "start").length), 1);
});

test("flash restarting a background tab does not reposition the closing native window", async (t) => {
  const { p, click } = await setup(t);
  await startTool(click, "QFIL");
  await startTool(click, "RKDevTool");
  await p.locator('.flashTab[data-value="QFIL"]').click({ button: "right" });
  await click("flashRestart");
  await p.waitForFunction(() => mock.flashCalls.filter((q) => q.op === "start").length === 3);
  const calls = await p.evaluate(() => mock.flashCalls);
  const afterClose = calls.slice(calls.findIndex((q) => q.op === "close") + 1);
  assert.equal(afterClose[0].op, "sync");
  assert.equal(afterClose[0].id, "RKDevTool");
  assert.equal(await p.locator(".flashTab.on").innerText(), "QFIL");
});

test("flash preserves native dimensions and restarts an idle tool with one click", async (t) => {
  const { p, click } = await setup(t);
  await p.setViewportSize({ width: 860, height: 560 });
  await p.evaluate(() => (mock.flashLive = { QFIL: { pid: 101, mode: "embedded", fixed: [974, 599] } }));
  await startTool(click, "QFIL");
  await p.locator(".flashCanvas").waitFor();
  await p.locator(".flashHost").evaluate((el) => {
    el.scrollLeft = 100;
    el.scrollTop = 75;
  });
  await p.waitForFunction(
    () => mock.flashCalls.at(-1).rect?.left === 100 && mock.flashCalls.at(-1).rect?.top === 75,
  );
  await click("flashMenu");
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "close")), false);
  await click("flashMenu");
  await click("flashRestart");
  assert.equal(await p.locator("dialog").isVisible(), false);
  await p.waitForFunction(() => mock.flashCalls.filter((q) => q.op === "start").length === 2);
  assert.deepEqual(
    await p.evaluate(() => mock.flashCalls.filter((q) => ["start", "close"].includes(q.op)).map((q) => q.op)),
    ["start", "close", "start"],
  );
});

test("flash right click at the pointer does not select, start or dim the other tool", async (t) => {
  const { p } = await setup(t);
  const tab = p.locator(".flashTab").last();
  const { x, y } = await tab.boundingBox();
  await p.mouse.click(x + 8, y + 8, { button: "right" });
  const menu = p.getByRole("menu", { name: "RKDevTool" });
  const rect = await menu.boundingBox();
  assert.ok(Math.abs(rect.x - x - 8) < 1 && Math.abs(rect.y - y - 8) < 1);
  assert.equal(await p.locator("dialog").isVisible(), false);
  assert.equal(await p.locator(".flashTab.on").innerText(), "QFIL");
  await p.keyboard.press("ArrowDown");
  assert.equal(await p.evaluate(() => document.activeElement.dataset.action), "flashEdit");
  await p.keyboard.press("Escape");
  assert.equal(await menu.count(), 0);
  await tab.click({ button: "right" });
  await p.locator(".flashHost").click();
  assert.equal(await menu.count(), 0);
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "start")), false);
});

test("flash frame moves and resizes the native viewport, remembers each tool and restores", async (t) => {
  const { p, click } = await setup(t);
  await p.evaluate(() => (mock.flashLive = { QFIL: { mode: "embedded", fixed: [540, 300] } }));
  await startTool(click, "QFIL");
  const frame = p.locator(".flashFrame.active");
  const grip = p.locator(".flashMove");
  await grip.waitFor();
  const original = await frame.boundingBox();
  async function drag(target, dx, dy, cancel = false) {
    const r = await target.boundingBox();
    const x = r.x + r.width / 2,
      y = r.y + r.height / 2;
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + dx, y + dy, { steps: 5 });
    if (cancel) await p.keyboard.press("Escape");
    await p.mouse.up();
  }
  await drag(grip, -42, -28);
  const moved = { ...original, x: original.x - 42, y: original.y - 28 };
  assert.deepEqual(await frame.boundingBox(), moved);
  await drag(frame.locator("[data-edge=se]"), 76, 32);
  const larger = { ...moved, width: moved.width + 76, height: moved.height + 32 };
  assert.deepEqual(await frame.boundingBox(), larger);
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.width === 616);
  const host = await p.locator(".flashHost").boundingBox();
  assert.deepEqual(await p.evaluate(() => mock.flashCalls.at(-1).rect), { ...host, left: 0, top: 0 });
  await drag(frame.locator("[data-edge=nw]"), 10, 12, true);
  assert.deepEqual(await frame.boundingBox(), larger);
  await startTool(click, "RKDevTool");
  assert.notDeepEqual(await frame.boundingBox(), larger);
  // Older builds saved the full-screen flag alongside the last manual bounds.
  await p.evaluate(() => {
    const key = "flash.window.v1.QFIL";
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), full: true }));
  });
  await click("flashSelect", "QFIL");
  assert.deepEqual(await frame.boundingBox(), larger);
  assert.equal(await frame.locator(".flashGrip button").count(), 1);
  await grip.dblclick();
  assert.deepEqual(await frame.boundingBox(), larger);
  await grip.press("Enter");
  assert.deepEqual(await frame.boundingBox(), larger);
  await grip.click({ button: "right" });
  assert.equal(await p.locator('[data-action="flashFull"]').count(), 0);
  await click("flashCenter");
  const space = await p.locator(".flashSpace").boundingBox();
  assert.deepEqual(await frame.boundingBox(), {
    ...larger,
    x: space.x + Math.round((space.width - larger.width) / 2),
    y: space.y + Math.round((space.height - larger.height) / 2),
  });
  await p.locator(".flashTab.on").click({ button: "right" });
  await click("flashReset");
  assert.deepEqual(await frame.boundingBox(), original);
});
