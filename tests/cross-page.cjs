// 用鼠标实际拖选。运行时启动独立服务和临时 SQLite 库。
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { chromium } = require("playwright");
const { sequence, checkZoom } = require("./document-zoom.cjs");

async function boundary(page, line, offset, selector = ".textLayer span") {
  const run = page.locator(selector).filter({ hasText: line }).first();
  return run.evaluate((span, index) => {
    const caret = document.createRange();
    caret.setStart(span.firstChild, index);
    caret.collapse(true);
    const r = caret.getBoundingClientRect();
    return { x: r.x + 0.2, y: r.top + r.height / 2 };
  }, offset);
}

async function dropFile(page, name, bytes, type = "application/pdf") {
  await page.evaluate(({ name, bytes, type }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(bytes)], name, { type }));
    document.querySelector("#reader").dispatchEvent(new DragEvent("drop", {
      dataTransfer: transfer, bubbles: true, cancelable: true,
    }));
  }, { name, bytes: Array.from(bytes), type });
}

async function checkImport(page, browser, base) {
  const bytes = await readFile(path.join(__dirname, "fixtures/field-notes.pdf"));
  // 重用示例文件名，并保持文件内容和页数不同。
  await dropFile(page, "样本均值与方差.pdf", bytes);
  await page.waitForFunction(() => document.querySelectorAll(".sheet").length === 3);
  assert.equal(await page.locator(".citation").count(), 0);
  const importedUrl = page.url();
  await page.locator("#reader").evaluate(reader => {
    reader.scrollTop += document.querySelectorAll(".sheet")[2].getBoundingClientRect().top
      - reader.getBoundingClientRect().top - reader.clientHeight / 2;
  });
  const a = await boundary(page, "沿着河岸，我们记录", 5);
  const b = await boundary(page, "了三种水鸟的迁徙路线。", 10);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 16 });
  await page.mouse.up();
  await page.locator("#save").click();
  await page.locator("#details").waitFor();
  async function checkJump(target) {
    await target.locator(".citation").click();
    await target.locator("#details").waitFor();
    assert.deepEqual(await target.evaluate(() => Array.from(
      CSS.highlights.get("citation"), r => r.toString())), ["我们记录", "了三种水鸟的迁徙路线"]);
    assert.deepEqual(await target.locator("#details tbody tr td:first-child").allTextContents(), ["2", "3"]);
  }
  await page.reload();
  await checkJump(page);
  const downloaded = await page.request.get(await page.locator("#download").evaluate(a => a.href));
  assert.ok(downloaded.ok());
  assert.deepEqual(await downloaded.body(), bytes);
  await page.close();

  // 新浏览器上下文没有前一个标签页的状态。改名后通过文件选择器重新打开。
  const reopened = await browser.newPage();
  await reopened.goto(base);
  await reopened.waitForFunction(() => document.querySelectorAll(".citation").length === 2);
  await reopened.locator("#pdf-file").setInputFiles({ name: "迁徙记录（改名）.pdf",
    mimeType: "application/pdf", buffer: bytes });
  await reopened.waitForFunction(() => document.querySelector("#file-name").textContent === "迁徙记录（改名）.pdf");
  assert.equal(reopened.url(), importedUrl);
  await checkJump(reopened);
  await dropFile(reopened, "损坏.pdf", Buffer.from("not a PDF"));
  await reopened.locator("#status[data-error]").waitFor();
  assert.equal(reopened.url(), importedUrl);
  await checkJump(reopened);
}

async function dragBetween(page, a, b) {
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 20 });
  await page.mouse.up();
}

