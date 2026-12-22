// Exercise real tokens and shared UI on a disposable loopback platform only.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { mail, inviteForm } = require("./invited.cjs");
const { join } = require("node:path");
const url = process.env.READER_TEST_URL;
const output = process.env.READER_SCREENSHOT_DIR;
const button = (page, name) => page.getByRole("button", { name, exact: true });
const field = (page, name) => page.getByLabel(name, { exact: true });
async function capture(page, name) {
  if (output) await page.screenshot({ path: join(output, name + ".png") });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}
async function login(page, email, password) {
  await field(page,"邮箱").fill(email);
  await field(page,"密码").fill(password); await page.locator('input[name="agreement"]').check();
  await button(page,"登录").click();
}

(async () => {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const browser = await chromium.launch({ executablePath: process.env.READER_TEST_CHROME });
  const desktop = await browser.newPage({ viewport: { width: 1240, height: 820 }, reducedMotion: "reduce" });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, reducedMotion: "reduce" });
  const email = "reader-" + randomUUID().slice(0,8) + "@example.invalid";
  const password = require("./invited.cjs").samplePassword(), next = "R2"+randomUUID().slice(0,6), reset = "S3"+randomUUID().slice(0,6);
  const errors=[];
  for (const page of [desktop, phone]) {
    page.setDefaultTimeout(8500);
    page.on("pageerror", err => errors.push(err.message));
  }
  try {
    await desktop.goto(url + "/#login");
    await inviteForm(desktop, email, "验证读者", password);
    await field(desktop, "在此设备保持登录").uncheck();
    await button(desktop, "创建账号").click();
    await button(desktop, "账户").waitFor();
    const cookie = async () => (await desktop.context().cookies()).find(c => c.name === "HMR_SESSION");
    assert.equal((await cookie()).expires, -1);
    await phone.goto(url + "/#login");
    await login(phone,email,password);
    await button(phone,"账户").waitFor();
    assert.ok((await phone.context().cookies()).find(c => c.name === "HMR_SESSION").expires > 0);
    for (const page of [desktop,phone]) {
      await button(page,"账户").click();
      await button(page,"账户与安全").click();
      await page.getByText(/2 个登录/).waitFor();
      await capture(page,page === phone ? "security-mobile" : "security-desktop");
      await page.getByRole("button",{ name: /登录设备/ }).click();
      await button(page,"退出设备").waitFor();
    }
    await capture(phone,"devices-mobile");
    await button(desktop,"退出设备").click();
    await field(desktop,"当前密码").fill(password);
    await button(desktop,"确认退出").click();
    await desktop.getByText("已退出指定设备。").waitFor();
    await phone.evaluate(() => window.dispatchEvent(new Event("focus")));
    await phone.getByText(/登录账户已变化或已退出/).waitFor();
    await button(desktop,"‹ 返回").click();
    await desktop.getByRole("button",{name:/修改密码/}).click();
    await field(desktop,"当前密码").fill(password);
    await field(desktop,"新密码").fill(next);
    await field(desktop,"确认新密码").fill(next);
    const before = (await cookie()).value;
    await button(desktop,"保存新密码").click();
    await desktop.getByText(/已修改密码/).waitFor();
    assert.notEqual((await cookie()).value,before);
    assert.equal((await cookie()).expires,-1);
    await desktop.getByRole("button",{name:/安全记录/}).click();
    await desktop.getByText(/退出了指定设备/).waitFor();
    await capture(desktop,"history");
    execFileSync("python3",["-B","-c","import sys; from account_recovery import elapse; elapse(sys.argv[1])", email],
      { cwd: __dirname });
    await phone.goto(url + "/?signin=1#login");
    await button(phone,"忘记密码").click();
    await field(phone,"邮箱").fill(email);
    await button(phone,"发送重置链接").click();
    await phone.getByText(/如果邮箱可用于找回/).waitFor();
    const link=url+"/#reset="+mail("reset",email);
    await phone.goto(link);
    await field(phone,"新密码").waitFor();
    assert.equal(new URL(phone.url()).hash,"");
    await capture(phone,"reset-mobile");
    await field(phone,"新密码").fill(reset);
    await field(phone,"确认新密码").fill(reset);
    await button(phone,"重置密码").click();
    await phone.getByText(/密码已重置/).waitFor();
    await login(phone,email,reset);
    await button(phone,"账户").click();
    await button(phone,"账户与安全").click();
    await phone.getByRole("button",{name:/用量与数据/}).click();
    await button(phone,"注销账户").click();
    await field(phone,"当前密码").fill(reset);
    await phone.getByRole("checkbox").check();
    await button(phone,"确认申请注销").click();
    await phone.getByText(/已申请注销/).waitFor();
    await login(phone,email,reset);
    await phone.getByRole("heading", { name: "账户正在等待注销" }).waitFor();
    await field(phone,"密码").fill(reset);
    await button(phone,"撤销注销").click();
    await phone.getByText(/已撤销注销/).waitFor();
    await login(phone,email,reset);
    await button(phone,"账户").waitFor();
    assert.deepEqual(errors,[]);
    console.log("Browser registration, remembered sessions, two devices, revocation, password rotation, reset, deletion and cancellation passed");
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode=1; });
