const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { waitForLibraryContent } = require("./library-sidebar.cjs");

const base = process.env.READER_TEST_URL || "http://127.0.0.1:8080";
const screenshots = process.env.READER_SCREENSHOT_DIR;

async function select(page, from, to = from, palette = true) {
  await page.evaluate(([from, to]) => {
    const walker = document.createTreeWalker(document.querySelector("#pages"), NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const first = nodes.find(n => n.data.includes(from));
    const last = nodes.find(n => n.data.includes(to));
    window.getSelection().setBaseAndExtent(last, last.data.indexOf(to) + to.length, first, first.data.indexOf(from));
  }, [from, to]);
  if (!palette) return page.locator("#add-note").click();
  await page.getByRole("button", { name: "添加高光" }).click();
  await page.getByRole("group", { name: "高光颜色" }).waitFor();
  const box = await page.locator("#selection-menu").boundingBox();
  assert(box.x >= 0 && box.x + box.width <= page.viewportSize().width);
}

async function paint(page, color) {
  const posted = page.waitForResponse(r => r.url().endsWith("/reader/highlights"));
  await page.getByRole("button", { name: color, exact: true }).click();
  const response = await posted;
  assert.equal(response.status(), 200);
  await page.locator("#selection-menu").waitFor({ state: "hidden" });
  return response.json();
}

function text(page, key) {
  return page.evaluate(key => Array.from(CSS.highlights.get("marker-" + key) || [], r => r.toString()), key);
}

async function upload(page, file, name) {
  await page.goto(base + "/library.html");
  await waitForLibraryContent(page);
  await page.locator("#file-input").setInputFiles(file);
  await page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) }).locator(".document-link").click();
  await page.locator("#file-name").filter({ hasText: name }).waitFor();
}

async function api(page, path, body, method = "POST") {
  return page.evaluate(async ({ path, body, method }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(r => r.json());
    return (await fetch(path, { method, headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: JSON.stringify(body) })).status;
  }, { path, body, method });
}

