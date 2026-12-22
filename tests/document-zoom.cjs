const assert = require("node:assert/strict");

const sequence = [
  "sequenceDiagram",
  "读者->>书架: 打开文档", "书架->>索引服务: 检索版本", "索引服务->>存储服务: 获取正文",
  "存储服务->>解析服务: 生成段落", "解析服务->>排版服务: 排版", "排版服务->>图表组件: 生成图表",
  "图表组件->>阅读器: 返回图表", "阅读器-->>读者: 显示全文",
].join("\n");

async function checkZoom(page) {
  const reader = page.locator("#reader");
  const wide = reader.locator(".diagram-output img").nth(1);
  await wide.waitFor();
  const metrics = () => wide.evaluate(image => {
    const pane = document.querySelector("#reader");
    const box = image.parentElement;
    const rect = el => el.getBoundingClientRect();
    return {
      natural: image.naturalWidth, width: rect(image).width, available: rect(box).width,
      overflow: box.scrollWidth - box.clientWidth,
      paper: rect(pane.querySelector("article")).width,
      title: rect(pane.querySelector("h1")).height,
      header: rect(document.querySelector(".app-header")).height,
      sidebar: rect(document.querySelector("#assistant")).width,
      browser: document.documentElement.scrollWidth, pane: pane.clientWidth,
    };
  });
  const start = await metrics();
  assert.ok(start.natural > start.available, "样例必须宽于正文");
  assert.ok(start.width <= start.available && start.overflow <= 1, JSON.stringify(start));
  if (process.env.ZOOM_SCREENSHOT) await page.screenshot({ path: process.env.ZOOM_SCREENSHOT });
  await wide.evaluate(el => el.scrollIntoView({ block: "center" }));
  const unchanged = result => {
    for (const field of ["header", "sidebar", "browser", "pane"]) assert.equal(result[field], start[field], field);
  };
  const check = async factor => {
    const now = await metrics();
    unchanged(now);
    for (const field of ["width", "paper", "title"]) assert.ok(Math.abs(now[field] - start[field] * factor) < 4,
      field + " " + JSON.stringify({ factor, now, start }));
    assert.ok(now.overflow <= 1);
  };
  await page.keyboard.press("Meta+Equal");
  await check(1.1);
  await page.keyboard.press("Control+Shift+Equal");
  await check(1.2);
  await page.keyboard.press("Control+Minus");
  await check(1.1);
  await page.keyboard.press("Meta+0");
  await check(1);
  const wheel = (ctrlKey, deltaY) => wide.evaluate((el, args) => {
    const r = el.getBoundingClientRect();
    return el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...args,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
  }, { ctrlKey, deltaY });
  assert.equal(await wheel(false, 20), true);
  await check(1);
  const before = await wide.boundingBox();
  assert.equal(await wheel(true, -40), false);
  await check(Math.exp(0.2));
  const after = await wide.boundingBox();
  assert.ok(Math.abs(before.y + before.height / 2 - after.y - after.height / 2) < 3);
  await wheel(true, 40);
  await check(1);
  await wide.evaluate(el => {
    for (const [type, scale] of [["gesturestart", 1], ["gesturechange", 1.4], ["gesturechange", 1.5], ["gestureend", 1.5]]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "scale", { value: scale });
      el.dispatchEvent(event);
    }
  });
  await check(1.5);
  await page.locator("#view-settings summary").click();
  assert.equal(await page.locator("#zoom-reset").textContent(), "150%");
  if (process.env.ZOOM_SCREENSHOT) await page.screenshot({ path: process.env.ZOOM_SCREENSHOT + ".settings.png" });
  await page.locator("#zoom-reset").click();
  await check(1);
  await page.locator("#zoom-out").click();
  await check(.9);
  await page.locator("#zoom-in").click();
  await check(1);
  await page.locator("#view-settings summary").click();
  assert.ok(await reader.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
}

module.exports = { sequence, checkZoom };
