const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

async function assertSplitLayout(page) {
  const bounds = await page.evaluate(() => {
    const sidebar = document.getElementById("library-sidebar");
    const content = document.getElementById("drop-area");
    return {
      sidebarRight: sidebar.getBoundingClientRect().right,
      contentLeft: content.getBoundingClientRect().left,
      modal: Boolean(document.querySelector("dialog:modal")),
      fits: document.documentElement.scrollWidth <= innerWidth,
    };
  });
  assert.ok(bounds.sidebarRight > 0 && bounds.sidebarRight <= bounds.contentLeft);
  assert.equal(bounds.modal, false);
  assert.equal(bounds.fits, true);
  return bounds.contentLeft;
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch({ headless: true });
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await desktop.newPage();
  const phone = await mobile.newPage();
  const email = `browser-${randomUUID()}@example.invalid`;
  const password = require("./invited.cjs").samplePassword();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  phone.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto((process.env.READER_TEST_URL || "http://127.0.0.1:8080") + "/library.html");
    await page.getByRole("heading", { name: "登录 helpMeRead" }).waitFor();
    assert.equal(await page.getByRole("searchbox").isVisible(), false);
    const sidebar = page.locator("#library-sidebar");
    assert.equal(await sidebar.isVisible(), false);
    const outfit = await page.evaluate(async () => (await document.fonts.load("700 20px Outfit", "Twitter")).map(face => face.status));
    assert.deepEqual(outfit, ["loaded"]);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "login.png"), fullPage: true });
    await require("./invited.cjs").inviteForm(page, email, "文档阅读测试", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await sidebar.waitFor();
    const expandedLeft = await assertSplitLayout(page);
    await page.getByRole("button", { name: "收起侧栏" }).click();
    assert.ok((await page.locator("#drop-area").boundingBox()).x < expandedLeft);
    await page.getByRole("heading", { name: "全部文档", exact: true }).waitFor();
    const upload = page.locator("#upload");
    const data = Buffer.from("# 阅读笔记\n\nmonitor 用于进度上报。😀\n");
    let releaseUpload;
    const holdUpload = new Promise(resolve => { releaseUpload = resolve; });
    await page.route("**/api/v1/documents", async route => {
      if (route.request().method() === "POST") await holdUpload;
      await route.continue();
    });
    const selecting = page.waitForEvent("filechooser");
    await upload.click();
    await (await selecting).setFiles({ name: "研究笔记.md", mimeType: "text/markdown", buffer: data });
    try {
      await page.waitForFunction(() => document.querySelector("#upload").dataset.state === "sliding");
      const truck = upload.locator(".upload-truck");
      assert.equal(await upload.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(21, 26, 38)");
      assert.equal(await truck.evaluate(node => getComputedStyle(node).animationName), "upload-drive");
      assert.equal(await upload.locator(".upload-package").evaluate(node => getComputedStyle(node).animationName), "upload-parcel");
      assert.equal(await upload.locator(".upload-headlight").evaluate(node => getComputedStyle(node).animationName), "upload-lights");
      if (process.env.READER_SCREENSHOT_DIR) {
        await upload.evaluate(node => {
          for (const animation of node.getAnimations({ subtree: true })) {
            animation.pause();
            animation.currentTime = 610;
          }
        });
        await upload.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "upload-truck.png") });
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await truck.evaluate(node => getComputedStyle(node).animationName), "none");
      await upload.filter({ hasText: /上传中|正在保存/ }).waitFor();
      assert.equal(await upload.getAttribute("data-state"), "waiting");
      assert.equal(await upload.locator(".upload-check").isVisible(), false);
      await page.getByText("PDF · Markdown · Word", { exact: true }).waitFor();
    } finally { releaseUpload(); }
    await page.getByRole("heading", { name: "研究笔记.md", exact: true }).waitFor();
    await upload.filter({ hasText: "上传完成" }).waitFor();
    assert.equal(await upload.locator(".upload-check").isVisible(), true);
    await page.unroute("**/api/v1/documents");
    await page.route("**/api/v1/documents", route => route.request().method() === "POST"
      ? route.fulfill({ status:503, json:{ error:"测试上传失败" } }) : route.continue());
    await page.locator("#file-input").setInputFiles({ name:"失败时可重试.md", mimeType:"text/markdown", buffer:data });
    await upload.filter({ hasText:"重新上传" }).waitFor();
    assert.equal(await upload.locator(".upload-check").isVisible(), false);
    await page.unroute("**/api/v1/documents");
    await page.locator("#file-input").setInputFiles(path.resolve(__dirname, "../../tests/fixtures/field-notes.pdf"));
    await page.getByRole("heading", { name: "field-notes.pdf", exact: true }).waitFor();
    await page.locator("#file-input").setInputFiles(path.resolve(__dirname, "../../tests/fixtures/admission-rules.docx"));
    await page.getByRole("heading", { name: "admission-rules.docx", exact: true }).waitFor();
    const note = page.locator("article").filter({ has: page.getByRole("heading", { name: "研究笔记.md", exact: true }) });
    const button = note.locator("a.action-pill");
    assert.equal(await note.locator(".actions :is(button,a)").count(), 5);
    assert.equal(await note.locator(".pill-actions .action-pill").count(), 4);
    assert.equal(await button.locator(".download-disc").count(), 0);
    const header = page.locator(".home-nav");
    await header.getByRole("img", { name: "helpMeRead" }).waitFor();
    assert.equal(await header.getByRole("link", { name: "首页" }).getAttribute("href"), "/");
    const sidebarTrigger = header.locator('[aria-controls="library-sidebar"]');
    assert.equal(await sidebarTrigger.getAttribute("aria-expanded"), "false");
    assert.equal(await sidebar.isVisible(), false);
    await sidebarTrigger.click();
    await sidebar.waitFor();
    assert.equal(await sidebarTrigger.getAttribute("aria-expanded"), "true");
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    assert.equal(await sidebar.isVisible(), true);
    await sidebarTrigger.focus();
    await page.keyboard.press("Escape");
    await sidebar.waitFor({ state: "hidden" });
    assert.equal(await sidebarTrigger.evaluate(node => node === document.activeElement), true);
    await sidebarTrigger.click();
    await sidebar.waitFor();
    await page.reload();
    await sidebar.waitFor();
    await sidebarTrigger.click();
    await note.waitFor();
    await note.locator(".favorite-document-menu > summary").click();
    let releaseDownload;
    const holdDownload = new Promise(resolve => { releaseDownload = resolve; });
    const downloadUrl = await button.evaluate(link => link.href);
    await page.route(downloadUrl, async route => { await holdDownload; await route.continue(); });
    const downloading = page.waitForEvent("download");
    const idleWidth = (await button.boundingBox()).width;
    await button.click();
    try {
      await button.filter({ hasText: "下载中" }).waitFor();
      assert.equal(await button.getAttribute("aria-busy"), "true");
      assert.equal((await button.boundingBox()).width, idleWidth);
      if (process.env.READER_SCREENSHOT_DIR)
        await button.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "download-in-progress.png") });
    } finally { releaseDownload(); }
    const download = await downloading;
    assert.deepEqual(await fs.readFile(await download.path()), data);
    await button.filter({ hasText: "已下载" }).waitFor();
    assert.equal(await button.getAttribute("data-state"), "done");
    assert.equal((await button.boundingBox()).width, idleWidth);
    await page.unroute(downloadUrl);
    assert.equal(await note.getByRole("link", { name: "阅读", exact: true }).count(), 0);
    const nextRow = page.locator("article").filter({ has: page.getByRole("heading", { name: "field-notes.pdf", exact: true }) });
    const [noteBounds, nextBounds] = await Promise.all([
      note.locator(".home-cover").boundingBox(), nextRow.locator(".home-cover").boundingBox(),
    ]);
    assert.equal(noteBounds.y, nextBounds.y);
    assert.notEqual(noteBounds.x, nextBounds.x);
    assert.equal(noteBounds.width, noteBounds.height);
    await note.locator(".favorite-document-menu > summary").click();
    if (process.env.READER_SCREENSHOT_DIR)
      await page.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "library-light.png"), fullPage: true });
    // A failed server parse can still be retried from the reader.
    const recovery = await desktop.newPage();
    const documentURL = await note.locator(".document-link").evaluate(link => link.href);
    await recovery.route("**/reader/snapshot?*", route => route.fulfill({ status: 422, json: { error: "解析失败" } }), { times: 1 });
    await recovery.route("**/reader/parse-retry?*", route => route.fulfill({ json: { state: "queued" } }), { times: 1 });
    await recovery.goto(documentURL);
    await recovery.getByRole("button", { name: "重试解析" }).click();
    await recovery.waitForFunction(() => document.querySelector("#file-name")?.textContent === "研究笔记.md");
    await recovery.close();
    await note.locator(".document-link").click();
    await page.waitForURL(/\/read\//);
    await page.waitForFunction(() => document.querySelector("#file-name").textContent === "研究笔记.md");
    const back = page.getByRole("button", { name: "返回上一步", exact: true });
    assert.equal(await back.textContent(), "");
    await page.getByRole("heading", { name: "helpMeRead", exact: true }).waitFor();
    for (const selector of ["#toggle-outline", "#open-find", "#view-settings summary", "#toggle-assistant", "#reader-favorite button"]) {
      const tool = page.locator(selector);
      await tool.hover();
      const [visibility, tooltip] = await tool.evaluate(node => {
        const style = getComputedStyle(node, "::after");
        return [style.visibility, style.content];
      });
      assert.equal(visibility, "visible");
      assert.notEqual(tooltip, '""');
    }
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await page.locator("#reader").focus();
    assert.equal(await page.locator("#reader").evaluate(node => getComputedStyle(node).outlineStyle), "none");
    if (process.env.READER_SCREENSHOT_DIR)
      await page.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "reader-toolbar-assistant.png") });
    await page.locator("#view-settings summary").click();
    await page.locator("#reader-theme").selectOption("dark");
    await page.waitForFunction(() => document.querySelector("#reading-settings-status").dataset.synced === "true");
    assert.ok(["light","dark"].includes(await page.locator("html").getAttribute("data-theme")));
    const readerDownload = page.locator("#download");
    await readerDownload.waitFor();
    assert.equal(await page.locator("#open-file").textContent(), "helpMeRead");
    const currentFile = page.waitForEvent("download");
    await readerDownload.click();
    assert.deepEqual(await fs.readFile(await (await currentFile).path()), data);
    await readerDownload.filter({ hasText: "已下载" }).waitFor();
    assert.deepEqual(await page.evaluate(async () =>
      (await document.fonts.load("700 20px Outfit", "Twitter")).map(face => face.status)), ["loaded"]);
    await back.click();
    await waitForLibraryContent(page);
    await phone.goto((process.env.READER_TEST_URL || "http://127.0.0.1:8080") + "/library.html");
    await phone.getByLabel("邮箱").fill(email);
    await phone.getByLabel("密码", { exact: true }).fill(password); await phone.locator('input[name="agreement"]').check();
    await phone.getByRole("button", { name: "登录", exact: true }).click();
    const phoneSidebar = phone.locator("#library-sidebar");
    await phone.locator("#workspace").waitFor();
    assert.equal(await phoneSidebar.isVisible(), false);
    const tabs = phone.getByRole("tablist");
    assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["全部文档", "文件夹", "我的收藏"]);
    await phone.getByRole("button", { name: "展开侧栏" }).tap();
    const drawer = phone.getByRole("dialog", { name: "侧栏" });
    assert.equal(await drawer.getByRole("button", { name: "最近阅读" }).count(), 0);
    await drawer.getByRole("button", { name: "文件夹", exact: true }).tap();
    await drawer.waitFor({ state: "hidden" });
    await phone.locator("#folder-browser").waitFor();
    await phone.goBack();
    await phone.locator("#documents[data-cover-view]").waitFor();
    await phone.getByRole("button", { name: "切换为列表" }).tap();
    await phone.locator("#documents:not([data-cover-view]) .file-emblem").first().waitFor();
    await phone.reload();
    await phone.getByRole("button", { name: "切换为封面" }).tap();
    await phone.getByRole("heading", { name: "研究笔记.md", exact: true }).waitFor();
    await phone.getByRole("button", { name: "搜索", exact: true }).tap();
    const search = phone.locator("header").getByRole("searchbox");
    await search.fill("field-notes");
    await phone.waitForFunction(() => document.querySelectorAll("#documents .document").length === 1);
    await phone.getByRole("heading", { name: "field-notes.pdf", exact: true }).waitFor();
    await search.fill("");
    await phone.waitForFunction(() => document.querySelectorAll("#documents .document").length === 3);
    assert.equal(await phone.locator("article").count(), 3);
    const mobileFile = phone.locator("article").filter({ has: phone.getByRole("heading", { name: "研究笔记.md", exact: true }) });
    await mobileFile.locator(".favorite-document-menu > summary").tap();
    const mobileDownload = phone.waitForEvent("download");
    await mobileFile.getByRole("link", { name: "下载", exact: true }).tap();
    assert.deepEqual(await fs.readFile(await (await mobileDownload).path()), data);
    await mobileFile.locator("a.action-pill").filter({ hasText: "已下载" }).waitFor();
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.READER_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "library-desktop.png"), fullPage: true });
      await phone.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "library-mobile.png"), fullPage: true });
    }
    page.once("dialog", dialog => dialog.accept("重命名验证.pdf"));
    await nextRow.locator(".favorite-document-menu > summary").click();
    await nextRow.getByRole("button", { name: "重命名" }).click();
    const renamed = page.locator("article").filter({ has: page.getByRole("heading", { name: "重命名验证.pdf" }) });
    const hold = renamed.getByRole("button", { name: /长按 2 秒删除/ });
    await hold.waitFor();
    let deletes = 0;
    page.on("request", req => { if (req.method() === "DELETE" && req.url().includes("/documents/")) deletes++; });
    await hold.click();
    await hold.focus();
    await page.keyboard.down("Space");
    await page.keyboard.up("Space");
    await hold.hover();
    await page.mouse.down();
    await page.mouse.move(1, 1);
    await page.waitForTimeout(2100);
    await page.mouse.up();
    assert.equal(deletes, 0);
    assert.equal(await hold.getAttribute("data-phase"), "idle");
    await hold.focus();
    await page.keyboard.down("Enter");
    try {
      await page.waitForTimeout(1400);
      assert.equal(deletes, 0);
      await renamed.waitFor({ state: "detached", timeout: 5000 });
    } finally { await page.keyboard.up("Enter"); }
    assert.equal(deletes, 1);
    const pointerRow = page.locator("article").filter({ has: page.getByRole("heading", { name: "admission-rules.docx" }) });
    await pointerRow.locator(".favorite-document-menu > summary").click();
    const pointerHold = pointerRow.locator(".hold-delete");
    await pointerHold.hover();
    await page.mouse.down();
    try {
      await page.waitForTimeout(1600);
      assert.equal(deletes, 1);
      await pointerRow.waitFor({ state: "detached", timeout: 5000 });
    } finally { await page.mouse.up(); }
    assert.equal(deletes, 2);
    if (engine === chromium) {
      await phone.locator("#file-input:enabled").setInputFiles({ name: "触屏验证.md", mimeType: "text/markdown", buffer: data });
      const touchRow = phone.locator("article").filter({ has: phone.getByRole("heading", { name: "触屏验证.md" }) });
      await touchRow.locator(".favorite-document-menu > summary").tap();
      const touchHold = touchRow.locator(".hold-delete");
      await touchHold.scrollIntoViewIfNeeded();
      const bounds = await touchHold.boundingBox();
      const client = await mobile.newCDPSession(phone);
      const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await client.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      await phone.waitForTimeout(2100);
      assert.equal(await touchHold.getAttribute("data-phase"), "idle");
      await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      try {
        await phone.waitForTimeout(1500);
        assert.equal(await touchHold.getAttribute("data-phase"), "holding");
        await touchRow.waitFor({ state: "detached", timeout: 5000 });
      } finally { await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
      await client.detach();
    }
    await phone.getByRole("button", { name: "账户", exact: true }).click();
    await phone.getByRole("button", { name: "退出账户", exact: true }).click();
    await phone.locator(".guest-login").waitFor();
    await page.reload();
    await waitForLibraryContent(page);
    await page.getByRole("heading", { name: "研究笔记.md", exact: true }).waitFor();
    await page.getByRole("button", { name: "账户", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("heading", { name: "阅读设置" }).waitFor();
    await page.getByRole("button", { name: "账户与安全" }).click();
    await page.getByRole("button", { name: /用量与数据/ }).click();
    await page.getByRole("button", { name: "注销账户", exact: true }).click();
    await page.getByLabel("当前密码").fill(password);
    await page.getByRole("checkbox", { name: /取回需要/ }).check();
    await page.getByRole("button", { name: "确认申请注销", exact: true }).click();
    await page.locator(".guest-login").waitFor();
    assert.deepEqual(errors, []);
    console.log("通过实际上传动画、减少动效、格式转轮、三种格式上传、下载、主题与导航。");
  } finally {
    await page.evaluate(async (password) => {
      const csrf = await fetch("/api/v1/auth/csrf").then((response) => response.json());
      await fetch("/api/v1/me", { method: "DELETE", headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" }, body: JSON.stringify({ password }) });
    }, password).catch(() => {});
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
