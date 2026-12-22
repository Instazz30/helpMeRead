const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");

const base = process.env.READER_TEST_URL || "http://127.0.0.1:8080";
const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
const password = require("./invited.cjs").samplePassword();

async function register(page) {
  await page.goto(base + "/library.html");
  await require("./invited.cjs").inviteForm(page, randomUUID() + "@example.invalid", "林晓", password);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await page.getByRole("tablist").waitFor();
}

async function api(page, url, body, method = body ? "POST" : "GET") {
  return page.evaluate(async ({ url, body, method }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
    const response = await fetch("/api/v1" + url, { method, body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" } });
    if (!response.ok) throw Error(url + " " + response.status + " " + (await response.json()).error);
    return response.json();
  }, { url, body, method });
}

async function swipe(page, from, to, y, endY = y, beforeRelease) {
  const session = await page.context().newCDPSession(page);
  for (let i = 0; i <= 10; i++) {
    await session.send("Input.dispatchTouchEvent", {
      type: i ? "touchMove" : "touchStart", touchPoints: [{ x: from + (to - from) * i / 10, y: y + (endY - y) * i / 10 }],
    });
    await page.waitForTimeout(18);
  }
  if (beforeRelease) await beforeRelease();
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await session.detach();
}

async function shot(page, name) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({
    path: path.join(process.env.READER_SCREENSHOT_DIR, engine.name() + "-" + name + ".png"), animations: "disabled",
  });
}

(async () => {
  const browser = await engine.launch();
  const contexts = [], errors = [];
  async function phone() {
    const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(12000);
    page.on("pageerror", err => errors.push(err.message));
    contexts.push(page);
    await register(page);
    return page;
  }
  try {
    const page = await phone();
    const button = name => page.getByRole("button", { name, exact: true });
    const tab = name => page.getByRole("tab", { name, exact: true });
    async function drawer(name) {
      await button("展开侧栏").tap();
      await page.getByRole("dialog", { name: "侧栏" }).getByRole("button", { name, exact: true }).tap();
    }
    const folder = await api(page, "/folders", { name: "海岸研究" });
    await page.locator("#file-input").setInputFiles(["潮间带生态观察", "山间云层", "海岸气象", "城市树冠"].map(name => ({
      name: name + ".md", mimeType: "text/markdown", buffer: Buffer.from("# " + name + "\n\n" +
        "日出后风速逐渐上升，岩面温度随着潮水退去而变化。\n\n".repeat(20)),
    })));
    await page.locator("#documents article").nth(3).waitFor();
    const docs = await api(page, "/documents");
    for (const doc of docs) {
      const url = "/documents/" + doc.id + "/reader";
      let snapshot;
      for (let i = 0; i < 80; i++) {
        snapshot = await api(page, url + "/snapshot");
        if (snapshot.state === "ready") break;
        assert.notEqual(snapshot.state, "failed", snapshot.error);
        await page.waitForTimeout(250);
      }
      assert.ok(snapshot.parse_id);
      await api(page, url + "/progress/visit", { parseId: snapshot.parse_id });
    }
    const doc = docs.at(-1);
    await api(page, "/documents/" + doc.id, { name: doc.name, revision: doc.revision, folderId: folder.id }, "PATCH");
    const wind = await api(page, "/documents/" + doc.id + "/todos", { text: "比较两个时段的风速" });
    await api(page, "/documents/" + doc.id + "/todos", { text: "复核潮汐表" });
    await api(page, "/documents/" + docs[0].id + "/todos", { text: "确认气压单位" });
    await page.reload();
    await page.locator("#documents article").nth(3).waitFor();
    await shot(page, "covers");
    await page.setViewportSize({ width: 320, height: 430 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const bottom = await page.evaluate(() => scrollY);
    assert(bottom > 20);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/progress/visit") && response.ok()),
      page.locator(".document-link").last().tap(),
    ]);
    await page.locator("#reader h1").waitFor();
    await page.goBack();
    await page.locator("#documents article").nth(3).waitFor();
    await page.waitForFunction(y => Math.abs(scrollY - y) < 3, bottom, { timeout: 4000 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 390, height: 844 });
    if (engine === chromium) await swipe(page, 300, 120, 550);
    else await tab("文件夹").tap();
    await button("海岸研究").waitFor();
    assert.equal(await tab("文件夹").getAttribute("aria-selected"), "true");
    const flap = page.locator(".gallery-folder-cover").first();
    await flap.hover();
    assert.equal(await flap.evaluate(el => getComputedStyle(el).getPropertyValue("--flap-angle").trim()), "0deg");
    await button("海岸研究").tap();
    await page.getByRole("heading", { name: "海岸研究" }).waitFor();
    await button("切换为列表").tap();
    await shot(page, "folder");
    await page.locator("#documents .file-emblem").waitFor();
    assert.equal(await page.locator("#documents article").count(), 1);
    await page.locator(".document-link").tap();
    await page.locator("#reader h1").waitFor();
    await button("助手").first().tap();
    const sheet = page.locator("#assistant");
    const box = await sheet.boundingBox();
    assert(box.y > 270 && box.y < 500 && box.width === 390);
    await shot(page, "half");
    if (engine === chromium) {
      const grip = await page.locator("#sheet-grip").boundingBox();
      const x = grip.x + grip.width / 2;
      await swipe(page, x, x, grip.y + 16, grip.y - 130);
    } else await button("展开助手").tap();
    assert((await sheet.boundingBox()).height > 670);
    await page.locator("#chat-question").fill("保留提问草稿");
    await button("缩小助手").tap();
    await button("收起助手").tap();
    await sheet.waitFor({ state: "hidden" });
    await page.locator("#toggle-assistant").tap();
    assert.equal(await page.locator("#chat-question").inputValue(), "保留提问草稿");
    await button("收起助手").tap();
    await page.evaluate(() => {
      const r = document.createRange();
      r.selectNodeContents(document.querySelector("#reader p"));
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles:true }));
    });
    await page.locator("#add-highlight").tap();
    await button("荧光黄").waitFor();
    const [mark] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/reader/highlights")), button("荧光黄").tap(),
    ]);
    assert.equal(mark.status(), 200);
    await page.goBack();
    await page.getByRole("heading", { name: "海岸研究" }).waitFor();
    await page.locator("#documents .file-emblem").waitFor();
    await button("返回上级").tap();
    await button("海岸研究").waitFor();
    await tab("我的收藏").tap();
    await page.locator("#documents[data-icon-view] .empty").waitFor();
    assert.equal(await page.locator(".gallery-folder").count(), 0);
    await button("展开侧栏").tap();
    await page.getByRole("dialog", { name: "侧栏" }).evaluate(el =>
      Promise.all(el.getAnimations().map(animation => animation.finished)));
    await shot(page, "drawer");
    assert.equal(await button("最近阅读").count(), 0);
    assert.equal(await button("海岸研究").count(), 0);
    await button("我的笔记").tap();
    await page.locator(".learning-document").filter({ hasText: "共 1 条" }).tap();
    await page.locator(".learning-row").filter({ hasText: "风速" }).tap();
    await page.locator('#assistant[data-panel="anchor"] .citation').first().tap();
    await sheet.waitFor({ state: "hidden" });
    await page.goBack();
    await drawer("我的待办");
    const groups = page.locator(".learning-document");
    await groups.nth(1).waitFor();
    assert.equal(await groups.count(), 2);
    const target = groups.filter({ hasText: doc.name });
    assert.match(await target.textContent(), /共 2 条/);
    await shot(page, "todo-groups");
    const global = page.getByRole("searchbox", { name: "搜索全部文档的待办和摘录" });
    await global.fill("风速");
    await target.filter({ hasText: "匹配 1 条" }).waitFor();
    assert.equal(await groups.count(), 1);
    await target.tap();
    const local = page.getByRole("searchbox", { name: "搜索本文档的待办和摘录" });
    assert.equal(await local.inputValue(), "风速");
    await page.locator("a.learning-row").waitFor();
    await local.fill("气压");
    await page.getByText("没有找到匹配的记录。").waitFor();
    await local.fill("");
    await page.locator("a.learning-row").nth(1).waitFor();
    await shot(page, "todo-items");
    await page.locator(".learning-back").tap();
    await target.filter({ hasText: "匹配 1 条" }).waitFor();
    assert.equal(await global.inputValue(), "风速");
    await target.tap();
    await page.locator(".learning-row").filter({ hasText: "比较两个时段" }).tap();
    await page.locator('#assistant[data-panel="todo"] .todo-text').filter({ hasText: "比较两个时段的风速" }).waitFor();
    await page.waitForFunction(id => document.activeElement?.closest("[data-id]")?.dataset.id === id, wind.id);
    await shot(page, "todos");
    await page.goBack();
    await page.route("**/api/v1/learning/chats?*", route => route.fulfill({
      status: 503, json: { error: "暂时不可用" },
    }), { times: 1 });
    await drawer("AI 对话");
    await button("重新加载").tap();
    await page.locator(".empty").filter({ hasText: "继续对话" }).waitFor();
    await shot(page, "empty-chats");
    // Add existing documents to a new folder, then star them independently.
    {
      await button("返回上级").tap();
      await tab("文件夹").tap();
      await button("新建文件夹").tap();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("文件夹名称").fill("户外调查");
      await dialog.getByRole("button", { name: "创建文件夹" }).tap();
      await page.getByRole("heading", { name: "户外调查" }).waitFor();
      await button("添加文档").tap();
      const checks = dialog.getByRole("checkbox");
      await checks.first().check();
      await checks.nth(1).check();
      await shot(page, "add");
      await dialog.getByRole("button", { name: "添加", exact: true }).tap();
      await page.locator("#documents article").nth(1).waitFor();
      assert.equal(await page.locator("#documents article").count(), 2);
      await button("置顶").tap();
      await button("取消置顶").waitFor();
      await button("返回上级").tap();
      await page.locator("#folder-browser .gallery-paper").first().waitFor({ state: "attached" });
      if (process.env.READER_SCREENSHOT_DIR) await page.locator("#status").filter({ hasText: "已加入文件夹" }).waitFor({ state: "hidden" });
      await shot(page, "folders");
      for (const item of docs) await api(page, "/documents/" + item.id + "/favorite", {}, "PUT");
      await tab("我的收藏").tap();
      await page.locator("#documents[data-icon-view] .favorite-button").nth(3).waitFor();
      assert.equal(await page.locator(".gallery-folder").count(), 0);
      await page.waitForTimeout(300);
      await shot(page, "favorites");
    }
    await page.goto(base + "/");
    await page.locator(".home-tile").nth(3).waitFor();
    const before = await api(page, "/documents?view=recent");
    const rail = await page.locator(".home-recent").boundingBox();
    if (engine === chromium) {
      const y = rail.y + rail.height / 2;
      await swipe(page, 274, 160, y, y, async () => {
        assert.equal(await page.locator(".home-tile[data-selected]").getAttribute("href"), "/read/" + before[1].id);
      });
    }
    else await page.locator(".home-tile").nth(1).tap();
    await page.waitForFunction(first => document.querySelector(".home-info h1")?.textContent !== first, before[0].name);
    await page.waitForFunction(() => {
      const box = document.querySelector(".home-tile[data-selected]").getBoundingClientRect();
      return Math.abs(box.left + box.width / 2 - innerWidth / 2) < 2;
    });
    assert.deepEqual((await api(page, "/documents?view=recent")).map(d => d.lastReadAt), before.map(d => d.lastReadAt));
    await shot(page, "home");
    await page.setViewportSize({ width: 320, height: 568 });
    await drawer("我的待办");
    await groups.nth(1).waitFor();
    await shot(page, "small");
    await button("展开侧栏").tap();
    await page.getByRole("link", { name: "阅读足迹" }).tap();
    await page.waitForFunction(() => {
      const calendar = document.querySelector("#reading-calendar h2");
      return calendar && calendar.getBoundingClientRect().bottom < innerHeight && scrollY > 0;
    });
    await page.getByRole("link", { name: "资料库", exact: true }).tap();
    await page.getByRole("tablist").waitFor();
    await page.setViewportSize({ width: 1280, height: 800 });
    const sidebar = page.locator("#library-sidebar");
    assert.equal(await sidebar.getByRole("button", { name: "最近阅读" }).count(), 0);
    await sidebar.getByRole("button", { name: "我的待办" }).click();
    await groups.nth(1).waitFor();
    await page.waitForFunction(() => {
      const active = document.querySelector('#library-sidebar [aria-current="page"]');
      const pill = active?.querySelector(".dock-active-pill");
      return active?.getAttribute("aria-label") === "我的待办" && pill &&
        Math.abs(pill.getBoundingClientRect().top - active.getBoundingClientRect().top) < 2;
    });
    await shot(page, "desktop");
    await sidebar.getByRole("button", { name: "我的笔记" }).click();
    await page.locator(".learning-row").waitFor();
    const other = await phone();
    for (const section of ["notes", "chats", "todos"]) {
      assert.deepEqual(await api(other, "/learning/" + section), []);
      assert.deepEqual(await api(other, "/learning/" + section + "?documentId=" + doc.id), []);
    }
    assert.deepEqual(errors, []);
    console.log("通过手机导航、目录返回、封面切换、底部助手、标记及待办回跳、账号隔离。");
  } catch (error) {
    await shot(contexts[0], "failure").catch(() => {});
    throw error;
  } finally {
    for (const page of contexts) await api(page, "/me", { password }, "DELETE").catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
