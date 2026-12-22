const {chromium}=require("playwright");
const assert=require("node:assert/strict");
const {execFileSync}=require("node:child_process");
const {join}=require("node:path");
const f=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
const otp=()=>execFileSync("python3",["-B","-c","from management import otp; print(otp(input()))"],
  {cwd:__dirname,input:f.secret,encoding:"utf8"}).trim();
const click=(p,name)=>p.getByRole("button",{name,exact:true}).click();
const fill=(p,name,value)=>p.getByLabel(name,{exact:true}).fill(value);
const wait=(p,name)=>p.getByRole("button",{name,exact:true}).waitFor();
const login=async(p,email,password)=>{
  await fill(p,"邮箱",email);
  await fill(p,"密码",password);
  await click(p,"登录");
};
async function capture(page,name){
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if (process.env.READER_SCREENSHOT_DIR)
    await page.screenshot({path:join(process.env.READER_SCREENSHOT_DIR,"private-"+name+".png")});
}
async function run(){
  const browser=await chromium.launch({proxy:{server:f.proxy},executablePath:process.env.READER_TEST_CHROME});
  try {
    const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1200,height:800}});
    context.setDefaultTimeout(7500);
    const errors=[], resources=[];
    context.on("weberror",e=>errors.push(e.error().name));
    context.on("request",r=>{
      const url=new URL(r.url());
      if (url.origin===f.private) resources.push(url.pathname);
    });
    const pub=await context.newPage();
    await pub.goto(f.public+"/#login");
    await login(pub,f.email,f.password);
    await click(pub,"账户");
    await click(pub,"账户与安全");
    await pub.getByRole("button",{name:/^修改密码/}).waitFor();
    assert.equal(await pub.getByRole("button",{name:/管理模式/}).count(),0);
    const page=await context.newPage();
    await page.goto(f.private+"/");
    await wait(page,"登录");
    await capture(page,"login");
    await login(page,f.ordinary,f.ordinaryPassword);
    await page.getByText(/登录未通过/).waitFor();
    await login(page,f.email,f.password);
    await wait(page,"进入管理模式");
    await capture(page,"factor");
    await fill(page,"当前密码",f.password);
    await fill(page,"验证器动态码",otp());
    await click(page,"进入管理模式");
    await wait(page,"精确查询");
    await capture(page,"desk");
    await fill(page,"读者号或完整邮箱",f.reader);
    await click(page,"精确查询");
    await wait(page,"冻结账户");
    await page.setViewportSize({width:390,height:844});
    await capture(page,"mobile");
    await click(page,"冻结账户");
    await wait(page,"确认执行");
    await click(page,"取消");
    await page.reload();
    await wait(page,"精确查询");
    const peer=await context.newPage();
    await peer.goto(f.private+"/");
    await wait(peer,"精确查询");
    // Hold a background poll until logout commits, then deliver the stale 401 before the successful exit.
    await page.bringToFront();
    await wait(page,"精确查询");
    const action="**/api/v1/admin/action";
    let release,held,released=false;
    const delayed=new Promise(resolve=>{held=resolve;});
    await page.route(action,async route=>{
      const name=route.request().postDataJSON().action;
      if (name==="status") {
        release=()=>route.fulfill({status:401,json:{error:"登录已失效"}});
        held();
      } else if(name==="leave"){
        const response=await route.fetch();
        await release();
        released=true;
        await route.fulfill({response});
      } else await route.continue();
    });
    await Promise.race([delayed,new Promise((_,reject)=>setTimeout(()=>reject(Error("No status poll")),22000).unref())]);
    await click(page,"退出管理模式");
    await wait(page,"登录");
    assert.ok(released,"Expected the delayed status response before logout completed");
    await page.unroute(action);
    await wait(peer,"重新核对登录");
    assert.equal(await peer.getByText("精确查询").count(),0);
    await click(peer,"重新核对登录");
    await wait(peer,"登录");
    await capture(page,"mobile-login");
    assert.equal(await pub.evaluate(async()=> (await fetch("/api/v1/me")).status),200);
    await login(page,f.email,f.password);
    await wait(page,"退出登录");
    await click(page,"验证器丢失，使用恢复码");
    await fill(page,"当前密码",f.password);
    await fill(page,"一次性恢复码","synthetic");
    await page.route(action,route=>route.fulfill({status:403,json:{code:"ADMIN_REAUTH_REQUIRED",error:"请重新登录后再开始绑定。"}}));
    await click(page,"重新绑定");
    await page.getByText(/剩余时间不足/).waitFor();
    await page.unroute(action);
    await login(page,f.email,f.password);
    await wait(page,"退出登录");
    await click(page,"退出登录");
    await wait(page,"登录");
    await page.route("**/api/v1/auth/csrf",route=>route.abort());
    await page.reload();
    await wait(page,"重新核对登录");
    await page.unroute("**/api/v1/auth/csrf");
    await click(page,"重新核对登录");
    await wait(page,"登录");
    assert.deepEqual(errors,[]);
    const allowed=new Set(["/","/console/console.js","/console/console.css","/api/v1/auth/csrf",
      "/api/v1/auth/login","/api/v1/auth/logout","/api/v1/auth/session","/api/v1/admin/membership","/api/v1/admin/action"]);
    assert.deepEqual([...new Set(resources.filter(path=>!allowed.has(path)))],[]);
    console.log("Private TLS console, reader isolation, MFA, desktop/mobile, reload, cross-tab exit and retry passed");
  } finally {await browser.close();}
}
run().catch(error=>{console.error(error.name, error.message.split("\n")[0],error.stack.split("\n").filter(x=>x.includes("console_browser.cjs:")));process.exitCode=1;});
