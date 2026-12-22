const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const base = process.env.READER_TEST_URL || "http://127.0.0.1:8080", endpoint = "/me/reading-settings";
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
    const response = await fetch("/api/v1" + url, { method, headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || "请求失败"); return result;
  }, { method, url, body });
}
async function ready(page) {
  await page.locator("#chat-send:not([disabled])").waitFor({ state: "attached", timeout: 60000 });
  await page.waitForFunction(() => !document.querySelector("#reading-settings-status").textContent.startsWith("正在")
    && document.querySelector("#progress-sync").textContent !== "正在读取阅读进度…");
}
async function upload(page, name, buffer) {
  await page.goto(base + "/library.html"); await waitForLibraryContent(page);
  await page.locator("#file-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) }).locator(".document-link").click();
  await ready(page); return new URL(page.url()).pathname.split("/").pop();
}
async function menu(page) {
  if (!await page.locator("#view-settings").evaluate(node => node.open)) await page.locator("#view-settings summary").click();
}
async function change(page, field, value) {
  await menu(page);
  const response = page.waitForResponse(r => r.url().endsWith("/me/reading-settings") && r.request().method() === "PATCH" && r.status() === 200);
  await page.locator("#" + field).selectOption(String(value)); await response;
  await page.waitForFunction(() => document.querySelector("#reading-settings-status").dataset.synced === "true");
}
async function track(page, marker, scroll = false) {
  await page.evaluate(({ marker, scroll }) => {
    const reader = document.querySelector("#reader"), walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
    const nodes = []; let node; while ((node = walker.nextNode())) nodes.push(node);
    node = nodes.find(node => node.data.includes(marker)); if (!node) throw new Error("找不到原文");
    const start = node.data.indexOf(marker), point = document.createRange(); point.setStart(node, start); point.setEnd(node, start + 1);
    if (scroll) {
      reader.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 1 }));
      reader.scrollTop += point.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40;
    }
    window.__settingPoint = point; window.__settingNodes = nodes;
    const selection = point.cloneRange(); selection.setEnd(node, start + marker.length); window.__settingSelection = selection;
  }, { marker, scroll });
}
const y = page => page.evaluate(() => window.__settingPoint.getBoundingClientRect().top - document.querySelector("#reader").getBoundingClientRect().top);
async function selected(page) {
  await page.evaluate(() => {
    window.getSelection().removeAllRanges(); window.getSelection().addRange(window.__settingSelection.cloneRange());
    document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await page.locator("#selection-menu:not([hidden])").waitFor();
}
async function values(page, expected) {
  await page.waitForFunction(expected => {
    return document.querySelector("#reader-theme").value === expected.theme
      && document.querySelector("#reader-size").value === String(expected.fontSize)
      && document.querySelector("#reader-width").value === expected.width;
  }, expected);
}

async function markSelection(page) {
  await page.locator("#add-highlight").click();
  await page.getByRole("button", { name: "荧光黄" }).click();
  if (await page.locator("#toggle-assistant").getAttribute("aria-expanded") !== "true") await page.locator("#toggle-assistant").click();
  await page.getByRole("button", { name: "标记", exact: true }).click();
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? "webkit" : "chromium";
  const browser = await (engine === "webkit" ? webkit : chromium).launch();
  const contexts = [], accounts = [], errors = [];
  const password = require("./invited.cjs").samplePassword(), email = `settings-ui-${randomUUID()}@example.invalid`;
  async function device(width, height, mobile = false) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, colorScheme: "light" }); contexts.push(context);
    const p = await context.newPage(); p.on("pageerror", error => errors.push(error.message)); return p;
  }
  async function register(p, address) {
    await p.goto(base + "/library.html"); await require("./invited.cjs").inviteForm(p, address, "阅读设置验证", password);
    await p.getByRole("button", { name: "创建账号", exact: true }).click(); await waitForLibraryContent(p);
    const record = { page: p }; accounts.push(record); return record;
  }
  async function login(p) {
    await p.goto(base + "/library.html"); await p.getByLabel("邮箱").fill(email); await p.getByLabel("密码", { exact: true }).fill(password); await p.locator('input[name="agreement"]').check();
    await p.getByRole("button", { name: "登录", exact: true }).click(); await waitForLibraryContent(p);
  }
  async function screenshot(p, name) {
    await menu(p);
    const box = await p.locator(".settings-menu").boundingBox(), viewport = p.viewportSize();
    if (process.env.READER_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-settings-${engine}-${name}.png` });
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, `设置面板应在屏幕内：${JSON.stringify({ box, viewport })}`);
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.READER_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.READER_SCREENSHOT_DIR}/reader-settings-${engine}-${name}.png` });
  }
  const page = await device(1440, 1000);
  try {
    const owner = await register(page, email);
    const text = Array.from({ length: 50 }, (_, i) => `## 第 ${i + 1} 节\n\n阅读位置 ${i + 1}：😀${"原文字符和引用保持一致，用户可以在不同设备上继续阅读。".repeat(6)}`).join("\n\n");
    const id = await upload(page, "阅读设置.md", Buffer.from(text)), root = `/documents/${id}/reader/progress`;
    const save = page.waitForResponse(r => r.url().endsWith("/reader/progress") && r.request().method() === "POST");
    await track(page, "阅读位置 24：", true); assert.equal((await save).status(), 200);
    await page.waitForFunction(() => document.querySelector("#progress-sync").dataset.synced === "true");
    const before = await api(page, "GET", root), originalY = await y(page);
    await change(page, "reader-theme", "dark"); await change(page, "reader-size", 21); await change(page, "reader-width", "compact");
    assert.ok(Math.abs(await y(page) - originalY) < 3, "改变字号和宽度应保持同一原文字符");
    assert.equal(await page.evaluate(() => window.__settingNodes.every(node => node.isConnected && document.querySelector("#reader").contains(node))), true);
    await page.waitForTimeout(1100); assert.equal((await api(page, "GET", root)).revision, before.revision, "布局变化不得另存阅读位置");
    await selected(page); await page.evaluate(() => {
      document.querySelector("#reader-size").value = "19";
      document.querySelector("#reader-size").dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector("#reading-settings-status").dataset.synced === "true");
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "阅读位置 24：");
    await markSelection(page); await page.locator("#anchor-list .citation").first().waitFor();
    await page.locator("#anchor-list .citation").first().click();
    await page.waitForFunction(() => [...(CSS.highlights.get("marker-yellow") || [])].map(range => range.toString()).join("") === "阅读位置 24：");
    await screenshot(page, "desktop");
    await page.reload(); await ready(page); await values(page, { theme: "dark", fontSize: 19, width: "compact" });
    await page.waitForFunction(() => document.querySelector("#progress-sync").dataset.synced === "true");
    await track(page, "阅读位置 24："); assert.ok(Math.abs(await y(page) - originalY) < 100, "刷新后应回到原段落");

    const phone = await device(390, 844, true); await login(phone); owner.page = phone;
    await phone.goto(base + `/read/${id}`); await ready(phone); await values(phone, { theme: "dark", fontSize: 19, width: "compact" });
    await screenshot(phone, "mobile");
    assert.ok(await phone.locator("#reader-size").evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 16);
    await change(phone, "reader-size", 21);
    await change(page, "reader-theme", "light");
    let latest = await api(page, "GET", endpoint);
    assert.equal(latest.fontSize, 21, "旧设备修改主题不能覆盖其他设备的新字号"); assert.equal(latest.width, "compact");
    await phone.reload(); await ready(phone); await values(phone, { theme: "light", fontSize: 21, width: "compact" });

    const tablet = await device(1024, 1366, true); await login(tablet); await tablet.goto(base + `/read/${id}`); await ready(tablet);
    await values(tablet, { theme: "light", fontSize: 21, width: "compact" });
    await menu(tablet);
    await tablet.evaluate(() => {
      for (const [id, value] of [["reader-size", "15"], ["reader-width", "wide"]]) {
        const control = document.getElementById(id); control.value = value; control.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await tablet.reload(); await ready(tablet); await values(tablet, { theme: "light", fontSize: 15, width: "wide" });
    await menu(tablet);
    const inFlight = tablet.waitForRequest(request => request.url().endsWith("/me/reading-settings") && request.method() === "PATCH");
    await tablet.locator("#reader-width").selectOption("compact");
    await inFlight; await tablet.reload(); await ready(tablet);
    await values(tablet, { theme: "light", fontSize: 15, width: "compact" });
    await change(tablet, "reader-width", "wide");
    await screenshot(tablet, "tablet");
    await tablet.route("**/me/reading-settings", async route => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch(); await new Promise(resolve => setTimeout(resolve, 1000)); await route.fulfill({ response });
    });
    await tablet.reload({ waitUntil: "domcontentloaded" });
    await tablet.locator("#chat-send:not([disabled])").waitFor({ state: "attached", timeout: 60000 });
    await track(tablet, "阅读位置 24：", true); await selected(tablet); const selectedY = await y(tablet);
    await tablet.waitForFunction(() => document.querySelector("#reading-settings-status").textContent.includes("结束划词"));
    assert.equal(await tablet.locator("#reader-size").inputValue(), "17", "延迟的云端设置不能打断已有选区");
    assert.equal(await tablet.evaluate(() => window.getSelection().toString()), "阅读位置 24：");
    await tablet.evaluate(() => window.getSelection().removeAllRanges());
    await values(tablet, { theme: "light", fontSize: 15, width: "wide" });
    assert.ok(Math.abs(await y(tablet) - selectedY) < 3);
    await tablet.unroute("**/me/reading-settings");

    let fail = true;
    await tablet.route("**/me/reading-settings", route => {
      if (fail && route.request().method() === "PATCH") { fail = false; return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"暂不可用"}' }); }
      return route.continue();
    });
    await menu(tablet); await tablet.locator("#reader-width").selectOption("compact");
    await tablet.locator("#retry-reading-settings:not([hidden])").waitFor();
    await tablet.locator("#retry-reading-settings").click();
    await tablet.waitForFunction(() => document.querySelector("#reading-settings-status").dataset.synced === "true");
    assert.equal((await api(tablet, "GET", endpoint)).width, "compact"); await tablet.unroute("**/me/reading-settings");

    const pdf = await upload(page, "设置跨页.pdf", await readFile(path.resolve(__dirname, "../../tests/fixtures/field-notes.pdf")));
    for (const id of ["toggle-outline", "toggle-assistant"]) if (await page.locator("#" + id).getAttribute("aria-expanded") === "true") await page.locator("#" + id).click();
    await page.waitForTimeout(250);
    await track(page, "沿着河岸，我们记录", true); const pdfY = await y(page);
    await change(page, "reader-width", "wide");
    assert.ok(Math.abs(await y(page) - pdfY) < 3, "PDF 宽度变化应保持文字位置");
    await selected(page); await markSelection(page);
    if (await page.locator("#toggle-assistant").getAttribute("aria-expanded") !== "true") await page.locator("#toggle-assistant").click();
    await page.locator("#anchor-list .citation").first().click();
    await page.waitForFunction(() => [...(CSS.highlights.get("marker-yellow") || [])].map(range => range.toString()).join("") === "沿着河岸，我们记录");
    await page.reload(); await ready(page); assert.equal((await api(page, "GET", `/documents/${pdf}/reader/progress`)).position.parse_id > 0, true);
    await upload(page, "设置适配.docx", await readFile(path.resolve(__dirname, "../../tests/fixtures/admission-rules.docx")));
    assert.equal(await page.locator(".flow-document").evaluate(node => getComputedStyle(node).fontSize), "15px");
    await api(page, "POST", "/auth/logout");
    await page.evaluate(() => { localStorage.setItem("reader-theme", "dark"); localStorage.setItem("reader-size", "21"); localStorage.setItem("reader-width", "wide"); });
    await register(page, `settings-other-${randomUUID()}@example.invalid`);
    await upload(page, "独立账号.md", Buffer.from(text)); await values(page, { theme: "system", fontSize: 17, width: "standard" });
    assert.equal((await api(page, "GET", endpoint)).revision, 0, "新账号不能自动采用设备上其他账号或旧版的设置");
    const light = await page.locator("#reader").evaluate(node => getComputedStyle(node).backgroundColor);
    await page.emulateMedia({ colorScheme: "dark" });
    assert.notEqual(await page.locator("#reader").evaluate(node => getComputedStyle(node).backgroundColor), light, "跟随系统应采用当前设备的主题");
    assert.deepEqual(errors, []);
    console.log("通过账号设置自动保存、刷新恢复、电脑/手机/平板接续、并发字段合并、离开前补存及失败重试。");
    console.log("通过字号/宽度变化保留原文位置与文本节点、延迟恢复不打断划词、PDF/Word 适配及高光回跳。");
    console.log("通过账号切换隔离和旧版设备设置隔离，三个尺寸无横向溢出。");
  } catch (error) {
    console.error(await page.locator("#reading-settings-status").textContent().catch(() => "状态未知"));
    await screenshot(page, "failure").catch(() => {}); throw error;
  } finally {
    for (const account of accounts.reverse()) await api(account.page, "DELETE", "/me", { password }).catch(() => {});
    await Promise.all(contexts.map(context => context.close())); await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
