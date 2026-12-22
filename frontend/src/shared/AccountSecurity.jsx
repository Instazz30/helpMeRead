import { useEffect, useState } from "react";
import { checkNewPassword, newPasswordProps, passwordHint } from "./password-policy.js";
import { AdminDesk } from "./AdminDesk.jsx";
import { Usage } from "./Usage.jsx";
import { ShieldCheck, ChevronRight, MailCheck, LockKeyhole, MonitorSmartphone, History, HardDrive } from "lucide-react";
import { accountFetch, endAccount, notifyAccountChange } from "./account-session.js";

function date(value) {
  return new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
}

async function api(path, data, method = "POST", signal, requestId) {
  const options = { cache: "no-store", signal };
  if (data) {
    const csrf = await api("/auth/csrf", undefined, "GET", signal);
    options.method = method;
    options.headers = { [csrf.headerName]: csrf.token, "Content-Type": "application/json" };
    if (requestId) options.headers["Idempotency-Key"] = requestId;
    options.body = JSON.stringify(data);
  }
  const result = await accountFetch("/api/v1" + path, options);
  const payload = await result.json();
  if (!result.ok) throw Object.assign(Error(payload.error || "暂时无法处理，请重试。"), { code: payload.code, status:result.status });
  return payload;
}

function Row({ icon: Icon, title, text, open }) {
  return <button type="button" className="security-row" onClick={open}>
    <Icon size={19} /><span><strong>{title}</strong><small>{text}</small></span><ChevronRight size={16} />
  </button>;
}

function Password({ label = "当前密码", name = "password", setError }) {
  const current = name === "password";
  return <label>{label}<input name={name} type="password" autoComplete={current ? "current-password" : "new-password"}
    required {...(current ? { maxLength: 128 } : newPasswordProps(setError))} /></label>;
}

