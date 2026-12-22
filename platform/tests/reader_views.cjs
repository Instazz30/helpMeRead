const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");

async function upload(page, name, buffer) {
  await page.goto("http://127.0.0.1:8080/library.html");
  await waitForLibraryContent(page);
  await page.locator("#file-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) }).locator(".document-link").click();
  await page.locator("#chat-send:not([disabled])").waitFor();
}

async function track(page, text, end = text) {
  await page.evaluate(({ text, end }) => {
    const reader = document.querySelector("#reader"), nodes = [];
    const walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
    let node; while ((node = walker.nextNode())) nodes.push(node);
    const first = nodes.find(node => node.data.includes(text)), last = nodes.find(node => node.data.includes(end));
    if (!first || !last) throw new Error("找不到原文");
    const range = document.createRange();
    range.setStart(first, first.data.indexOf(text)); range.setEnd(last, last.data.indexOf(end) + end.length);
    const point = range.cloneRange(); point.setEnd(first, first.data.indexOf(text) + 1);
    reader.scrollTop += point.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40;
    window.__viewRange = range; window.__viewPoint = point; window.__viewNodes = nodes;
  }, { text, end });
}
const position = page => page.evaluate(() => window.__viewPoint.getBoundingClientRect().top - document.querySelector("#reader").getBoundingClientRect().top);
async function selectTracked(page) {
  await page.evaluate(() => {
    window.getSelection().removeAllRanges(); window.getSelection().addRange(window.__viewRange.cloneRange());
    document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await page.locator("#selection-menu:not([hidden])").waitFor();
}

// Exercise the new marker UI and seed a pre-upgrade excerpt on the same
// selection to keep testing historical source jumps and record permissions.
async function markAndSeedExcerpt(page) {
  await selectTracked(page);
  await page.locator("#add-highlight").click();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/reader/highlights")),
    page.getByRole("button", { name: "荧光黄" }).click(),
  ]);
  assert.equal(response.status(), 200);
  await page.getByRole("button", { name: "标记", exact: true }).click();
  await page.locator("#anchor-list .citation").first().click();
  const { parse_id, marks } = response.request().postDataJSON();
  const parts = marks.map(({ page_no, item_no, start16, end16 }) => ({ page_no, item_no, start16, end16 }));
  const ref = await page.evaluate(async ({parse_id, parts}) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
    const path = "/api/v1/documents/" + location.pathname.split("/").pop() + "/reader";
    const snapshot = await fetch(path + "/snapshot").then(r => r.json());
    const result = await fetch(path + "/citations", { method: "POST",
      headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: JSON.stringify({ parse_id, sha256: snapshot.content_sha256, parts }) });
    if (!result.ok) throw new Error("无法创建旧版摘录");
    return result.json();
  }, { parse_id, parts });
  assert.ok(ref.answer_id);
  return ref;
}

