import { useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Usage, mb } from "./Usage.jsx";

const labels = {
  support:"客服", security:"安全管理员", super:"超级管理员", reader:"读者",
  lookup:"查找读者", invitation:"读者邀请", task:"解析任务", overview:"用量与开关", cases:"安全事件", audit:"操作审计", result:"操作结果",
  setup:"绑定验证器", accept:"确认绑定", recover:"重新绑定", enter:"进入管理模式", leave:"退出管理模式", leaveAll:"退出所有管理设备",
  forgot:"发送找回邮件", signout:"退出所有设备", freeze:"冻结账户", unfreeze:"解冻账户", disable:"停用账户", enable:"恢复账户",
  events:"查看安全记录", grant:"邀请管理员", revoke:"撤回管理资格或邀请", quota:"调整额度", openCase:"新建事件",
  updateCase:"更新事件", invite:"发送邀请", withdraw:"撤回邀请", policy:"调整开关", retry:"重试解析",
  open:"待处理", working:"处理中", resolved:"已解决", mistake:"误报", queued:"排队中", failed:"失败", ready:"已完成",
  sent:"已发出", expired:"已过期", revoked:"已撤回", used:"已使用", none:"暂无邀请", running:"解析中",
  active:"正常", frozen:"冻结", disabled:"停用", deleting:"注销等待", ok:"成功", denied:"拒绝", resource:"资源访问",
};
const reasons = {support:"读者求助", risk:"安全风险", appeal:"申诉复核", abuse:"违规处理", duty:"人员交接", capacity:"容量调整", repair:"故障排查"};
const date = value => new Date(value).toLocaleString("zh-CN",{hour12:false});
const read = event => { event.preventDefault(); return Object.fromEntries(new FormData(event.currentTarget)); };
const outcomes = {completed:"已完成",denied:"已拒绝",stale:"目标已变化",unconfirmed:"结果待确认"};
const idPattern="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function unresolved(scope) {
  try {
    const ids=JSON.parse(sessionStorage.getItem(scope) || "[]");
    return ids.filter(id=>typeof id==="string" && new RegExp("^"+idPattern+"$").test(id));
  } catch { return []; }
}

function OperationResult({data}) {
  return <div className="desk-result" role="status">
    <strong>{outcomes[data.outcome]}{data.action && " · "+labels[data.action]}</strong>
    <div>操作编号<code>{data.requestId}</code></div>
    {data.receipt && <div>处理编号<code>{data.receipt}</code><small>{date(data.recordedAt)}</small></div>}
    {data.outcome==="stale" && <p>此次未执行，请重新查询目标后确认。</p>}
    {data.outcome==="unconfirmed" && <p>当前任期内暂未查到结果。请稍后再查，并核对目标和审计记录，勿重复提交。</p>}
  </div>;
}

