// Offline end-to-end test. Only the model response is substituted, including thread naming.
const { chromium, webkit } = require("playwright");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const assert = require("node:assert/strict");

const offline = `
import json, runpy
import explanation
def answer(messages, *args, **kwargs):
    payload = json.loads(messages[1]["content"])
    if "来源限制" in payload:
        info = payload["文档概况"]
        assert info["段落数"] > 0 and info["字符数"] > 0 and info["标题"]
        assert info["有选区"] == bool(payload["选区"])
        return json.dumps({"intent":"summarize", "target":"implicit", "原文":"不用",
                           "通用解释":True, "原文检索词":"", "网页检索词":""})
    if "当前文档" not in payload:
        return '{"标题":"阅读笔记"}'
    assert payload["原文要求"] == "必需"
    if payload["材料范围"] == "仅限选区":
        quote = "增加样本量可以降低均值估计的方差"
        assert payload["当前文档"][0]["原文"] == quote
        return json.dumps({"段落":[{"正文": "增大样本有助于降低方差。", "原文依据":[quote]}]})
    assert payload["材料范围"] == "全文"
    assert any("记录花期" in item["原文"] for item in payload["当前文档"])
    return '{"段落":[{"正文":"这篇观察笔记记录了植物的开花时间。","原文依据":["记录花期"]}]}'
explanation.api_key = lambda: "offline"
explanation.request_explanation = answer
runpy.run_path("reader.py", run_name="__main__")
`;

(async () => {
  const dir = await mkdtemp(join(tmpdir(), "hmr-nav-"));
  const server = spawn(".platform/agent-venv/bin/python", ["-B", "-c", offline, "--port", "0", "--db", join(dir, "test.db")],
    { cwd: join(__dirname, ".."), stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, DEEPSEEK_API_KEY: "", READER_AI_TRACE: "false" } });
  let browser;
  try {
    const lines = createInterface({ input: server.stdout });
    let url;
    for await (const line of lines) if (line.startsWith("http://127.0.0.1:")) { url = line.split(" ")[0]; break; }
    assert.ok(url);
    browser = await (process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium).launch({executablePath:process.env.READER_TEST_EXECUTABLE});
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(url);
    const tabs = page.locator(".document-tab");
    const active = name => tabs.locator('[aria-current="page"]').filter({hasText:name}).waitFor();
    const upload = (name, text) => page.locator("#pdf-file").setInputFiles({name, mimeType:"text/markdown", buffer:Buffer.from(text)});
    await active(".pdf");
    await page.getByRole("button",{name:"标记",exact:true}).click();
    await page.locator("#seam").click();
    await page.evaluate(() => {
      const runs = [...document.querySelectorAll(".textLayer span")];
      const first = runs.find(span => span.textContent.includes("当样本独立时，增加样本量")).firstChild;
      const last = runs.find(span => span.textContent.includes("可以降低均值估计的方差。")).firstChild;
      window.getSelection().setBaseAndExtent(first, 7, last, 11);
    });
    await page.locator("#ask-selection").click();
    await page.locator("#chat-question").fill("summarize");
    await page.locator("#chat-question").press("Enter");
    const source = page.locator(".chat-answer button.source-link").first();
    await source.hover();
    await page.locator("#citation-preview strong").filter({hasText:"第 1–2 页"}).waitFor();
    await source.click();
    await page.waitForFunction(() => CSS.highlights.has("citation"));
    assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("citation")].map(String)),
      ["增加样本量", "可以降低均值估计的方差"]);
    await upload("植物观察.md", "# 植物观察\n\n沿着溪岸记录花期，每周观察一次。\n\n## 春天\n\n迎春花在三月开放。");
    await active("植物观察.md");
    await upload("三月读书笔记.md", "# 三月读书笔记\n\n写下问题。");
    await active("三月读书笔记.md");
    await page.getByRole("button", {name:"关闭标签 植物观察.md"}).click();
    assert.equal(await tabs.count(), 2);
    await page.locator(".recent-trigger").click();
    await page.locator("#recent-documents button").filter({hasText:"植物观察"}).click();
    await active("植物观察.md");
    await page.reload();
    await active("植物观察.md");
    assert.equal(await tabs.count(), 3);
    await page.locator("#chat-question").fill("summarize");
    await page.locator("#chat-question").press("Enter");
    const link = page.locator(".chat-answer button.source-link").first();
    const tooltip = page.locator("#citation-preview");
    await link.hover();
    await tooltip.locator("mark").waitFor();
    assert.match(await tooltip.textContent(), /沿着溪岸记录花期，每周观察一次/);
    assert.equal(await page.evaluate(() => CSS.highlights.has("citation")), false);
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.READER_SCREENSHOT_DIR,"reader.png")});
    await page.keyboard.press("Escape");
    await tooltip.waitFor({state:"detached"});
    await page.mouse.move(10, 10);
    await page.route("**/api/citations/**", route => route.abort(), { times:1 });
    await page.keyboard.press("Tab");
    await link.focus();
    await tooltip.filter({hasText:"暂时无法预览"}).waitFor();
    await link.click();
    await page.waitForFunction(() => CSS.highlights.has("citation"));
    assert.equal(await page.evaluate(() => [...CSS.highlights.get("citation")].map(String).join("")), "沿着溪岸记录花期，每周观察一次。");
    await page.setViewportSize({width:390,height:844});
    await page.locator(".recent-trigger").click();
    await page.locator("#recent-documents button").first().waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.READER_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.READER_SCREENSHOT_DIR,"mobile.png")});
    await page.keyboard.press("Escape");
    await page.getByRole("button", {name:"关闭标签 植物观察.md"}).click();
    await active("三月读书笔记.md");
    assert.equal(await tabs.count(), 2);
    assert.deepEqual(errors, []);
    console.log("Local tabs, recent documents, summary evidence, hover preview and click jump OK");
  } finally {
    await browser?.close();
    server.kill();
    await rm(dir, { recursive:true, force:true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
