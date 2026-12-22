const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const base = "http://127.0.0.1:8080";

async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Request failed");
    return result;
  }, { method, url, body });
}
async function ready(page) {
  await page.locator("#chat-send:not([disabled])").waitFor({ state: "attached", timeout: 60000 });
  await page.waitForFunction(() => document.querySelector("#progress-sync").hidden || document.querySelector("#progress-sync").textContent !== "正在读取阅读进度…");
}
async function upload(page, name, buffer) {
  await page.goto(base + "/library.html"); await waitForLibraryContent(page);
  await page.locator("#file-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) }).locator(".document-link").click();
  await ready(page);
  return new URL(page.url()).pathname.split("/").pop();
}
async function readTo(page, marker, gesture = "wheel") {
  await page.evaluate(({ marker, gesture }) => {
    const reader = document.querySelector("#reader");
    const walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT); let node;
    while ((node = walker.nextNode())) {
      const start = node.data.indexOf(marker); if (start < 0) continue;
      const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + marker.length);
      reader.dispatchEvent(gesture === "pointer" ? new PointerEvent("pointerdown", { bubbles: true }) : new WheelEvent("wheel", { deltaY: 1, bubbles: true }));
      reader.scrollTop += range.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40;
      return;
    }
    throw new Error("找不到阅读位置");
  }, { marker, gesture });
}
async function nextSave(page, marker, expected = 200, gesture = "wheel") {
  const reply = page.waitForResponse(r => r.url().endsWith("/reader/progress") && r.request().method() === "POST", { timeout: 20000 });
  await readTo(page, marker, gesture);
  const response = await reply; assert.equal(response.status(), expected);
  const result = await response.json();
  if (expected === 200) await page.waitForFunction(() => document.querySelector("#progress-sync").dataset.synced === "true");
  return result;
}
async function assertResumed(page, snapshot, saved) {
  const point = saved.position;
  assert.ok(point);
  const text = snapshot.pages[point.page_no - 1][point.item_no];
  const restored = await page.evaluate(({ text, point }) => {
    const reader = document.querySelector("#reader"), walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
    let node; while ((node = walker.nextNode())) {
      if (node.data !== text) continue;
      const range = document.createRange(); range.setStart(node, point.offset16);
      range.setEnd(node, point.offset16 + (node.data.codePointAt(point.offset16) > 0xffff ? 2 : 1));
      return { y: range.getBoundingClientRect().top - reader.getBoundingClientRect().top, wanted: reader.clientHeight * point.viewport_ratio,
        top: reader.scrollTop, max: reader.scrollHeight - reader.clientHeight, height: reader.clientHeight };
    }
    return null;
  }, { text, point });
  assert.ok(restored, "应能找到保存的原文字符");
  const { y, wanted, top, max, height } = restored;
  assert.ok(Math.abs(y - wanted) < 3 || (Math.abs(top - max) < 2 && y >= wanted && y < height)
    || (top < 2 && y <= wanted && y >= 0), `跨设备应恢复同一字符位置，文档边界处允许夹取：${JSON.stringify(restored)}`);
}