function Choice({name, options, ...props}) {
  return <select name={name} {...props}>{Object.entries(options).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>;
}

function Reader({item, supervisor, security, prepare, events, history}) {
  const {role, state, sessions, verified, usage} = item;
  const active = state==="active";
  const actions = {
    forgot:"仅向原已验证邮箱发送 15 分钟有效的找回链接。旧链接失效，不直接更改密码。",
    signout:"读者可用原密码重新登录。",
    freeze:"暂停资料访问和注销清理。复核后可解冻。",
    disable:"停止登录和新任务。复核后可恢复账户。",
    unfreeze:"恢复登录或继续注销等待，旧会话不会恢复。",
    enable:"恢复账户，读者须重新登录。",
    revoke:labels[role]+" · "+(item.accepted?"已接受":"待接受")+"。撤回后结束 "+item.adminModes+" 个管理会话，取消该成员发出的待接受管理邀请。个人阅读和普通登录保留，恢复资格需重新邀请。",
    openCase:"创建待处理事件并生成处理编号。账户状态和登录保持不变。"
  };
  const button = key => <button className="account-secondary" onClick={()=>prepare(key,actions[key])}>{labels[key]}</button>;
  return <>
    <div className="desk-result">
      <strong>读者 {item.reader}　{labels[state]}</strong>
      <div>{item.email} · {verified?"已验证":"未验证"} · {sessions} 个登录</div>
      <small>注册于 {date(item.created)}</small>
      {role && <p>{labels[role]} · {item.accepted?"已接受":"待接受"} {item.expires && " · 截止 "+date(item.expires)}</p>}
      <Usage data={usage} />
    </div>
    {role ? role==="super" ? <p>超级管理员的交接需要独立部署复核。</p> : button("revoke") : <>
      <div className="desk-actions">
        {active && verified && button("forgot")}
        {security && <>
          <button className="account-secondary" onClick={events}>安全记录</button>
          {active && button("signout")}
          {(active || state==="deleting") && button("freeze")}
          {state==="frozen" && button("unfreeze")}
          {active && button("disable")}
          {state==="disabled" && button("enable")}
          {button("openCase")}
        </>}
      </div>
      {history && <Records rows={history} />}
      {supervisor && active && verified && <details><summary>授予管理资格</summary>
        <form onSubmit={e=>{
          const x=read(e);
          const scope=x.role==="support"?"可查找读者、发送找回邮件和查看解析状态。":"除客服权限外，可处置账户、处理事件和查看受限审计。";
          prepare("grant",labels[x.role]+"，任期从邀请起算 "+x.days+" 天。"+scope+"须在 24 小时内接受并绑定验证器，可提前撤回。",x);
        }}>
          <label>角色<Choice name="role" options={{support:"客服",security:"安全管理员"}} /></label>
          <label>任期（1–90 天）<input type="number" name="days" required min="1" max="90" defaultValue="30" /></label>
          <button className="security-submit">邀请管理员</button>
        </form>
      </details>}
      {supervisor && <details><summary>调整额度</summary>
        <form onSubmit={e=>{
          const x=read(e);
          prepare("quota","存储 "+usage.storage+" → "+x.storage+" MB，每日 AI "+usage.daily+" → "+x.daily+" 次。"+
            (usage.untilAt?"覆盖已有临时额度。":"")+x.days+" 天后按平台默认值执行，目前为 "+item.defaultStorage+" MB、每日 "+item.defaultDaily+" 次。超额时保留原件，限制新增用量。",x);
        }}>
          <label>存储（MB）<input name="storage" type="number" required min="1" max={item.defaultStorage*2} defaultValue={usage.storage} /></label>
          <label>每日 AI 次数<input name="daily" type="number" required min="0" max={item.defaultDaily*2} defaultValue={usage.daily} /></label>
          <label>期限（1–30 天）<input name="days" type="number" required min="1" max="30" defaultValue="7" /></label>
          <small>上限为平台默认额度的两倍。</small><button className="security-submit">核对额度</button>
        </form>
      </details>}
    </>}
    {item.history.map(row=><div className="desk-record" key={row.receipt}>
      <strong>{labels[row.status]}</strong> · {date(row.updated)}<small>{row.receipt}</small>
      {security && !role && ["open","working"].includes(row.status) && <form onSubmit={e=>{
        const x=read(e); prepare("updateCase",row.receipt+" · "+labels[row.status]+" → "+labels[x.status]+(x.status==="working"?"。":"。结案后不能再次修改。"),{...x,case:row.receipt});
      }}>
        <Choice name="status" aria-label="处理结果" options={{working:"处理中",resolved:"已解决",mistake:"误报"}} />
        <button className="account-secondary">更新事件</button>
      </form>}
    </div>)}
  </>;
}

function Records({rows, locate}) {
  return rows.length===0 ? <p>暂无记录</p> : rows.map((row,i)=><div key={i} className="desk-record">
    {row.reader && <button className="account-secondary" onClick={()=>locate(String(row.reader))}>读者 {row.reader}</button>}
    <strong>{row.detail || labels[row.status] || labels[row.action] || row.action}</strong> {labels[row.outcome]} · {date(row.happened || row.updated)}
    {row.actor && <small>{labels[row.authority] || row.authority} · {reasons[row.reason] || row.reason}　{row.transition}<br/>操作人 {row.actor}{row.target && " → "+row.target}</small>}
    {row.receipt && <small>编号 {row.receipt}</small>}
  </div>);
}

export function AdminDesk({membership,api,back,privateSite=false}) {
  const initial = ["offer","deployment"].includes(membership.stage) ? "setup" : membership.stage==="recover"?"recover":"enter";
  const [step,setStep]=useState(membership.inMode?"desk":initial);
  const [keys,setKeys]=useState(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [reason,setReason]=useState("support");
  const [section,setSection]=useState("lookup");
  const [result,setResult]=useState(null);
  const [history,setHistory]=useState(null);
  const [review,setReview]=useState(null);
  const [remaining,setRemaining]=useState(null);
  const [checking,setChecking]=useState(Boolean(membership.inMode));
  const epoch=useRef(0);
  const pending=useRef(null);
  const requestScope=useRef(null);
  const [waiting,setWaiting]=useState([]);
  const exiting=useRef(false);
  const root=useRef(null);
  const supervisor=membership.role==="super", security=membership.role!=="support";
  const menu=["lookup",...(security?["cases"]:[]),...(supervisor?["invitation","overview"]:[]),"task",...(security?["audit"]:[]),"result"];
  const call=(action,values={},signal,id)=>api("/admin/action",{action,reason,...values},"POST",signal,id);
  function remember(ids) {
    setWaiting(ids);
    try {
      if (ids.length) sessionStorage.setItem(requestScope.current,JSON.stringify(ids));
      else sessionStorage.removeItem(requestScope.current);
    } catch { /* The confirmation also shows the ID for manual lookup. */ }
  }
  function reset() { setHistory(null); setReview(null); setResult(null); setError(""); setNotice(""); }
  function invalidate() {
    epoch.current++;
    exiting.current=false;
    pending.current?.abort();
  }
  useEffect(()=>invalidate,[]);
  function lock(message="管理模式已结束，请重新验证。") {
    invalidate();
    reset(); setBusy(false); setKeys(null); setStep("enter");
    setRemaining(null); setChecking(false); setNotice(message);
  }
  function endSession(e) {
    if (privateSite && (e.status===401 || e.code==="ACCOUNT_CHANGED")) {
      invalidate();
      back(e.status===401?"管理登录已失效，请重新登录。":"登录账户已变化，请重新核对。");
    } else if (e.code==="ADMIN_ROLE_REVOKED" || e.code==="ADMIN_UNAVAILABLE") {
      invalidate();
      back(e.message);
    } else if (e.code==="ADMIN_REAUTH_REQUIRED") {
      if (privateSite && (step==="setup" || step==="recover")) {
        invalidate();
        back("本次登录剩余时间不足，请重新登录后再开始绑定。",{signOut:true});
      } else lock("敏感操作需要重新验证。验证后请重新查询并确认。");
    } else if (e.code==="ADMIN_SESSION_EXPIRED" ||
        (!e.code && e.message==="请重新验证后进入管理模式。")) lock();
    else return false;
    return true;
  }
  useEffect(()=>{
    if (step==="desk" || (!privateSite && step!=="accept" && step!=="enter")) return;
    // A pending factor has no management mode yet. Check the seat without
    // advancing a management session or losing the recovery code on a brief outage.
    let version=0;
    const hide=()=>{ version++; if (step==="accept") setChecking(true); };
    async function checkSeat(conceal=true) {
      if (conceal) hide();
      if (document.hidden || !navigator.onLine) return;
      const check=version;
      try {
        const management=await api("/admin/membership",undefined,"GET",AbortSignal.timeout(8000));
        if (version!==check || pending.current) return;
        if (management?.role!==membership.role || (step==="accept" && management.stage==="bound")) {
          invalidate();
          back("管理资格已变化，请重新核对。");
        } else setChecking(false);
      } catch (e) {
        if (version!==check || pending.current) return;
        if (privateSite && endSession(e)) return;
        if (step==="accept") setChecking(true);
      }
    }
    if (step==="accept") checkSeat();
    const timer=step==="accept" || privateSite?setInterval(()=>checkSeat(false),15000):null;
    window.addEventListener("offline",hide);
    window.addEventListener("online",checkSeat);
    window.addEventListener("pagehide",hide);
    window.addEventListener("pageshow",checkSeat);
    document.addEventListener("visibilitychange",checkSeat);
    return ()=>{
      version++; clearInterval(timer);
      window.removeEventListener("offline",hide);
      window.removeEventListener("online",checkSeat);
      window.removeEventListener("pagehide",hide);
      window.removeEventListener("pageshow",checkSeat);
      document.removeEventListener("visibilitychange",checkSeat);
    };
  },[step]);
  useEffect(()=>{
    if (step!=="desk") return;
    let sequence=0, modeId, timer;
    const current=epoch.current;
    const exit=()=>lock();
    const offline=()=>lock("无法确认管理权限，已清空管理内容。请联网后重新验证。");
    async function verify(conceal=false) {
      clearTimeout(timer);
      if (exiting.current) return;
      const check=++sequence;
      if (conceal) setChecking(true);
      if (document.hidden || current!==epoch.current) return;
      try {
        const data=await call("status",{},AbortSignal.timeout(8000));
        if (check!==sequence || current!==epoch.current || exiting.current) return;
        if (data.role!==membership.role) return back("管理资格已变化，请重新进入。");
        if (modeId && modeId!==data.modeId) return lock();
        modeId=data.modeId;
        const scope=data.requestScope && "admin-pending:"+data.requestScope;
        if (scope!==requestScope.current) {
          requestScope.current=scope;
          setWaiting(scope?unresolved(scope):[]);
        }
        setRemaining(data.remainingSeconds);
        setChecking(false);
        timer=setTimeout(()=>verify(), Math.min(15, Math.max(1,data.remainingSeconds ?? 15))*1000);
      } catch (e) {
        if (!exiting.current && check===sequence && current===epoch.current && !endSession(e)) offline();
      }
    }
    const resume=()=>verify(true);
    resume();
    const channel=window.BroadcastChannel && new BroadcastChannel("reader-management");
    if (channel) channel.onmessage=exit;
    window.addEventListener("focus",resume);
    document.addEventListener("visibilitychange",resume);
    window.addEventListener("offline",offline);
    window.addEventListener("pagehide",exit);
    return ()=>{
      sequence++; clearTimeout(timer); channel?.close();
      window.removeEventListener("focus",resume);
      document.removeEventListener("visibilitychange",resume);
      window.removeEventListener("offline",offline);
      window.removeEventListener("pagehide",exit);
    };
  },[step]);
  useEffect(()=>{
    root.current?.closest(".account-content")?.scrollTo(0,0);
  },[step,section,review,error]);
  async function run(action,values,then,id) {
    if (busy || checking || pending.current) return;
    const current=epoch.current;
    const request=new AbortController();
    pending.current=request;
    // A status probe can see the committed exit before this tab receives its reply.
    exiting.current=action==="leave" || action==="leaveAll";
    if (exiting.current) reset();
    setBusy(true); setError(""); setNotice("");
    try {
      if (id) remember([id,...waiting]);
      const signal=(exiting.current || id || action==="result")?
        AbortSignal.any([request.signal,AbortSignal.timeout(12000)]):request.signal;
      const data=await call(action,values,signal,id);
      if (epoch.current!==current) return;
      if (id) {
        if (!data?.receipt) throw Error();
        remember(waiting);
      }
      then(data);
    } catch (e) {
      if (epoch.current!==current) return;
      if ((id || action==="result") && (!e.status || e.status>=500 || e.status===408)) {
        reset();
        setError(id?"未收到执行结果，请按操作编号核对，勿重复提交。":"暂时查不到结果，请稍后重新查询。");
        return;
      }
      if (id && e.code!=="ADMIN_REQUEST_CONFLICT") remember(waiting);
      if (endSession(e)) return;
      if (exiting.current) return lock("未能确认退出结果。请重新核对管理设备。");
      if (step==="desk") reset();
      setError(e instanceof TypeError?"网络异常，请重新查询以确认结果。":e.message);
    } finally {
      if (pending.current===request) pending.current=null;
      if (current===epoch.current) setBusy(false);
    }
  }
  function auth(e) {
    const values=read(e);
    run(step,values,data=>{
      reset();
      if (data.secret) {setChecking(true);setKeys(data);setStep("accept");}
      else if (step==="accept") {setKeys(null);setChecking(false);setStep("enter");setNotice("绑定成功。请等待下一个动态码。");}
      else {setChecking(true);setStep("desk");}
    });
  }
  function query(tab,values) {
    reset(); setSection(tab);
    run(tab,values,data=>{
      if (tab==="result" && data.outcome!=="unconfirmed")
        remember(waiting.filter(id=>id!==data.requestId));
      setResult({data,values});
    });
  }
  const item=result?.data;
  function prepare(action,impact,values={}) {
    if (!requestScope.current || !crypto.randomUUID)
      return setError("当前环境不支持操作编号，请更新管理服务并使用安全连接。");
    const scope=section==="lookup"?{query:item.reader}:result.values;
    setReview({action,impact,id:crypto.randomUUID(),values:{...scope,stamp:item.stamp,...values}});
  }
  function confirm() {
    run(review.action,review.values,data=>{
      reset(); setNotice("已完成"+labels[review.action]+"。处理编号 "+data.receipt);
    },review.id);
  }
  function leave(all=false) {
    run(all?"leaveAll":"leave",{},()=>{
      invalidate();
      if (window.BroadcastChannel) {
        const channel=new BroadcastChannel("reader-management");
        channel.postMessage("exit"); channel.close();
      }
      back(all?"已退出所有设备的管理模式，普通登录不受影响。":"已退出当前管理模式。",{ended:true});
    });
  }
  return <section ref={root} className="security desk">
    <div className="desk-heading"><strong><ShieldCheck size={18}/> {labels[membership.role]}</strong>
      <button className="security-back" disabled={busy || (checking && step==="desk")} onClick={()=>step==="desk"?leave():back()}>{step==="desk"?"退出管理模式":privateSite?"退出登录":"‹ 返回"}</button>
    </div>
    {checking && <p role="status">正在核对管理权限…</p>}
    <div hidden={checking}>
    {step==="desk" && <div className="desk-heading">
      <small>{remaining!=null && "剩余约 "+Math.ceil(remaining/60)+" 分钟"}</small>
      <button type="button" className="security-back" disabled={busy} onClick={()=>{reset();setReview({action:"leaveAll"});}}>退出所有管理设备</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <fieldset disabled={busy}>
      {step!=="desk"?<form key={step} onSubmit={auth}>
        <p>{step==="enter"?"仅当前登录生效，闲置 15 分钟或满 2 小时自动退出。敏感操作需在验证后 5 分钟内完成。":
          step==="recover"?"旧验证器、恢复码和全部管理会话将立即失效。没有恢复码请联系部署负责人。":
          step==="setup"?"请核对角色。验证密码后，在验证器中手动添加基于时间的 6 位动态码。":"在验证器中添加以下密钥。另行离线保存一次性恢复码，并输入恢复码确认。请在 15 分钟内完成。"}
          {membership.expires && " 任期截止 "+date(membership.expires)}</p>
        {keys && <div className="desk-result">验证器密钥<code>{keys.secret}</code>一次性恢复码<code>{keys.backup}</code></div>}
        <label>当前密码<input type="password" name="password" required autoComplete="current-password" /></label>
        {step==="setup" && membership.stage==="deployment" && <label>部署绑定凭证<input type="password" name="deployment" required autoComplete="off" /></label>}
        {["recover","accept"].includes(step) && <label>一次性恢复码<input type="password" name="backup" required autoComplete="off" /></label>}
        {["enter","accept"].includes(step) && <label>验证器动态码<input name="code" autoComplete="one-time-code" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6} /></label>}
        <button className="security-submit">{labels[step]}</button>
        {step==="enter" && <button className="security-back" type="button" onClick={()=>setStep("recover")}>验证器丢失，使用恢复码</button>}
      </form>:review?.action==="leaveAll"?<div className="desk-result">
        <h3>退出所有设备的管理模式？</h3>
        <p>包括当前设备。保留管理资格和普通登录，下次进入需要重新验证。</p>
        <div className="desk-actions"><button className="security-submit" onClick={()=>leave(true)}>确认退出</button>
          <button className="account-secondary" onClick={()=>setReview(null)}>取消</button></div>
      </div>:review?<div className="desk-result">
        <h3>确认{labels[review.action]}</h3>
        {item.reader && <p>读者 {item.reader} · {item.email}<br/>{labels[item.state]} · {item.sessions} 个登录</p>}
        <p>{reasons[reason]} · {review.impact}</p>
        {["freeze","disable","signout"].includes(review.action) && <p>全部登录将退出，在途问答会停止，已有资料保留。</p>}
        {item.reader && !["forgot","openCase"].includes(review.action) && <p>写入安全记录{item.verified?"，并向已验证邮箱发送带处理编号的通知":""}。</p>}
        <small>请保留操作编号，超时后可查询结果。<code>{review.id}</code></small>
        {waiting.length>0 && <p role="alert">还有未核对的操作。请确认本次不会重复执行。</p>}
        <div className="desk-actions"><button className="security-submit" onClick={confirm}>确认执行</button>
          <button className="account-secondary" onClick={()=>setReview(null)}>取消</button></div>
      </div>:<>
        {waiting.map(id=>section==="result" && item?.requestId===id?null:<div key={id} className="desk-result">
          <strong>结果待确认</strong><code>{id}</code>
          <button className="account-secondary" onClick={()=>query("result",{requestId:id})}>核对结果</button>
        </div>)}
        <div className="desk-tabs">{menu.map(tab=><button key={tab} aria-pressed={tab===section}
          onClick={()=>{reset(); setSection(tab);}}>{labels[tab]}</button>)}</div>
        <form key={section==="result"?item?.requestId || "result":section} className="desk-query" onSubmit={e=>query(section,read(e))}>
          {section==="result"?<label>操作编号<input required name="requestId" defaultValue={item?.requestId} autoComplete="off" pattern={idPattern} maxLength="36" /></label>:
            <label>处理理由<Choice value={reason} options={reasons} onChange={e=>{reset();setReason(e.target.value);}} /></label>}
          {section==="lookup" && <label>读者号或完整邮箱<input required name="query" placeholder="也可输入安全事件编号" autoComplete="off" maxLength="254" /></label>}
          {section==="invitation" && <label>受邀邮箱<input required type="email" name="address" autoComplete="off" /></label>}
          {section==="task" && <label>任务编号<input required name="job" inputMode="numeric" /></label>}
          {section==="audit" && <details><summary>筛选审计记录</summary>
            <label>处理编号<input name="receipt" /></label><label>操作人 UUID<input name="actor" /></label><label>目标 UUID<input name="target" /></label>
            <label>操作<Choice name="action_name" options={{"":"全部",...Object.fromEntries(Object.entries(labels).slice(4,Object.keys(labels).indexOf("open")))}} /></label>
            <label>结果<Choice name="outcome" options={{"":"全部",ok:"成功",denied:"拒绝"}} /></label>
            <label>开始日期（UTC）<input type="date" name="from" /></label><label>截止日期（UTC）<input type="date" name="until" /></label>
          </details>}
          <button className="security-submit">{section==="lookup"?"精确查询":"查询"}</button>
        </form>
        {item && section==="result" && <OperationResult data={item} />}
        {section==="result" && item?.outcome==="unconfirmed" && waiting.includes(item.requestId) &&
          <button className="account-secondary" onClick={()=>{
            remember(waiting.filter(id=>id!==item.requestId));
            reset(); setNotice("已移除此标签页的提醒。服务端结果不变，可凭原编号再查。");
          }}>已人工核对，移除本页提醒</button>}
        {item && section==="lookup" && <Reader item={item} supervisor={supervisor} security={security} prepare={prepare} history={history}
          events={()=>run("events",{query:item.reader,stamp:item.stamp},setHistory)} />}
        {item && ["cases","audit"].includes(section) && <Records rows={item} locate={queryId=>query("lookup",{query:queryId})} />}
        {item && section==="invitation" && <>
          <p>{item.email} · {labels[item.status]}</p><div className="desk-actions">
            <button className="account-secondary" onClick={()=>prepare("invite",item.email+" · "+labels[item.status]+"。发送 7 天有效的邀请，已有邀请将失效。使用前可撤回。")}>发送邀请</button>
            {["sent","queued"].includes(item.status) && <button className="account-secondary" onClick={()=>prepare("withdraw",item.email+" 的邀请将失效。")}>撤回邀请</button>}
          </div>
        </>}
        {item && section==="task" && <><p>任务 {item.job} · {labels[item.state]} · 已尝试 {item.attempts} 次 {item.error}</p>
          {supervisor && item.error && <button className="account-secondary" onClick={()=>prepare("retry","任务 "+item.job+" 已失败，尝试次数从 "+item.attempts+" 清零并重新排队，仅执行内部解析。")}>重试解析</button>}</>}
        {item && section==="overview" && <>
          <p>总存储 {mb(item.bytes)} MB · 今日 AI 完成 {item.calls} 次 · {item.estimateFen?"估算 ¥"+(item.calls*item.estimateFen/100).toFixed(2):"未配置单价"}</p>
          <p>默认每人 {item.storage} MB，每日 AI {item.daily} 次。</p>
          <p>解析任务　{item.jobs.map(j=>labels[j.state]+" "+j.total).join("　") || "暂无任务"}</p>
          <div className="desk-actions">{["registration","parsing"].map(feature=>{
            const title=(item[feature]?"暂停":"恢复")+(feature==="registration"?"注册":"领取解析任务");
            const impact=feature==="registration"?"已有账户仍可登录。":"已领取的任务继续处理，队列保留。";
            return <button key={feature} className="account-secondary" onClick={()=>prepare("policy","全站"+title+"。"+impact+"可再次切换。",{feature})}>{title}</button>;
          })}</div>
        </>}
      </>}
    </fieldset>
    {busy && <small role="status">正在处理…</small>}
    </div>
  </section>;
}
