// Use only with a disposable platform and its local mailbox.
const { chromium, webkit } = require("playwright");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { inviteApi, samplePassword } = require("./invited.cjs");

(async () => {
  const baseURL = process.env.READER_TEST_URL;
  assert.match(baseURL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(process.env.READER_MODE, "test");
  assert.ok(process.env.READER_MAIL_DIR);
  const browser = await (process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium).launch();
  try {
    const page = await browser.newPage({ baseURL, reducedMotion:"reduce", viewport:{width:1240,height:830} });
    page.setDefaultTimeout(10000);
    const api = page.request;
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    async function post(path, options) {
      const csrf = await (await api.get("/api/v1/auth/csrf")).json();
      const headers = { [csrf.headerName]:csrf.token, "X-Reader-Account":csrf.accountId || "" };
      const response = await api.post("/api/v1/"+path, { headers, ...options });
      assert.ok(response.ok(), path + " " + response.status());
      return response.json();
    }
    async function account() {
      const credentials = { email:randomUUID()+"@example.invalid", password:samplePassword() };
      await inviteApi(api, credentials, "测试读者");
      await post("auth/login", { form:{...credentials, agreement:"v1"} });
    }
    const active = name => page.locator('.document-tab [aria-current="page"]').filter({hasText:name}).waitFor();
    const tabs = page.locator(".document-tab");
    async function open(name) {
      const doc = await post("documents", { multipart:{ file:{name, mimeType:"text/markdown",
        buffer:Buffer.from("# "+name+"\n\n读完后，记下最想问的问题。")} } });
      const visit = page.waitForResponse(response => response.url().endsWith("/progress/visit"));
      await page.goto("/read/"+doc.id);
      await active(name);
      assert.ok((await visit).ok());
    }
    if (process.env.READER_SCREENSHOT_DIR) {
      await page.goto("/#login");
      await page.locator(".reader-consent").waitFor();
      await page.screenshot({path:process.env.READER_SCREENSHOT_DIR+"/login.png"});
    }
    await account();
    await open("观察日志.md");
    await open("研究手册.md");
    assert.equal(await tabs.count(), 2);
    await page.getByRole("button", {name:"关闭标签 观察日志.md"}).click();
    const route = "**/documents?view=recent*";
    await page.route(route, r => r.abort(), {times:1});
    await page.locator(".recent-trigger").click();
    await page.getByText("读取失败，点击重试").click();
    await page.locator("#recent-documents button").filter({hasText:"观察日志"}).click();
    await active("观察日志");
    await page.locator("#markdown-source").click();
    await page.locator("#markdown-text").fill("尚未保存");
    await tabs.getByText("研究手册.md").click();
    assert.equal(await page.locator("#markdown-text").inputValue(),"尚未保存");
    assert.match(await page.locator("#markdown-state").innerText(), /请先保存/);
    await page.locator("#markdown-save").click();
    await page.locator("#markdown-state").filter({hasText:"请先保存"}).waitFor({state:"hidden"});
    await page.waitForFunction(() => document.querySelector("#markdown-state").textContent.trim() === "");
    await tabs.getByText("研究手册.md").click();
    await active("研究手册");
    await page.reload();
    await active("研究手册");
    assert.equal(await tabs.count(),2);
    await page.setViewportSize({width:390,height:844});
    await page.locator(".recent-trigger").click();
    await page.locator("#recent-documents button").filter({hasText:"观察日志"}).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({path:process.env.READER_SCREENSHOT_DIR+"/recent.png"});
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"关闭标签 研究手册.md"}).click();
    await active("观察日志");
    assert.equal(await tabs.count(),1);
    await post("auth/logout");
    await account();
    await open("另一份文档.md");
    assert.equal(await tabs.count(),1);
    await page.locator(".recent-trigger").click();
    await page.locator("#recent-documents button").waitFor();
    assert.doesNotMatch(await page.locator(".document-nav").innerText(), /观察日志|研究手册/);
    assert.deepEqual(errors, []);
    console.log("Account tabs, retry, draft protection, close and account isolation OK");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
