const { markAndRevisit } = require("./mark-and-revisit.cjs");
const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const base = "http://127.0.0.1:8080";

async function api(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
    const response = await fetch("/api/v1" + path, { method,
      headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "请求失败");
    return result;
  }, { method, path, body });
}
async function library(page) {
  await page.goto(base + "/library.html");
  await waitForLibraryContent(page);
}
async function ready(page) {
  await page.locator("#chat-send:not([disabled])").waitFor({ state: "attached", timeout: 60000 });
  await page.waitForFunction(() => document.querySelector("#progress-sync").hidden || document.querySelector("#progress-sync").textContent !== "正在读取阅读进度…");
}
const row = (page, name) => page.locator("#documents article").filter({ has: page.getByRole("heading", { name, exact: true }) });
async function upload(page, name, text) {
  await page.locator("#file-input:enabled").setInputFiles({ name, mimeType: "text/markdown", buffer: Buffer.from(text) });
  await row(page, name).waitFor();
}
function recent(page, query = "") {
  return api(page, "GET", "/documents?" + new URLSearchParams({ view: "recent", q: query }));
}
async function open(page, name) {
  const visit = page.waitForResponse(r => r.url().endsWith("/progress/visit") && r.request().method() === "POST");
  await row(page, name).locator(".document-link").click();
  await ready(page); assert.equal((await visit).status(), 200);
}
async function advance(page, marker) {
  const saved = page.waitForResponse(r => r.url().endsWith("/reader/progress") && r.request().method() === "POST");
  await page.evaluate(marker => {
    const reader = document.querySelector("#reader"), walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
    let node; while ((node = walker.nextNode())) {
      const start = node.data.indexOf(marker); if (start < 0) continue;
      const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + marker.length);
      reader.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 1 }));
      reader.scrollTop += range.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40; return;
    }
    throw new Error("找不到原文");
  }, marker);
  assert.equal((await saved).status(), 200);
  await page.waitForFunction(() => document.querySelector("#progress-sync").dataset.synced === "true");
}
async function resumed(page, snapshot, saved) {
  const point = saved.position;
  const text = snapshot.pages[point.page_no - 1][point.item_no];
  const delta = await page.evaluate(({ point, text }) => {
    const reader = document.querySelector("#reader"), walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
    let node; while ((node = walker.nextNode())) {
      if (node.data !== text) continue;
      const range = document.createRange(); range.setStart(node, point.offset16); range.setEnd(node, point.offset16 + 1);
      return Math.abs(range.getBoundingClientRect().top - reader.getBoundingClientRect().top - reader.clientHeight * point.viewport_ratio);
    }
    return Infinity;
  }, { point, text });
  assert.ok(delta < 3, `最近阅读应恢复保存的原文字符：偏差 ${delta}`);
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? "webkit" : "chromium";
  const browser = await (engine === "webkit" ? webkit : chromium).launch();
  const contexts = [], accounts = [], errors = [];
  const email = `library-ui-${randomUUID()}@example.invalid`, password = require("./invited.cjs").samplePassword();
  async function context(width, height, mobile = false) {
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
    contexts.push(ctx); const p = await ctx.newPage(); p.on("pageerror", error => errors.push(error.message)); return p;
  }
  async function register(p, address) {
    await p.goto(base + "/library.html"); await require("./invited.cjs").inviteForm(p, address, "阅读资料库", password); await p.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(p); accounts.push(p);
  }
  async function login(p) {
    await p.goto(base + "/library.html"); await p.getByLabel("邮箱").fill(email); await p.getByLabel("密码", { exact: true }).fill(password); await p.locator('input[name="agreement"]').check();
    await p.getByRole("button", { name: "登录", exact: true }).click(); await waitForLibraryContent(p);
  }
  async function screenshot(p, name) {
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "资料库不能横向溢出");
    if (process.env.READER_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/library-reading-${engine}-${name}.png`, fullPage: true });
  }
  const page = await context(1440, 1000);
  try {
    await register(page, email);
    assert.deepEqual(await recent(page), []);
    await page.getByRole("button", { name: "展开侧栏" }).click();
    await page.getByRole("button", { name: "全部文档", exact: true }).click();
    const unreadName = "尚未阅读的文档.md", name = "工具调用与监控笔记.md", shortName = "课后阅读要点.md";
    const text = Array.from({ length: 55 }, (_, i) => `## 第 ${i + 1} 节\n\n阅读位置 ${i + 1}：😀${"工具调用和任务结果会推送给前端，用户可以在不同设备接着阅读。".repeat(5)}`).join("\n\n");
    await upload(page, unreadName, "# 待读文档"); await upload(page, name, text);
    assert.equal(await row(page, name).getByRole("progressbar", { name: "阅读进度" }).getAttribute("value"), "0");
    await row(page, name).getByText("尚未阅读", { exact: true }).waitFor();
    await open(page, name);
    const id = new URL(page.url()).pathname.split("/").pop(), root = `/documents/${id}/reader`;
    assert.equal((await api(page, "GET", root + "/progress")).revision, 0);
    await advance(page, "阅读位置 24：");
    const first = await api(page, "GET", root + "/progress"), snapshot = await api(page, "GET", root + "/snapshot");
    await library(page);
    const listed = (await api(page, "GET", "/documents")).find(doc => doc.id === id);
    assert.ok(Math.abs(Date.now() - Date.parse(listed.lastReadAt)) < 10000, "阅读时间必须反映实际时刻");
    await row(page, name).getByText(`进度 ${listed.readingPercent}%`, { exact: true }).waitFor();
    assert.ok(listed.readingPercent > 20 && listed.readingPercent < 70);
    assert.equal(await row(page, name).locator("time").getAttribute("datetime"), new Date(listed.lastReadAt).toISOString());
    assert.equal((await recent(page)).length, 1);
    await screenshot(page, "desktop"); await open(page, name); await resumed(page, snapshot, first);
    await page.goBack(); await waitForLibraryContent(page);
    await row(page, name).locator("time").waitFor();

    const phone = await context(390, 844, true); await login(phone);
    await row(phone, name).getByText(`进度 ${listed.readingPercent}%`, { exact: true }).waitFor();
    await screenshot(phone, "mobile");
    await phone.getByRole("button", { name: "切换为列表" }).tap();
    assert.equal(await row(phone, name).getByRole("progressbar").getAttribute("value"), String(listed.readingPercent));
    await open(phone, name); await resumed(phone, snapshot, first); await advance(phone, "阅读位置 42：");
    const latest = await api(phone, "GET", root + "/progress");
    await library(phone);
    const phoneSummary = (await api(phone, "GET", "/documents?view=recent"))[0];
    assert.ok(phoneSummary.readingPercent > listed.readingPercent);
    await row(phone, name).getByText(`进度 ${phoneSummary.readingPercent}%`, { exact: true }).waitFor();

    const tablet = await context(1024, 1366, true); await login(tablet);
    assert.equal(await row(tablet, name).getByRole("progressbar").getAttribute("value"), String(phoneSummary.readingPercent));
    await screenshot(tablet, "tablet"); await open(tablet, name); await resumed(tablet, snapshot, latest);
    await tablet.evaluate(() => {
      const reader = document.querySelector("#reader"), walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT); let node;
      while ((node = walker.nextNode())) {
        const start = node.data.indexOf("阅读位置 42："); if (start < 0) continue;
        const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + "阅读位置 42：".length);
        window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
        reader.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); return;
      }
      throw new Error("找不到原文");
    });
    await markAndRevisit(tablet, "阅读位置 42：");

    await library(page); await upload(page, shortName, "# 阅读要点\n\n读完后整理一个问题。"); await open(page, shortName);
    const shortId = new URL(page.url()).pathname.split("/").pop();
    assert.equal((await api(page, "GET", `/documents/${shortId}/reader/progress`)).revision, 0);
    await library(page); const ordered = await recent(page);
    assert.equal(ordered[0].id, shortId, "未滚动的短文也应进入最近阅读");
    await row(page, shortName).getByText("进度 0%", { exact: true }).waitFor();
    await row(page, shortName).locator("time").waitFor();
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const search = page.getByRole("searchbox");
    assert.deepEqual(await recent(page, unreadName), []);
    assert.deepEqual((await recent(page, "监控")).map(doc => doc.id), [id]);
    await search.fill(unreadName);
    await row(page, name).waitFor({ state: "detached" });
    await row(page, unreadName).waitFor();
    await search.fill("监控"); await row(page, name).waitFor();
    assert.equal(await page.locator("#documents article").count(), 1);
    await search.fill(""); await row(page, shortName).waitFor();

    const other = await context(390, 844, true); await register(other, `library-other-${randomUUID()}@example.invalid`);
    await upload(other, name, text);
    assert.deepEqual(await recent(other), []);
    assert.deepEqual(errors, []);
    console.log("通过资料库进度/阅读时间、最近阅读排序与搜索、短文访问不覆盖原文位置、浏览器返回更新及账号隔离。");
    console.log("通过电脑/手机/平板独立会话接续阅读、布局无溢出、划词保存高光与引用回跳。");
  } catch (error) {
    await screenshot(page, "failure").catch(() => {}); throw error;
  } finally {
    for (const p of accounts.reverse()) await api(p, "DELETE", "/me", { password }).catch(() => {});
    await Promise.all(contexts.map(ctx => ctx.close())); await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