export function AccountSecurity({ account, children, logout }) {
  const [view, setView] = useState("overview");
  const [info, setInfo] = useState(null);
  const [devices, setDevices] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState(null);
  const [challenge, setChallenge] = useState(null);
  const [email, setEmail] = useState(account.email);
  const [seconds, setSeconds] = useState(0);
  const others = devices.filter(d => !d.current);
  const title = { verify: "验证邮箱", password: "修改密码", devices: "登录设备", history: "安全记录",
    data: "用量与数据", delete: "申请注销账户", revoke: target?.name || "退出其他所有设备" };
  function show(next, message = "") {
    setNotice(message); setError(""); setView(next);
  }
  async function refresh() {
    const [history, logins] = await Promise.all([api("/me/security"), api("/me/devices")]);
    setInfo(history);
    setDevices(logins.sort((a,b) => Number(b.current) - Number(a.current) || Date.parse(b.lastAccessedAt) - Date.parse(a.lastAccessedAt)));
  }
  useEffect(() => { refresh().catch(e => setError(e.message)); }, []);
  useEffect(() => {
    if (!seconds) return;
    const timer = setTimeout(() => setSeconds(seconds-1), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);

  async function submit(e, resend = false) {
    e.preventDefault();
    if (busy) return;
    const data = Object.fromEntries(new FormData(e.currentTarget.form || e.currentTarget));
    setBusy(true); setError(""); setNotice("");
    try {
      if (view === "verify") {
        if (!challenge || resend) {
          const result = await api("/me/email/code", { email, password: data.password });
          setChallenge(result.id); setSeconds(60);
          setNotice("请查收 " + email + " 的验证码，10 分钟内有效。");
        } else {
          await api("/me/email/confirm", { ...data, id: challenge });
          endAccount();
          history.replaceState(null, "", "/#verified");
          location.reload();
        }
      } else if (view === "password") {
        checkNewPassword(data.next);
        if (data.next !== data.repeat) throw Error("两次输入的密码不一致。");
        await api("/me/password", { password: data.password, next: data.next, code: data.code });
        notifyAccountChange();
        location.hash = "security";
        location.reload();
      } else if (view === "delete") {
        const result = await api("/me", { password: data.password }, "DELETE");
        endAccount();
        history.replaceState(null, "", "/#deletion=" + encodeURIComponent(result.dueAt) + "&receipt=" + result.receipt);
        location.reload();
      } else if (view === "revoke") {
        const result = await api("/me/devices" + (target ? "/" + target.id : ""), data, "DELETE");
        show("devices", target ? "已退出指定设备。" : "已退出 " + result.revoked + " 个其他登录。");
        await refresh();
      }
    } catch (failure) {
      setError(failure instanceof TypeError ? "连接失败，请检查网络后重试。" : failure.message);
    } finally { setBusy(false); }
  }

  if (__LOCAL_MANAGEMENT__ && view === "admin") return <AdminDesk membership={info.management} api={api}
    back={message => {
      setInfo(previous => ({...previous, management: {}}));
      show("overview", message);
      refresh().catch(e => setError(e.message));
    }} />;

  return <div className="security">
    {view === "overview" ? <>
      {children}
      <div className="security-index">
        {!account.emailVerified && <Row icon={MailCheck} title="验证邮箱" text="可先继续阅读。验证后可上传、使用助手和找回密码。" open={() => show("verify")} />}
        {__LOCAL_MANAGEMENT__ && info?.management?.role && <Row icon={ShieldCheck} title="管理模式" text={["offer","deployment"].includes(info.management.stage) ? "确认邀请并绑定验证器" : "使用密码与动态码验证身份"} open={() => show("admin")} />}
        <Row icon={LockKeyhole} title="修改密码" text="修改后，其他设备会退出登录" open={() => show("password")} />
        <Row icon={MonitorSmartphone} title="登录设备" text={info ? devices.length+" 个登录，含当前设备" : "查看或退出其他登录"} open={() => show("devices")} />
        <Row icon={History} title="安全记录" text={info?.events[0]?.detail || "查看最近 30 天的活动"} open={() => show("history")} />
        <Row icon={HardDrive} title="用量与数据" text={info && info.usage.bytes >= info.usage.storage*838860.8 ? "存储已达 80%，请检查剩余空间" : "存储、取回资料和注销账户"} open={() => show("data")} />
      </div>
      <button type="button" className="account-secondary" onClick={logout}>退出当前登录</button>
    </> : <>
      <button className="security-back" disabled={busy} onClick={() => show(view === "revoke" ? "devices" : view === "delete" ? "data" : "overview")}>‹ 返回</button>
      <h3>{title[view]}</h3>
    </>}
    {view === "devices" && <>
      <p>每个浏览器会话单独列出。若怀疑密码泄露，请同时修改密码。</p>
      {devices.map(d => <div className="security-line" key={d.id}>
        <div><strong>{d.name}</strong><small>登录于 {date(d.createdAt)}</small><small>最近活动 {date(d.lastAccessedAt)}</small></div>
        {d.current ? <b>当前设备</b> : <button className="account-secondary" onClick={() => { setTarget(d); show("revoke"); }}>退出设备</button>}
      </div>)}
      <button disabled={!others.length} className="account-secondary" onClick={() => {setTarget(null); show("revoke");}}>退出其他所有设备</button>
    </>}
    {view === "history" && <>
      <p>最近 30 天的活动，按本地时间显示。发现陌生登录时请立即修改密码。</p>
      {info?.events.map((event,i) => <div className="security-line" key={i}><span>{event.detail}</span><small>{date(event.at)}</small></div>)}
    </>}
    {view === "data" && <>
      <p>共有 {info?.usage.documents ?? "…"} 份文档，含历史版本占用 {info ? (info.usage.bytes/1048576).toFixed(2) : "…"} MB。</p>
      {info && <Usage data={info.usage} />}
      <p>原件可在资料库下载，标记可在阅读器导出。问答、待办及其他学习记录暂不支持批量导出。</p>
      <button className="account-secondary account-danger" onClick={() => show("delete")}>注销账户</button>
    </>}
    {["password","verify","revoke","delete"].includes(view) && <form key={view} onSubmit={submit}>
      {view === "delete" && <p>提交后所有设备立即退出。预计可在 {date(Date.now()+7*86400000)}（本地时间）前凭原密码撤销。7 天后将永久清理文档、历史版本和学习记录。</p>}
      {view === "password" && <p>{passwordHint}修改后保留当前登录，退出其他设备。</p>}
      {view === "revoke" && <p>确认退出{target ? date(target.createdAt)+" 登录的设备" : others.length+" 个其他登录"}？当前设备不受影响。</p>}
      {view === "verify" && <>
        <p>请核对收件地址。如原邮箱填写有误，可在验证前纠正。验证完成后需要重新登录。</p>
        <label>收件邮箱<input type="email" value={email} disabled={!!challenge} required maxLength={254} onChange={event => setEmail(event.target.value)} /></label>
      </>}
      <Password />
      {view === "verify" && challenge && <>
        <label>邮箱验证码<input name="code" autoComplete="one-time-code" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6} /></label>
        <div className="security-actions"><button type="button" disabled={busy || seconds>0} onClick={e=>submit(e,true)}>{seconds ? seconds+" 秒后重发" : "重新发送"}</button>
          <button type="button" disabled={busy} onClick={() => {setChallenge(null); setNotice("");}}>纠正邮箱</button></div>
      </>}
      {view === "password" && info?.passwordRequiresCode && <label>验证器动态码<input name="code" autoComplete="one-time-code" required pattern="[0-9]{6}" inputMode="numeric" /></label>}
      {view === "password" && <><Password name="next" label="新密码" setError={setError} /><Password name="repeat" label="确认新密码" setError={setError} /></>}
      {view === "delete" && <label className="security-check"><input type="checkbox" required />我已取回需要的资料，了解清理后无法恢复</label>}
      <button className={"security-submit" + (view === "delete" ? " danger" : "")} disabled={busy} type="submit">
        {busy ? "正在处理…" : view === "verify" ? (challenge ? "确认验证" : "发送验证码") :
          view === "password" ? "保存新密码" : view === "delete" ? "确认申请注销" : "确认退出"}
      </button>
    </form>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
