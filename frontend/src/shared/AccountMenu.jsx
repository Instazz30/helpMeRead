import { AccountSecurity } from "./AccountSecurity.jsx";
import { accountFetch, endAccount } from "../shared/account-session.js";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen, CalendarDays, Check, Copy, FolderDown, FolderOpen, Keyboard, LogOut,
  Mail, RotateCcw, Settings, ShieldCheck, UserRound, X,
} from "lucide-react";
import ReaderCard from "./ReflectiveCard.jsx";
import { downloadLocation } from "./download-location.js";
import { setupReaderSettings } from "../../../web/reader-settings.js";
import { accountReadingSettings } from "../../../web/platform-reader.js";

const sections = [
  ["profile", "个人资料", UserRound],
  ["reading", "阅读设置", BookOpen],
  ["downloads", "文件下载", FolderDown],
  ["keys", "快捷键", Keyboard],
  ["manage", "账户与安全", ShieldCheck],
];

function ReaderNumber({ readerId }) {
  const [copyState, setCopyState] = useState("");
  useEffect(() => {
    if (!copyState) return;
    const timer = setTimeout(() => setCopyState(""), 2000);
    return () => clearTimeout(timer);
  }, [copyState]);

  async function copyId() {
    try {
      await navigator.clipboard.writeText(readerId);
      setCopyState("已复制");
    } catch {
      setCopyState("请选中编号复制");
    }
  }

  return <span className="account-number">
    <small role="status">{copyState}</small>
    <span>{readerId}</span>
    <button type="button" onClick={copyId} title="复制个人 ID" aria-label="复制个人 ID">
      {copyState === "已复制" ? <Check size={15} /> : <Copy size={15} />}
    </button>
  </span>;
}