async function checkFlowDocuments(browser, base, explain) {
  const markdown = Buffer.from([
    "# 门票开放规则", "", "购买门票的旅客可在预约日进入展馆。", "",
    "**预约名额**仅限本人使用。", "", "转让后凭证失效，持证人无法入馆。", "",
    "| 场次 | 人数 |", "| --- | --- |", "| 周六上午 | 20 人 |", "",
    "- 携带证件入场。", "",
  ].join("\n"));
  const word = await readFile(path.join(__dirname, "fixtures/admission-rules.docx"));
  for (const [kind, name, bytes, mime] of [
    ["Markdown", "规则.MARKDOWN", markdown, "text/markdown"],
    ["Word", "规则.docx", word, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
    await page.goto(base);
    await page.locator("#seam:not([disabled])").waitFor();
    await dropFile(page, name, bytes, mime);
    await page.getByText(`${kind} 原文已就绪。`, { exact: true }).waitFor();
    assert.equal(await page.locator(".flow-document h1").textContent(), "门票开放规则");
    assert.equal(await page.locator(".flow-document td").filter({ hasText: "20 人" }).count(), 1);
    assert.equal(await page.locator(".flow-document li").filter({ hasText: "携带证件入场。" }).count(), 1);
    const start = await boundary(page, "预约名额", 1, ".flow-document strong");
    const end = await boundary(page, "转让后凭证失效", 3, ".flow-document p");
    await dragBetween(page, start, end);
    await page.locator("#save").click();
    await page.locator("#details").waitFor();
    assert.match(await page.locator(".citation").textContent(), /约名额仅限本人使用。\n转让后/);
    const expected = ["约名额", "仅限本人使用。", "转让后"];
    await page.reload();
    await page.locator(".citation").click();
    await page.locator("#details").waitFor();
    assert.deepEqual(await page.evaluate(() => Array.from(
      CSS.highlights.get("citation"), range => range.toString())), expected);
    assert.equal(await page.locator("#source-unit").textContent(), "段");
    assert.deepEqual(await page.locator("#details tbody tr td:first-child").allTextContents(), ["3", "3", "4"]);
    assert.equal(await page.locator(".flow-document td").filter({ hasText: "20 人" }).count(), 1);
    assert.deepEqual(await (await page.request.get(await page.locator("#download").evaluate(a => a.href))).body(), bytes);

    if (explain) {
      const a = await boundary(page, "预约名额", 0, ".flow-document strong");
      const b = await boundary(page, "转让后凭证失效", 0, ".flow-document p");
      await dragBetween(page, a, b);
      const reply = page.waitForResponse(r => r.url().endsWith("/api/ask"), { timeout: 160000 });
      await page.locator("#explain").click();
      const response = await reply;
      const answer = await response.json();
      assert.ok(response.ok(), answer.error);
      assert.match(answer.explanation, /本人|转让|自己/);
      const source = page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first();
      const citation = page.waitForResponse(r => r.url().includes(`/api/citations/${answer.answer_id}/`));
      await source.click();
      const target = await (await citation).json();
      await page.waitForFunction(() => document.querySelector("#status").textContent.startsWith("已高亮"));
      assert.equal(target.parser_key.startsWith(kind === "Word" ? "mammoth-" : "marked-"), true);
    }
    await page.close();
  }
}

async function checkMarkdownRendering(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(10000);
  const errors = [], external = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (!/^https?:$/.test(url.protocol) || url.origin === new URL(base).origin) return route.continue();
    external.push(url.hostname);
    return route.abort();
  });
  const text = [
    "# 订单处理", "", "```mermaid", "flowchart LR", " A[提交订单] --> B{有库存吗}", " B -->|是| C[发货]", " B -->|否| D[补货]", "```", "",
    "~~~Mermaid", sequence, "~~~", "",
    "```math", "\\frac{1}{2} + x^2", "```", "", "$$\\sqrt{3}$$", "",
    "- [x] 入库", "- [ ] 出库", "", "```python", "def cost(n): return n * 2", "```", "",
    "```mermaid", "flowchart LR", " A --> [", "```", "",
    "```unknown", "<img src=https://example.invalid/test>", "```", "",
    "$$\\begin{matrix}a & b \\\\ c & d\\end{matrix}$$", "",
    "$$\\{1,2\\}$$",
  ].join("\n");
  await page.goto(base);
  await page.locator("#seam:not([disabled])").waitFor({ state: "attached" });
  const sheet = page.locator("#reader .sheet").first();
  const pdfWidth = (await sheet.boundingBox()).width;
  await page.keyboard.press("Control+Equal");
  assert.ok(Math.abs((await sheet.boundingBox()).width - pdfWidth * 1.1) < 2);
  await dropFile(page, "订单处理.md", Buffer.from(text), "text/markdown");
  const reader = page.locator("#reader");
  await reader.locator('code[data-language="mermaid"]').first().waitFor({ state: "attached" });
  const images = reader.locator(".code-block img");
  await images.nth(1).waitFor();
  assert.deepEqual(await images.evaluateAll(nodes => nodes.map(img => img.naturalWidth > 0)), [true, true]);
  await checkZoom(page);
  const first = reader.locator(".code-block").first();
  assert.equal(await first.locator("pre").isVisible(), false);
  assert.equal(await reader.locator("math mfrac, math msqrt").count(), 2);
  assert.equal(await reader.locator("math mtr").count(), 2);
  assert.match(await reader.locator("math").last().locator("mrow").first().textContent(), /\{1,2\}/);
  assert.deepEqual(await reader.locator('li input[type="checkbox"]').evaluateAll(nodes =>
    nodes.map(box => [box.checked, box.disabled])), [[true, true], [false, true]]);
  assert.ok(await page.evaluate(() => CSS.highlights.has("syntax-keyword")));
  assert.ok(await reader.locator('code[data-language="unknown"]').isVisible());
  await reader.locator(".render-error").waitFor();
  assert.ok(await reader.locator('code[data-language="mermaid"]').last().isVisible());
  await first.getByRole("button", { name: "复制代码" }).click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^flowchart LR\n A\[提交订单\]/);
  const python = reader.locator(".code-block").filter({ has: page.locator('[data-language="python"]') });
  await python.getByRole("button", { name: "切换代码换行" }).click();
  assert.equal(await python.locator("pre").evaluate(el => getComputedStyle(el).whiteSpace), "pre-wrap");
  await python.getByRole("button", { name: "复制代码" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "def cost(n): return n * 2\n");
  await reader.evaluate(node => { node.scrollTop = 0; });
  if (process.env.RENDERING_SCREENSHOT) await reader.screenshot({ path: process.env.RENDERING_SCREENSHOT });
  const saved = await reader.evaluate(async node => {
    const { encodeReadingPoint, applyReadingPoint } = await import("/reading-position.js");
    const sheet = node.querySelector("pre");
    const pages = [{ sheet, runs: [{ node: sheet.querySelector("code").firstChild }] }];
    const block = sheet.parentElement;
    const target = () => block.getBoundingClientRect().top - node.getBoundingClientRect().top;
    node.scrollTop += target() + 50;
    const before = target();
    const point = encodeReadingPoint(node, pages, 123);
    node.scrollTop = 0;
    applyReadingPoint(node, pages, point, 123);
    return { item: point?.item_no, difference: Math.abs(target() - before) };
  });
  assert.equal(saved.item, 0);
  assert.ok(saved.difference < 2);
  await reader.evaluate(node => {
    node.scrollTop = 0;
    const range = document.createRange();
    range.setStart(node.querySelector("h1").firstChild, 0);
    range.setEnd(node.querySelector("li").lastChild, 3);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await page.locator("#ask-selection").click();
  assert.equal(await page.locator("#chat-selection-text").textContent(), "订单处理\n 入库");
  await page.locator("#remove-chat-selection").click();
  await reader.evaluate(el => {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles:true, cancelable:true, ctrlKey:true, deltaY:-45 }));
  });
  for (let i = 0; i < 8; i++) await page.keyboard.press("Control+Equal");
  await reader.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  assert.ok(await reader.evaluate(el => el.scrollLeft > 500));
  await page.locator("#open-find").click();
  await page.locator("#find-query").fill("提交订单");
  await first.locator("pre").waitFor();
  assert.equal(await page.evaluate(() => [...CSS.highlights.get("find-current")][0].toString()), "提交订单");
  assert.ok(await reader.evaluate(el => {
    const match = [...CSS.highlights.get("find-current")][0].getBoundingClientRect();
    const viewport = el.getBoundingClientRect();
    return match.left >= viewport.left && match.right <= viewport.right;
  }), "放大后查找应将命中内容平移到阅读区内");
  await page.locator("#close-find").click();
  await page.keyboard.press("Control+0");
  await first.getByRole("button", { name: "源码" }).click();
  await images.first().waitFor();
  await reader.evaluate(el => {
    el.scrollTop = 0;
    const range = document.createRange();
    range.selectNodeContents(el.querySelector("h1"));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles:true }));
  });
  await page.locator("#add-note").click();
  await page.locator(".note-editor textarea").fill("缩放定位测试");
  await page.locator(".note-editor [type=submit]").click();
  await reader.locator(".note-pin").waitFor();
  for (let i = 0; i < 4; i++) await page.keyboard.press("Meta+Equal");
  await page.waitForFunction(() => {
    const range = [...CSS.highlights.get("reader-note")][0].getBoundingClientRect();
    const pin = document.querySelector(".note-pin").getBoundingClientRect();
    return Math.abs(pin.left - range.right + 4) < 2 && Math.abs(pin.top - range.top + 15) < 2;
  });
  await page.keyboard.press("Control+0");
  await page.locator("#markdown-preview").click();
  const preview = page.locator("#markdown-preview-content");
  await preview.locator("img").nth(1).waitFor();
  const previewWidth = async () => (await preview.locator("img").nth(1).boundingBox()).width;
  const width = await previewWidth();
  const editBox = await page.locator("#markdown-text").boundingBox();
  await page.keyboard.press("Control+Equal");
  assert.ok(Math.abs(await previewWidth() - width * 1.1) < 2);
  assert.deepEqual(await page.locator("#markdown-text").boundingBox(), editBox);
  await page.keyboard.press("Control+0");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await preview.locator(".diagram-output").nth(1).evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await previewWidth() < width);
  await page.locator("#markdown-text").fill("```mermaid\ngraph TD\n A-->B\n```");
  await preview.locator("code").filter({ hasText: "graph TD" }).waitFor({ state: "attached" });
  await preview.locator("img").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await preview.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await page.locator("#markdown-read").click();
  await reader.locator("code").filter({ hasText: "graph TD" }).waitFor({ state: "attached" });
  await reader.locator("img").waitFor();
  await page.reload();
  await reader.locator("img").waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  const examples = await readFile(path.join(__dirname, "fixtures/markdown-formats.md"));
  await dropFile(page, "格式检查.md", examples, "text/markdown");
  await reader.getByRole("heading", { name: "从下单到发货" }).waitFor();
  const checkFormats = async root => {
    await root.locator(".diagram-output img, .render-error").nth(6).waitFor();
    assert.deepEqual(await root.locator(".render-error").evaluateAll(errors =>
      errors.map(el => el.parentElement.querySelector("code").dataset.language)), []);
    assert.deepEqual(await root.locator(".diagram-output img").evaluateAll(list =>
      list.map(img => img.naturalWidth > 10 && img.naturalHeight > 10)), Array(7).fill(true));
    assert.equal(await root.locator(".data-output table").count(), 2);
    assert.equal(await root.locator(".data-output td").nth(1).textContent(), "桌布, 蓝色");
    assert.equal(await root.locator("blockquote[data-alert]").count(), 2);
    assert.equal(await root.locator(".alert-title").first().evaluate(node => node.shadowRoot.textContent), "提示");
    assert.equal(await root.locator(".doc-table-scroll td").last().evaluate(td => getComputedStyle(td).textAlign), "right");
    assert.deepEqual(await root.locator("kbd").allTextContents(), ["Ctrl", "S"]);
    assert.equal(await root.locator("mark").first().textContent(), "先检查数量。");
    await root.locator("details summary").first().click();
    assert.ok(await root.locator("details strong").isVisible());
    assert.ok(await root.locator("details").last().evaluate(el => el.open));
    assert.deepEqual(await root.locator(".inline-formula").allTextContents(), ["$E=mc^2$", "$x$"]);
    assert.ok((await root.locator("p").filter({ hasText: "价格" }).innerText()).includes("$5 和 $10"));
    assert.equal(await root.locator(".footnote-body").textContent(), "仅适用于境内订单。");
  };
  await checkFormats(reader);
  await reader.evaluate(node => { node.scrollTop = 0; });
  if (process.env.FORMATS_SCREENSHOT) await reader.screenshot({ path: process.env.FORMATS_SCREENSHOT });
  await reader.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node.querySelectorAll("mark")[1].parentElement);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await page.locator("#reader-notice:visible, #status:visible").filter({ hasText: "摘录" }).waitFor();
  assert.ok(!await page.locator("#ask-selection").isVisible());
  await reader.evaluate(node => {
    const paragraph = node.querySelector(".inline-formula").parentElement;
    paragraph.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.setStart(paragraph.firstChild, 0);
    range.setEnd(paragraph.querySelector(".inline-formula").nextSibling, 6);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await page.locator("#ask-selection").click();
  assert.equal(await page.locator("#chat-selection-text").textContent(), "公式 $E=mc^2$ 后面的内容");
  await page.locator("#remove-chat-selection").click();
  await page.locator("#open-find").click();
  await page.locator("#find-query").fill("请勿删除");
  await page.waitForFunction(() => [...(CSS.highlights.get("find-current") || [])][0]?.toString() === "请勿删除");
  await page.locator("#find-query").fill("后面的内容");
  await page.waitForFunction(() => [...(CSS.highlights.get("find-current") || [])][0]?.toString() === "后面的内容");
  assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("find-current")].map(r => [r.toString(),
    r.getBoundingClientRect().height > 0])), [["后面的内容", true]]);
  await page.locator("#find-query").fill("mc^2");
  await reader.locator('.inline-formula[aria-pressed="true"]').waitFor();
  await page.locator("#close-find").click();
  await page.locator("#markdown-preview").click();
  await checkFormats(preview);
  const editor = page.locator("#markdown-text");
  await editor.fill("保留选中的文字");
  await editor.selectText();
  await page.locator("#markdown-example").selectOption({ label: "流程图 · Mermaid" });
  assert.ok((await editor.inputValue()).startsWith("保留选中的文字\n\n```mermaid"));
  await preview.locator('img[alt="Mermaid 图表"]').waitFor();
  if (process.env.FORMATS_SCREENSHOT) await page.screenshot({ path: process.env.FORMATS_SCREENSHOT + ".editor.png" });
  await editor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  assert.equal(await editor.inputValue(), "保留选中的文字");
  await editor.fill(await page.locator("#markdown-example optgroup option").evaluateAll(options =>
    options.map(option => option.value).join("\n\n")));
  await preview.locator(".diagram-output img, .render-error").nth(10).waitFor();
  assert.deepEqual(await preview.locator(".render-error").evaluateAll(errors =>
    errors.map(el => el.parentElement.querySelector("code").textContent.slice(0, 36))), []);
  assert.equal(await preview.locator(".data-output table").count(), 2);
  assert.equal(await preview.locator("math").count(), 2);
  assert.equal(await preview.locator(".footnote-body").count(), 1);
  assert.equal(await preview.locator("details summary").count(), 1);
  await page.locator("#markdown-text").fill([
    "```dot", "digraph { a -> }", "```", "",
    "```plantuml", "!include https://example.invalid/injected", "```", "",
    "```puml", "This is not a valid diagram ???", "```", "",
    "```vega-lite", '{"data":{"url":"https://example.invalid/items"},"mark":"point"}', "```", "",
    "```csv", 'A,B', '"unclosed', "```", "", "```graphviz", "graph { a -- b }", "```",
  ].join("\n"));
  await preview.locator(".render-error").nth(4).waitFor();
  await preview.locator(".diagram-output img").waitFor();
  assert.equal(await preview.locator("pre:visible").count(), 5);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  await page.close();
  console.log("通过：Markdown 图表、公式、任务列表、源码查找、错误回退、窄屏预览及保存重开。");
}

