const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const assert = require("node:assert/strict");

function samplePassword() {
  return "R7" + require("node:crypto").randomBytes(6).toString("hex");
}

function mail(kind, email) {
  return execFileSync("python3", ["-B", join(__dirname, "test_mail.py"), kind, email], { encoding: "utf8" }).trim();
}

async function inviteForm(page, email, name, password) {
  const token = mail("invite", email);
  await page.getByRole("button", { name: "接受邀请" }).click();
  await page.getByLabel("邀请链接").fill(token);
  await page.getByRole("button", { name: "核对邀请" }).click();
  await page.getByRole("button", { name: "发送验证码" }).click();
  await page.getByLabel("邮箱验证码").waitFor();
  await page.getByLabel("邮箱验证码").fill(mail("join", email));
  await page.getByRole("button", { name: "验证邮箱", exact: true }).click();
  await page.getByLabel("称呼").fill(name);
  await page.getByLabel("新密码", { exact: true }).fill(password);
  await page.getByLabel("确认新密码").fill(password);
  await page.locator('input[name="agreement"]').check();
}

async function inviteApi(api, credentials, displayName) {
  async function post(path, data) {
    const csrf = await (await api.get("/api/v1/auth/csrf")).json();
    const result = await api.post("/api/v1/auth/" + path, { data, headers: { [csrf.headerName]: csrf.token } });
    assert.equal(result.status(), path === "register" ? 201 : 200);
    return result.json();
  }
  const token = mail("invite", credentials.email);
  const { id } = await post("code", { token });
  const { proof } = await post("prove", { token, id, code: mail("join", credentials.email) });
  await post("register", { token, proof, displayName, password: credentials.password });
}
module.exports = { samplePassword, mail, inviteForm, inviteApi };
