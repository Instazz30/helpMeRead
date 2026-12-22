// Run with isolated hmrstage* MySQL, loopback mailbox and a dedicated test server.
const assert = require("node:assert/strict");
const {chromium, webkit} = require("playwright");
const {execFileSync} = require("node:child_process");
const {join} = require("node:path");
const url = process.env.READER_TEST_URL;
const browserName = process.env.READER_TEST_ENGINE || "chromium";
const python = (program,input="")=>execFileSync("python3",["-B","-c",program],{cwd:__dirname,input,encoding:"utf8"}).trim();
const fixture = () => JSON.parse(python(`
from management import *
configure()
directory()
staff,reader=User(),User()
refs=[str(uuid4()),str(uuid4())]
first=sql("SELECT initialized FROM admin_policy")=="0"
_,code=operate("bootstrap" if first else "successor",staff.uid,[] if first else refs)
print(json.dumps([staff.email,staff.password,code,reader.number,staff.uid]))
`));
const otp = (secret,step) => python("from management import otp; print(otp(input(),"+step+"))",secret);
async function bounded(promise) {
  let timeout;
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(Error("Timed out waiting for delayed management response")),9500);
    })]);
  } finally {clearTimeout(timeout);}
}
async function run(){
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
  const browser=browserName==="webkit" ? await webkit.launch({executablePath:process.env.READER_TEST_WEBKIT}) :
    await chromium.launch({executablePath:process.env.READER_TEST_CHROME});
  try {
    const context=await browser.newContext({viewport:{width:1280,height:850},reducedMotion:"reduce"});
    context.setDefaultTimeout(9500);
    let page=await context.newPage();
    page.setDefaultTimeout(9500);
    const errors=[];
    context.on("weberror", e=>errors.push(e.error().name));
    async function otherDesk() {
      const tab=await context.newPage();
      await tab.goto(url+"/");
      for (const name of ["账户","账户与安全","管理模式"])
        await tab.getByRole("button",{name:new RegExp("^"+name+(name==="账户"?"$":""))}).click();
      await tab.getByLabel("读者号或完整邮箱").fill(number);
      await tab.getByRole("button",{name:"精确查询"}).click();
      await tab.getByText(/已验证 · \d+ 个登录/).waitFor();
      return tab;
    }
    const click = name=>page.getByRole("button",{name,exact:true}).click();
    const fill = (name,value)=>page.getByLabel(name,{exact:true}).fill(value);
    const wait = text=>page.getByText(text).first().waitFor();
    const capture = async name=>{
      assert.ok(await page.evaluate(()=>document.querySelector(".account-content").scrollWidth<=document.querySelector(".account-content").clientWidth+1));
      if (process.env.READER_SCREENSHOT_DIR)
        await page.screenshot({path:join(process.env.READER_SCREENSHOT_DIR,browserName+"-"+name+".png")});
    };
    async function bind([email,password,token]) {
      await page.goto(url+"/#login");
      await fill("邮箱",email);
      await fill("密码",password); await page.locator('input[name="agreement"]').check();
      await click("登录");
      await click("账户");
      await click("账户与安全");
      await page.getByRole("button",{name:/^管理模式/}).click();
      await fill("当前密码",password);
      await fill("部署绑定凭证",token);
      const setupRoute=async route=>{
        const response=await route.fetch();
        await page.context().setOffline(true);
        await route.fulfill({response});
      };
      await page.route("**/api/v1/admin/action",setupRoute,{times:1});
      await click("绑定验证器");
      await wait("正在核对管理权限…");
      assert.equal(await page.locator(".desk-result code").first().isVisible(),false);
      await page.context().setOffline(false);
      await page.locator(".desk-result code").first().waitFor();
      await page.context().setOffline(true);
      await page.locator(".desk-result code").first().waitFor({state:"hidden"});
      await page.context().setOffline(false);
      await page.locator(".desk-result code").first().waitFor();
      const [secret,backup]=await page.locator(".desk-result code").allTextContents();
      await fill("当前密码",password);
      await fill("一次性恢复码",backup);
      await fill("验证器动态码",otp(secret,-1));
      await click("确认绑定");
      await wait(/绑定成功/);
      await fill("当前密码",password);
      await fill("验证器动态码",otp(secret,0));
      await click("进入管理模式");
      return secret;
    }
    const staff=fixture();
    const [,password,,number]=staff;
    const secret=await bind(staff);
    // Simulate the production reader response in the local UI without giving it any management metadata.
    const personal=await context.newPage();
    await personal.route("**/api/v1/me/security",async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),management:{}}});
    });
    await personal.goto(url+"/");
    for (const name of ["账户","账户与安全"])
      await personal.getByRole("button",{name,exact:true}).click();
    await personal.getByRole("button",{name:/^修改密码/}).click();
    await personal.getByLabel("验证器动态码",{exact:true}).waitFor();
    await personal.getByRole("button",{name:/返回/}).click();
    assert.equal(await personal.getByRole("button",{name:/^管理模式/}).count(),0);
    await personal.close();
    await page.bringToFront();
    await fill("读者号或完整邮箱",number);
    await click("精确查询");
    await wait(/已验证 · 1 个登录/);
    await capture("management");
    await click("冻结账户");
    await wait("确认冻结账户");
    await wait(/全部登录将退出，在途问答会停止/);
    const cancelled=await page.locator(".desk-result code").innerText();
    await click("取消");
    await page.setViewportSize({width:390,height:844});
    await click("冻结账户");
    assert.notEqual(await page.locator(".desk-result code").innerText(),cancelled);
    await capture("confirm");
    await click("确认执行");
    await wait(/已完成冻结账户/);
    await fill("读者号或完整邮箱",number);
    await click("精确查询");
    await click("解冻账户");
    await click("确认执行");
    await wait(/已完成解冻账户/);
    await fill("读者号或完整邮箱",number);
    await click("精确查询");
    await page.getByText("授予管理资格",{exact:true}).click();
    await click("邀请管理员");
    await wait(/客服，任期从邀请起算 30 天/);
    await wait(/可查找读者、发送找回邮件和查看解析状态/);
    await click("取消");
    await page.getByText("调整额度",{exact:true}).click();
    await fill("存储（MB）","2");
    await click("核对额度");
    await wait(/存储 \d+ → 2 MB/);
    await wait(/7 天后按平台默认值执行/);
    await capture("quota");
    await click("取消");

    // Commit the request but withhold its response past the real client timeout.
    let sent=0, receipt, receivedKey;
    const releaseWrite=Promise.withResolvers();
    const drop=async route=>{
      if (route.request().postDataJSON().action!=="openCase") return route.continue();
      sent++;
      receivedKey=route.request().headers()["idempotency-key"];
      const response=await route.fetch();
      receipt=(await response.json()).receipt;
      await releaseWrite.promise;
      await route.abort().catch(()=>{});
    };
    await page.route("**/api/v1/admin/action",drop);
    await click("新建事件");
    const id=await page.locator(".desk-result code").innerText();
    await page.getByRole("button",{name:"确认执行"}).evaluate(button=>{button.click();button.click();});
    try {
      await page.getByText(/未收到执行结果/).waitFor({timeout:18500});
      assert.equal(receivedKey,id);
      assert.ok(receipt);
      assert.equal(sent,1);
      assert.equal(await page.locator(".desk-result code").innerText(),id);
      await capture("timeout");
    } finally {releaseWrite.resolve();}
    await page.reload();
    await click("账户");
    await click("账户与安全");
    await page.getByRole("button",{name:/^管理模式/}).click();
    await click("核对结果");
    await wait("已完成 · 新建事件");
    assert.deepEqual(await page.locator(".desk-result code").allTextContents(),[id,receipt]);
    await capture("result");
    await fill("操作编号",cancelled);
    await click("查询");
    await wait(/当前任期内暂未查到结果/);
    await fill("操作编号",id);
    await click("查询");
    await wait(receipt);
    assert.equal(sent,1);
    await page.unroute("**/api/v1/admin/action",drop);
    // No request reached the service. Clearing the reminder cannot run the action.
    await click("查找读者");
    await fill("读者号或完整邮箱",number);
    await click("精确查询");
    await click("新建事件");
    const lost=await page.locator(".desk-result code").innerText();
    const lostRoute=route=>route.request().postDataJSON().action==="openCase"?route.abort():route.continue();
    await page.route("**/api/v1/admin/action",lostRoute);
    await click("确认执行");
    await wait(/未收到执行结果/);
    await page.unroute("**/api/v1/admin/action",lostRoute);
    await click("核对结果");
    await wait(/当前任期内暂未查到结果/);
    assert.equal(await page.getByLabel("操作编号").inputValue(),lost);
    await click("已人工核对，移除本页提醒");
    await wait(/已移除此标签页的提醒/);
    await fill("操作编号",lost);
    await click("查询");
    await wait(/当前任期内暂未查到结果/);
    assert.equal(await page.getByRole("button",{name:"已人工核对，移除本页提醒"}).count(),0);
    console.log(browserName+" D2.3 impact, double click, timeout, refresh and read-only reconciliation passed");
    await click("用量与开关");
    await click("查询");
    await wait(/总存储/);
    await capture("usage");
    await click("操作审计");
    await click("查询");
    await page.locator(".desk-record").filter({hasText:"操作人"}).first().waitFor();
    const other=await otherDesk();
    // A lookup that already returned on the server must not repopulate a locked tab.
    const delayed=Promise.withResolvers(), release=Promise.withResolvers(), finished=Promise.withResolvers();
    await other.route("**/api/v1/admin/action",async route=>{
      if (route.request().postDataJSON().action!=="lookup") return route.continue();
      const response=await route.fetch();
      delayed.resolve();
      await bounded(release.promise);
      try { await route.fulfill({response}); } finally { finished.resolve(); }
    });
    await other.getByRole("button",{name:"精确查询"}).click();
    try {
      await bounded(delayed.promise);
      await page.bringToFront();
      // A focus probe after the server has committed leave must not cancel the exit notification.
      let statusRaced=false;
      await page.route("**/api/v1/admin/action", async route=>{
        if (route.request().postDataJSON().action!=="leave") return route.continue();
        const response=await route.fetch();
        const probe=page.waitForRequest(r=>r.url().endsWith("/admin/action") &&
          r.postDataJSON()?.action==="status",{timeout:500}).catch(e=>{
          if(e.name!=="TimeoutError") throw e;
        });
        await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
        statusRaced=Boolean(await probe);
        await route.fulfill({response});
      });
      await click("退出管理模式");
      await wait("已退出当前管理模式。");
      assert.equal(statusRaced,false,"status raced the pending leave");
    } finally {release.resolve();}
    await bounded(finished.promise);
    await other.bringToFront();
    await other.getByRole("button",{name:"进入管理模式"}).waitFor();
    assert.equal(await other.locator(".desk-result,.desk-record").count(),0);
    await other.close();

    await page.getByRole("button",{name:/^管理模式/}).click();
    await fill("当前密码",password);
    await fill("验证器动态码",otp(secret,1));
    await click("进入管理模式");
    await page.getByLabel("读者号或完整邮箱").waitFor();
    const offline=await otherDesk();
    await context.setOffline(true);
    await offline.locator(".desk-result").waitFor({state:"detached"});
    await context.setOffline(false);
    await offline.getByRole("button",{name:"进入管理模式"}).waitFor();
    assert.equal(await offline.locator(".desk-result,.desk-record").count(),0);
    await offline.close();

    const last=await otherDesk();
    const control=await otherDesk();
    await control.setViewportSize({width:390,height:844});
    await control.getByRole("button",{name:"退出所有管理设备"}).click();
    if (process.env.READER_SCREENSHOT_DIR)
      await control.screenshot({path:join(process.env.READER_SCREENSHOT_DIR,browserName+"-leave-all.png")});
    await control.getByRole("button",{name:"确认退出"}).click();
    await control.getByRole("button",{name:/登录设备/}).waitFor();
    await last.bringToFront();
    await last.getByRole("button",{name:"进入管理模式"}).waitFor();
    assert.equal(await last.locator(".desk-result,.desk-record").count(),0);
    assert.ok((await context.request.get(url+"/api/v1/me")).ok());
    await context.close();

    // A separate synthetic administrator starts with a six-minute-old management mode.
    const second=fixture();
    const [,pass,,target,uid]=second;
    page=await browser.newPage();
    page.setDefaultTimeout(9500);
    page.on("pageerror",e=>errors.push(e.name));
    let firstEntry=true;
    await page.route("**/api/v1/admin/action",async route=>{
      if (!firstEntry || route.request().postDataJSON().action!=="enter") return route.continue();
      firstEntry=false;
      const response=await route.fetch();
      python(`from management import *
from uuid import UUID
uid=UUID(input())
sql(f"UPDATE admin_modes SET started=UTC_TIMESTAMP()-INTERVAL 6 MINUTE WHERE user_id='{uid}'")`,uid);
      await route.fulfill({response});
    });
    const factor=await bind(second);
    await fill("读者号或完整邮箱",target);
    await click("精确查询");
    await click("冻结账户");
    await click("确认执行");
    await wait(/敏感操作需要重新验证/);
    await fill("当前密码",pass);
    await fill("验证器动态码",otp(factor,1));
    await click("进入管理模式");
    await page.getByLabel("读者号或完整邮箱").waitFor();
    assert.equal(await page.locator(".desk-result").count(),0);
    await fill("读者号或完整邮箱",target);
    await click("精确查询");
    await wait(/已验证 · 1 个登录/);
    python(`from management import *
configure()
operate("revoke",input(),[str(uuid4()),str(uuid4())])`,uid);
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await wait(/当前账户已无可用的管理资格/);
    await page.getByRole("button",{name:/登录设备/}).waitFor();
    assert.equal(await page.getByRole("button",{name:/^管理模式/}).count(),0);
    assert.equal(await page.locator(".desk-result,.desk-record").count(),0);
    assert.ok((await page.request.get(url+"/api/v1/me")).ok());
    assert.deepEqual(errors,[]);
    console.log(browserName+" desktop/mobile MFA, cross-tab exits, delayed lookup, offline, re-auth and revocation passed");
  } finally { await browser.close(); }
}
run().catch(e=>{console.error(e.message.split("\n").slice(0,3).join("\n"));process.exitCode=1;});
