const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const base = process.env.READER_TEST_URL || "http://127.0.0.1:8080";

async function api(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(response => response.json());
    const response = await fetch(`/api/v1${path}`, { method, headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Request failed");
    return result;
  }, { method, path, body });
}

async function select(page, text, root = "#reader") {
  if (root === "#reader") await page.locator("#save:not([disabled])").waitFor({ state: "attached" });
  await page.evaluate(({ text, root }) => {
    const iterator = document.createTreeWalker(document.querySelector(root), NodeFilter.SHOW_TEXT);
    let node;
    while ((node = iterator.nextNode())) {
      const start = node.data.indexOf(text);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      if (root === "#reader") document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      return;
    }
    throw new Error("Text to select was not found");
  }, { text, root });
}

async function jump(page, button) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().includes("/reader/citations/") && response.request().method() === "GET"),
    button.click(),
  ]);
  assert.equal(response.status(), 200);
  const citation = await response.json();
  await page.waitForFunction(anchor => document.querySelector("#anchor-label").textContent.startsWith(`锚点 ${anchor} · `), citation.anchor_id);
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const password = require("./invited.cjs").samplePassword();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(base + "/library.html");
    await require("./invited.cjs").inviteForm(page, `ui-${randomUUID()}@example.invalid`, "阅读界面验证", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(page);
    const original = ["# 网络搜索助手", "", "调用工具时执行 monitor.report_tool。", "", "## 进度上报", "",
      "monitor 负责把工具调用、子智能体调用和任务结果推给前端。", "", "## 调用示例", "",
      "```python", "def report_progress(name):", "    return f\"工具 {name} 已调用\"", "```", ""].join("\n");
    await page.locator("#file-input").setInputFiles({ name: "阅读模式.md", mimeType: "text/markdown", buffer: Buffer.from(original) });
    const row = page.locator("article").filter({ has: page.getByRole("heading", { name: "阅读模式.md", exact: true }) });
    await row.locator(".document-link").click();
    await page.locator("#reader h1").filter({ hasText: "网络搜索助手" }).waitFor();
    const id = new URL(page.url()).pathname.split("/").pop();
    assert.equal(await page.locator("#markdown-views").getByRole("button", { name: "编辑", exact: true }).count(), 1);
    assert.equal(await page.locator("#markdown-views").getByRole("button", { name: "阅读", exact: true }).count(), 1);
    assert.equal(await page.locator(".record-section").count(), 3);
    assert.match(await page.locator("#todo-records > summary").textContent(), /TODO/);
    assert.match(await page.locator("#qa-records > summary").textContent(), /Q&A/);
    assert.match(await page.locator("#anchor-records > summary").textContent(), /锚点/);
    assert.equal(await page.locator("#ask").count(), 0);
    await page.route("**/reader/ask", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "暂时无法连接助手，请重试。" }) }));
    await page.getByLabel("向阅读助手提问").fill("monitor 的作用是什么？");
    await page.getByLabel("向阅读助手提问").press("Shift+Enter");
    assert.equal(await page.locator("#chat-messages .chat-turn").count(), 0);
    await page.getByLabel("向阅读助手提问").press("Enter");
    await page.locator("#chat-messages .chat-error").waitFor();
    assert.match(await page.getByLabel("向阅读助手提问").inputValue(), /monitor/);
    assert.equal(await page.locator("#qa-list .citation").count(), 0);
    await page.unroute("**/reader/ask");
    await page.keyboard.press("Escape");
    await page.getByLabel("向阅读助手提问").fill("");

    await page.getByLabel("新增阅读待办").fill("复习 monitor 的调用过程");
    await page.getByRole("button", { name: "添加待办", exact: true }).click();
    await page.getByRole("checkbox", { name: "复习 monitor 的调用过程" }).check();
    await page.waitForFunction(() => document.querySelector("#todo-count").textContent === "0/1");
    await page.reload();
    await page.getByRole("checkbox", { name: "复习 monitor 的调用过程" }).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: "复习 monitor 的调用过程" }).isChecked(), true);
    await page.locator("#todo-records > summary").click();
    await page.reload();
    await page.locator("#reader h1").waitFor();
    assert.equal(await page.locator("#todo-records").getAttribute("open"), null);
    await page.locator("#qa-records > summary").click();
    await page.locator("#anchor-records > summary").click();
    const quote = "工具调用、子智能体调用和任务结果";
    await select(page, quote);
    await page.locator("#selection-menu:not([hidden])").waitFor();
    await page.locator("#save").click();
    await page.locator("#anchor-list .citation").waitFor();
    assert.equal(await page.locator("#anchor-records").getAttribute("open"), "");
    await page.waitForFunction(() => !document.querySelector("#qa-records").open && !document.querySelector("#todo-records").open);
    assert.equal(await page.locator("#qa-records").getAttribute("open"), null);
    assert.equal(await page.locator("#todo-records").getAttribute("open"), null);

    if (process.argv.includes("--ai")) {
      await select(page, "monitor.report_tool");
      await page.locator("#explain").click();
      await page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first().waitFor({ timeout: 180000 });
      assert.equal(await page.locator("#qa-list .citation").count(), 1);
      assert.equal(await page.locator("#qa-records").getAttribute("open"), "");
      await jump(page, page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first());
      await page.locator("#chat-question").fill("monitor 的作用是什么？");
      await page.locator("#chat-send").click();
      await page.waitForFunction(() => document.querySelectorAll("#qa-list .citation").length === 2, { timeout: 180000 });
      await page.locator("#qa-records > summary").click();
      await page.reload();
      await page.locator("#reader h1").waitFor();
      assert.equal(await page.locator("#qa-records").getAttribute("open"), null);
      assert.equal(await page.locator("#qa-list .citation").count(), 2);
      await page.locator("#qa-records > summary").click();
      await page.locator("#qa-list .citation").first().click();
      await jump(page, page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first());
    }
    console.log("通过 TODO 新增、完成和刷新恢复，三栏独立折叠，以及锚点与 Q&A 分类和引用。");
    await select(page, quote);
    await page.locator("#add-selection-todo").click();
    assert.equal(await page.locator("#todo-selection-text").textContent(), quote);
    await page.getByRole("button", { name: "取消关联", exact: true }).click();
    assert.equal(await page.locator("#todo-selection").isVisible(), false);
    assert.equal((await api(page, "GET", `/documents/${id}/todos`)).length, 1);
    await select(page, quote);
    await page.locator("#add-selection-todo").click();
    await page.getByLabel("新增阅读待办").fill("monitor 是怎样把任务结果推给前端的？");
    await page.locator("#todo-form button").click();
    await page.locator("#todo-list button.todo-text").waitFor();
    assert.equal(await page.locator("#anchor-list .citation").count(), 1);
    await page.locator("#todo-list button.todo-text").click();
    await page.waitForFunction(() => document.querySelector("#anchor-label").textContent.startsWith("锚点 todo/"));
    assert.equal(await page.evaluate(() => Array.from(CSS.highlights.get("citation"), range => range.toString()).join("")), quote);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-sections.png`, fullPage: true });

    const before = await api(page, "GET", `/documents/${id}`);
    const previewMode = page.locator("#markdown-views").getByRole("button", { name: "边阅读边编辑", exact: true });
    await previewMode.click();
    const area = page.getByLabel("Markdown 编辑", { exact: true });
    assert.equal(await page.locator("#workspace").getAttribute("data-mode"), "preview");
    assert.equal(await previewMode.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('#markdown-views [aria-pressed="true"]').count(), 1);
    await area.fill(original + "\n<script>window.__previewExecuted = true</script>\n<img src='https://example.invalid/x' onerror='window.__previewExecuted = true'>");
    await page.locator("#markdown-preview-content h1").waitFor();
    assert.equal(await page.evaluate(() => window.__previewExecuted), undefined);
    assert.equal(await page.locator("#markdown-preview-content script").count(), 0);
    const edited = "# 最新草稿\n\n新增的阅读说明。\n\n" + original;
    await area.fill("# 被替换的草稿");
    await area.fill(edited);
    await page.locator("#markdown-preview-content h1").filter({ hasText: "最新草稿" }).waitFor();
    assert.equal((await api(page, "GET", `/documents/${id}`)).currentVersionId, before.currentVersionId);
    await select(page, "新增的阅读说明。", "#markdown-preview-content");
    assert.equal(await page.locator("#selection-menu").isVisible(), false);
    assert.equal(await page.locator("#markdown-preview-content .code-toolbar").count(), 1);
    assert.equal(await page.evaluate(() => CSS.highlights.has("preview-syntax-keyword")), true);
    const left = await page.locator("#markdown-edit-pane").boundingBox();
    const right = await page.locator("#markdown-preview-pane").boundingBox();
    assert.ok(right.x > left.x && Math.abs(right.y - left.y) < 2);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-preview-desktop.png`, fullPage: true });
    await area.focus();
    await area.press("Control+s");
    await page.locator("#markdown-state").getByText("已保存", { exact: true }).waitFor({ timeout: 60000 });
    assert.equal(await page.locator("#workspace").getAttribute("data-mode"), "preview");
    assert.notEqual((await api(page, "GET", `/documents/${id}`)).currentVersionId, before.currentVersionId);
    await page.getByRole("button", { name: "阅读", exact: true }).click();
    await page.locator("#reader h1").filter({ hasText: "最新草稿" }).waitFor();
    assert.equal(await page.locator("#markdown-preview-pane").isVisible(), false);
    assert.equal(await page.evaluate(() => CSS.highlights.has("preview-syntax-keyword")), false);
    await jump(page, page.locator("#anchor-list .citation").first());
    assert.equal(await page.evaluate(() => Array.from(CSS.highlights.get("citation"), range => range.toString()).join("")), quote);
    console.log("通过阅读编辑分段切换、草稿实时预览、快速输入更新、预览安全、保存后阅读和旧锚点回跳。");

    for (const width of [390, 1024]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1366 });
      await previewMode.click();
      await page.locator("#markdown-preview-content h1").first().waitFor();
      const editBox = await page.locator("#markdown-edit-pane").boundingBox();
      const previewBox = await page.locator("#markdown-preview-pane").boundingBox();
      assert.ok(width < 900 ? previewBox.y > editBox.y : previewBox.x > editBox.x);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-preview-${width}.png`, fullPage: true });
      await page.getByRole("button", { name: "阅读", exact: true }).click();
      if (width === 390) {
        await select(page, quote);
        await page.locator("#add-selection-todo").click();
        assert.equal(await page.locator("#workspace").getAttribute("data-assistant"), "open");
        assert.equal(await page.locator("#todo-selection").isVisible(), true);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-todo-mobile.png`, fullPage: true });
        await page.getByRole("button", { name: "取消关联", exact: true }).click();
      }
    }
    assert.deepEqual(errors, []);
    console.log("通过手机上下预览、平板左右预览和页面无横向溢出。");
  } catch (error) {
    console.error("Reader status", await page.locator("#status").textContent().catch(() => "unavailable"));
    await page.screenshot({ path: "/private/tmp/helpme-reader-ui-failure.png", fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await api(page, "DELETE", "/me", { password }).catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
