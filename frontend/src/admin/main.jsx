import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BookOpen, LockKeyhole, ShieldCheck } from "lucide-react";
import { AdminDesk } from "../shared/AdminDesk.jsx";
import "./desk.css";
import "./console.css";

const expired = "管理登录已失效，请重新登录。";
const changed = "登录账户已变化，请刷新页面后重新核对。";
const offline = "无法连接管理服务，请检查私网连接后重试。";
const accountError = message => Object.assign(Error(message), {status:401});

async function request(path, options={}, account) {
  const headers = new Headers(options.headers);
  if (account) headers.set("X-Reader-Account", account);
  const response = await fetch("/api/v1"+path, {
    credentials:"same-origin", mode:"same-origin", cache:"no-store", redirect:"error",
    signal:AbortSignal.timeout(10000), ...options, headers
  });
  const data = await response.json().catch(()=>null);
  if (!response.ok) throw Object.assign(Error(data?.error || "请求失败，请稍后重试。"),
    {status:response.status,code:data?.code});
  if (!data) throw Error("服务返回异常，请刷新后重试。");
  return data;
}

async function submit(path, values, signal, account, id) {
  const csrf = await request("/auth/csrf",{signal},account);
  if (account && !csrf.accountId) throw accountError(expired);
  if (csrf.accountId!==account) throw accountError(changed);
  const form = path==="/auth/login";
  const headers = {[csrf.headerName]:csrf.token,
    "Content-Type":form?"application/x-www-form-urlencoded":"application/json"};
  if (id) headers["Idempotency-Key"]=id;
  return request(path,{method:"POST",headers,signal,body:form?new URLSearchParams(values):JSON.stringify(values)},account);
}

function Bookplate() {
  return <aside aria-hidden="true">
    <svg viewBox="0 0 300 280" fill="none">
      <path d="M20 234h260" stroke="#7facac" strokeWidth="2"/>
      <g transform="translate(34 54)">
        <rect width="40" height="179" rx="4" fill="#87c0b7"/>
        <path d="M0 18h40M0 23h40M0 154h40M0 159h40" stroke="#23464d" strokeWidth="2"/>
        <path d="M20 54v58" stroke="#23464d" strokeWidth="5"/>
      </g>
      <rect x="79" y="79" width="27" height="154" rx="3" fill="#eff1dc"/>
      <path d="M85 94h15M85 98h15M85 213h15" stroke="#284b4b" strokeWidth="2"/>
      <path d="M111 233V34q0-6 6-6h52q6 0 6 6v199" fill="#418c87"/>
      <path d="M118 28v205m51-205v205M111 213h64" stroke="#9ccfc1"/>
      <path d="M134 28h19v55l-9-8-10 8z" fill="#ffcb78"/>
      <g transform="translate(178 58) rotate(-13 0 174)">
        <rect width="46" height="174" rx="4" fill="#d7a65b"/>
        <path d="M0 15h46M0 149h46M0 154h46" stroke="#664b2f" strokeWidth="2"/>
        <rect x="9" y="30" width="28" height="66" fill="#ffe7a6"/>
        <path d="M20 42v43M26 42v34" stroke="#a36d38" strokeWidth="3"/>
      </g>
    </svg>
  </aside>;
}

