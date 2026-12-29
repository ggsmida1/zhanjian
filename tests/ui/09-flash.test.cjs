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
  await p.locator("dialog [type=submit]").click();
  await p.waitForFunction(() => mock.tools.length === 2);
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "start")), false);
});

test("flash switches live windows, remembers project selection, hides on modal and asks before exit", async (t) => {
  const { p, click, open } = await setup(t);
  await click("flashSelect", "RKDevTool");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect?.height > 200);
  await click("flashSelect", "QFIL");
  await click("flashSelect", "RKDevTool");
  await p.waitForFunction(() => mock.flashCalls.at(-1).id === "RKDevTool" && !!mock.flashCalls.at(-1).rect);
  await click("flashMenu");
  await p.waitForFunction(() => mock.flashCalls.at(-1).rect === null);
  await p.keyboard.press("Escape");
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
  assert.match(await p.innerText("dialog"), /烧录工具仍在运行/);
  await p.locator("dialog [type=submit]").click();
  await p.waitForFunction(() => mock.quit);
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "close")), false);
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

test("flash preserves native dimensions in a small viewport and sends a graceful restart only on confirmation", async (t) => {
  const { p, click } = await setup(t);
  await p.setViewportSize({ width: 860, height: 560 });
  await p.evaluate(() => (mock.flashLive = { QFIL: { pid: 101, mode: "embedded", fixed: [974, 599] } }));
  await click("flashSelect", "QFIL");
  await p.locator(".flashCanvas").waitFor();
  await p.locator(".flashHost").evaluate((el) => {
    el.scrollLeft = 100;
    el.scrollTop = 75;
  });
  await p.waitForFunction(
    () => mock.flashCalls.at(-1).rect?.left === 100 && mock.flashCalls.at(-1).rect?.top === 75,
  );
  await click("flashMenu");
  await click("flashRestart");
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(() => mock.flashCalls.some((q) => q.op === "close")), false);
  await click("flashMenu");
  await click("flashRestart");
  await p.locator("dialog [type=submit]").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(
    await p.evaluate(() => mock.flashCalls.filter((q) => ["start", "close"].includes(q.op)).map((q) => q.op)),
    ["start", "close", "start"],
  );
});