(async () => {
  const browser = await (process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium).launch();
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await desktop.newPage(), devices = [], errors = [];
  const email = `progress-ui-${randomUUID()}@example.invalid`, password = require("./invited.cjs").samplePassword();
  for (const p of [page]) p.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(base + "/library.html"); await require("./invited.cjs").inviteForm(page, email, "跨设备阅读验证", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(page);
    const original = Array.from({ length: 55 }, (_, i) => `## 第 ${i + 1} 节\n\n阅读位置 ${i + 1}：😀${"工具调用和任务结果会推送给前端，用户可以在不同设备接着阅读。".repeat(5)}`).join("\n\n");
    const id = await upload(page, "跨设备进度.md", Buffer.from(original)), root = `/api/v1/documents/${id}/reader`;
    const snapshot = await api(page, "GET", root + "/snapshot");
    await page.waitForTimeout(1000);
    assert.equal((await api(page, "GET", root + "/progress")).revision, 0, "首次打开不能保存顶部覆盖旧位置");
    const first = await nextSave(page, "阅读位置 24：", 200, "pointer");
    await page.reload(); await ready(page); await assertResumed(page, snapshot, first);
    await page.goto(base + "/library.html"); await waitForLibraryContent(page);
    await page.locator("article").filter({ hasText: "跨设备进度.md" }).locator(".document-link").click();
    await ready(page); await assertResumed(page, snapshot, first);

    async function device(width, height) {
      const context = await browser.newContext({ viewport: { width, height } }); devices.push(context);
      const p = await context.newPage(); p.on("pageerror", error => errors.push(error.message));
      await p.goto(base + "/library.html"); await p.getByLabel("邮箱").fill(email); await p.getByLabel("密码", { exact: true }).fill(password); await p.locator('input[name="agreement"]').check();
      await p.getByRole("button", { name: "登录", exact: true }).click(); await waitForLibraryContent(p);
      await p.goto(base + `/read/${id}`); await ready(p); return p;
    }
    const phone = await device(390, 844); await assertResumed(phone, snapshot, first);
    await phone.waitForTimeout(1000); assert.equal((await api(phone, "GET", root + "/progress")).revision, first.revision);
    const phoneSaved = await nextSave(phone, "阅读位置 42：");
    const desktopScroll = await page.locator("#reader").evaluate(node => node.scrollTop);
    await nextSave(page, "阅读位置 25：", 409);
    await page.locator("#progress-sync").filter({ hasText: "其他设备" }).waitFor();
    assert.equal((await api(page, "GET", root + "/progress")).revision, phoneSaved.revision);
    assert.notEqual(await page.locator("#reader").evaluate(node => node.scrollTop), desktopScroll);
    const unchanged = await page.locator("#reader").evaluate(node => node.scrollTop);
    await page.waitForTimeout(1100); assert.equal(await page.locator("#reader").evaluate(node => node.scrollTop), unchanged);
    const desktopSaved = await nextSave(page, "阅读位置 24：");
    const tablet = await device(1024, 1366); await assertResumed(tablet, snapshot, desktopSaved);
    await tablet.route("**/reader/progress?parse=*", async route => {
      const response = await route.fetch(); await new Promise(resolve => setTimeout(resolve, 650)); await route.fulfill({ response });
    });
    await tablet.reload({ waitUntil: "domcontentloaded" }); await tablet.locator("#reader p").first().waitFor();
    const activeReply = tablet.waitForResponse(r => r.url().endsWith("/reader/progress") && r.request().method() === "POST", { timeout: 20000 });
    await readTo(tablet, "阅读位置 34：");
    await tablet.evaluate(() => {
      const node = [...document.querySelectorAll("#reader p")].find(p => p.textContent.startsWith("阅读位置 34：")).firstChild;
      const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, "阅读位置 34：".length);
      window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
      document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    await tablet.locator("#selection-menu:not([hidden])").waitFor();
    const activeSaved = await (await activeReply).json(); await ready(tablet);
    await assertResumed(tablet, snapshot, activeSaved); await tablet.unroute("**/reader/progress?parse=*");
    await readTo(tablet, "阅读位置 35："); await tablet.reload(); await ready(tablet);
    const afterRefresh = await api(tablet, "GET", root + "/progress"); await assertResumed(tablet, snapshot, afterRefresh);
    assert.match(snapshot.pages[afterRefresh.position.page_no - 1][afterRefresh.position.item_no], /阅读位置 35：/);

    let fail = true;
    await tablet.route("**/reader/progress", route => {
      if (fail && route.request().method() === "POST") { fail = false; return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"连接暂不可用"}' }); }
      return route.continue();
    });
    await nextSave(tablet, "阅读位置 39：", 503);
    await tablet.locator("#progress-sync").filter({ hasText: "暂未同步" }).waitFor();
    await tablet.reload(); await ready(tablet);
    await tablet.waitForFunction(() => document.querySelector("#progress-sync").dataset.synced === "true");
    await tablet.unroute("**/reader/progress");
    const recovered = await api(tablet, "GET", root + "/progress");
    await assertResumed(tablet, snapshot, recovered);
    assert.match(snapshot.pages[recovered.position.page_no - 1][recovered.position.item_no], /阅读位置 39：/);

    await tablet.route("**/reader/progress", route => route.request().method() === "POST" ? route.fulfill({ status: 503,
      contentType: "application/json", body: '{"error":"连接暂不可用"}' }) : route.continue());
    await nextSave(tablet, "阅读位置 45：", 503);
    await tablet.unroute("**/reader/progress");
    await readTo(tablet, "阅读位置 39："); await tablet.waitForTimeout(1200);
    assert.equal((await api(tablet, "GET", root + "/progress")).revision, recovered.revision, "返回已保存位置应取消过期的失败队列");
    assert.equal(await tablet.evaluate(key => localStorage.getItem(key), `reader-progress:${recovered.accountId}:${id}`), null);

    await tablet.locator("#markdown-source").click(); await tablet.locator("#markdown-text").fill("# 新增说明\n\n" + original);
    await tablet.locator("#markdown-read").click(); await tablet.locator('#workspace[data-mode="reading"]').waitFor({ timeout: 60000 });
    const latest = await api(tablet, "GET", root + "/snapshot");
    const remapped = await api(tablet, "GET", root + `/progress?parse=${latest.parse_id}`);
    assert.equal(remapped.exact, true); await assertResumed(tablet, latest, remapped);
    await tablet.waitForTimeout(1200);
    await nextSave(phone, "阅读位置 44：", 409);
    await phone.waitForFunction(() => document.querySelector("#progress-sync").textContent.includes("文档已更新"));
    const updatedRevision = (await api(tablet, "GET", root + "/progress")).revision;
    await readTo(phone, "阅读位置 45："); await phone.waitForTimeout(1100);
    assert.equal((await api(tablet, "GET", root + "/progress")).revision, updatedRevision, "旧版本页面不应持续补存覆盖新版");
    if (process.env.READER_SCREENSHOT_DIR) await tablet.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-progress-tablet.png` });
    console.log("通过刷新与重新打开恢复、手机平板接续、旧页面防覆盖、离开前补存、网络失败恢复和编辑版本映射。");
    const pdf = await upload(page, "进度跨页.pdf", await readFile(path.resolve(__dirname, "../../tests/fixtures/field-notes.pdf")));
    const pdfRoot = `/api/v1/documents/${pdf}/reader`, pdfSnapshot = await api(page, "GET", pdfRoot + "/snapshot");
    const pdfSaved = await nextSave(page, "沿着河岸，我们记录");
    await page.reload(); await ready(page); await assertResumed(page, pdfSnapshot, pdfSaved);
    await phone.goto(base + `/read/${pdf}`); await ready(phone); await assertResumed(phone, pdfSnapshot, pdfSaved);
    const citationDoc = await upload(page, "引用优先.md", Buffer.from(original));
    const citationRoot = `/api/v1/documents/${citationDoc}/reader`;
    await nextSave(page, "阅读位置 28：");
    await page.evaluate(() => {
      const walker = document.createTreeWalker(document.querySelector("#reader"), NodeFilter.SHOW_TEXT); let node;
      while ((node = walker.nextNode())) {
        const offset = node.data.indexOf("阅读位置 8："); if (offset < 0) continue;
        const range = document.createRange(); range.setStart(node, offset); range.setEnd(node, offset + "阅读位置 8：".length);
        window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
        document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); return;
      }
      throw new Error("未找到待设置锚点的原文");
    });
    const anchorSave = page.waitForResponse(r => r.url().endsWith("/reader/progress") && r.request().method() === "POST", { timeout: 20000 });
    await page.locator("#save").click(); await page.locator("#details:not([hidden])").waitFor();
    assert.equal((await anchorSave).status(), 200);
    await phone.goto(base + `/read/${citationDoc}`); await ready(phone);
    const later = await nextSave(phone, "阅读位置 43：");
    await page.route("**/reader/progress?parse=*", async route => {
      const response = await route.fetch(); await new Promise(resolve => setTimeout(resolve, 650)); await route.fulfill({ response });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#anchor-list .citation").first().waitFor();
    const clicked = page.waitForResponse(r => r.url().endsWith("/reader/progress") && r.request().method() === "POST", { timeout: 20000 });
    await page.locator("#anchor-list .citation").first().click(); await ready(page);
    await page.waitForFunction(() => [...(CSS.highlights.get("citation") || [])].map(range => range.toString()).join("") === "阅读位置 8：");
    const clickedResult = await (await clicked).json();
    assert.ok(clickedResult.position.page_no < later.position.page_no, "引用导航应优先于延迟的远端位置");
    await page.unroute("**/reader/progress?parse=*");
    await page.locator("#markdown-source").click();
    await page.locator("#markdown-text").fill(original.replace(/阅读位置 8：[^\n]+/, "这段原文已经改写。"));
    await page.locator("#markdown-read").click(); await page.locator('#workspace[data-mode="reading"]').waitFor({ timeout: 60000 });
    await page.waitForTimeout(1200);
    const beforeHistory = await api(page, "GET", citationRoot + "/progress");
    await page.locator("#anchor-list .citation").first().click();
    await page.locator("#revision-notice:not([hidden])").waitFor();
    await page.waitForFunction(() => [...(CSS.highlights.get("citation") || [])].map(range => range.toString()).join("") === "阅读位置 8：");
    await page.waitForTimeout(1000);
    const afterHistory = await api(page, "GET", citationRoot + "/progress");
    assert.equal(afterHistory.revision, beforeHistory.revision);
    assert.deepEqual(afterHistory.position, beforeHistory.position);
    assert.deepEqual(errors, []);
    console.log("通过 PDF 跨页文档在不同屏幕缩放下恢复同一原文位置。");
    console.log("通过延迟恢复时引用导航优先、原文高亮及历史引用不覆盖正文进度。");
  } catch (error) {
    console.error("进度状态", await page.locator("#progress-sync").textContent().catch(() => "未知"));
    await page.screenshot({ path: "/private/tmp/reader-progress-failure.png" }).catch(() => {}); throw error;
  } finally {
    await api(page, "DELETE", "/api/v1/me", { password }).catch(() => {});
    await Promise.all(devices.map(context => context.close())); await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
