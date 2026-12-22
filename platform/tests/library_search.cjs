const { markAndRevisit } = require("./mark-and-revisit.cjs");
const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const base = "http://127.0.0.1:8080";
async function api(page, method, url, body) {
  return page.evaluate(async ({method,url,body}) => {
    const csrf=await fetch("/api/v1/auth/csrf").then(r=>r.json());
    const response=await fetch("/api/v1"+url,{method,headers:{"Content-Type":"application/json",[csrf.headerName]:csrf.token, "X-Reader-Account": csrf.accountId || ""},body:body===undefined?undefined:JSON.stringify(body)});
    const result=await response.json();if(!response.ok)throw new Error(result.error||"请求失败");return result;
  },{method,url,body});
}
async function ready(page) {
  await page.locator("#chat-send:not([disabled])").waitFor({state:"attached",timeout:60000});
  await page.waitForFunction(()=>document.querySelector("#progress-sync").hidden||document.querySelector("#progress-sync").textContent!=="正在读取阅读进度…");
}
async function library(page) { await page.goto(base + "/library.html");await waitForLibraryContent(page); }
async function upload(page,name,buffer) {
  await library(page);await page.locator("#file-input").setInputFiles({name,mimeType:"application/octet-stream",buffer});
  const row=page.locator("article").filter({has:page.getByRole("heading",{name,exact:true})});await row.waitFor();
  const id=(await row.locator(".document-link").getAttribute("href")).split("/").pop();
  let snapshot;
  for(let attempt=0;attempt<120;attempt++) {
    snapshot=await api(page,"GET",`/documents/${id}/reader/snapshot`);if(snapshot.state==="ready")break;await page.waitForTimeout(200);
  }
  assert.equal(snapshot.state,"ready");return {id,snapshot};
}
async function search(page,query) {
  const response=page.waitForResponse(r=>r.url().includes("/api/v1/documents?")&&new URL(r.url()).searchParams.get("q")===query);
  const search = page.getByRole("searchbox");
  if (!await search.isVisible()) await page.getByRole("button", { name: "搜索", exact: true }).click();
  await search.fill(query);assert.equal((await response).status(),200);
  if((await api(page,"GET","/documents?"+new URLSearchParams({q:query}))).length) await page.locator("#documents article").first().waitFor();
}
async function openHit(page,query,index=0) {
  const response=page.waitForResponse(r=>r.url().includes("/reader/search-hit?"));
  await page.locator(".body-hit").nth(index).click();assert.equal((await response).status(),200);
  await ready(page);
  await page.waitForFunction(query=>[...(CSS.highlights.get("citation")||[])].map(range=>range.toString()).join("").toLowerCase()===query.toLowerCase(),query);
  const visible=await page.evaluate(()=>{
    const range=[...(CSS.highlights.get("citation")||[])][0],reader=document.querySelector("#reader");
    const rect=range.getBoundingClientRect(),box=reader.getBoundingClientRect();return rect.bottom>box.top&&rect.top<box.bottom;
  });assert.equal(visible,true,"命中文字应在阅读区中可见");
}
async function saveMarkdown(page,doc,version,text) {
  await page.evaluate(async({doc,version,text})=>{
    const csrf=await fetch("/api/v1/auth/csrf").then(r=>r.json()),form=new FormData();
    form.set("file",new File([text],"工具实践.md",{type:"text/markdown"}));form.set("baseVersion",version);
    const response=await fetch(`/api/v1/documents/${doc}/reader/save`,{method:"POST",headers:{[csrf.headerName]:csrf.token, "X-Reader-Account": csrf.accountId || ""},body:form});
    if(!response.ok)throw new Error("保存失败");
  },{doc,version,text});
  for(let i=0;i<120;i++){const snapshot=await api(page,"GET",`/documents/${doc}/reader/snapshot`);if(snapshot.state==="ready")return snapshot;await page.waitForTimeout(200);}
  throw new Error("新版解析未完成");
}

