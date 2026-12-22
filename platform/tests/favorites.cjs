const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");

const base = "http://127.0.0.1:8080/";

async function api(page, method, path, data) {
  return page.evaluate(async ({ method, path, data }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(response => response.json());
    const response = await fetch(`/api/v1${path}`, {
      method, headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: response.status, body: await response.json() };
  }, { method, path, data });
}

async function register(browser, password) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
  const page = await context.newPage();
  await page.goto(base + "library.html");
  await require("./invited.cjs").inviteForm(page, `favorite-${randomUUID()}@example.invalid`, "收藏验证", password);
  await page.getByRole("button", { name: "创建账号", exact: true }).click();
  await waitForLibraryContent(page);
  return { page, context };
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch();
  const password = require("./invited.cjs").samplePassword();
  const accounts = [];
  const errors = [];
  try {
    const { page, context } = await register(browser, password);
    accounts.push(page);
    page.on("pageerror", error => errors.push(error.message));
    const storage = await api(page, "POST", "/folders", { name: "原件文件夹" });
    assert.equal(storage.status, 201);
    await page.locator("#refresh").click();
    await page.getByRole("button", { name: "展开侧栏" }).click();
    assert.equal(await page.locator("#library-sidebar").getByText("原件文件夹").count(), 0);
    await page.locator("#library-sidebar").getByRole("button", { name: "文件夹", exact: true }).click();
    await page.locator("#folder-browser").getByRole("button", { name: "原件文件夹", exact: true }).click();
    await page.getByRole("heading", { name: "原件文件夹", exact: true }).waitFor();
    const title = "深海观察.md";
    const contents = "# 深海观察\n\n萤火水母会停在潮汐线下。";
    await page.locator("#file-input").setInputFiles({ name: title, mimeType: "text/markdown", buffer: Buffer.from(contents) });
    const row = page.locator("article").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    await row.getByText(/可阅读/).waitFor();
    const findState = row.getByRole("button", { name: "收藏", exact: true });
    await findState.hover();
    await findState.focus();
    assert.equal(await findState.locator(".favorite-sparkle").evaluate(node => getComputedStyle(node).opacity), "0");
    await findState.click();
    const dialog = page.getByRole("dialog");
    const cancelFavorite = row.getByRole("button", { name: "已收藏，点击取消收藏" });
    await cancelFavorite.waitFor();
    assert.equal(await dialog.count(), 0);
    await page.waitForFunction(() => {
      const button = document.querySelector("article .favorite-button");
      return Number(getComputedStyle(button.querySelector(".favorite-sparkle")).opacity) > .98 &&
        Number(getComputedStyle(button.querySelector(".favorite-star")).opacity) < .02;
    });
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.READER_SCREENSHOT_DIR, "favorites-click.png"),
    });
    await cancelFavorite.click();
    await findState.waitFor();
    const [doc] = (await api(page, "GET", "/documents")).body;
    const endpoint = `/documents/${doc.id}/favorite`;
    const original = `/documents/${doc.id}`;
    assert.equal((await api(page, "GET", endpoint)).body.saved, false);
    assert.equal((await api(page, "PUT", endpoint, {})).status, 200);
    await findState.click();
    await cancelFavorite.waitFor();
    await row.getByRole("button", { name: "加入文件夹" }).click();
    await dialog.getByLabel("文件夹名称").fill("精读");
    await dialog.getByRole("button", { name: "加入", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    const folder = (await api(page, "GET", "/folders")).body.find(item => item.name === "精读");
    assert.ok(folder);
    const sidebar = page.locator("#library-sidebar");
    assert.equal(await sidebar.isVisible(), true);
    assert.deepEqual(await sidebar.locator(".favorites-nav .dock-label").allTextContents(), ["我的收藏"]);
    assert.equal(await sidebar.getByRole("button", { name: "最近阅读" }).count(), 0);
    await sidebar.getByRole("button", { name: "我的收藏" }).click();
    await page.getByRole("heading", { name: "我的收藏", exact: true }).waitFor();
    const grid = page.locator("#documents[data-icon-view]");
    await grid.getByRole("button", { name: "已收藏，点击取消收藏" }).waitFor();
    assert.equal(await page.locator(".gallery-folder").count(), 0);
    assert.equal(await grid.locator(".favorite-document-paper").count(), 1);
    assert.equal(await grid.getByRole("link", { name: title, exact: true }).getAttribute("href"), "/read/" + doc.id);
    await sidebar.getByRole("button", { name: "文件夹", exact: true }).click();
    const gallery = page.locator("#folder-browser");
    const folderIcon = gallery.getByRole("button", { name: "精读", exact: true });
    await folderIcon.waitFor();
    const tile = gallery.locator(".gallery-folder").filter({ has: page.getByRole("button", { name: "精读", exact: true }) });
    const preview = tile.getByRole("link", { name: `打开「${title}」`, exact: true });
    await preview.waitFor();
    assert.equal(await tile.locator(".gallery-paper").count(), 1, "未打开的文档也应出现在预览中");
    assert.equal(await tile.locator("p").textContent(), "1 份文档");
    assert.equal(await page.locator("#documents").isVisible(), false);
    await folderIcon.click();
    await page.getByRole("heading", { name: "精读", exact: true, level: 1 }).waitFor();
    await gallery.waitFor({ state: "hidden" });
    await row.waitFor();
    const docs = (await api(page, "GET", "/documents?view=favorites")).body;
    assert.equal(docs.length, 1);
    assert.deepEqual(docs[0].folderIds, [storage.body.id, folder.id]);
    assert.equal(await row.getByRole("link", { name: title, exact: true }).getAttribute("href"), `/read/${doc.id}`);
    const snapshot = (await api(page, "GET", `/documents/${doc.id}/reader/snapshot?version=${doc.currentVersionId}`)).body;
    assert.equal((await api(page, "POST", `/documents/${doc.id}/reader/progress/visit`, { parseId: snapshot.parse_id })).status, 200);
    const back = page.getByRole("button", { name: "上一步", exact: true });
    const forward = page.getByRole("button", { name: "下一步", exact: true });
    assert.equal(await forward.isEnabled(), false);
    await back.click();
    assert.equal(await preview.getAttribute("href"), `/read/${doc.id}`);
    await forward.click();
    await page.getByRole("heading", { name: "精读", exact: true, level: 1 }).waitFor();
    assert.equal(await forward.isEnabled(), false);
    assert.equal(doc.folderId, storage.body.id);
    assert.equal((await api(page, "PUT", endpoint, {})).status, 200);
    assert.equal((await api(page, "GET", "/documents?view=favorites")).body.length, 1);
    assert.equal((await api(page, "GET", original)).body.revision, doc.revision);
    const searchResult = (await api(page, "GET", `/documents?view=favorites&q=${encodeURIComponent("萤火水母")}`)).body;
    assert.match(searchResult[0].bodyHits[0].snippet, /萤火水母/);
    await row.getByRole("button", { name: "移出文件夹" }).click();
    await row.waitFor({ state: "detached" });
    assert.equal((await api(page, "GET", endpoint)).body.saved, true);
    await page.getByRole("button", { name: "添加文档" }).click();
    await dialog.getByRole("checkbox", { name: title }).check();
    await dialog.getByRole("button", { name: "添加", exact: true }).click();
    await row.waitFor();
    const other = await register(browser, password);
    accounts.push(other.page);
    assert.deepEqual((await api(other.page, "GET", "/folders")).body, []);
    assert.deepEqual((await api(other.page, "GET", "/folders/previews")).body, []);
    assert.equal((await api(other.page, "GET", endpoint)).status, 404);
    assert.equal((await api(other.page, "DELETE", "/folders/" + folder.id)).status, 404);
    const privateFolder = await api(other.page, "POST", "/folders", { name: "他人文件夹" });
    const otherPath = "/folders/" + privateFolder.body.id + "/documents";
    for (const actor of [page, other.page]) {
      assert.equal((await api(actor, "PUT", otherPath, { documentIds: [doc.id] })).status, 404);
    }
    assert.equal((await api(page, "PUT", endpoint, { folderId: privateFolder.body.id })).status, 409);
    assert.equal((await api(page, "POST", "/folders", { name: "无效文档", documentId: randomUUID() })).status, 404);
    assert.deepEqual((await api(page, "GET", "/folders")).body.map(item => item.name), ["原件文件夹", "精读"]);

    const mobile = await browser.newContext({ storageState: await context.storageState(), viewport: { width: 390, height: 844 },
      isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    const phone = await mobile.newPage();
    phone.on("pageerror", error => errors.push(error.message));
    await phone.goto(base + "library.html");
    await phone.getByRole("tablist").waitFor();
    assert.equal(await phone.locator("#library-sidebar").isVisible(), false);
    if (process.env.READER_SCREENSHOT_DIR)
      await phone.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "dock-mobile.png") });
    await phone.getByRole("tab", { name: "我的收藏" }).tap();
    await phone.locator("#documents[data-icon-view] .favorite-button").waitFor();
    if (process.env.READER_SCREENSHOT_DIR) await phone.screenshot({ path: path.join(process.env.READER_SCREENSHOT_DIR, "stars.png") });
    await phone.locator(".document-link").tap();
    await phone.waitForURL(`${base}read/${doc.id}`);
    const readerFavorite = phone.getByRole("button", { name: "已收藏，点击取消收藏" });
    await readerFavorite.waitFor();
    assert.equal(await readerFavorite.locator(".favorite-label").isVisible(), false);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await readerFavorite.evaluate(node => getComputedStyle(node).transitionDuration), "0s");
    const addFavorite = phone.getByRole("button", { name: "收藏", exact: true });
    await phone.route("**" + endpoint, route => route.request().method() === "DELETE"
      ? route.fulfill({ status: 503, json: { error: "取消失败，请重试" } }) : route.continue(), { times: 1 });
    await readerFavorite.tap();
    await phone.locator("#status:visible, #reader-notice:visible").filter({ hasText: "取消失败" }).waitFor();
    assert.equal((await api(page, "GET", endpoint)).body.saved, true);
    await readerFavorite.tap();
    await addFavorite.waitFor();
    assert.equal(await phone.locator("#favorite-dialog").isVisible(), false);
    assert.equal((await api(page, "GET", endpoint)).body.saved, false);
    await phone.reload();
    await addFavorite.click();
    await readerFavorite.waitFor();
    assert.equal((await api(page, "GET", endpoint)).body.saved, true);
    await mobile.close();

    await page.getByRole("button", { name: "管理文件夹" }).click();
    await page.getByRole("dialog").getByLabel("文件夹名称").fill("研究材料");
    await page.getByRole("button", { name: "保存名称", exact: true }).click();
    await page.getByRole("heading", { name: "研究材料", exact: true, level: 1 }).waitFor();
    await row.waitFor();
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.READER_SCREENSHOT_DIR, "favorites-list.png"),
    });
    await page.getByRole("button", { name: "管理文件夹" }).click();
    page.once("dialog", confirmation => confirmation.accept());
    await page.getByRole("button", { name: "删除文件夹", exact: true }).click();
    await page.getByRole("heading", { name: "文件夹", exact: true, level: 1 }).waitFor();
    assert.deepEqual((await api(page, "GET", "/documents")).body[0].folderIds, [storage.body.id]);
    await sidebar.getByRole("button", { name: "我的收藏" }).click();
    await grid.getByRole("button", { name: "已收藏，点击取消收藏" }).click();
    await grid.locator(".empty").waitFor();
    assert.equal(await dialog.isVisible(), false);
    assert.deepEqual((await api(page, "GET", endpoint)).body, { saved: false });
    assert.equal((await api(page, "GET", original)).body.folderId, storage.body.id);
    assert.equal((await api(page, "PUT", endpoint, {})).status, 200);
    assert.equal((await api(page, "DELETE", "/me", { password })).status, 200, "账号注销应能清理有内容的文件夹");
    accounts.shift();

    assert.deepEqual(errors, []);
    console.log("通过点击才点亮收藏星、取消后复位、移动端图标、减少动效、文件夹和跨会话保存。");
    console.log("通过删除文件夹时保留文章及收藏、幂等收藏写入、原文件夹保持和跨账号隔离。");
  } finally {
    for (const page of accounts) await api(page, "DELETE", "/me", { password }).catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
