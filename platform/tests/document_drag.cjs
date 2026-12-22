const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");

const base = "http://127.0.0.1:8080/";
const password = require("./invited.cjs").samplePassword();

async function center(locator) {
  const rect = await locator.boundingBox();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function upload(page, name) {
  await page.locator("#file-input:enabled").setInputFiles({
    name, mimeType: "text/markdown", buffer: Buffer.from("# 拖动文档测试"),
  });
  const link = page.getByRole("link", { name, exact: true });
  await link.waitFor();
  return link;
}

async function screenshot(page, name) {
  if (process.env.READER_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.READER_SCREENSHOT_DIR, name) });
  }
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1100, height: 740 }, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  const requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", req => {
    if (req.method() === "DELETE" && req.url().includes("/documents/")) requests.push(req.url());
  });
  try {
    await page.goto(base + "library.html");
    await require("./invited.cjs").inviteForm(page, `drag-${randomUUID()}@example.invalid`, "拖拽测试", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(page);
    const link = await upload(page, "读书笔记.md");
    const bin = page.locator(".document-trash");
    const layer = page.locator("#document-drag");
    const origin = await center(link);
    const path = await link.getAttribute("href");
    const endpoint = base + "api/v1/documents/" + path.split("/").pop() + "?revision=1";

    async function drag() {
      await page.mouse.move(origin.x, origin.y);
      await page.mouse.down();
      await page.mouse.move(500, 380, { steps: 10 });
      await bin.waitFor();
      assert.equal(await page.locator("#drop-area").evaluate(el => el.classList.contains("dragging")), false);
      return center(bin);
    }

    const target = await drag();
    await page.waitForTimeout(580);
    await screenshot(page, "document-drag.png");
    await page.mouse.move(target.x, target.y);
    await page.locator("#document-drag[data-over]").waitFor();
    await page.waitForTimeout(250);
    await screenshot(page, "document-over-trash.png");
    await page.mouse.move(target.x + 150, target.y);
    await page.mouse.up();
    await layer.waitFor({ state: "hidden" });
    assert.equal(page.url(), base + "library.html");
    assert.deepEqual(await center(link), origin);
    assert.equal(await link.getAttribute("data-lifted"), null);
    await drag();
    await page.mouse.move(target.x, target.y);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await layer.waitFor({ state: "hidden" });
    assert.equal(requests.length, 0);

    await page.route(endpoint, route => route.fulfill({ status: 409, json: { error: "文档版本冲突" } }), { times: 1 });
    await drag();
    await page.mouse.move(target.x, target.y);
    await page.mouse.up();
    await page.getByText("文档版本冲突").waitFor();
    await layer.waitFor({ state: "hidden" });
    assert.deepEqual(await center(link), origin);
    assert.deepEqual(requests, [endpoint]);
    await drag();
    await page.mouse.move(target.x, target.y);
    await page.mouse.up();
    await link.waitFor({ state: "detached" });
    assert.deepEqual(requests, [endpoint, endpoint]);
    await layer.waitFor({ state: "hidden" });

    await page.setViewportSize({ width: 390, height: 844 });
    const mobile = await upload(page, "手机拖动.md");
    const client = await context.newCDPSession(page);
    const touch = (type, point) => client.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
    const start = await center(mobile);
    await touch("touchStart", start);
    await bin.waitFor();
    await touch("touchMove", { x: 180, y: 400 });
    await touch("touchEnd");
    await layer.waitFor({ state: "hidden" });
    assert.equal(requests.length, 2);
    assert.equal(page.url(), base + "library.html");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await touch("touchStart", start);
    await bin.waitFor();
    const drop = await center(bin);
    await touch("touchMove", drop);
    await page.locator("#document-drag[data-over]").waitFor();
    await touch("touchEnd");
    await mobile.waitFor({ state: "detached" });
    assert.equal(requests.length, 3);
    assert.deepEqual(errors, []);
    console.log("通过拖拽复原、Esc 取消、版本冲突、桌面与触屏删除和减少动效检查。");
  } catch (error) {
    await screenshot(page, "document-drag-failure.png");
    console.error(errors);
    throw error;
  } finally {
    await page.evaluate(async password => {
      const csrf = await fetch("/api/v1/auth/csrf").then(res => res.json());
      await fetch("/api/v1/me", {
        method: "DELETE", headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
        body: JSON.stringify({ password }),
      });
    }, password).catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
