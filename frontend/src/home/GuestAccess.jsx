import { AgreementConsent, AgreementText } from "./ReaderAgreements.jsx";
import { notifyAccountChange } from "../shared/account-session.js";
import { checkNewPassword, newPasswordProps, passwordHint } from "../shared/password-policy.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, Eye, EyeOff, LoaderCircle, X } from "lucide-react";
import { flushSync } from "react-dom";
import { readCardSettings, selectedFinish } from "../shared/CardFinishes.jsx";
import { ReflectiveCard } from "../shared/ReflectiveCard.jsx";

export const samples = [
  {
    id: "margins", name: "书页边上的另一场对话", format: "md",
    summary: "旧书里最先吸引我的，是第 37 页旁边一行淡蓝色的铅笔字。有人在那里写了四个字，旁边画着一只小小的箭头。",
    body: [
      "「我不同意。」箭头指向的，是作者说一个人最适合在清晨读书的那句话。我读到这里的时候，已经过了午夜。",
      "接下来几十页里，蓝色的字迹偶尔出现。有时只有一个问号，有时是一段从别处抄来的诗。读到最后，我发现自己在等那位陌生读者再次开口。",
      "我在空白处写下了自己的阅读时间。合上书，才发现扉页上还有一行更小的字，写着「夜班，回家路上读完」。",
    ],
  },
  {
    id: "map", name: "给一座城画一张声音地图", format: "md",
    summary: "假如不用街道和地标来画地图，你会怎样向朋友描述从车站到家的那段路？",
    body: [
      "从车站开始，先记下最容易辨认的声音。手提箱的小轮子压过方砖，咯噔，咯噔。到了平整的柏油路，突然安静。",
      "再走两分钟，面包店的门铃会响。转过弯，有一间修车铺。打气筒推到底时，空气会发出一声很轻的叹息。",
      "把这些声音依次写下来。第二天再走一遍，看看哪几个声音一直留在原处，哪几个只是昨天恰好经过。",
    ],
  },
  {
    id: "light", name: "午后四点的光", format: "md",
    summary: "一张白纸、一支铅笔、一扇朝西的窗户，够我记下一个下午的时间。",
    body: [
      "我把纸推到桌角，沿着窗框投下的阴影描了一道线。过了十分钟，又描一道。前两条线挨得很近，像刚刚翻开的书页。",
      "后来云挡住了太阳。等那条清楚的边界重新出现，纸上已经空出一片。我在空白里记下刚才读到的一句话。",
      "傍晚收拾桌子时，整张纸看起来像一页乐谱。中间那处漫长的停顿，正好容得下一段回忆。",
    ],
  },
  {
    id: "questions", name: "读完以后，留一个问题", format: "md",
    summary: "如果明天只能带着一个问题回来翻这本书，你会在书签上写什么？",
    body: [
      "我以前总把书签夹在读到的那一页。再翻开时，虽然知道该从哪一行继续，却常常忘了上次为什么停下来。",
      "于是我开始在书签上写问题。起初写得很大，譬如「作者想说什么」。后来越写越小，变成「如果把第三个例子拿掉，这个结论还成立吗？」",
      "有时下一页就有答案。有时读完整本，书签上的问题依然留着。我把它夹进下一本书，继续找。",
    ],
  },
];

export function GuestWindow({ title, close, children, className, busy = false, overlay }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={"guest-window " + className} aria-label={title}
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}
    onClick={event => { if (event.target === event.currentTarget && !busy) close(); }}>
    <div className="guest-window-body">
      <button type="button" className="guest-close" aria-label="关闭" disabled={busy} onClick={close}><X size={19} /></button>
      {children}
    </div>
    {overlay}
  </dialog>;
}

export function SampleReader({ item, close, signIn }) {
  return <GuestWindow title="试读文档" close={close} className="sample-reader">
    <span className="guest-kicker">试读文档</span>
    <h2>{item.name}</h2>
    {[item.summary, ...item.body].map(text => <p key={text}>{text}</p>)}
    <button type="button" className="guest-action" onClick={signIn}>打开我的资料库 <ArrowRight size={16} /></button>
  </GuestWindow>;
}

