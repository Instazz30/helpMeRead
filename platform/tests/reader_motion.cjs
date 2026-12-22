const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

async function select(page, text) {
  await page.evaluate(text => {
    const walker = document.createTreeWalker(document.querySelector("#reader"), NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.data.indexOf(text);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start); range.setEnd(node, start + text.length);
      window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
      document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      return;
    }
    throw new Error("原文不存在");
  }, text);
  await page.locator("#selection-menu:not([hidden])").waitFor();
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "no-preference" });
  const password = require("./invited.cjs").samplePassword(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto("http://127.0.0.1:8080/library.html");
    await require("./invited.cjs").inviteForm(page, `motion-${randomUUID()}@example.invalid`, "阅读动效验证", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(page);
    await page.locator("#file-input").setInputFiles({ name: "进度上报.md", mimeType: "text/markdown", buffer: Buffer.from(
      "# 进度上报\n\nmonitor.report_tool 会记录工具调用。\n\nmonitor 将工具调用、子智能体调用和任务结果推给前端。\n") });
    await page.locator("article").filter({ hasText: "进度上报.md" }).locator(".document-link").click();
    await page.locator("#chat-send:not([disabled])").waitFor();
    const quote = "工具调用、子智能体调用和任务结果";
    await page.evaluate(() => {
      const walker = document.createTreeWalker(document.querySelector("#reader"), NodeFilter.SHOW_TEXT);
      window.__originalText = []; let node;
      while ((node = walker.nextNode())) window.__originalText.push({ node, text: node.data });
      window.__readerPosition = document.querySelector("#reader").scrollTop;
    });
    const close = await page.evaluate(() => {
      document.querySelector("#todo-records > summary").click();
      const details = document.querySelector("#todo-records");
      return { expanded: details.dataset.expanded, inert: details.querySelector(".record-content").inert,
        durations: details.getAnimations({ subtree: true }).map(a => a.effect.getTiming().duration) };
    });
    assert.equal(close.expanded, "false"); assert.equal(close.inert, true);
    assert.ok(close.durations.length && close.durations.every(ms => ms > 0 && ms < 300));
    await page.waitForFunction(() => !document.querySelector("#todo-records").open);
    await page.evaluate(async () => {
      const summary = document.querySelector("#todo-records > summary");
      for (let i = 0; i < 3; i++) { summary.click(); await new Promise(resolve => setTimeout(resolve, 25)); }
    });
    await page.waitForFunction(() => document.querySelector("#todo-records").open && !document.querySelector("#todo-records [data-moving]"));
    assert.equal(await page.locator("#todo-records > summary").getAttribute("aria-expanded"), "true");
    await page.evaluate(() => document.querySelector("#todo-records > summary").click());
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector("#todo-records").open);
    await page.locator("#todo-records > summary").click();
    assert.equal(await page.locator("#todo-records .record-content").getAttribute("data-moving"), null);
    assert.equal(await page.locator("#todo-records").evaluate(node => node.getAnimations({ subtree: true }).length), 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await select(page, quote);
    assert.equal(await page.locator("#chat-selection").isVisible(), false);
    await page.locator("#ask-selection").click();
    assert.equal(await page.locator("#chat-selection-text").textContent(), quote);
    await page.getByLabel("向阅读助手提问").fill("这些结果会送到哪里？");
    await page.locator("#toggle-assistant").click();
    assert.equal(await page.locator("#assistant").getAttribute("aria-hidden"), "true");
    await select(page, "monitor.report_tool");
    await page.locator("#ask-selection").click();
    assert.equal(await page.locator("#chat-selection-text").textContent(), "monitor.report_tool");
    assert.equal(await page.evaluate(() => document.activeElement.id), "chat-question");
    await page.getByRole("button", { name: "移除选区" }).click();
    assert.equal(await page.locator("#chat-selection").isVisible(), false);
    assert.equal(await page.locator("#chat-question").inputValue(), "这些结果会送到哪里？");
    await select(page, "monitor.report_tool");
    await page.locator("#ask-selection").click();
    const askRoute = "**/reader/ask";
    await page.route(askRoute, async route => {
      const request = route.request().postDataJSON();
      assert.equal(request.question, "这些结果会送到哪里？");
      assert.ok(request.parts.length);
      await route.fulfill({ json: {
        answer_id: 9001, question: request.question, selection_anchor_id: 9001, quoted_text: "monitor.report_tool",
        explanation: "### 执行步骤\n\n1. 调用 `report_tool`。\n2. 发送到前端。\n\n[S1] [W1]",
        web_sources: [{ source_no: 1, title: "公开资料", url: "https://example.com/reference" }],
      } });
    });
    await page.locator("#chat-question").press("Enter");
    const received = page.locator("#chat-messages .chat-turn").last();
    await received.getByRole("heading", { name: "执行步骤" }).waitFor();
    assert.equal(await received.locator("ol li").count(), 2);
    assert.equal(await received.locator("code").textContent(), "report_tool");
    assert.equal(await received.locator(".chat-source").textContent(), "monitor.report_tool");
    assert.equal(await received.locator(".web-source").getAttribute("href"), "https://example.com/reference");
    assert.equal(await page.locator("#chat-selection").isVisible(), false);
    await page.unroute(askRoute);
    await select(page, quote);
    await page.locator("#add-selection-todo").click();
    await page.getByLabel("新增阅读待办").fill("弄懂进度上报");
    await page.locator("#todo-form button").click();
    const checkbox = page.getByRole("checkbox", { name: "弄懂进度上报", exact: true });
    await checkbox.focus();
    await checkbox.press("Space");
    await page.waitForFunction(() => document.querySelector("#todo-count").textContent === "0/1");
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await checkbox.evaluate(node => document.activeElement === node), true);
    await page.waitForTimeout(250);
    await page.route("**/todos/*", route => route.request().method() === "PATCH" ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "待办已更新，请重试。" }) }) : route.continue());
    await checkbox.uncheck();
    await page.locator("#status[data-error]").waitFor();
    await page.waitForFunction(() => document.querySelector("#todo-list input").checked && !document.querySelector("#todo-list input").disabled);
    await page.unroute("**/todos/*");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await checkbox.uncheck();
    await page.waitForFunction(() => document.querySelector("#todo-count").textContent === "1/1");
    assert.equal(await page.locator("#todo-list").evaluate(node => node.getAnimations({ subtree: true }).length), 0);
    await select(page, quote);
    await page.locator("#save").click();
    await page.locator("#details:not([hidden])").waitFor();
    assert.equal(await page.evaluate(() => Array.from(CSS.highlights.get("citation"), range => range.toString()).join("")), quote);
    assert.equal(await page.evaluate(() => window.__originalText.every(({ node, text }) => node.isConnected && node.data === text)), true);
    assert.equal(await page.locator("#reader").evaluate(node => node.getAnimations({ subtree: true }).length), 0);
    assert.deepEqual(errors, []);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-motion.png` });
    console.log("通过短时折叠、快速反向操作、中途减少动态效果、侧栏中带入和移除选区。");
    console.log("通过待办完成与失败恢复、减少动效、原文节点保持和划词锚点高亮。");
  } catch (error) {
    await page.screenshot({ path: "/private/tmp/reader-motion-failure.png" }).catch(() => {});
    throw error;
  } finally {
    await page.evaluate(async password => {
      const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
      await fetch("/api/v1/me", { method: "DELETE", headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" }, body: JSON.stringify({ password }) });
    }, password).catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