async function checkReadingTools(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 840 }, permissions: ["clipboard-read", "clipboard-write"] });
  const markdown = [
    "# 搜索工具", "", "这里讨论网络搜索和它的输入参数。", "",
    ...Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 段。每次调用记录输入与输出，便于复查。\n`),
    "## 代码示例", "", "```python", "# 记录参数", "def search(query):",
    '    limit = 5', '    return "网络搜索", limit', "```", "",
    ...Array.from({ length: 14 }, (_, index) => `代码说明 ${index + 1}。参数和返回值应分别理解。\n`),
    "## 对比", "", "| 参数 | 含义 |", "| --- | --- |", "| limit | 返回条数 |", "",
  ].join("\n");
  await page.goto(base);
  await page.locator("#open-find:enabled").waitFor();
  await dropFile(page, "阅读器验证.md", Buffer.from(markdown), "text/markdown");
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  assert.equal(await page.locator("#outline .outline-link").count(), 3);
  await page.locator("#outline").getByRole("button", { name: "代码示例" }).click();
  await page.locator("#outline [aria-current=location]").filter({ hasText: "代码示例" }).waitFor();
  const keyword = await page.evaluate(() => Array.from(CSS.highlights.get("syntax-keyword") || [], range => range.toString()));
  assert.deepEqual(keyword, ["def", "return"]);
  const tokens = await page.evaluate(() => Array.from(CSS.highlights.get("syntax-string") || [], range => range.toString()));
  assert.ok(tokens.includes('"网络搜索"'));
  await page.getByRole("button", { name: "复制代码" }).click();
  await page.getByText("已复制", { exact: true }).waitFor();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /def search\(query\):/);
  await page.getByRole("button", { name: "切换代码换行" }).click();
  assert.equal(await page.locator(".code-block").getAttribute("class"), "code-block wrap-code");
  await page.locator("#open-find").click();
  await page.locator("#find-query").fill("网络搜索");
  await page.getByText("1/2", { exact: true }).waitFor();
  await page.locator("#find-query").press("Enter");
  await page.getByText("2/2", { exact: true }).waitFor();
  await page.locator("#find-query").press("Shift+Enter");
  await page.getByText("1/2", { exact: true }).waitFor();
  await page.locator("#find-query").press("Escape");
  assert.equal(await page.evaluate(() => CSS.highlights.has("find-current")), false);
  assert.equal(await page.evaluate(() => CSS.highlights.has("syntax-keyword")), true);
  await page.locator("#view-settings summary").click();
  await page.getByLabel("主题", { exact: true }).selectOption("dark");
  await page.getByLabel("正文字号").selectOption("19");
  await page.reload();
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(await page.locator(".flow-document").evaluate(el => getComputedStyle(el).fontSize), "19px");
  await page.close();
  console.log("通过：目录跟随、跨代码的文内查找、语法配色、代码复制换行和显示偏好保存。");
}