function ReadingSettings({ visible }) {
  const [preview, setPreview] = useState({ fontSize: 17, width: "standard" });
  useEffect(() => {
    const lifetime = new AbortController();
    setupReaderSettings({
      remote: accountReadingSettings(accountFetch), signal: lifetime.signal,
      apply({ theme, fontSize, width }) {
        document.documentElement.dataset.theme = theme;
        document.getElementById("reader-theme").value = theme;
        document.getElementById("reader-size").value = String(fontSize);
        document.getElementById("reader-width").value = width;
        setPreview({ fontSize, width });
      },
    });
    return () => lifetime.abort();
  }, []);

  function reset() {
    for (const [id, value] of [["reader-theme", "system"], ["reader-size", "17"], ["reader-width", "standard"]]) {
      const control = document.getElementById(id);
      if (control.value === value) continue;
      control.value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  return <section hidden={!visible}>
    <div className="account-preview" data-width={preview.width}>
      <p style={{ fontSize: preview.fontSize }}>午后的阳光落在书页上，窗外的树影随风轻轻晃动。翻过这一页，故事才刚刚开始。</p>
    </div>
    <label className="account-option">阅读主题
      <select id="reader-theme" defaultValue="system">
        <option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
      </select>
    </label>
    <label className="account-option">正文字号
      <select id="reader-size" defaultValue="17">
        <option value="15">小 · 15 px</option><option value="17">标准 · 17 px</option>
        <option value="19">大 · 19 px</option><option value="21">特大 · 21 px</option>
      </select>
    </label>
    <label className="account-option">正文宽度
      <select id="reader-width" defaultValue="standard">
        <option value="compact">窄</option><option value="standard">标准</option><option value="wide">宽</option>
      </select>
    </label>
    <div className="account-foot">
      <small>阅读偏好随账户同步</small>
      <button type="button" className="account-secondary" onClick={reset}><RotateCcw size={14} />恢复默认</button>
    </div>
    <p id="reading-settings-status" role="status" hidden />
    <button id="retry-reading-settings" type="button" className="account-secondary" hidden>重试同步</button>
  </section>;
}

function Downloads({ accountId }) {
  const [location, setLocation] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const supported = typeof window.showSaveFilePicker === "function";
  useEffect(() => {
    if (!supported) return;
    downloadLocation(accountId).then(setLocation).catch(() => setError("无法读取保存位置，请检查浏览器的站点存储设置。"))
      .finally(() => setBusy(false));
  }, [accountId, supported]);

  async function change(choice) {
    setBusy(true);
    setError("");
    try {
      const next = choice === "choose" ? await window.showDirectoryPicker() : choice;
      setLocation(await downloadLocation(accountId, next));
    } catch (error) {
      if (error.name !== "AbortError") setError("设置未保存，请检查浏览器权限后重试。");
    } finally {
      setBusy(false);
    }
  }

  if (!supported) return <>
    <div className="account-option">下载位置<strong>浏览器默认目录</strong></div>
    <p>当前浏览器通过自身设置管理下载位置。使用 Mac 版 Safari 时，打开「Safari 浏览器 → 设置 → 通用 → 文件下载位置」即可更改。</p>
  </>;
  return <>
    <p>此设置仅适用于当前浏览器中的这个账户。资料库和阅读器共用同一下载位置。</p>
    <label className="account-option">下载位置
      <select disabled={busy} value={location?.name ? "folder" : location || "default"}
        onChange={event => change(event.target.value === "default" ? null : event.target.value)}>
        <option value="default">浏览器默认</option><option value="ask">每次询问</option>
        {location?.name && <option value="folder">指定文件夹</option>}
      </select>
    </label>
    {window.showDirectoryPicker && <>
      <div className="account-option"><span><FolderOpen size={18} />{location?.name || "自定义文件夹"}</span>
        <button className="account-secondary" type="button" disabled={busy} onClick={() => change("choose")}>
          {location?.name ? "更改" : "选择文件夹"}
        </button>
      </div>
      <p>指定文件夹后，下载时会在该目录打开保存窗口。</p>
    </>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function Shortcuts() {
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const commands = [
    ["查找正文", modifier, "F"], ["下一个匹配项", "Enter"], ["上一个匹配项", "Shift", "Enter"],
    ["关闭查找", "Esc"], ["保存 Markdown 编辑", modifier, "S"], ["发送助手消息", "Enter"], ["消息换行", "Shift", "Enter"],
  ];
  return <dl className="account-info">
    {commands.map(([label, ...keys]) => <div key={label}><dt>{label}</dt>
      <dd>{keys.map(key => <kbd key={key}>{key}</kbd>)}</dd></div>)}
  </dl>;
}

function Management({ account, endSession }) {
  return <AccountSecurity account={account} logout={endSession}>
    <dl className="account-info">
      <div><dt><UserRound />个人 ID</dt><dd><ReaderNumber readerId={account.readerId} /></dd></div>
      <div><dt><Mail />登录邮箱</dt><dd>{account.email}<small>{account.emailVerified ? "已验证" : "待验证"}</small></dd></div>
      <div><dt><CalendarDays />加入日期</dt><dd>{new Date(account.createdAt).toLocaleDateString("zh-CN", { dateStyle: "long" })}</dd></div>
    </dl>
  </AccountSecurity>;
}

export function AccountMenu({ account, expire, onPanelChange }) {
  const menu = useRef(null);
  const trigger = useRef(null);
  const dialog = useRef(null);
  const content = useRef(null);
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState(null);
  const panelOpen = Boolean(section);
  useEffect(() => {
    if (!panelOpen || !onPanelChange) return;
    onPanelChange(true);
    return () => onPanelChange(false);
  }, [panelOpen, onPanelChange]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    function dismiss(event) {
      if (!menu.current.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  function show(next) {
    setError("");
    setSection(next);
    setOpen(false);
    content.current.scrollTop = 0;
    if (!dialog.current.open) {
      trigger.current.focus({ preventScroll: true });
      dialog.current.showModal();
    }
  }

  useEffect(() => {
    if (!account) return;
    if (location.hash === "#security") {
      history.replaceState(null, "", location.pathname + location.search);
      show("manage");
    } else if (!account.emailVerified) {
      try {
        const key = "reader:email-prompt:" + account.id;
        if (!sessionStorage.getItem(key)) {
          sessionStorage.setItem(key, "1");
          show("manage");
        }
      } catch { /* The security menu remains available without storage. */ }
    }
  }, [account?.id]);

  async function endSession() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const [current, csrf] = await Promise.all(["me", "auth/csrf"].map(async path => {
        const response = await accountFetch("/api/v1/" + path, { cache: "no-store" });
        if (response.status === 401) return null;
        if (!response.ok) throw new Error("无法验证账户，请重试。");
        return response.json();
      }));
      if (!current) return expire();
      if (current.id !== account.id) return location.reload();
      const response = await accountFetch("/api/v1/auth/logout", {
        method: "POST",
        headers: { [csrf.headerName]: csrf.token, "Content-Type": "application/json" },
      });
      if (response.ok || response.status === 401) {
        endAccount();
        return expire();
      }
      setError((await response.json()).error || "操作失败，请重试。");
    } catch {
      setError("连接失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="account-anchor" ref={menu} onKeyDown={event => {
      if (open && event.key === "Escape") {
        setOpen(false);
        trigger.current.focus();
      }
    }}>
      <button type="button" className="home-icon home-account" aria-label="账户" title={account?.displayName}
        ref={trigger} aria-expanded={open} aria-controls="account-options" disabled={!account}
        onClick={() => { setError(""); setOpen(!open); }}><UserRound /></button>
      {open && <div id="account-options" className="account-options">
        <button type="button" onClick={() => show("profile")}><UserRound />个人资料</button>
        <button type="button" onClick={() => show("reading")}><Settings />设置</button>
        <button type="button" onClick={() => show("manage")}><ShieldCheck />账户与安全{!account?.emailVerified && " · 待验证"}</button>
        <hr />
        <button type="button" className="account-danger" disabled={busy} onClick={() => endSession()}><LogOut />退出账户</button>
        {error && <p role="alert">{error}</p>}
      </div>}
    </div>
    {account && createPortal(<dialog ref={dialog} className="account-panel" aria-label="账户"
      onClose={event => { if (event.target === event.currentTarget) { setSection(null); setError(""); } }}
      onClick={event => { if (event.target === event.currentTarget) dialog.current.close(); }}>
      <div className="account-layout">
        <nav aria-label="账户导航">
          <div className="account-wordmark">helpMeRead</div>
          {sections.map(([id, title, Icon]) => <button type="button" key={id} onClick={() => show(id)}
            aria-current={section === id ? "page" : undefined}><Icon />{title}</button>)}
        </nav>
        <div className="account-content" ref={content}>
          <div className="account-top">
            <h2>{sections.find(([id]) => id === section)?.[1]}</h2>
            <button type="button" aria-label="关闭账户" onClick={() => dialog.current.close()}><X size={20} /></button>
          </div>
          {section === "profile" && <ReaderCard account={account} />}
          <ReadingSettings visible={section === "reading"} />
          {section === "downloads" && <Downloads accountId={account.id} />}
          {section === "keys" && <Shortcuts />}
          {section === "manage" && <Management account={account} endSession={endSession} busy={busy} />}
          {error && <p role="alert">{error}</p>}
        </div>
      </div>
    </dialog>, document.body)}
  </>;
}