(async()=>{
  const engine=process.env.READER_TEST_BROWSER==="webkit"?"webkit":"chromium";
  const browser=await(engine==="webkit"?webkit:chromium).launch();const contexts=[],accounts=[],errors=[];
  const email=`search-ui-${randomUUID()}@example.invalid`,password=require("./invited.cjs").samplePassword();
  async function device(width,height,mobile=false){const ctx=await browser.newContext({viewport:{width,height},isMobile:mobile,hasTouch:mobile});contexts.push(ctx);const p=await ctx.newPage();p.on("pageerror",e=>errors.push(e.message));return p;}
  async function register(p,address){await p.goto(base + "/library.html");await require("./invited.cjs").inviteForm(p, address, "全文阅读测试", password);await p.getByRole("button",{name:"创建账号",exact:true}).click();await waitForLibraryContent(p);accounts.push(p);}
  async function login(p){await p.goto(base + "/library.html");await p.getByLabel("邮箱").fill(email);await p.getByLabel("密码",{exact:true}).fill(password); await p.locator('input[name="agreement"]').check();await p.getByRole("button",{name:"登录",exact:true}).click();await waitForLibraryContent(p);}
  async function screenshot(p,name){assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);if(process.env.READER_SCREENSHOT_DIR)await p.screenshot({path:`${process.env.READER_SCREENSHOT_DIR}/library-search-${engine}-${name}.png`,fullPage:true});}
  const page=await device(1440,1000);
  try {
    await register(page,email);
    const filler=Array.from({length:85},(_,i)=>`阅读记录 ${i+1}：${"文档需要保留版本、原文和引用位置。".repeat(7)}`).join("\n\n");
    const text="# 工具实践\n\n前缀😀这里使用 **monitor** 作为通知对象。\n\n## 1 阅读记录\n\n"+filler
      +"\n\n## 5 进度上报\n\n### 5.1 为什么工具里要调用 monitor\n\nmonitor 的作用是把工具调用、子智能体调用和任务结果推给前端。\n\n星河参数为 731。\n\n## 6 其他记录\n\n"+filler+"\n\n## 10 结束\n\n结束标记：这份文档已读到这里。";
    const doc=await upload(page,"工具实践.md",Buffer.from(text));
    await page.goto(base+`/read/${doc.id}`);await ready(page);
    const saved=page.waitForResponse(r=>r.url().endsWith("/reader/progress")&&r.request().method()==="POST");
    await page.evaluate(()=>{const reader=document.querySelector("#reader");reader.dispatchEvent(new WheelEvent("wheel",{bubbles:true,deltaY:1}));reader.scrollTop=reader.scrollHeight;});await saved;
    await library(page);await search(page,"子智能体调用");await page.locator(".body-hit mark").filter({hasText:"子智能体调用"}).waitFor();
    await page.locator(".hit-location").filter({hasText:"5.1"}).waitFor();assert.equal(await page.locator("#documents article").count(),1);
    await screenshot(page,"desktop");
    await page.route("**/reader/progress?parse=*",async route=>{const response=await route.fetch();await new Promise(resolve=>setTimeout(resolve,800));await route.fulfill({response});});
    await openHit(page,"子智能体调用");await page.waitForTimeout(1100);
    assert.equal(await page.evaluate(()=>[...(CSS.highlights.get("citation")||[])].map(range=>range.toString()).join("")),"子智能体调用");
    await page.unroute("**/reader/progress?parse=*");
    assert.match(page.url(),/searchParse=/);await page.reload();await ready(page);
    await page.waitForFunction(()=>[...(CSS.highlights.get("citation")||[])].map(range=>range.toString()).join("")==="子智能体调用");

    const phone=await device(390,844,true);await login(phone);await search(phone,"使用 monitor");
    await phone.locator(".body-hit mark").filter({hasText:"使用 monitor"}).waitFor();await screenshot(phone,"mobile");
    await openHit(phone,"使用 monitor");assert.equal(await phone.evaluate(()=>(CSS.highlights.get("citation")||new Set()).size),2);
    const tablet=await device(1024,1366,true);await login(tablet);await search(tablet,"子智能体调用");
    await tablet.locator(".body-hit").first().waitFor();await screenshot(tablet,"tablet");await openHit(tablet,"子智能体调用");
    // Search navigation and subsequent normal selection use the same canonical text nodes.
    await tablet.evaluate(()=>{const range=[...CSS.highlights.get("citation")][0].cloneRange();window.getSelection().removeAllRanges();window.getSelection().addRange(range);document.querySelector("#reader").dispatchEvent(new PointerEvent("pointerup",{bubbles:true}));});
    await markAndRevisit(tablet, "子智能体调用");

    const pdf=await upload(page,"河岸.pdf",await readFile(path.resolve(__dirname,"../../tests/fixtures/field-notes.pdf")));
    await search(page,"沿着河岸");await openHit(page,"沿着河岸");assert.ok(await page.locator('#details tbody tr td:first-child').evaluateAll(nodes=>nodes.every(node=>node.textContent==="2")));
    await library(phone);await search(phone,"沿着河岸");await openHit(phone,"沿着河岸");
    const word=await upload(page,"规则.docx",await readFile(path.resolve(__dirname,"../../tests/fixtures/admission-rules.docx")));
    const wordQuery=word.snapshot.pages.flat().find(value=>value.trim().length>=10).trim().slice(1,7);
    await search(page,wordQuery);await openHit(page,wordQuery);
    await upload(page,"安全文本.md",Buffer.from("# 安全文本\n\n```html\n<img src=x onerror=window.searchInjected=1>\n```"));
    await search(page,"<img");await page.locator(".body-hit mark").filter({hasText:"<img"}).waitFor();
    assert.equal(await page.locator(".body-hit img").count(),0);assert.equal(await page.evaluate(()=>window.searchInjected),undefined);await openHit(page,"<img");

    await library(page);await search(page,"星河参数");const oldLink=await page.locator(".body-hit").first().getAttribute("href");
    const newer=await saveMarkdown(page,doc.id,doc.snapshot.version_id,"# 新版\n\n原文已经重写。");
    await page.goto(base+oldLink);await ready(page);await page.locator("#revision-notice:not([hidden])").waitFor();
    await page.waitForFunction(()=>[...CSS.highlights.get("citation")].map(r=>r.toString()).join("")==="星河参数");
    await page.locator("#latest-version").click();await ready(page);await page.getByText("原文已经重写。",{exact:true}).waitFor();
    await library(page);await search(page,"星河参数");await page.getByText("没有找到匹配的文档。",{exact:true}).waitFor();

    const other=await device(390,844,true);await register(other,`search-other-${randomUUID()}@example.invalid`);
    await upload(other,"自己的资料.md",Buffer.from("# 私有文档\n\n此账号独有的雪山令牌为 945。"));
    await search(other,"子智能体调用");await other.getByText("没有找到匹配的文档。",{exact:true}).waitFor();
    await library(page);await search(page,"雪山令牌");await page.getByText("没有找到匹配的文档。",{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
    console.log("通过资料库正文片段和标记、章节标签、搜索导航优先、刷新恢复、UTF-16跨节点高亮及划词保存高光。");
    console.log("通过电脑/手机/平板布局、PDF页码与Word原文定位、历史搜索链接版本保护、片段HTML安全及账号隔离。");
  } catch(error){await screenshot(page,"failure").catch(()=>{});throw error;}
  finally {for(const p of accounts.reverse())await api(p,"DELETE","/me",{password}).catch(()=>{});await Promise.all(contexts.map(ctx=>ctx.close()));await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
