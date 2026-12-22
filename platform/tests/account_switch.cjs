// Isolated instance only. Two tabs share the browser cookie but not their page identity.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

async function run() {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch({ executablePath: process.env.READER_TEST_CHROME });
  const context = await browser.newContext({ baseURL: process.env.READER_TEST_URL,
    viewport: { width: Number(process.env.READER_TEST_WIDTH || 1200), height: 850 } });
  const api = context.request;
  async function write(method, path, options = {}) {
    const csrf = await (await api.get("/api/v1/auth/csrf")).json();
    const headers = { [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" };
    const response = await api.fetch("/api/v1" + path, { method, headers, ...options });
    assert.ok(response.ok(), path + " " + response.status());
    return response.json();
  }
  async function account() {
    const form = { agreement: "v1", email: randomUUID() + "@example.invalid", password: require("./invited.cjs").samplePassword() };
    await require("./invited.cjs").inviteApi(api, form, "测试");
    await write("POST", "/auth/login", { form });
    return form;
  }
  try {
    const a = await account();
    const doc = await write("POST", "/documents", { multipart: {
      file: { name: "private.md", mimeType: "text/markdown", buffer: Buffer.from("# Private sample\n\nPage A") }
    } });
    const page = await context.newPage();
    page.on("dialog", dialog => dialog.accept());
    const library = await context.newPage();
    await library.goto("/library.html");
    await library.getByRole("button", { name: "账户", exact: true }).click();
    await library.getByRole("button", { name: "个人资料", exact: true }).click();
    await library.locator(".account-panel[open]").waitFor();
    await page.goto("/read/" + doc.id);
    await page.locator("#reader").getByText("Private sample").first().waitFor();
    let markers;
    let downloads = 0;
    if (page.viewportSize().width >= 1000) {
      const root = "/documents/" + doc.id + "/reader";
      const snapshot = await (await api.get("/api/v1" + root + "/snapshot")).json();
      await write("POST", root + "/highlights", { data: {
        parse_id: snapshot.parse_id, revision: 0,
        marks: [{ page_no: 1, item_no: 0, start16: 0, end16: 3, color: "yellow" }],
      } });
      markers = await context.newPage();
      markers.on("download", () => downloads++);
      await markers.goto("/read/" + doc.id);
      await markers.getByRole("button", { name: "标记", exact: true }).click();
      await markers.locator("#anchor-list .citation").first().waitFor();
    }
    await page.locator("#markdown-source").click();
    await page.locator("#markdown-text").fill("unsaved private sample");
    // Simulate a missed logout broadcast. The old reader must not import under B's cookie.
    await write("POST", "/auth/logout");
    const b = await account();
    if (markers) {
      await markers.evaluate(() => document.querySelector('[aria-label="导出当前标记为 Markdown"]').click());
      await markers.getByText(/登录账户已变化或已退出/).waitFor();
      assert.equal(downloads, 0);
    }
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["misdirected"], "misdirected.md", { type: "text/markdown" }));
      window.dispatchEvent(new DragEvent("drop", { dataTransfer, cancelable: true }));
      window.dispatchEvent(new Event("focus"));
    });
    await library.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    const retry = page.getByRole("button", { name: "重新验证" });
    await page.getByText(/登录账户已变化或已退出/).waitFor();
    await library.getByText(/登录账户已变化或已退出/).waitFor();
    await library.getByRole("button", { name: "重新验证" }).click();
    await library.getByText(/登录账户已变化或已退出/).waitFor();
    if (process.env.READER_SCREENSHOT_DIR) {
      await page.screenshot({ path: process.env.READER_SCREENSHOT_DIR + "/lock-" + page.viewportSize().width + ".png" });
    }
    assert.equal((await (await api.get("/api/v1/documents")).json()).length, 0, "stale upload reached B");
    assert.equal(await page.locator("#markdown-text").isVisible(), false);
    assert.equal(await library.getByText("private.md").first().isVisible(), false);
    await write("DELETE", "/me", { data: { password: b.password } });
    await write("POST", "/auth/login", { form: a });
    assert.equal((await (await api.get("/api/v1/documents")).json()).length, 1);
    await retry.click();
    const draft = page.locator("#markdown-text");
    await draft.waitFor();
    assert.equal(await draft.inputValue(), "unsaved private sample");
    // Keep the old marker tab disconnected as the editor reconnects and saves a new version.
    if (markers) await markers.route("**/api/v1/auth/session", route => route.abort());
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText(/暂时无法验证账户/).waitFor();
    assert.equal(await draft.isVisible(), false);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await draft.waitFor();
    assert.equal(await draft.inputValue(), "unsaved private sample");
    const save = page.waitForResponse(response => response.url().endsWith("/reader/save"));
    await page.locator("#markdown-save").click();
    assert.ok((await save).ok());
    assert.equal(await (await api.get("/api/v1/documents/" + doc.id + "/file")).text(), "unsaved private sample");
    if (markers) {
      await markers.unroute("**/api/v1/auth/session");
      await markers.getByRole("button", { name: "重新验证" }).click();
      await markers.getByText(/原文版本已变化/).waitFor();
      assert.equal(downloads, 0);
    }
    await write("DELETE", "/me", { data: { password: a.password } });
    console.log("换号、旧页上传拦截、资料库历史恢复、断网重连、原账户草稿恢复与保存通过");
  } finally { await browser.close(); }
}
if (!process.env.READER_TEST_URL) throw Error("Set READER_TEST_URL to an isolated instance");
run().catch(error => { console.error(error); process.exitCode = 1; });