(async () => {
  const browser = await (process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium).launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "no-preference" });
  const password = require("./invited.cjs").samplePassword(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto("http://127.0.0.1:8080/library.html");
    await require("./invited.cjs").inviteForm(page, `views-${randomUUID()}@example.invalid`, "阅读位置验证", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(page);
    const lastParagraph = "这是上传文档的最后一段，末尾完整保留。";
    const longTitles = ["接口与项目闭环的完整流程及常见问题说明", "VeryLongAPIIdentifierWithoutSpaces0123456789"];
    const original = "# " + longTitles[0] + "\n\n## " + longTitles[1] + "\n\n" + Array.from({ length: 65 }, (_, i) => `## 章节 ${i + 1}\n\n位置标记 ${i + 1}：${"文档中的工具调用和任务结果会推送给前端，阅读时可以查看原文并记录问题。".repeat(5)}`).join("\n\n")
      + "\n\n" + lastParagraph;
    const marker = "位置标记 24：";
    await upload(page, "位置保留.md", Buffer.from(original));
    const outline = page.locator("#outline-items"), assistant = page.locator("#assistant");
    await page.evaluate(() => document.fonts.ready);
    for (const title of longTitles) {
      const label = outline.locator(".outline-label").filter({ hasText: title });
      assert.equal(await label.textContent(), title);
      assert.ok(await label.evaluate(node => node.clientHeight > parseFloat(getComputedStyle(node).lineHeight)
        && node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1
        && node.parentElement.offsetHeight >= node.clientHeight), "长目录标题应完整换行且不被截断");
    }
    await page.locator("#view-settings summary").click();
    const pillColor = () => page.locator(".mode-pill").evaluate(node => getComputedStyle(node).backgroundColor);
    await page.locator("#reader-theme").selectOption("light");
    const lightPill = await pillColor();
    await page.locator("#reader-theme").selectOption("dark");
    assert.notEqual(await pillColor(), lightPill);
    await page.waitForFunction(() => document.querySelector("#reading-settings-status").dataset.synced === "true");
    assert.equal(await page.locator("#reading-settings-status").isVisible(), false);
    await page.locator("#view-settings summary").click();
    await outline.hover();
    await page.mouse.wheel(0, 9000);
    await page.locator(".outline-link").last().waitFor();
    await page.waitForFunction(() => document.querySelector("#outline-items").scrollTop > 500);
    await page.locator(".outline-link").last().click();
    await page.waitForFunction(text => {
      const reader = document.querySelector("#reader");
      const last = reader.querySelector(".flow-document p:last-child");
      return last.textContent === text && last.getBoundingClientRect().bottom <= reader.getBoundingClientRect().bottom
        && reader.getBoundingClientRect().bottom <= innerHeight;
    }, lastParagraph);
    await page.setViewportSize({ width: 1440, height: 460 });
    assert.equal(await assistant.locator(".panel-switch button").allTextContents().then(labels => labels.join(",")), "助手,标记,待办");
    const shortLog = await page.locator("#chat-messages").boundingBox();
    await page.setViewportSize({ width: 1440, height: 900 });
    const tallLog = await page.locator("#chat-messages").boundingBox();
    assert.ok(Math.abs(tallLog.height - shortLog.height - 440) < 3);
    const form = await page.locator("#chat-form").boundingBox();
    assert.ok(Math.abs(900 - form.y - form.height) < 24);
    const scrollable = await page.locator("#chat-messages").evaluate(log => {
      const message = document.createElement("div");
      message.style.minHeight = "1500px";
      log.append(message);
      log.scrollTop = log.scrollHeight;
      const moved = log.scrollTop > 0 && document.querySelector("#chat-form").getBoundingClientRect().bottom <= innerHeight;
      message.remove();
      return moved;
    });
    assert.ok(scrollable);
    for (const [label, panel] of [["待办", "#todo-records"], ["标记", "#anchor-records"], ["助手", "#document-chat"], ["历史问答", "#qa-records"], ["返回对话", "#document-chat"]]) {
      await assistant.getByRole("button", {name: label, exact: true}).click();
      await assistant.locator(panel).waitFor();
      assert.equal(await assistant.locator("#document-chat:visible, .record-section:visible").count(), 1);
    }
    assert.equal(await page.locator("#reader-favorite .favorite-label").isVisible(), false);
    await page.locator("#chat-question").fill("保留我的问题");
    await assistant.getByRole("button", { name: "历史问答" }).click();
    await assistant.getByRole("button", { name: "返回对话" }).click();
    assert.equal(await page.locator("#chat-question").inputValue(), "保留我的问题");
    await page.locator("#chat-question").fill("");
    if (process.env.READER_SCREENSHOT_DIR) await assistant.screenshot({ path: process.env.READER_SCREENSHOT_DIR + "/assistant-new.png" });
    await assistant.getByRole("button", { name: "待办", exact: true }).click();
    await page.locator("#todo-input").fill("滑动测试待办");
    await page.locator("#todo-form").getByRole("button", { name: "添加待办" }).click();
    const todoRow = page.locator("#todo-list .swipe-row").filter({ hasText: "滑动测试待办" });
    await todoRow.getByRole("checkbox").check();
    await page.waitForFunction(() => document.querySelector("#todo-count").textContent === "0/1");
    const slider = todoRow.locator(".swipe-content");
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + box.width - 65, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 155, box.y + 20, { steps: 12 });
    await page.mouse.up();
    await todoRow.getByRole("button", { name: "删除待办 滑动测试待办", exact: true }).waitFor();
    if (process.env.READER_SCREENSHOT_DIR) await assistant.screenshot({ path: process.env.READER_SCREENSHOT_DIR + "/swipe-todo.png" });
    await page.route("**/todos/*", route => route.request().method() === "DELETE"
      ? route.fulfill({ status: 503, json: { error: "删除失败" } }) : route.continue(), { times: 1 });
    await todoRow.getByRole("button", { name: "删除待办 滑动测试待办", exact: true }).click();
    await todoRow.waitFor();
    await todoRow.getByRole("button", { name: "操作滑动测试待办", exact: true }).click();
    await todoRow.getByRole("button", { name: "删除待办 滑动测试待办", exact: true }).click();
    await todoRow.waitFor({ state: "detached" });
    await page.locator("#status").waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#toggle-assistant").click();
    await assistant.getByRole("button", { name: "待办", exact: true }).click();
    await page.locator("#todo-input").fill("完整左滑验证");
    await page.locator("#todo-form").getByRole("button", { name: "添加待办" }).click();
    const full = page.locator("#todo-list .swipe-row").filter({ hasText: "完整左滑验证" });
    const fullBox = await full.boundingBox();
    if (process.env.READER_TEST_BROWSER !== "webkit") {
      const touch = await page.context().newCDPSession(page);
      const start = { x: fullBox.x + fullBox.width - 42, y: fullBox.y + fullBox.height / 2 };
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
      for (let i = 1; i <= 12; i++) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...start, x: start.x - fullBox.width * .78 * i / 12 }] });
        await page.waitForTimeout(16);
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await touch.detach();
    } else {
      await page.mouse.move(fullBox.x + fullBox.width - 42, fullBox.y + 24);
      await page.mouse.down();
      await page.mouse.move(fullBox.x + 6, fullBox.y + 24, { steps: 14 });
      await page.mouse.up();
    }
    await full.waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await assistant.getByRole("button", { name: "助手", exact: true }).click();
    const result = { answer_id: 9001, question: "如何整理阅读记录", explanation: "整理成待办与标记。", web_sources: [] };
    const asks = [];
    await page.route("**/reader/ask", route => {
      asks.push(route.request().postDataJSON());
      const [event, payload] = asks.length === 2 ? ["result", result] : ["error", { message: "连接 DeepSeek 超时，请稍后重试。" }];
      return route.fulfill({ contentType: "text/event-stream", body: "event: " + event + "\ndata: " + JSON.stringify(payload) + "\n\n" });
    });
    await page.locator("#chat-question").fill(result.question);
    await page.locator("#chat-question").press("Enter");
    await page.locator("#chat-messages .chat-error").filter({ hasText: "DeepSeek 超时" }).waitFor();
    assert.equal(await page.locator("#chat-question").inputValue(), result.question);
    assert.equal(await page.locator("#qa-list .citation").count(), 0);
    await page.locator("#chat-question").press("Enter");
    await page.locator("#chat-messages [data-answer='9001'] .chat-answer").waitFor();
    await assistant.getByRole("button", { name: "历史问答", exact: true }).click();
    assert.equal(await assistant.getByRole("button", { name: "助手", exact: true }).getAttribute("aria-pressed"), "true");
    if (process.env.READER_SCREENSHOT_DIR) await assistant.screenshot({ path: process.env.READER_SCREENSHOT_DIR + "/history-new.png" });
    await page.locator("#qa-list .thread-turns").first().click();
    const qa = page.locator("#qa-list .swipe-row").first();
    assert.equal(await qa.locator("small").count(), 0);
    await qa.locator(".citation").click();
    await page.locator("#document-chat").waitFor();
    assert.deepEqual(asks[0].history, []);
    await page.locator("#chat-question").fill("还是没理解");
    await page.locator("#chat-question").press("Enter");
    await page.locator("#chat-messages .chat-error").filter({ hasText: "DeepSeek 超时" }).waitFor();
    assert.equal(asks[2].history_through, result.answer_id);
    assert.equal(asks[2].history, undefined);
    assert.equal(await page.locator("#chat-question").inputValue(), "还是没理解");
    await assistant.getByRole("button", { name: "历史问答", exact: true }).click();
    await page.route("**/reader/records/9001", route => route.fulfill({ json: { ok: true } }));
    await qa.locator(".swipe-toggle").click();
    assert.equal(await qa.locator(".swipe-action").count(), 1);
    await qa.getByRole("button", { name: "删除", exact: true }).click();
    await qa.waitFor({ state: "detached" });
    assert.equal(await page.locator("#chat-messages [data-answer='9001']").count(), 0);
    await page.unroute("**/reader/records/9001");
    await assistant.getByRole("button", { name: "助手", exact: true }).click();
    await page.unroute("**/reader/ask");

    await page.setViewportSize({ width: 1440, height: 1000 });
    await track(page, marker); const y = await position(page);
    for (const id of ["toggle-outline", "toggle-assistant", "toggle-outline", "toggle-assistant"]) {
      const durations = await page.evaluate(id => {
        document.getElementById(id).click();
        return document.getElementById(id === "toggle-outline" ? "outline" : "assistant").getAnimations().map(animation => animation.effect.getTiming().duration);
      }, id);
      assert.ok(durations.length && durations.every(duration => duration > 0 && duration < 300), "侧栏应有短时动效");
      assert.ok(Math.abs(await position(page) - y) < 3, `${id} 应保留当前文字位置`);
      await page.waitForTimeout(220);
      assert.ok(Math.abs(await position(page) - y) < 3);
      assert.equal(await page.locator("#reader").evaluate(node => node.getAnimations({ subtree: true }).length), 0);
    }
    await page.evaluate(async () => {
      const button = document.querySelector("#toggle-assistant");
      for (let i = 0; i < 4; i++) { button.click(); await new Promise(resolve => setTimeout(resolve, 20)); }
    });
    await page.waitForTimeout(230);
    assert.equal(await page.locator("#toggle-assistant").getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#assistant").getAttribute("data-sidebar-motion"), null);
    assert.ok(Math.abs(await position(page) - y) < 3);
    await markAndSeedExcerpt(page);
    await track(page, marker);
    await page.locator("#markdown-source").click();
    await page.locator("#markdown-text").focus();
    assert.equal(await page.locator("#markdown-text").evaluate(node => getComputedStyle(node).outlineStyle), "none");
    await page.locator("#markdown-text").evaluate(area => { area.setSelectionRange(1200, 1210); area.scrollTop = 360; });
    await page.locator("#markdown-read").click();
    assert.ok(Math.abs(await position(page) - y) < 3);
    assert.equal(await page.evaluate(() => window.__viewNodes.every(node => node.isConnected)), true);
    await page.locator("#markdown-source").click();
    assert.deepEqual(await page.locator("#markdown-text").evaluate(area => [area.selectionStart, area.selectionEnd, Math.round(area.scrollTop)]), [1200, 1210, 360]);
    await page.locator("#markdown-preview").click();
    await page.locator("#markdown-preview-content h2").first().waitFor();
    await page.locator("#markdown-preview-content").evaluate(node => { node.scrollTop = 650; });
    await page.locator("#markdown-read").click(); await page.locator("#markdown-preview").click();
    await page.locator("#markdown-preview-content h2").first().waitFor();
    assert.ok(Math.abs(await page.locator("#markdown-preview-content").evaluate(node => node.scrollTop) - 650) < 2);
    await page.locator("#markdown-source").click();
    await page.locator("#markdown-text").fill("# 新增说明\n\n新段落位于全文之前。\n\n" + original);
    await page.locator("#markdown-read").click();
    await page.locator('#workspace[data-mode="reading"]').waitFor({ timeout: 60000 });
    const savedY = await page.evaluate(marker => {
      const paragraph = [...document.querySelectorAll("#reader p")].find(node => node.textContent.startsWith(marker));
      const range = document.createRange(); range.setStart(paragraph.firstChild, 0); range.setEnd(paragraph.firstChild, 1);
      return range.getBoundingClientRect().top - document.querySelector("#reader").getBoundingClientRect().top;
    }, marker);
    assert.ok(Math.abs(savedY - y) < 3, `保存后仍应停留在同一段落：${savedY} / ${y}`);
    await page.locator("#toggle-outline").click(); await page.locator("#anchor-list .citation").first().click();
    await page.waitForFunction(marker => [...(CSS.highlights.get("citation") || [])].map(range => range.toString()).join("") === marker, marker);
    const jumped = await page.locator("#reader").evaluate(node => node.scrollTop);
    await page.waitForTimeout(230);
    assert.equal(await page.locator("#reader").evaluate(node => node.scrollTop), jumped, "动画结束不可覆盖引用回跳");
    await page.setViewportSize({ width: 390, height: 844 }); await track(page, marker);
    const mobileY = await position(page);
    await page.locator("#toggle-outline").click();
    await page.locator("#toggle-assistant").click();
    assert.equal(await page.locator("#outline").getAttribute("aria-hidden"), "true");
    assert.equal(await page.locator("#assistant").getAttribute("aria-hidden"), "false");
    await page.locator("#toggle-assistant").click();
    for (const id of ["toggle-assistant", "toggle-assistant", "toggle-outline", "toggle-outline"]) {
      await page.locator(`#${id}`).click();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(Math.abs(await position(page) - mobileY) < 3);
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator("#markdown-source").click(); await page.locator("#markdown-read").click();
    assert.ok(Math.abs(await position(page) - mobileY) < 3);
    assert.equal(await page.locator(".reading-pane").evaluate(node => node.getAnimations().length), 0);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-view-mobile.png` });
    console.log("通过侧栏位置保留、快速开关、阅读编辑与预览独立滚动、保存后段落恢复、手机与减少动效。");
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.emulateMedia({ reducedMotion: "no-preference" });
    await upload(page, "跨页位置.pdf", await readFile(path.resolve(__dirname, "../../tests/fixtures/field-notes.pdf")));
    await track(page, "沿着河岸，我们记录"); const pdfY = await position(page);
    for (const id of ["toggle-assistant", "toggle-outline", "toggle-assistant", "toggle-outline"]) {
      await page.locator(`#${id}`).click(); await page.waitForTimeout(220);
      assert.ok(Math.abs(await position(page) - pdfY) < 3, "PDF 缩放后应保留文字位置");
    }
    await track(page, "沿着河岸，我们记录", "了三种水鸟的迁徙路线。");
    const excerpt = await markAndSeedExcerpt(page);
    assert.deepEqual(excerpt.parts.map(p => p.page_no), [2, 3]);
    assert.equal(await page.evaluate(() => CSS.highlights.get("marker-yellow").size), 2);
    assert.equal(await page.evaluate(() => window.__viewNodes.every(node => node.isConnected)), true);
    assert.deepEqual(errors, []);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-view-pdf.png` });
    const savedAnchor = page.locator("#anchor-list .swipe-row").first();
    const answerId = excerpt.answer_id;
    const documentId = new URL(page.url()).pathname.split("/").pop();
    const unauthenticated = await browser.newContext();
    assert.equal((await unauthenticated.request.delete("http://127.0.0.1:8080/api/v1/documents/" + documentId + "/reader/records/" + answerId)).status(), 403);
    const outsider = await unauthenticated.newPage();
    await outsider.goto("http://127.0.0.1:8080/library.html");
    await require("./invited.cjs").inviteForm(outsider, "record-access-" + randomUUID() + "@example.invalid", "记录权限验证", password);
    await outsider.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(outsider);
    try {
      const denied = await outsider.evaluate(async ({ documentId, answerId }) => {
        const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
        return (await fetch("/api/v1/documents/" + documentId + "/reader/records/" + answerId,
          { method: "DELETE", headers: { [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" } })).status;
      }, { documentId, answerId });
      assert.equal(denied, 404);
    } finally {
      await outsider.evaluate(async password => {
        const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
        await fetch("/api/v1/me", { method: "DELETE", headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" }, body: JSON.stringify({ password }) });
      }, password);
      await unauthenticated.close();
    }
    const wrongDocument = await page.evaluate(async answer => {
      const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
      const response = await fetch("/api/v1/documents/00000000-0000-0000-0000-000000000000/reader/records/" + answer, {
        method: "DELETE", headers: { [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" }
      });
      return response.status;
    }, answerId);
    assert.equal(wrongDocument, 404);
    await savedAnchor.locator(".swipe-toggle").click();
    await savedAnchor.getByRole("button", { name: "删除", exact: true }).click();
    await savedAnchor.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(async id => {
      const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
      return (await fetch("/api/v1/documents/" + location.pathname.split("/").pop() + "/reader/records/" + id,
        { method: "DELETE", headers: { [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" } })).ok;
    }, answerId), true);
    await page.reload();
    await page.locator("#chat-send:not([disabled])").waitFor();
    assert.equal(await page.locator("#anchor-list .citation").count(), 0);
    assert.equal(await page.evaluate(() => CSS.highlights.has("marker-yellow")), false);
    console.log("通过 PDF 侧栏缩放位置保留、文本节点保持及跨页划词引用。");
  } catch (error) {
    console.error("状态", await page.locator("#status").textContent().catch(() => "未知"));
    await page.screenshot({ path: "/private/tmp/reader-views-failure.png" }).catch(() => {}); throw error;
  } finally {
    await page.evaluate(async password => {
      const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
      await fetch("/api/v1/me", { method: "DELETE", headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" }, body: JSON.stringify({ password }) });
    }, password).catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