async function checkMarkdownEditing(browser, base, ask) {
  const page = await browser.newPage({ viewport: { width: 1060, height: 760 } });
  const original = "# 修改记录\n\n旧版原文是蓝色。\n\n末尾段落。\n";
  const editionSource = "# 修改记录\n\n新增一段。\n\n旧版原文是蓝色。\n\n末尾段落。\n";
  const finalSource = editionSource.replace("蓝色", "绿色");
  const excerpt = "旧版原文是蓝色。";
  const choose = async line => {
    const start = await boundary(page, line, 0, ".flow-document p");
    const end = await boundary(page, line, line.length, ".flow-document p");
    await dragBetween(page, start, end);
  };
  await page.goto(base);
  await page.locator("#seam:not([disabled])").waitFor();
  await dropFile(page, "源码编辑.md", Buffer.from(original), "text/markdown");
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  const originalURL = page.url();
  await choose(excerpt);
  await page.locator("#save").click();
  await page.locator(".citation").filter({ hasText: excerpt }).waitFor();

  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const area = page.getByLabel("Markdown 编辑", { exact: true });
  assert.equal(await area.inputValue(), original);
  await area.fill(editionSource);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("#markdown-state").getByText("已保存", { exact: true }).waitFor();
  assert.equal(await area.inputValue(), editionSource);
  assert.equal(await area.isVisible(), true);
  await page.getByRole("button", { name: "阅读", exact: true }).click();
  await page.locator(".flow-document").getByText("新增一段。").waitFor();
  assert.notEqual(page.url(), originalURL);
  const savedURL = page.url();
  await page.locator(".citation").filter({ hasText: excerpt }).click();
  await page.waitForFunction(() => Array.from(CSS.highlights.get("citation") || [], r => r.toString()).join("") === "旧版原文是蓝色。");
  assert.equal(page.url(), savedURL);
  assert.equal(await page.locator("#details tbody tr td:first-child").textContent(), "3");
  await page.reload();
  await page.locator(".flow-document").getByText("新增一段。").waitFor();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  assert.equal(await area.inputValue(), editionSource);
  await area.fill(finalSource);
  await page.getByRole("button", { name: "阅读", exact: true }).click();
  await page.locator(".flow-document").getByText("旧版原文是绿色。").waitFor();
  const latestURL = page.url();
  const downloaded = await page.request.get(await page.locator("#download").evaluate(a => a.href));
  assert.equal(await downloaded.text(), finalSource);

  await page.locator(".citation").filter({ hasText: excerpt }).click();
  await page.getByRole("button", { name: "返回最新版" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("doc"), new URL(originalURL).searchParams.get("doc"));
  await page.waitForFunction(() => Array.from(CSS.highlights.get("citation") || [], r => r.toString()).join("") === "旧版原文是蓝色。");
  await page.getByRole("button", { name: "返回最新版" }).click();
  await page.waitForURL(latestURL);
  if (ask) {
    await choose("旧版原文是绿色。");
    await page.getByRole("button", { name: "问这里" }).click();
    await page.getByLabel("向阅读助手提问").fill("这里写的是什么颜色？");
    const response = page.waitForResponse(r => r.url().endsWith("/api/ask"));
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const result = await (await response).json();
    assert.equal(result.quoted_text, "旧版原文是绿色。");
    assert.match(result.explanation, /绿色/);
    await page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first().click();
    await page.waitForFunction(() => Array.from(CSS.highlights.get("citation") || [], r => r.toString()).join("") === "旧版原文是绿色。");
  }
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await area.fill("");
  await page.getByRole("button", { name: "阅读", exact: true }).click();
  await page.getByText("还没有可阅读的正文。点「编辑」输入内容。", { exact: true }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  assert.equal(await area.inputValue(), "");
  await page.close();
  console.log("通过：源码编辑、保存和刷新，引用随未改段落移动，改写后打开旧版和返回最新版。");
}

async function checkExplanation(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
  await page.goto(base);
  await page.locator("#seam").click();
  const a = await boundary(page, "当样本独立时，增加样本量", 7);
  const b = await boundary(page, "可以降低均值估计的方差。", 11);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 20 });
  await page.mouse.up();
  const reply = page.waitForResponse(r => r.url().endsWith("/api/ask"), { timeout: 160000 });
  await page.getByRole("button", { name: "解释", exact: true }).click();
  await page.locator("#assistant").waitFor();
  const response = await reply;
  const answer = await response.json();
  assert.ok(response.ok(), answer.error);
  assert.equal(answer.quoted_text, "增加样本量可以降低均值估计的方差");
  assert.match(answer.explanation, /独立|相关/);  // 回答用到了选文之外的前提。
  const links = page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link");
  await links.first().waitFor();
  const labels = [...new Set(await links.allTextContents())];
  let citedContext = false;
  for (const label of labels) {
    const lookup = page.waitForResponse(r => r.url().endsWith(`/api/citations/${answer.answer_id}/${label.slice(2,-1)}`));
    await links.filter({ hasText: label }).first().click();
    const target = await (await lookup).json();
    await page.waitForFunction(q => Array.from(CSS.highlights.get("citation") || [],
      r => r.toString()).join("") === q, target.quoted_text);
    if (target.quoted_text !== answer.quoted_text && /独立|相关/.test(target.quoted_text)) citedContext = true;
  }
  assert.ok(citedContext, "至少一处引用应跳到提供前提或论据的段落");
  await page.reload();
  await page.getByRole("button", { name:"历史问答" }).click();
  await page.locator("#qa-list .thread-turns").first().click();
  await page.locator("#qa-list .citation").filter({ hasText: "解释这段原文" }).first().click();
  assert.match(await page.locator(`#chat-messages [data-answer="${answer.answer_id}"] .chat-answer`).textContent(), /独立|相关/);
  console.log("真实模型生成的讲解：", answer.explanation);
}

