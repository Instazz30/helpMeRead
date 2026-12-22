// Run against an isolated development platform with the real snapshot parser.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { chromium, webkit } = require("playwright");
const { sequence, checkZoom } = require("../../tests/document-zoom.cjs");

async function check() {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch();
  const page = await browser.newPage({ baseURL: process.env.READER_JAVA_URL || "http://127.0.0.1:8080",
    viewport: { width: 390, height: 844 } });
  const api = page.request;
  const credentials = { email: `render-${randomUUID()}@example.invalid`, password: require("./invited.cjs").samplePassword() };
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  async function headers() {
    const csrf = await (await api.get("/api/v1/auth/csrf")).json();
    return { [csrf.headerName]: csrf.token, "X-Reader-Account": csrf.accountId || "" };
  }
  const text = [
    "# 版本发布", "", "```mermaid", "flowchart TD", " A[读入] --> B[解析]", " B --> C[显示]", "```", "",
    "```mermaid", sequence, "```", "",
    "- [x] 已验证", "- [ ] 待发布", "", "$$\\frac{1}{2}$$", "",
    "$$\\begin{matrix}1 & 2 \\\\ 3 & 4\\end{matrix}$$", "",
    "```mermaid", "graph LR", ' A["<img src=https://example.invalid/blocked>"] --> B', "```", "",
    await readFile(path.join(__dirname, "../../tests/fixtures/markdown-formats.md"), "utf8"),
  ].join("\n");
  let signedIn = false;
  try {
    await require("./invited.cjs").inviteApi(api, credentials, "图表测试");
    assert.ok((await api.post("/api/v1/auth/login", { headers: await headers(), form: { ...credentials, agreement: "v1" } })).ok());
    signedIn = true;
    const uploaded = await api.post("/api/v1/documents", { headers: await headers(),
      multipart: { file: { name: "sample.md", mimeType: "text/markdown", buffer: Buffer.from(text) } } });
    assert.equal(uploaded.status(), 201);
    const { id } = await uploaded.json();
    await page.route("https://example.invalid/**", route => { errors.push("external image"); return route.abort(); });
    await page.goto(`/read/${id}`);
    const reader = page.locator("#reader");
    const image = reader.locator(".diagram-output img").first();
    await image.waitFor();
    assert.ok(await image.evaluate(img => img.naturalHeight > 100));
    await reader.locator(".diagram-output img, .render-error").nth(9).waitFor();
    await checkZoom(page);
    assert.deepEqual(await reader.locator(".render-error").evaluateAll(list =>
      list.map(error => error.parentElement.querySelector("code").dataset.language)), []);
    assert.equal(await reader.locator(".data-output table").count(), 2);
    assert.equal(await reader.locator(".doc-table-scroll td").last().evaluate(td => getComputedStyle(td).textAlign), "right");
    assert.equal(await reader.locator("blockquote[data-alert]").count(), 2);
    assert.deepEqual(await reader.locator("kbd").allTextContents(), ["Ctrl", "S"]);
    await reader.locator("details summary").first().click();
    assert.ok(await reader.locator("details strong").isVisible());
    assert.ok(await reader.locator("details").last().evaluate(el => el.open));
    assert.deepEqual(await reader.locator(".inline-formula").allTextContents(), ["$E=mc^2$", "$x$"]);
    assert.equal(await reader.locator(".footnote-body").textContent(), "仅适用于境内订单。");
    await reader.locator("math mfrac").waitFor({ state: "attached" });
    assert.equal(await reader.locator("math mtr").count(), 2);
    assert.equal(await reader.locator("li input:disabled:checked").count(), 1);
    assert.equal(await reader.locator("li input:disabled:not(:checked)").count(), 1);
    assert.ok(await reader.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await reader.evaluate(node => { node.scrollTop = 0; });
    if (process.env.TEST_SCREENSHOT) await reader.screenshot({ path: process.env.TEST_SCREENSHOT });
    const { pages } = await (await api.get(`/api/v1/documents/${id}/reader/snapshot`)).json();
    assert.equal(pages.flat().filter(line => line.includes("读入")).length, 1);
    // Simulate opening a pre-upgrade snapshot without presentation hints.
    let legacy = false;
    await page.route("**/reader/snapshot?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      const flow = json.render_data.flow;
      delete flow.presentationVersion;
      function strip(node) {
        if (node.attrs) for (const key of ["data-task", "data-align", "data-extra", "data-formula"]) delete node.attrs[key];
        node.children?.forEach(strip);
      }
      flow.nodes.forEach(strip);
      legacy = true;
      await route.fulfill({ response, json });
    });
    await page.reload();
    await image.waitFor();
    assert.ok(legacy);
    assert.equal(await reader.locator("li input:disabled:checked").count(), 1);
    assert.equal(await reader.locator("details").count(), 2);
    await reader.locator(".show-source").first().click();
    assert.equal(await reader.locator("pre code").first().innerText(), pages.flat().find(line => line.includes("读入")));
    assert.deepEqual(errors, []);
    console.log(`${engine.name()} 通过资料库解析、窄屏渲染、刷新及原文一致性检查。`);
  } finally {
    if (signedIn) await api.delete("/api/v1/me", { headers: await headers(), data: { password: credentials.password } });
    await browser.close();
  }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
