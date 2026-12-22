const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const base = "http://127.0.0.1:8080";

async function streamedAnswer(page, response) {
  assert.match(response.headers()["content-type"], /text\/event-stream/);
  const question = response.request().postDataJSON().question;
  const completed = await page.waitForFunction(question => window.testAnswerStreams?.get(question), question, { timeout: 180000 });
  const events = (await completed.jsonValue()).trim().split(/\r?\n\r?\n/).map(frame => {
    const event = /^event:\s*(.+)$/m.exec(frame)?.[1];
    const data = /^data:\s*(.+)$/m.exec(frame)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });
  const result = events.findIndex(frame => frame.event === "result");
  assert.ok(result > 0, JSON.stringify(events));
  assert.ok(events.slice(0, result).some(frame => frame.event === "progress" && frame.data.stage === "verify"));
  assert.ok(events.slice(0, result).some(frame => frame.event === "preview" && frame.data.text));
  return events[result].data;
}

async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const csrf = await fetch("/api/v1/auth/csrf").then(response => response.json());
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json", [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, { method, url, body });
}

async function select(page, start, end = start, selector = ".flow-document", pointer = true) {
  await page.evaluate(({ start, end, selector, pointer }) => {
    const nodes = [];
    const iterator = document.createTreeWalker(document.querySelector(selector), NodeFilter.SHOW_TEXT);
    let node;
    while ((node = iterator.nextNode())) nodes.push(node);
    const first = nodes.find(node => node.data.includes(start));
    const last = nodes.find(node => node.data.includes(end));
    if (!first || !last) throw new Error("Selection text was not found");
    const range = document.createRange();
    range.setStart(first, first.data.indexOf(start));
    range.setEnd(last, last.data.indexOf(end) + end.length);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    if (pointer) document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  }, { start, end, selector, pointer });
  await page.locator("#selection-menu:not([hidden])").waitFor();
}

async function ready(page) {
  await page.waitForFunction(() => document.querySelector("#chat-send")?.disabled === false ||
    document.querySelector("#status[data-error]"), undefined, { timeout: 60000 });
  assert.equal(await page.locator("#status[data-error]").count(), 0, await page.locator("#status").textContent());
}

async function addTodo(page, text) {
  await page.locator("#add-selection-todo").click();
  await page.locator("#todo-selection:not([hidden])").waitFor();
  await page.getByLabel("新增阅读待办").fill(text);
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/todos") && response.request().method() === "POST"),
    page.locator("#todo-form button").click(),
  ]);
  assert.equal(response.status(), 201);
  const todo = await response.json();
  await page.locator("#todo-list .todo-text").filter({ hasText: text }).waitFor();
  return todo;
}

async function clickTodo(page, text) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().includes("/source?parse=") && response.request().method() === "GET"),
    page.locator("#todo-list button.todo-text").filter({ hasText: text }).click(),
  ]);
  assert.equal(response.status(), 200);
  const source = await response.json();
  await page.waitForFunction(anchor => document.querySelector("#anchor-label").textContent.startsWith(`锚点 ${anchor} · `), source.anchor_id);
  return source;
}

async function highlights(page) {
  return page.evaluate(() => Array.from(CSS.highlights.get("citation") || [], range => range.toString()));
}

async function clickCitation(page, button) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().includes("/reader/citations/") && response.request().method() === "GET"),
    button.click(),
  ]);
  assert.equal(response.status(), 200);
  const citation = await response.json();
  await page.waitForFunction(anchor => document.querySelector("#anchor-label").textContent.startsWith(`锚点 ${anchor} · `), citation.anchor_id);
}