async function checkDocumentQuestions(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
  await page.goto(base);
  async function ask(question) {
    await page.getByLabel("向阅读助手提问").fill(question);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/ask"), { timeout: 125000 }), page.locator("#chat-send").click(),
    ]);
    const answer = await response.json();
    assert.ok(response.ok(), answer.error);
    return answer;
  }
  async function checkCitation(answer, evidence) {
    const links = page.locator("#chat-messages .chat-turn:last-child .source-link");
    await links.first().waitFor();
    const originals = [];
    for (const link of await links.all()) {
      const reply = page.waitForResponse(r => r.url().includes(`/api/citations/${answer.answer_id}/`));
      await link.click();
      const target = await (await reply).json();
      originals.push(target.quoted_text);
      await page.waitForFunction(text => Array.from(CSS.highlights.get("citation") || [],
        range => range.toString()).join("").replaceAll(/\s/g, "") === text.replaceAll(/\s/g, ""), target.quoted_text);
    }
    assert.match(originals.join("\n"), evidence);
  }

  const short = await ask("增加样本量能降低均值估计的方差，这个结论要求样本满足什么条件？");
  assert.equal(short.context_mode, "full");
  assert.match(short.explanation, /独立/);
  await checkCitation(short, /独立/);

  await page.locator("#seam").click();
  const selectionStart = await boundary(page, "当样本独立时，增加样本量", 7);
  const selectionEnd = await boundary(page, "可以降低均值估计的方差。", 11);
  await dragBetween(page, selectionStart, selectionEnd);
  await page.getByRole("button", { name: "问这里" }).click();
  const quote = "增加样本量可以降低均值估计的方差";
  assert.equal(await page.locator("#chat-selection-text").textContent(), quote);
  const selectedQuestion = "作者的这句话成立有什么前提？";
  await page.getByLabel("向阅读助手提问").fill(selectedQuestion);
  let reply = page.waitForResponse(r => r.url().endsWith("/api/ask"), { timeout: 125000 });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  let response = await reply;
  const selectedAnswer = await response.json();
  assert.ok(response.ok(), selectedAnswer.error);
  assert.equal(selectedAnswer.context_mode, "selection");
  assert.equal(selectedAnswer.quoted_text, quote);
  assert.match(selectedAnswer.explanation, /独立/);
  await checkCitation(selectedAnswer, /独立/);

  await page.reload();
  await page.getByRole("button", { name:"历史问答" }).click();
  await page.locator("#qa-list .thread-turns").first().click();
  await page.locator("#qa-list .citation").filter({ hasText: selectedQuestion }).click();
  assert.equal(await page.locator("#chat-selection").isVisible(), false);
  await page.getByLabel("向阅读助手提问").fill("如果观测之间存在相关性，均值的方差还跟什么有关？");
  reply = page.waitForResponse(r => r.url().endsWith("/api/ask"), { timeout: 125000 });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  response = await reply;
  const followup = await response.json();
  assert.ok(response.ok(), followup.error);
  assert.equal(followup.selection_anchor_id, null);
  assert.match(followup.explanation, /协方差/);
  await checkCitation(followup, /协方差/);

  const blocks = Array.from({ length: 100 }, (_, i) =>
    `第 ${i + 1} 条记录。春季调查按周整理植被样方、河流取样和土壤温湿度。调查员每天收集野外仪器读数，月底再进行归档和审核。记录一般包含地形与观测日期。`);
  blocks.splice(72, 0, "北港补给站的启用口令是「蓝鹭七号」。");
  await dropFile(page, "野外调查手册.md", Buffer.from(blocks.join("\n\n")), "text/markdown");
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  const long = await ask("北港补给站的启用口令是什么？");
  assert.equal(long.context_mode, "retrieval");
  assert.match(long.explanation, /蓝鹭七号/);
  await checkCitation(long, /北港补给站.*蓝鹭七号/);

  await page.reload();
  await page.locator(".citation").filter({ hasText: "北港补给站的启用口令是什么？" }).click();
  assert.match(await page.locator("#chat-messages .chat-turn:last-child .chat-answer").textContent(), /蓝鹭七号/);
  await checkCitation(long, /蓝鹭七号/);

  const unknown = await ask("冰淇淋配方有没有香草粉？");
  assert.equal(unknown.context_mode, "retrieval");
  assert.match(unknown.explanation, /没有找到足以回答/);
  assert.doesNotMatch(unknown.explanation, /\[S\d+\]/);
  await page.close();
  console.log("通过：直接提问、跨页选区提问、刷新后沿用选区、引用回跳及缺少依据提示。");
}

