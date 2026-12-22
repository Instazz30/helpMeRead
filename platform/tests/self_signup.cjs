const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { randomUUID } = require("node:crypto");
const { mail } = require("./invited.cjs");

(async () => {
  const url = process.env.READER_TEST_URL;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(process.env.READER_MODE, "test");
  assert.equal(process.env.READER_SELF_SIGNUP, "true");
  assert.ok(process.env.READER_MAIL_DIR && !process.env.READER_SMTP_HOST);
  const browser = await chromium.launch({ executablePath: process.env.READER_TEST_CHROME });
  try {
    const email = randomUUID() + "@example.invalid", password = "R8" + randomUUID().slice(0,6);
    for (const width of [390, 1240]) {
      const page = await browser.newPage({ viewport: { width, height: 830 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(10000);
      const click = name => page.getByRole("button", { name, exact: true }).click();
      const fill = (name, value) => page.getByLabel(name, { exact: true }).fill(value);
      await page.goto(url + "/#login");
      await page.getByRole("button", { name: "注册账号" }).waitFor();
      assert.equal(await page.getByText("接受邀请").count(), 0);
      await fill("邮箱", email);
      if (width === 390) {
        await click("注册账号");
        assert.equal(await page.getByLabel("邮箱", {exact:true}).inputValue(), email);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await click("发送验证码");
        await page.getByLabel("邮箱验证码").waitFor();
        await fill("邮箱验证码", mail("join", email));
        await click("验证邮箱");
        await fill("称呼", "测试读者");
        assert.equal(await page.getByLabel("新密码",{exact:true}).getAttribute("minlength"), "8");
        const field = page.getByLabel("新密码",{exact:true});
        assert.equal(await field.getAttribute("maxlength"), "14");
        await field.evaluate(input => {
          const data = new DataTransfer();
          data.setData("text/plain","TooLongForThis7");
          if (input.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true})))
            throw Error("Long paste was not blocked");
        });
        await page.getByRole("alert").filter({hasText:/8～14/}).waitFor();
        await page.locator('input[name="agreement"]').check();
        await fill("新密码", "OnlyLetters");
        await fill("确认新密码", "OnlyLetters");
        await click("创建账号");
        await page.getByRole("alert").filter({hasText:/字母和数字/}).waitFor();
        await fill("新密码", password);
        await fill("确认新密码", password);
        await click("创建账号");
      } else {
        await fill("密码", password);
        const consent = page.locator('input[name="agreement"]');
        assert.equal(await consent.isChecked(), false);
        await click("登录");
        assert.equal(await consent.evaluate(box => box.validity.valueMissing), true);
        for (const title of ["用户服务协议", "隐私政策"]) {
          await click("《"+title+"》");
          const dialog = page.getByRole("dialog", { name: title });
          await dialog.getByText(/本站/).first().waitFor();
          if (process.env.READER_OPERATOR_NAME) await dialog.getByText(process.env.READER_OPERATOR_NAME).first().waitFor();
          if (process.env.READER_APPEAL_CONTACT) await dialog.getByText(process.env.READER_APPEAL_CONTACT).waitFor();
          if (title === "隐私政策") await dialog.getByRole("button", { name:"返回" }).click();
          else await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          assert.equal(await consent.isChecked(), false);
        }
        assert.equal(await page.getByLabel("密码", {exact:true}).inputValue(), password);
        await consent.check();
        await click("登录");
      }
      await page.getByRole("button", { name: "账户", exact: true }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    console.log("Mobile registration, automatic login and desktop sign-in OK");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