async function upload(page, name, buffer) {
  await page.goto(base + "/library.html");
  await waitForLibraryContent(page);
  await page.locator("#file-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  const row = page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await row.waitFor();
  const id = (await row.locator(".document-link").getAttribute("href")).split("/").pop();
  // Upload alone must produce a snapshot before the reader is ever opened.
  let snapshot;
  for (let attempt = 0; attempt < 120; attempt++) {
    snapshot = await api(page, "GET", `/api/v1/documents/${id}/reader/snapshot`);
    if (snapshot.status !== 202) break;
    await page.waitForTimeout(500);
  }
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  assert.match(snapshot.body.parser_key, /\/server-v1$/);
  await row.locator(".document-link").click();
  await ready(page);
  return snapshot.body;
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch({ headless: true });
  const first = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  const second = await browser.newContext({ viewport: { width: 1060, height: 780 } });
  const owner = await first.newPage();
  const other = await second.newPage();
  const suffix = randomUUID();
  const password = require("./invited.cjs").samplePassword();
  const accounts = [[owner, `owner-${suffix}@example.invalid`], [other, `other-${suffix}@example.invalid`]];
  const errors = [];
  owner.on("pageerror", error => errors.push(error.message));
  other.on("pageerror", error => errors.push(error.message));
  try {
    for (const [page, email] of accounts) {
      await page.addInitScript(() => {
        const fetchResponse = window.fetch.bind(window);
        window.testAnswerStreams = new Map();
        window.fetch = async (...args) => {
          const response = await fetchResponse(...args);
          if (response.headers.get("content-type")?.includes("text/event-stream")) {
            const question = JSON.parse(args[1].body).question;
            response.clone().text().then(text => window.testAnswerStreams.set(question, text));
          }
          return response;
        };
      });
      await page.route("**/vendor/marked.esm.js", route => route.abort());
      await page.route("**/vendor/mammoth.browser.min.js", route => route.abort());
      await page.route("**/pdf-page.js", async route => {
        const response = await route.fetch();
        const source = await response.text();
        assert.ok(source.includes("await page.getTextContent()"));
        await route.fulfill({ response, body: source.replace("await page.getTextContent()", "await Promise.reject(new Error('Client text extraction is forbidden in this test'))") });
      });
      await page.goto(base + "/library.html");
      await require("./invited.cjs").inviteForm(page, email, "阅读集成测试", password);
      await page.getByRole("button", { name: "创建账号", exact: true }).click();
      await waitForLibraryContent(page);
    }
    const markdown = ["# 网络搜索工具", "", "调用时执行 monitor.report_tool 方法。", "", "## 5.1 为什么工具里要调用 monitor", "",
      "monitor 的作用是把工具调用、子智能体调用和任务结果推给前端。", "", "这里把埋点写在工具内部。", "", "## 6 其他说明", "", "每次任务只发送必要的查询参数。"].join("\n");
    const initialSnapshot = await upload(owner, "monitor.md", Buffer.from(markdown));
    const originalUrl = owner.url();
    const documentId = new URL(originalUrl).pathname.split("/").pop();
    await select(owner, "工具调用", "推给前端。");
    await owner.locator("#save").click();
    await owner.locator("#details:not([hidden])").waitFor();
    assert.deepEqual(await highlights(owner), ["工具调用、子智能体调用和任务结果推给前端。"]);
    assert.equal(await owner.locator("#save").textContent(), "设置锚点");
    await select(owner, "工具调用", "推给前端。");
    const todoText = "monitor 如何把任务结果推给前端？";
    const linkedTodo = await addTodo(owner, todoText);
    assert.equal(linkedTodo.quotedText, "工具调用、子智能体调用和任务结果推给前端。");
    assert.ok(linkedTodo.parseId);
    assert.equal(await owner.locator("#anchor-list .citation").count(), 1, "TODO 不应额外创建锚点记录");
    await owner.getByRole("checkbox", { name: todoText, exact: true }).check();
    await owner.waitForFunction(() => document.querySelector("#todo-count").textContent === "0/1");
    const saved = await api(owner, "POST", `/api/v1/documents/${documentId}/reader/parse`, { pages: [["伪造正文"]] });
    assert.equal(saved.status, 404);
    const citations = await owner.locator(".citation").count();
    await owner.reload();
    await ready(owner);
    assert.equal(await owner.getByRole("checkbox", { name: todoText, exact: true }).isChecked(), true);
    await clickTodo(owner, todoText);
    assert.deepEqual(await highlights(owner), [linkedTodo.quotedText]);
    assert.equal(await owner.locator(".citation").count(), citations);
    await clickCitation(owner, owner.locator(".citation").first());
    await owner.locator("#details:not([hidden])").waitFor();
    assert.deepEqual(await highlights(owner), ["工具调用、子智能体调用和任务结果推给前端。"]);
    for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 1366 }]) {
      const sameAccount = await browser.newContext({ storageState: await first.storageState(), viewport });
      const device = await sameAccount.newPage();
      await device.goto(originalUrl);
      await ready(device);
      const snapshot = await api(device, "GET", `/api/v1/documents/${documentId}/reader/snapshot`);
      assert.equal(snapshot.body.parse_id, initialSnapshot.parse_id);
      assert.deepEqual(snapshot.body.pages, initialSnapshot.pages);
      assert.equal(await device.locator(".citation").count(), citations);
      if (viewport.width < 700) await device.locator("#toggle-assistant").click();
      assert.equal(await device.getByRole("checkbox", { name: todoText, exact: true }).isChecked(), true);
      await clickTodo(device, todoText);
      assert.deepEqual(await highlights(device), [linkedTodo.quotedText]);
      await clickCitation(device, device.locator(".citation").first());
      await device.locator("#details:not([hidden])").waitFor();
      assert.deepEqual(await highlights(device), ["工具调用、子智能体调用和任务结果推给前端。"]);
      if (viewport.width < 700) {
        await device.locator("#toggle-assistant").click();
        await select(device, "monitor.report_tool", "monitor.report_tool", ".flow-document", false);
      }
      await sameAccount.close();
    }

    const privateFile = await api(other, "GET", `/api/v1/documents/${documentId}/reader/file`);
    assert.equal(privateFile.status, 404);
    const foreignPage = await other.request.get(originalUrl);
    assert.equal(foreignPage.status(), 404);
    await upload(other, "monitor.md", Buffer.from(markdown));
    const otherId = new URL(other.url()).pathname.split("/").pop();
    await select(other, "monitor 的作用");
    const ownParse = await other.evaluate(async () => {
      const response = await fetch(location.pathname.replace("/read/", "/api/v1/documents/") + "/reader/file");
      return Number(response.headers.get("X-Reader-Version"));
    });
    let captured;
    owner.on("request", request => {
      if (request.url().endsWith("/reader/citations") && request.method() === "POST") captured = request.postDataJSON();
    });
    await select(owner, "monitor 的作用");
    await owner.locator("#save").click();
    await owner.locator(".citation").nth(1).waitFor();
    const answerId = await owner.locator(".citation").first().getAttribute("data-answer");
    assert.ok(captured);
    const validSelection = structuredClone(captured);
    assert.equal((await api(owner, "POST", `/api/v1/documents/${documentId}/reader/citations`, {
      ...captured, parts: [{ page_no: 1, item_no: 0, start16: -1, end16: 1 }],
    })).status, 400);
    assert.equal((await api(owner, "POST", `/api/v1/documents/${documentId}/reader/citations`, {
      ...captured, sha256: "0".repeat(64),
    })).status, 404);
    for (const operation of ["citations", "ask", "explain"]) {
      const response = await api(other, "POST", `/api/v1/documents/${otherId}/reader/${operation}`, { ...captured, question: "monitor 是什么？" });
      assert.equal(response.status, 404);
    }
    assert.equal((await api(other, "GET", `/api/v1/documents/${documentId}/todos/${linkedTodo.id}/source`)).status, 404);
    assert.equal((await api(other, "GET", `/api/v1/documents/${otherId}/todos/${linkedTodo.id}/source`)).status, 404);
    assert.equal((await api(other, "POST", `/api/v1/documents/${otherId}/todos`, { text: "伪造原文待办", source: validSelection })).status, 404);
    assert.equal((await api(owner, "GET", `/api/v1/documents/${documentId}/todos/${linkedTodo.id}/source?parse=${(await api(other, "GET", `/api/v1/documents/${otherId}/reader/snapshot`)).body.parse_id}`)).status, 404);
    const todoCount = (await api(owner, "GET", `/api/v1/documents/${documentId}/todos`)).body.length;
    assert.equal((await api(owner, "POST", `/api/v1/documents/${documentId}/todos`, {
      text: "无效范围", source: { ...validSelection, parts: [{ page_no: 1, item_no: 0, start16: -1, end16: 1 }] },
    })).status, 400);
    assert.equal((await api(owner, "GET", `/api/v1/documents/${documentId}/todos`)).body.length, todoCount);
    assert.equal((await api(other, "GET", `/api/v1/documents/${otherId}/reader/citations/${answerId}/1`)).status, 404);
    assert.equal((await api(other, "GET", `/api/v1/documents/${otherId}/reader/file?version=${new URL(originalUrl).searchParams.get("version")}`)).status, 404);
    assert.ok(ownParse > 0);
    console.log("通过登录资料库打开、引用刷新恢复、手机尺寸回跳、同内容多账号隔离和跨账号 ID 伪造拦截。");

    if (process.argv.includes("--ai")) {
      await owner.getByRole("checkbox", { name: todoText, exact: true }).uncheck();
      await owner.waitForFunction(() => document.querySelector("#todo-count").textContent === "1/1");
      const fromTodo = owner.waitForResponse(response => response.url().endsWith("/reader/ask"), { timeout: 180000 });
      await owner.getByRole("button", { name: `问助手：${todoText}`, exact: true }).click();
      const todoResponse = await fromTodo;
      assert.equal(todoResponse.status(), 200);
      assert.equal(todoResponse.request().postDataJSON().question, todoText);
      assert.ok(todoResponse.request().postDataJSON().parts.length);
      const todoAnswer = await streamedAnswer(owner, todoResponse);
      assert.equal(todoAnswer.context_mode, "selection");
      assert.equal(todoAnswer.quoted_text, linkedTodo.quotedText);
      await owner.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first().waitFor({ timeout: 180000 });
      assert.equal(await owner.getByRole("checkbox", { name: todoText, exact: true }).isChecked(), false);
      assert.ok(await owner.locator("#qa-list .citation").filter({ hasText: todoText }).count());
      await clickCitation(owner, owner.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first());
      const foreignSnapshot = (await api(other, "GET", `/api/v1/documents/${otherId}/reader/snapshot`)).body;
      const foreignHistory = { parse_id: foreignSnapshot.parse_id, sha256: foreignSnapshot.sha256,
        question: "继续解释", history: [todoAnswer.answer_id] };
      assert.equal((await api(other, "POST", `/api/v1/documents/${otherId}/reader/ask`, foreignHistory)).status, 404);
      assert.equal((await api(owner, "POST", `/api/v1/documents/${documentId}/reader/ask`, {
        ...validSelection, question: "继续解释", history: Array(5).fill(todoAnswer.answer_id),
      })).status, 400);
      await owner.getByRole("checkbox", { name: todoText, exact: true }).check();
      await owner.waitForFunction(() => document.querySelector("#todo-count").textContent === "0/1");
      console.log("通过 TODO 自动带入问题与原文、真实回答保存 Q&A、引用回跳、保留手动完成及历史对话权限检查。");
      await select(owner, "monitor.report_tool");
      await owner.locator("#ask-selection").click();
      await owner.locator("#chat-question").fill("monitor 是什么？请讲清它在本文中的作用。");
      await owner.locator("#chat-send").click();
      await owner.waitForFunction(() => document.querySelector("#chat-messages .chat-turn:last-child .chat-answer .source-link"), { timeout: 180000 });
      const body = await owner.locator("#chat-messages .chat-turn:last-child .chat-answer").textContent();
      assert.match(body, /工具调用/);
      assert.match(body, /子智能体/);
      assert.match(body, /任务结果/);
      let matched = false;
      for (const button of await owner.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").all()) {
        await clickCitation(owner, button);
        if ((await highlights(owner)).join("").includes("子智能体调用和任务结果推给前端")) matched = true;
      }
      assert.ok(matched, "回答必须引用第 5.1 节的释义");
      await select(owner, "每次任务只发送必要的查询参数。");
      await owner.locator("#explain").click();
      await owner.waitForFunction(() => document.querySelector("#chat-messages .chat-turn:last-child .chat-answer .source-link"), { timeout: 180000 });
      let explanationCitation = false;
      for (const button of await owner.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").all()) {
        await clickCitation(owner, button);
        if ((await highlights(owner)).join("").includes("查询参数")) explanationCitation = true;
      }
      assert.ok(explanationCitation);
      await owner.locator("#chat-question").fill("monitor 的作用是什么？");
      const firstChat = owner.waitForResponse(response => response.url().endsWith("/reader/ask"), { timeout: 180000 });
      await owner.locator("#chat-send").click();
      assert.equal((await firstChat).status(), 200);
      await owner.locator("#chat-messages .chat-turn:last-child .source-link").first().waitFor({ timeout: 180000 });
      assert.match(await owner.locator("#chat-messages .chat-turn:last-child").textContent(), /子智能体/);
      await owner.locator("#chat-question").fill("它会上报哪三类内容？");
      const nextChat = owner.waitForResponse(response => response.url().endsWith("/reader/ask"), { timeout: 180000 });
      await owner.locator("#chat-question").press("Enter");
      const nextChatResponse = await nextChat;
      assert.equal(nextChatResponse.request().postDataJSON().history, undefined);
      assert.match((await streamedAnswer(owner, nextChatResponse)).explanation, /工具调用[\s\S]*子智能体[\s\S]*任务结果/);
      await owner.locator("#chat-messages .chat-turn:last-child .source-link").first().waitFor({ timeout: 180000 });
      await clickCitation(owner, owner.locator("#chat-messages .chat-turn:last-child .source-link").first());
      assert.equal(await owner.locator("#ask").count(), 0);
      await owner.reload();
      await ready(owner);
      await owner.locator("#qa-list .citation").first().click();
      await clickCitation(owner, owner.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first());
      console.log("通过真实 DeepSeek 选区追问、monitor 第 5.1 节定义追溯、划词解释、全文提问和回答刷新后引用回跳。");
    }

    await owner.locator("#markdown-source").click();
    await owner.locator("#markdown-text").fill("新增段落。\n\n" + markdown);
    await owner.locator("#markdown-read").click();
    await ready(owner);
    await clickCitation(owner, owner.locator(".citation").filter({ hasText: /monitor 的作用\[S1\]/ }).first());
    await owner.locator("#details:not([hidden])").waitFor();
    assert.equal(await owner.locator("#revision-notice").isVisible(), false);
    await clickTodo(owner, todoText);
    assert.deepEqual(await highlights(owner), [linkedTodo.quotedText]);
    assert.equal(await owner.locator("#revision-notice").isVisible(), false);
    await owner.locator("#markdown-source").click();
    await owner.locator("#markdown-text").fill("新增段落。\n\n" + markdown.replace("monitor 的作用是把工具调用、子智能体调用和任务结果推给前端。", "monitor 现在有新的用途。"));
    await owner.locator("#markdown-read").click();
    await ready(owner);
    await clickTodo(owner, todoText);
    await owner.locator("#revision-notice:not([hidden])").waitFor();
    assert.deepEqual(await highlights(owner), [linkedTodo.quotedText]);
    await owner.locator("#latest-version").click();
    await ready(owner);
    await clickCitation(owner, owner.locator(".citation").filter({ hasText: /monitor 的作用\[S1\]/ }).first());
    await owner.locator("#revision-notice:not([hidden])").waitFor();
    assert.ok((await highlights(owner)).join("").includes("monitor 的作用"));
    await owner.locator("#latest-version").click();
    await ready(owner);
    await owner.getByText("monitor 现在有新的用途。", { exact: true }).waitFor();
    console.log("通过 Markdown 编辑保存、未改原文映射到新版、改写后打开旧版并返回最新版。");

    const fs = require("node:fs/promises");
    for (const [name, selector, start, end] of [
      ["field-notes.pdf", ".textLayer", "沿着河岸，我们记录", "了三种水鸟的迁徙路线。"],
      ["admission-rules.docx", ".flow-document", "预约名额", "转让后凭证失效"],
    ]) {
      await upload(owner, name, await fs.readFile(path.resolve(__dirname, "../../tests/fixtures", name)));
      await select(owner, start, end, selector === ".textLayer" ? "#pages" : selector);
      await owner.locator("#save").click();
      await owner.locator("#details:not([hidden])").waitFor();
      const expected = await highlights(owner);
      assert.ok(expected.length >= 2);
      await select(owner, start, end, selector === ".textLayer" ? "#pages" : selector);
      const sourceTodo = await addTodo(owner, `核对 ${name} 中这段原文`);
      await owner.reload();
      await ready(owner);
      await clickTodo(owner, sourceTodo.text);
      assert.deepEqual(await highlights(owner), expected);
      await clickCitation(owner, owner.locator(".citation").first());
      await owner.locator("#details:not([hidden])").waitFor();
      assert.deepEqual(await highlights(owner), expected);
      for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 1366 }]) {
        const deviceContext = await browser.newContext({ storageState: await first.storageState(), viewport });
        const device = await deviceContext.newPage();
        await device.goto(owner.url());
        await ready(device);
        if (viewport.width < 700) await device.locator("#toggle-assistant").click();
        await clickTodo(device, sourceTodo.text);
        assert.deepEqual(await highlights(device), expected);
        await clickCitation(device, device.locator(".citation").first());
        assert.deepEqual(await highlights(device), expected);
        await deviceContext.close();
      }
      assert.equal((await api(owner, "DELETE", `/api/v1/documents/${new URL(owner.url()).pathname.split("/").pop()}/todos/${sourceTodo.id}?revision=1`)).status, 200);
      assert.equal((await api(owner, "GET", `/api/v1/documents/${new URL(owner.url()).pathname.split("/").pop()}/todos/${sourceTodo.id}/source`)).status, 404);
      assert.equal(await owner.locator("#anchor-list .citation").count(), 1);
    }
    assert.deepEqual(errors, []);
    console.log("通过 PDF 跨页、Word 跨段保存与刷新后的引用回跳。");
    console.log("通过划词 TODO、勾选恢复、跨设备原文高亮、Markdown 新旧版定位及跨账号和伪造范围拦截。");
    if (process.argv.includes("--ai")) {
      const filler = Array.from({ length: 35 }, (_, index) => `## 阅读记录 ${index + 1}\n\n${"这一节记录日常观察中的天气与行程，保存每一次阅读时的想法。".repeat(10)}`).join("\n\n");
      await upload(owner, "long-indexed.md", Buffer.from(filler + "\n\n## 关键对象\n\nneedlemonitor 用于上报工具调用、子智能体调用和任务结果。"));
      await owner.locator("#chat-question").fill("needlemonitor 有什么作用？");
      const answerResponse = owner.waitForResponse(response => response.url().endsWith("/reader/ask"));
      await owner.locator("#chat-send").click();
      const indexed = await streamedAnswer(owner, await answerResponse);
      assert.equal(indexed.context_mode, "retrieval", JSON.stringify(indexed));
      await owner.locator("#chat-messages .chat-turn:last-child .source-link").first().waitFor({ timeout: 180000 });
      assert.match(await owner.locator("#chat-messages .chat-turn:last-child").textContent(), /子智能体/);
      await clickCitation(owner, owner.locator("#chat-messages .chat-turn:last-child .source-link").first());
      assert.ok((await highlights(owner)).join("").includes("needlemonitor"));
      console.log("通过长文 MySQL 索引召回、真实 DeepSeek 回答与命中段落引用。");
    }
    if (process.argv.includes("--restart")) {
      const beforeRestart = await highlights(owner);
      for (const command of ["stop", "start"]) {
        const result = spawnSync("python3", [path.resolve(__dirname, "../dev.py"), command], { encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr || result.stdout);
      }
      await owner.reload();
      await ready(owner);
      await clickCitation(owner, owner.locator(".citation").first());
      assert.deepEqual(await highlights(owner), beforeRestart);
      console.log("通过 Spring Boot、MySQL 与 Agent 重启后恢复登录、文档快照与引用高亮。");
    }
  } catch (error) {
    console.error("Reader status", await owner.locator("#status").textContent().catch(() => "unavailable"));
    await owner.screenshot({ path: "/private/tmp/helpme-reader-failure.png", fullPage: true }).catch(() => {});
    throw error;
  } finally {
    for (const [page] of accounts) {
      await page.goto(base + "/library.html").catch(() => {});
      await api(page, "DELETE", "/api/v1/me", { password }).catch(() => {});
    }
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