(async () => {
  const browser = await (process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium).launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 780 } });
  const page = await context.newPage();
  const other = await browser.newPage();
  const password = require("./invited.cjs").samplePassword();
  const accounts = [];
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    for (const p of [page, other]) {
      await p.goto(base + "/library.html");
      await require("./invited.cjs").inviteForm(p, randomUUID() + "@example.invalid", "高光测试", password);
      await p.getByRole("button", { name: "创建账号", exact: true }).click();
      await waitForLibraryContent(p);
      accounts.push(p);
    }
    const name = "读书笔记.md";
    await upload(page, { name, mimeType: "text/markdown", buffer: Buffer.from("# 阅读笔记\n\n在书页边上写下新的问题。\n\n下一次阅读，带着问题回来。") }, name);
    const url = page.url();
    const root = "/api/v1/documents/" + new URL(url).pathname.split("/").pop() + "/reader";
    const snapshot = await (await page.request.get(base + root + "/snapshot")).json();
    const edit = { parse_id: snapshot.parse_id, revision: 0, marks: [] };
    assert.equal(await api(other, root + "/highlights", edit), 404);
    const invalid = { page_no: 2, item_no: 0, start16: 0, end16: 1, color: "invalid" };
    assert.equal(await api(page, root + "/highlights", { ...edit, marks: [invalid] }), 400);
    assert.equal(await api(page, root + "/highlights", { ...edit, marks: [{ ...invalid, end16: 99999, color: "yellow" }] }), 400);
    const invalidNote = { id: randomUUID(), text: "测试", parts: [{ page_no: 2, item_no: 0, start16: 0, end16: 10000 }] };
    assert.equal(await api(page, root + "/highlights", { ...edit, notes: [invalidNote] }), 400);
    const stale = await page.context().newPage();
    await stale.goto(url);
    await stale.locator("#reader h1").waitFor();
    await select(page, "书页", "下一次阅读");
    if (screenshots) await page.screenshot({ path: join(screenshots, "highlight-palette.png") });
    await paint(page, "荧光黄");
    assert.deepEqual(await text(page, "yellow"), ["书页边上写下新的问题。", "下一次阅读"]);
    await select(stale, "书页");
    assert.equal((await paint(stale, "薄荷绿")).conflict, true);
    await stale.close();
    await select(page, "写下");
    await paint(page, "樱花粉");
    assert.deepEqual(await text(page, "yellow"), ["书页边上", "新的问题。", "下一次阅读"]);
    await select(page, "边上");
    await paint(page, "清除高光");
    await page.reload();
    await page.locator("#reader h1").waitFor();
    assert.deepEqual(await text(page, "yellow"), ["书页", "新的问题。", "下一次阅读"]);
    assert.deepEqual(await text(page, "pink"), ["写下"]);
    assert.equal(await page.locator("#save").count(), 0);
    await select(page, "问题。", "带着问题", false);
    const note = page.getByLabel("注释内容");
    const saveNote = page.getByRole("button", { name: "保存注释" });
    assert.equal(await saveNote.isDisabled(), true);
    await note.fill("下次重读时再想一想。");
    if (screenshots) await page.screenshot({ path: join(screenshots, "annotation-edit.png") });
    await page.route("**/reader/highlights", route => route.abort(), { times: 1 });
    await saveNote.click();
    await page.locator(".note-editor [role=alert]").waitFor();
    assert.equal(await note.inputValue(), "下次重读时再想一想。");
    await saveNote.click();
    const pin = page.getByRole("button", { name: "查看注释" });
    await pin.waitFor();
    const current = (await (await page.request.get(base + root + "/snapshot")).json()).highlights;
    assert.equal(await api(other, root + "/highlights", { ...edit, ...current }), 404);
    // An earlier client can still save a highlight without dropping the note.
    assert.equal(await api(page, root + "/highlights", { ...edit, marks: current.marks, revision: current.revision }), 200);
    await page.reload();
    await pin.waitFor();
    assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("reader-note")].map(r => r.toString())),
      ["问题。", "下一次阅读，带着问题"]);
    await pin.click();
    assert.equal(await note.inputValue(), "下次重读时再想一想。");
    await note.fill("重读第 2 段");
    await saveNote.click();
    await note.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "标记", exact: true }).click();
    const row = page.locator("#anchor-list .citation").filter({ hasText: "重读第 2 段" });
    await row.waitFor();
    assert.equal(await page.locator("#anchor-empty").isVisible(), false);
    await page.waitForTimeout(170);
    if (screenshots) await page.screenshot({ path: join(screenshots, "annotation-list.png") });
    const list = page.locator("#anchor-list");
    assert.equal(await list.locator("h3").first().textContent(), "阅读笔记");
    await list.getByRole("button", { name: "高光", exact: true }).click();
    await list.getByRole("button", { name: "按高光颜色筛选" }).click();
    await list.getByRole("button", { name: "樱花粉", exact: true }).click();
    assert.deepEqual(await list.locator(".citation").allTextContents(), ["写下"]);
    await list.getByRole("button", { name: "注释", exact: true }).click();
    assert.equal(await list.locator(".citation").count(), 1);
    await list.getByRole("searchbox").fill("不存在的词");
    await page.locator("#anchor-empty").waitFor();
    await list.getByRole("searchbox").fill("重读");
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      list.getByRole("button", { name: "导出当前标记为 Markdown" }).click(),
    ]);
    const exported = await require("node:fs/promises").readFile(await download.path(), "utf8");
    assert.ok(exported.includes("重读第 2 段") && exported.includes("下一次阅读") && !exported.includes("写下"));
    await row.click();
    assert.equal(await note.inputValue(), "重读第 2 段");
    await page.keyboard.press("Escape");
    await note.waitFor({ state: "hidden" });
    await list.locator(".swipe-toggle").click();
    await list.getByRole("button", { name: "转为待办" }).click();
    assert.equal(await page.locator("#todo-input").inputValue(), "重读第 2 段");
    await page.locator("#todo-input").press("Enter");
    await page.locator(".todo-source").waitFor();
    assert.ok((await page.locator(".todo-source").textContent()).includes("下一次阅读"));
    if (screenshots) await page.locator("#assistant").screenshot({ path: join(screenshots, "todo-new.png") });
    await page.setViewportSize({ width: 320, height: 625 });
    await page.emulateMedia({ colorScheme: "dark" });
    await pin.click();
    if (screenshots) await page.screenshot({ path: join(screenshots, "annotation-mobile.png") });
    await page.getByRole("button", { name: "删除注释" }).click();
    await page.getByRole("button", { name: "确认删除" }).click();
    await pin.waitFor({ state: "detached" });
    assert.deepEqual(await text(page, "yellow"), ["书页", "新的问题。", "下一次阅读"]);
    await select(page, "带着问题");
    if (screenshots) await page.screenshot({ path: join(screenshots, "highlight-mobile.png") });
    await paint(page, "薰衣草紫");
    await page.setViewportSize({ width: 1280, height: 780 });
    for (const [file, start, end] of [
      ["field-notes.pdf", "沿着河岸，我们记录", "了三种水鸟的迁徙路线。"],
      ["admission-rules.docx", "预约名额", "转让后凭证失效"],
    ]) {
      await upload(page, join(__dirname, "../../tests/fixtures", file), file);
      assert.deepEqual(await text(page, "yellow"), []);
      await select(page, start, end);
      await paint(page, "天蓝");
      const selected = (await text(page, "blue")).join("");
      assert(selected.startsWith(start) && selected.endsWith(end));
      await page.reload();
      await page.locator("#file-name").filter({ hasText: file }).waitFor();
      assert.equal((await text(page, "blue")).join(""), selected);
      await select(page, start, end, false);
      await note.fill("跨段摘录");
      await saveNote.click();
      await pin.waitFor();
      await page.setViewportSize({ width: 930, height: 690 });
      await page.waitForFunction(() => {
        const range = [...CSS.highlights.get("reader-note")].at(-1);
        const rect = [...range.getClientRects()].at(-1);
        const tag = document.querySelector(".note-pin").getBoundingClientRect();
        return Math.abs(tag.left - rect.right) < 10 && Math.abs(tag.bottom - rect.top) < 6;
      });
      await pin.click();
      assert.equal(await note.inputValue(), "跨段摘录");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 780 });
    }
    const old = "旧摘录.md";
    await upload(page, { name: old, mimeType: "text/markdown", buffer: Buffer.from("# 旧摘录\n\n这是一条旧标记。") }, old);
    const path = "/api/v1/documents/" + new URL(page.url()).pathname.split("/").pop() + "/reader";
    const { parse_id, content_sha256: sha256 } = await (await page.request.get(base + path + "/snapshot")).json();
    const parts = [{ page_no: 2, item_no: 0, start16: 0, end16: 3 }];
    assert.equal(await api(page, path + "/citations", { parse_id, sha256, parts }), 200);
    await page.reload();
    await page.locator("#reader h1").waitFor();
    assert.deepEqual(await text(page, "yellow"), ["这是一"]);
    await select(page, "这是一");
    await paint(page, "清除高光");
    await page.reload();
    await page.locator("#reader h1").waitFor();
    assert.deepEqual(await text(page, "yellow"), []);
    assert.deepEqual(errors, []);
    console.log("注释增删改与失败重试、旧标记迁移、高光跨页、跨段、局部改色与擦除、刷新、窄屏、并发和权限隔离通过");
  } finally {
    for (const p of accounts) await api(p, "/api/v1/me", { password }, "DELETE").catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