const prompts = {
  library: "登录后打开你的资料库，上传或继续阅读文档。",
  search: "登录后搜索你资料库中的文件和正文。",
  document: "登录后继续阅读这份文档。",
  home: "在不同设备上继续阅读，保留你的阅读足迹。",
};

async function flyReaderPass(form, signal, setFinish) {
  if (!form || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const dialog = form.closest("dialog");
  const target = dialog.closest(".console-home").querySelector(".signin-target");
  if (!target) return;
  // Resolve the authenticated user's finish before the first visible frame.
  const settings = await readCardSettings(AbortSignal.any([signal, AbortSignal.timeout(1000)]));
  const finish = selectedFinish(settings);
  if (!finish || signal.aborted || document.hidden || !dialog.open) return;
  flushSync(() => setFinish(finish));
  const flight = dialog.querySelector(".signin-flight");
  const paper = dialog.querySelector(".signin-papers").getBoundingClientRect();
  const icon = target.getBoundingClientRect();
  const x = paper.left + paper.width / 2;
  const y = paper.top + paper.height / 2;
  if (y < 0 || icon.bottom < 0) return;

  // Measure once. Both axes then run on the compositor, inside the dialog's top layer.
  flight.style.left = x + "px";
  flight.style.top = y + "px";
  flight.style.setProperty("--dx", icon.left + icon.width / 2 - x + "px");
  flight.style.setProperty("--dy", icon.top + icon.height / 2 - y + "px");
  dialog.dataset.arriving = "";
  const animation = flight.getAnimations()[0];
  if (!animation) return;
  const skip = () => animation.cancel();
  const timeout = setTimeout(skip, 1100);
  signal.addEventListener("abort", skip);
  window.addEventListener("resize", skip);
  document.addEventListener("visibilitychange", skip);
  try {
    await animation.finished;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", skip);
    window.removeEventListener("resize", skip);
    document.removeEventListener("visibilitychange", skip);
  }
}

async function post(path, data, signal) {
  const auth = await fetch("/api/v1/auth/csrf", { signal, cache: "no-store" });
  if (!auth.ok) throw Error("无法确认请求，请重试。");
  const csrf = await auth.json();
  const login = path === "login";
  const response = await fetch("/api/v1/auth/" + path, {
    method: "POST", signal, body: login ? new URLSearchParams(data) : JSON.stringify(data),
    headers: { [csrf.headerName]: csrf.token, ...(!login && { "Content-Type": "application/json" }) },
  });
  const result = await response.json();
  if (!response.ok && result.code !== "DELETING") throw Error(result.error || "请稍后再试。");
  return result;
}

const steps = {
  login: ["登录 helpMeRead", "登录"], invite: ["接受邀请", "核对邀请"],
  signup: ["注册 helpMeRead", "发送验证码"],
  send: ["验证受邀邮箱", "发送验证码"], code: ["输入验证码", "验证邮箱"],
  register: ["领取读者证", "创建账号"], forgot: ["忘记密码", "发送重置链接"],
  reset: ["设置新密码", "重置密码"], cancel: ["账户正在等待注销", "撤销注销"],
};

export function SignIn({ intent, close, complete, link, signedIn }) {
  const [step, setStep] = useState(link?.kind || "login");
  const [token, setToken] = useState(link?.token || "");
  const [email, setEmail] = useState("");
  const [agreement, setAgreement] = useState(null);
  const [site, setSite] = useState({});
  const [selfSignup, setSelfSignup] = useState(null);
  const [signup, setSignup] = useState(false);
  const [id, setId] = useState("");
  const [proof, setProof] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [finish, setFinish] = useState(null);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(link?.notice || "");
  const request = useRef(null);
  const form = useRef(null);
  const [title, action] = steps[step];
  const newPassword = ["register","reset"].includes(step);
  const promptsByStep = {
    login: prompts[intent] || prompts.home,
    signup: "请输入常用邮箱，验证后即可创建个人资料库。已有账号请直接登录。",
    invite: "内测仅限受邀读者。请粘贴邮件中的完整邀请链接。",
    send: "将向 " + email + " 发送验证码。请使用能长期收信的邮箱。",
    code: "验证码已申请发送至 " + email + "，10 分钟内有效。",
    register: "邮箱验证通过。" + passwordHint,
    forgot: "只有已验证的邮箱可以找回密码。重置链接 15 分钟内有效。",
    reset: passwordHint + "重置后所有设备都需要重新登录。",
    cancel: "确认后保留账户和资料。仅登录不会撤销注销。",
  };
  function go(next, message = "") {
    setStep(next); setNotice(message); setError(""); setVisible(false);
  }
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!["login", "register"].includes(step) || selfSignup !== null) return;
    const controller = new AbortController();
    fetch("/api/v1/auth/csrf", { signal: controller.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() : Promise.reject())
      .then(({ selfSignup, operatorName, contact }) => {
        setSelfSignup(selfSignup === true);
        setSite({ operatorName, contact });
      })
      .catch(() => { if (!controller.signal.aborted) setError("无法获取注册方式，请重新打开登录窗口。"); });
    return () => controller.abort();
  }, [step, selfSignup]);
  useEffect(() => {
    if (seconds <= 0) return;
    const timer = setTimeout(() => setSeconds(seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);
  useLayoutEffect(() => {
    form.current?.querySelector("input:not([type=checkbox])")?.focus({ preventScroll: true });
  }, [step]);

  async function submit(event, resend = false) {
    event.preventDefault();
    if (busy) return;
    const input = Object.fromEntries(new FormData(form.current));
    if (["login", "register"].includes(step) && !input.agreement) {
      return setError("请阅读并同意用户服务协议和隐私政策。");
    }
    const controller = new AbortController();
    request.current = controller;
    const send = (path, data) => post(path, data, controller.signal);
    const timer = setTimeout(() => controller.abort(), 20000);
    setBusy(true); setError("");
    let created = false;
    try {
      if (step === "invite") {
        const value = input.invite.trim().split("#invite=").pop();
        const result = await send("invite", { token: value });
        setToken(value); setEmail(result.email);
        return go("send");
      }
      if (step === "signup" || step === "send" || resend) {
        const direct = step === "signup" || (resend && signup);
        const address = step === "signup" ? input.email.trim() : email;
        const result = await send("code", direct ? { email: address } : { token });
        setSignup(direct);
        if (direct) { setEmail(address); setToken(result.token); }
        setId(result.id); setSeconds(60);
        form.current.reset();
        return go("code");
      }
      if (step === "code") {
        const result = await send("prove", { token, id, code: input.code.trim() });
        setProof(result.proof);
        return go("register");
      }
      if (step === "forgot") {
        await send("forgot", { email: input.email.trim() });
        setEmail(input.email);
        return go("login", "如果邮箱可用于找回，你将收到邮件。请检查收件箱和垃圾邮件。");
      }
      if (step === "cancel") {
        await send("cancel-deletion", { email, password: input.password });
        return go("login", "已撤销注销。请重新登录。");
      }
      if (newPassword) checkNewPassword(input.password);
      if (newPassword && input.password !== input.repeat) throw Error("两次输入的密码不一致。");
      if (step === "reset") {
        await send("reset", { token, password: input.password, code: input.factor });
        if (signedIn) { history.replaceState(null, "", "/#login"); return location.reload(); }
        notifyAccountChange();
        return go("login", "密码已重置，请用新密码登录。");
      }
      if (step === "register") {
        const result = await send("register", { token, proof, displayName: input.displayName, password: input.password });
        input.email = result.email;
        created = true;
      }
      setEmail(input.email.trim());
      const result = await send("login", { email: input.email.trim(), password: input.password, remember: !!input.remember, agreement: input.agreement });
      if (result.code === "DELETING") {
        return go("cancel", "请在 " + new Date(result.dueAt).toLocaleString("zh-CN") + "（本地时间）前撤销，过期后无法恢复。");
      }
      notifyAccountChange();
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      await flyReaderPass(form.current, controller.signal, setFinish).catch(() => {});
      if (!controller.signal.aborted) complete();
    } catch (err) {
      if (created) return go("login", "账户已创建，请使用刚才设置的密码登录。");
      setError(err.name === "AbortError" || err instanceof TypeError ? "连接失败，请检查网络。若已提交注册，请先尝试登录。" : err.message);
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  }

  const pass = finish && <div className="signin-flight" aria-hidden="true">
    <ReflectiveCard className="signin-pass" finish={finish} videoSrc={null} />
  </div>;
  const signIn = <GuestWindow title={title} className="signin-window" close={close} busy={busy} overlay={pass}>
    <div className="signin-papers" aria-hidden="true"><i /><i /><i /></div>
    <h2>{title}</h2>
    <p role="status">{notice || promptsByStep[step]}</p>
    <form key={step} ref={form} onSubmit={submit} onChange={() => setError("")}>
      {step === "invite" && <label>邀请链接<input name="invite" defaultValue={token} autoComplete="off" required /></label>}
      {step === "code" && <label>邮箱验证码<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>}
      {step === "register" && <label>称呼<input name="displayName" required maxLength={60} autoComplete="nickname" /></label>}
      {["login","forgot","signup"].includes(step) && <label>邮箱<input name="email" type="email" required maxLength={254}
        defaultValue={email.includes("*") ? "" : email} autoComplete="username" placeholder="you@example.com" /></label>}
      {(newPassword || step === "login" || step === "cancel") && <div>
        <label htmlFor="login-password">{newPassword ? "新密码" : "密码"}</label>
        <div className="signin-password">
          <input id="login-password" name="password" type={visible ? "text" : "password"} required
            {...(newPassword ? newPasswordProps(setError) : { maxLength: 128 })}
            autoComplete={newPassword ? "new-password" : "current-password"} placeholder={newPassword ? "8～14 位英文字母和数字" : "输入密码"} />
          <button type="button" aria-label={visible ? "隐藏密码" : "显示密码"} onClick={() => setVisible(value => !value)}>
            {visible ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
      </div>}
      {step === "reset" && <label>验证器动态码（仅管理员必填）<input name="factor" inputMode="numeric" autoComplete="one-time-code" maxLength="6" /></label>}
      {newPassword && <label>确认新密码<input type="password" name="repeat" required {...newPasswordProps(setError)} autoComplete="new-password" /></label>}
      {["login","register"].includes(step) && <label className="remember-login"><input type="checkbox" name="remember" defaultChecked />在此设备保持登录</label>}
      {["login","register"].includes(step) && <AgreementConsent show={setAgreement} />}
      {error && <span role="alert">{error}</span>}
      <button type="submit" disabled={busy} className="signin-submit">
        {busy && <LoaderCircle aria-hidden="true" size={17} />}{action}
      </button>
    </form>
    <div className="signin-switch">
      {step === "login" ? <>
        {selfSignup !== null && <button type="button" disabled={busy}
          onClick={() => {setEmail(form.current.elements.email.value); go(selfSignup ? "signup" : "invite");}}>
          {selfSignup ? "注册账号" : "接受邀请"}
        </button>}
        <button type="button" disabled={busy} onClick={() => {setEmail(form.current.elements.email.value); go("forgot");}}>忘记密码</button>
      </> : <>
        {step === "code" && <button type="button" disabled={busy || seconds > 0} onClick={e => submit(e,true)}>
          {seconds > 0 ? seconds+" 秒后重发" : "重新发送"}</button>}
        <button type="button" disabled={busy} onClick={() => signedIn ? close() : go("login")}>{signedIn ? "取消" : "返回登录"}</button>
      </>}
    </div>
  </GuestWindow>;
  return <>
    {signIn}
    {agreement && <GuestWindow title={agreement.title} className="agreement-window" close={() => setAgreement(null)}>
      <AgreementText doc={agreement} site={site} />
      <button type="button" className="guest-action" onClick={() => setAgreement(null)}>返回</button>
    </GuestWindow>}
  </>;
}