async function checkCodeResearch(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
  await page.goto(base);
  await page.getByLabel("向阅读助手提问").waitFor();
  async function openCode(name, source, symbol, question, selected = symbol) {
    const ready = page.waitForResponse(r => r.url().endsWith("/api/parse") && r.request().postDataJSON().file_name === name);
    await dropFile(page, name, Buffer.from(source), "text/markdown");
    await ready;
    const start = await boundary(page, symbol, 0, ".flow-document p code");
    const end = await boundary(page, symbol, selected.length, ".flow-document p code");
    await dragBetween(page, start, end);
    await page.getByRole("button", { name: "问这里" }).click();
    await page.getByLabel("向阅读助手提问").fill(question);
    const sent = page.waitForResponse(r => r.url().endsWith("/api/ask"), { timeout: 145000 });
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const response = await sent;
    const data = await response.json();
    assert.ok(response.ok(), data.error);
    assert.equal(data.quoted_text, selected);
    assert.match(data.explanation, /是什么[\s\S]+在这段代码里/);
    return data;
  }

  const localText = [
    "# 工具调用记录", "", "下面的方法在执行搜索前记录工具调用。", "",
    "`monitor.report_tool` 会把工具名和输入参数记到事件列表。", "",
    ...Array.from({ length: 16 }, (_, i) => `第 ${i} 条补充说明与对象定义无关。\n`),
    "```python", "class LessonMonitor:", "    pass", "", "monitor = LessonMonitor()", "```",
  ].join("\n");
  const local = await openCode("调用记录.md", localText, "monitor.report_tool", "monitor是啥", "monitor.");
  assert.match(local.explanation, /LessonMonitor/);
  assert.deepEqual(local.web_sources, []);

  const localDocs = await openCode("配置说明.md", [
    "# 配置加载", "", "先导入解析入口。", "", "```python", "from json import loads", "```", "",
    "`loads` 把配置文本转换后存入 settings。", "",
    ...Array.from({ length: 16 }, (_, i) => `第 ${i} 条是配置格式的补充说明。\n`),
    "## 5.1 loads 的作用", "", "loads() 是把 JSON 文本解析为 Python 对象的函数。",
  ].join("\n"), "loads", "loads 是什么函数？");
  assert.deepEqual(localDocs.web_sources, []);
  const firstEvidence = page.waitForResponse(r => r.url().includes(`/api/citations/${localDocs.answer_id}/`));
  await page.locator("#chat-messages .chat-turn:last-child .chat-answer button.source-link").first().click();
  assert.match((await (await firstEvidence).json()).quoted_text, /把 JSON 文本解析为 Python 对象/);

  const docs = await openCode("配置文件读取.md",
    "# 读取本地配置\n\n```python\nimport json\nsettings = json.loads(config_text)\n```\n\n`json.loads` 把配置文本转换后存入 settings。\n",
    "json.loads", "json.loads 是什么函数？它在这里的作用是什么？能举个最小例子吗？");
  assert.match(docs.explanation, /举个例子/);
  assert.ok(docs.web_sources.some(source => new URL(source.url).hostname === "docs.python.org"));
  await page.locator("#chat-messages .chat-turn:last-child .chat-answer button.source-link").first().click();
  await page.locator("#details").waitFor();
  await page.reload();
  await page.locator(".citation").filter({ hasText: "能举个最小例子吗" }).click();
  assert.match(await page.locator("#chat-messages .chat-turn:last-child .chat-answer a.web-source").first().getAttribute("href"), /^https:\/\/docs.python.org\//);
  await page.close();
  console.log("通过：跨章节引用文档释义、定位代码定义、查阅官方文档及来源回跳。");
}

async function checkTodoLinks(browser, base, ask = false) {
  const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => console.error(error));
  await page.goto(base);
  await page.locator("#seam:not([disabled])").waitFor();
  const text = "# 待办定位\n\n😀工具调用和任务结果。\n\n进度上报会把工具调用和任务结果推给前端，便于用户了解任务进展。\n";
  const question = "任务结果上报给谁？";
  await dropFile(page, "待办定位.md", Buffer.from(text), "text/markdown");
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  await page.locator("#todo-input:not([disabled])").waitFor();
  const a = await boundary(page, "😀工具调用和任务结果。", 2, ".flow-document p");
  const b = await boundary(page, "😀工具调用和任务结果。", 12, ".flow-document p");
  await dragBetween(page, a, b);
  await page.locator("#add-selection-todo").click();
  assert.equal(await page.locator("#todo-selection-text").textContent(), "工具调用和任务结果。");
  await page.getByLabel("新增阅读待办").fill(question);
  await page.locator("#todo-form button").click();
  await page.locator("button.todo-text").filter({ hasText: question }).waitFor();
  assert.equal(await page.locator(".citation").count(), 0);
  if (ask) {
    const reply = page.waitForResponse(response => response.url().endsWith("/api/ask"), { timeout: 125000 });
    await page.getByRole("button", { name: `问助手：${question}`, exact: true }).click();
    const answer = await (await reply).json();
    assert.equal(answer.context_mode, "selection");
    assert.equal(answer.quoted_text, "工具调用和任务结果。");
    assert.match(answer.explanation, /前端/);
    await page.locator("#chat-messages .chat-turn:last-child .chat-answer .source-link").first().waitFor({ timeout: 125000 });
    assert.equal(await page.getByRole("checkbox", { name: question, exact: true }).isChecked(), false);
  }
  await page.getByRole("checkbox", { name: question, exact: true }).check();
  await page.reload();
  const todo = page.locator("button.todo-text").filter({ hasText: question });
  await todo.waitFor();
  assert.equal(await page.getByRole("checkbox", { name: question, exact: true }).isChecked(), true);
  async function jumpTodo() {
    const [sent] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/todo-source")), todo.click(),
    ]).catch(async error => {
      console.error("TODO jump", await page.locator("#status").textContent(), await todo.evaluate(node => node.outerHTML));
      await page.screenshot({ path: "/private/tmp/helpme-todo-local-failure.png" });
      throw error;
    });
    assert.ok(sent.ok());
    await page.locator("#details:not([hidden])").waitFor();
    assert.deepEqual(await page.evaluate(() => Array.from(CSS.highlights.get("citation"), range => range.toString())), ["工具调用和任务结果。"]);
  }
  await jumpTodo();
  await page.locator("#markdown-source").click();
  await page.locator("#markdown-text").fill("新增说明。\n\n" + text);
  await page.locator("#markdown-read").click();
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  await jumpTodo();
  assert.equal(await page.locator("#revision-notice").isVisible(), false);
  await page.locator("#markdown-source").click();
  await page.locator("#markdown-text").fill(text.replace("😀工具调用和任务结果。", "此段已经改写。"));
  await page.locator("#markdown-read").click();
  await page.getByText("Markdown 原文已就绪。", { exact: true }).waitFor();
  await jumpTodo();
  await page.locator("#revision-notice:not([hidden])").waitFor();
  await page.getByRole("button", { name: `删除待办 ${question}`, exact: true }).click();
  await todo.waitFor({ state: "detached" });
  assert.equal(await page.locator("#anchor-list .citation").count(), 0);
  await page.close();
  console.log("通过：本地划词 TODO、UTF-16 定位、完成状态恢复、新旧版原文回跳和删除。");
}

