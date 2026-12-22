// Only run against a disposable platform configured with a local assistant test double.
const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const path = require("node:path");

async function upload(page, name, buffer) {
  await page.goto("http://127.0.0.1:8080/library.html");
  await waitForLibraryContent(page);
  await page.locator("#file-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) }).locator(".document-link").click();
  await page.locator("#chat-send:not([disabled])").waitFor();
}

(async () => {
  const browser = await (process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium).launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "no-preference" });
  const password = require("./invited.cjs").samplePassword(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto("http://127.0.0.1:8080/library.html");
    await require("./invited.cjs").inviteForm(page, `threads-${randomUUID()}@example.invalid`, "对话测试", password);
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
    await waitForLibraryContent(page);
    page.setDefaultTimeout(8000);
    await upload(page, "上下文.md", Buffer.from("# 文档\n\njoin 用于拼接。\n\n每个会话独立使用 session_dir。"));
    const bar = page.locator(".conversation-bar"), panel = page.locator("#assistant");
    const turns = page.locator(".chat-turn[data-answer]");
    const input = page.locator("#chat-question");
    const button = name => page.getByRole("button", {name, exact:true});
    const save = async name => {
      if (process.env.READER_SCREENSHOT_DIR) await panel.screenshot({path:path.join(process.env.READER_SCREENSHOT_DIR, name+".png")});
    };
    async function ask(q) {
      const count = await turns.count();
      await input.fill(q);
      await input.press("Enter");
      await turns.nth(count).waitFor();
      await bar.locator("button:not(:disabled)").first().waitFor();
    }
    await ask("解释 session_dir");
    await ask("join 的作用");
    await input.fill("保留这份草稿");
    await turns.first().getByText("创建分支").click();
    const select = page.getByLabel("切换对话");
    await select.waitFor();
    assert.equal(await turns.count(),1);
    assert.equal(await input.inputValue(),"");
    const fork = await select.inputValue();
    await ask("还是没理解");
    assert.match(await turns.last().innerText(), /session_dir/);
    await page.waitForFunction(() => /session_dir/.test(document.querySelector(".thread-line option:checked").textContent));
    assert.match(await select.locator("option:checked").innerText(), /session_dir/);
    assert.doesNotMatch(await select.innerText(), /还是没理解|解释 session_dir/);
    await page.getByText("分支起点").waitFor();
    assert.doesNotMatch(await panel.innerText(),/join/);
    await save("thread-desktop");
    await button("返回原对话").click();
    assert.equal(await input.inputValue(),"保留这份草稿");
    assert.match(await turns.last().innerText(),/join/);
    await button("新建对话").click();
    await page.waitForFunction(() => document.querySelector(".thread-line select").options.length === 3);
    assert.equal(await turns.count(),0);
    await ask("还是没理解");
    assert.match(await turns.first().innerText(),/划选/);
    assert.doesNotMatch(await select.locator("option:checked").innerText(), /还是没理解/);
    await select.selectOption(fork);
    await button("学习偏好").click();
    const dialog = page.getByRole("dialog");
    for (const label of ["刚入门","打比方","简洁"]) await dialog.getByText(label,{exact:true}).click();
    if (process.env.READER_SCREENSHOT_DIR) await dialog.screenshot({path:path.join(process.env.READER_SCREENSHOT_DIR,"thread-prefs.png")});
    await page.route("**/reader/learning", r=>r.fulfill({status:503,json:{error:"保存失败"}}),{times:1});
    await button("保存偏好").click();
    await dialog.getByRole("alert").waitFor();
    await button("保存偏好").click();
    await dialog.waitFor({state:"hidden"});
    await page.reload();
    await select.waitFor();
    assert.equal(await select.inputValue(),fork);
    assert.equal(await turns.count(),2);
    await button("学习偏好").click();
    assert.ok(await dialog.getByRole("radio",{name:"打比方"}).isChecked());
    await button("恢复默认").click();
    await button("保存偏好").click();
    await dialog.waitFor({state:"hidden"});
    const tree = page.locator("#qa-list");
    await turns.last().getByText("创建分支").click();
    await page.waitForFunction(() => document.querySelector(".thread-line select").options.length === 4);
    await button("历史问答").click();
    assert.equal(await tree.locator(":scope > li").count(),2);
    assert.equal(await tree.locator("li li li").count(),1);
    await tree.locator("li li li .thread-title").filter({hasText:"session_dir"}).waitFor();
    const main = tree.locator('[data-thread="0"] > .thread-row');
    const branch = tree.locator('[data-thread="' + fork + '"] > .thread-row');
    assert.match(await branch.locator(".thread-title").textContent(), /session_dir/);
    assert.doesNotMatch(await tree.innerText(), /还是没理解|解释 session_dir/);
    await main.locator(".tree-toggle").click();
    assert.equal(await tree.locator("li li").count(),0);
    await main.locator(".tree-toggle").click();
    await branch.getByTitle("重命名").click();
    await page.getByLabel("对话名称").fill("讨论同名文件");
    await button("保存").click();
    await dialog.waitFor({state:"hidden"});
    assert.equal(await branch.locator(".thread-title").textContent(),"讨论同名文件");
    await save("history-tree");
    await page.setViewportSize({width:390,height:844});
    await page.locator('#toggle-assistant[aria-expanded="false"]').click();
    await tree.waitFor();
    await save("history-mobile");
    assert.ok(await tree.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.setViewportSize({width:1440,height:1000});
    await page.reload();
    await button("历史问答").click();
    assert.equal(await branch.locator(".thread-title").textContent(),"讨论同名文件");
    await branch.getByTitle("删除对话").click();
    await button("取消").click();
    await branch.getByTitle("删除对话").click();
    await page.route(url => url.pathname.endsWith("/reader/threads/"+fork),r=>r.fulfill({status:409,json:{error:"有新问答，请刷新"}}),{times:1});
    await button("确认删除").click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await tree.locator("li li li").count(),1);
    await button("确认删除").click();
    await dialog.waitFor({state:"hidden"});
    assert.equal(await tree.locator("li li").count(),0);
    assert.equal(await tree.locator(":scope > li").count(),3);
    await tree.locator('[aria-current="true"]').click();
    assert.equal(await turns.count(),2);
    assert.match(await turns.first().innerText(),/session_dir/);

    async function selectText(text) {
      await page.evaluate(value => {
        const reader = document.querySelector("#reader");
        const walker = document.createTreeWalker(reader,NodeFilter.SHOW_TEXT);
        let node; while ((node = walker.nextNode()) && !node.data.includes(value)) {}
        const range = new Range(), index = node.data.indexOf(value);
        range.setStart(node,index); range.setEnd(node,index+value.length);
        getSelection().removeAllRanges(); getSelection().addRange(range);
        reader.dispatchEvent(new PointerEvent("pointerup",{bubbles:true}));
      },text);
      await page.locator("#selection-menu:not([hidden])").waitFor();
    }
    await selectText("session_dir");
    assert.equal(await page.locator("#chat-selection").isVisible(),false);
    await button("问这里").click();
    assert.equal(await page.locator("#chat-selection-text").innerText(),"session_dir");
    await selectText("join");
    assert.equal(await page.locator("#chat-selection-text").innerText(),"session_dir");
    await page.route("**/reader/ask", async route => {
      await page.waitForTimeout(500);
      await route.fulfill({json:{answer_id:99001,question:"解释这段原文",quoted_text:"join",explanation:"拼接。"}});
    },{times:1});
    await button("解释").click();
    await page.locator('#chat-selection-text').filter({hasText:"join"}).waitFor();
    await turns.last().getByText("拼接。").waitFor();
    assert.equal(await page.locator("#chat-selection").isVisible(),false);
    await upload(page, "其他.md", Buffer.from("# 其他文档"));
    assert.equal(await turns.count(),0);
    await button("历史问答").click();
    assert.equal(await tree.locator("li").count(),0);
    await button("返回对话").click();
    await page.setViewportSize({width:390,height:844});
    await page.locator('#toggle-assistant[aria-expanded="false"]').click();
    await bar.waitFor();
    await save("thread-mobile");
    assert.ok(await bar.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.deepEqual(errors,[]);
    console.log("对话新建、分支截止位置、独立草稿、刷新、偏好保存失败和重试、窄屏通过");
  } catch (err) {
    console.error(errors,await page.locator("#assistant").innerText({timeout:1000}).catch(()=>""));
    throw err;
  } finally { await browser.close(); }
})();