function Console() {
  const [identity,setIdentity]=useState(null);
  const [state,setState]=useState("checking");
  const [message,setMessage]=useState("");
  const generation=useRef(0);
  const channel=useRef(null);
  const serial=useRef(false);

  function clear(text, next="login") {
    generation.current++;
    serial.current=false;
    setIdentity(null); setMessage(text); setState(next);
  }
  async function open(credentials) {
    if (serial.current) return;
    serial.current=true;
    const current=++generation.current;
    setState(credentials?"submitting":"checking"); setMessage("");
    const signal=AbortSignal.timeout(12000);
    try {
      if (credentials) await submit("/auth/login",credentials,signal);
      const {accountId}=await request("/auth/csrf",{signal});
      if (current!==generation.current) return;
      if (!accountId) return clear(credentials?expired:"");
      const seat=await request("/admin/membership",{signal},accountId);
      if (current!==generation.current) return;
      if (!seat.role) return clear("管理资格已失效，请联系部署负责人。","retry");
      if (credentials) channel.current?.postMessage("login");
      setIdentity({accountId,seat});
      setState("ready");
    } catch(e) {
      if (current!==generation.current) return;
      const loginError=credentials && e.status===401 && e.message!==changed;
      clear(loginError?"登录未通过，请核对邮箱、密码和管理资格。":
        e.status===429?e.message:e.code==="ENTRY_SESSION"?"请清除本站旧 Cookie 后重试。":e.status?e.message:offline,
        loginError || e.status===429?"login":"retry");
    } finally {
      if (current===generation.current) serial.current=false;
    }
  }
  useEffect(()=>{
    open();
    const bus=window.BroadcastChannel && new BroadcastChannel("hmr-private-session");
    channel.current=bus;
    if (bus) bus.onmessage=event=>clear(event.data==="exit"?"已在其他标签页退出。":changed,"retry");
    const hide=()=>clear("正在重新核对登录状态…","checking");
    const show=event=>{if (event.persisted) open();};
    window.addEventListener("pagehide",hide);
    window.addEventListener("pageshow",show);
    return ()=>{generation.current++; bus?.close(); window.removeEventListener("pagehide",hide);window.removeEventListener("pageshow",show);};
  },[]);

  const version=generation.current;
  async function api(path, values, method, signal, id) {
    if (version!==generation.current) throw accountError(changed);
    const limit=AbortSignal.timeout(15000);
    const timeout=signal?AbortSignal.any([signal,limit]):limit;
    // The desk owns the sequence checks for late polls, logout and in-flight commands.
    const result=method==="GET"?await request(path,{signal:timeout},identity.accountId):
      await submit(path,values,timeout,identity.accountId,id);
    if (version!==generation.current) throw accountError(changed);
    return result;
  }
  async function exit(text, {ended=false,signOut=false}={}) {
    if (version!==generation.current) return;
    if (!ended && !signOut && text) return clear(text,"retry");
    const account=identity.accountId;
    clear("正在退出…","checking");
    const current=generation.current;
    try {
      if (!ended) await submit("/auth/logout",{},AbortSignal.timeout(10000),account);
      if (generation.current!==current) return;
      channel.current?.postMessage("exit");
      clear(text || "已退出管理登录。");
    } catch {
      if (generation.current===current) clear("未能确认退出结果，请重新核对。","retry");
    }
  }

  function login(e) {
    e.preventDefault();
    const form=e.currentTarget;
    const values=Object.fromEntries(new FormData(form));
    form.elements.password.value="";
    open(values);
  }
  return <>
    <header><div><BookOpen size={25}/>helpMeRead</div><span><LockKeyhole size={15}/>私网管理</span></header>
    {identity?<div className="workspace account-panel">
      <h1>管理工作台</h1>
      <AdminDesk privateSite membership={identity.seat} api={api} back={exit}/>
    </div>:<div className="access">
      <Bookplate/>
      <div className="signin">
        <h1>管理登录</h1>
        <p>请使用已获授权的邮箱登录，随后验证身份。</p>
        {state==="checking"?<p role="status">{message || "正在核对登录状态…"}</p>:<>
          {message && <p role="status">{message}</p>}
          {state==="retry"?<button className="security-submit" onClick={()=>open()}>重新核对登录</button>:
          <form method="post" onSubmit={login}>
            <label>邮箱<input type="email" name="email" required autoComplete="username" maxLength={254}/></label>
            <label>密码<input type="password" name="password" required autoComplete="current-password" maxLength={128}/></label>
            <button className="security-submit" disabled={state==="submitting"}>{state==="submitting"?"正在登录…":"登录"}</button>
          </form>}
        </>}
        <small><ShieldCheck size={17}/>管理登录仅在当前浏览器会话中有效</small>
      </div>
    </div>}
  </>;
}
createRoot(document.getElementById("console")).render(<Console/>);