async function check() {
  const dir = await mkdtemp(path.join(tmpdir(), "helpme-pdf-"));
  const server = spawn("python3", ["reader.py", "--port", "0", "--db", path.join(dir, "test.db")], {
    cwd: path.resolve(__dirname, ".."), stdio: ["ignore", "pipe", "inherit"],
  });
  let browser;
  try {
    const lines = createInterface({ input: server.stdout });
    let first;
    for await (const line of lines) {
      if (line.startsWith("http://127.0.0.1:")) { first = line; break; }
    }
    lines.close();
    assert.ok(first, "本地测试服务未启动");
    browser = await chromium.launch();
    if (process.argv.includes("--rendering-only")) {
      await checkMarkdownRendering(browser, first.split(" ")[0]);
      return;
    }
    if (process.argv.includes("--todos-only")) {
      await checkTodoLinks(browser, first.split(" ")[0]);
      return;
    }
    const page = await browser.newPage({ viewport: { width: 1060, height: 720 } });
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => console.error(error));
    await page.goto(first.split(" ")[0]);
    await page.waitForFunction(() => !document.querySelector("#seam").disabled);
    const expected = "增加样本量可以降低均值估计的方差";
    for (const reverse of [false, true]) {
      await page.locator("#seam").click();
      const start = await boundary(page, "当样本独立时，增加样本量", 7);
      const end = await boundary(page, "可以降低均值估计的方差。", 11);
      const [a, b] = reverse ? [end, start] : [start, end];
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.mouse.move(b.x, b.y, { steps: 24 });
      await page.mouse.up();
      await page.locator("#save").click();
      await page.locator("#details").waitFor();
      const refs = page.locator(".citation");
      await page.waitForFunction(n => document.querySelectorAll(".citation").length === n, reverse ? 2 : 1);
      assert.ok((await refs.first().innerText()).includes(expected));
      await page.reload();
      await refs.first().waitFor();
      await page.locator("#reader").evaluate(el => { el.scrollTop = el.scrollHeight; });
      const before = await page.locator("#reader").evaluate(el => el.scrollTop);
      await refs.first().click();
      await page.locator("#details").waitFor();
      const data = await page.evaluate(() => ({
        text: Array.from(CSS.highlights.get("citation"), range => range.toString()),
        rows: [...document.querySelectorAll("#details tbody tr")].map(tr => Array.from(tr.cells, td => td.textContent)),
        scroll: document.querySelector("#reader").scrollTop,
      }));
      assert.deepEqual(data.text, ["增加样本量", "可以降低均值估计的方差"]);
      assert.deepEqual(data.rows.map(([p,,range]) => [p,range]), [["1","[7, 12)"], ["2","[0, 11)"]]);
      assert.ok(before > data.scroll, "点击引用应滚回第一处高亮");
      const screenshot = process.argv.slice(2).find(value => !value.startsWith("--"));
      if (!reverse && screenshot) await page.screenshot({ path: screenshot });
    }
    await checkImport(page, browser, first.split(" ")[0]);
    await checkFlowDocuments(browser, first.split(" ")[0], process.argv.includes("--explain"));
    await checkMarkdownRendering(browser, first.split(" ")[0]);
    await checkReadingTools(browser, first.split(" ")[0]);
    await checkTodoLinks(browser, first.split(" ")[0], process.argv.includes("--ask"));
    await checkMarkdownEditing(browser, first.split(" ")[0], process.argv.includes("--ask"));
    if (process.argv.includes("--explain")) await checkExplanation(browser, first.split(" ")[0]);
    if (process.argv.includes("--ask")) await checkDocumentQuestions(browser, first.split(" ")[0]);
    if (process.argv.includes("--research")) await checkCodeResearch(browser, first.split(" ")[0]);
    console.log("通过：PDF、Markdown、Word 导入，跨页或跨段划词，刷新后引用回跳及原件下载。");
  } finally {
    if (browser) await browser.close();
    server.kill();
    await rm(dir, { recursive: true, force: true });
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
