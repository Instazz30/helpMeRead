import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, FileText, History, X } from "lucide-react";
import { platformReader } from "/platform-reader.js";
import { accountFetch } from "../shared/account-session.js";

const recentKey = "helpMeRead:local:recent";
const tabKey = () => "helpMeRead:tabs:" + (platformReader?.accountId ?? "local");

function readList(key) {
  try {
    const items = JSON.parse((key === recentKey ? localStorage : sessionStorage).getItem(key));
    return items.filter(item => typeof item?.name === "string" && (platformReader
      ? /^[a-f0-9-]{36}$/i.test(item.id)
      : /^[a-f0-9]{64}$/.test(item.hash) && (!item.edition || Number.isSafeInteger(item.edition))));
  } catch { return []; }
}

function saveList(key, items) {
  try { (key === recentKey ? localStorage : sessionStorage).setItem(key, JSON.stringify(items)); }
  catch { /* The current document remains usable without browser storage. */ }
}

function upsert(items, doc) {
  if (!doc) return items;
  const index = items.findIndex(item => item.id === doc.id || (doc.previous && item.id === doc.previous));
  const { id, name, hash, edition } = doc;
  const entry = { id, name, hash, edition };
  if (index < 0) return [...items, entry];
  return items.map((item, i) => i === index ? entry : item);
}

export default function DocumentTabs({ current, open }) {
  const [tabs, setTabs] = useState(() => readList(tabKey()));
  const [expanded, expand] = useState(false);
  const [recent, setRecent] = useState(null);
  const [attempt, retry] = useState(0);
  const nav = useRef(null);
  const trigger = useRef(null);

  useLayoutEffect(() => {
    if (!current) return;
    expand(false);
    setTabs(items => upsert(items, current));
    if (!platformReader) {
      const items = readList(recentKey).filter(item => item.id !== current.id && item.id !== current.previous);
      saveList(recentKey, upsert([], current).concat(items).slice(0, 8));
    }
    const resume = event => {
      if (event.persisted) setTabs(upsert(readList(tabKey()), current));
    };
    window.addEventListener("pageshow", resume);
    return () => window.removeEventListener("pageshow", resume);
  }, [current]);

  useLayoutEffect(() => {
    saveList(tabKey(), tabs);
    const active = nav.current.querySelector('[aria-current="page"]')?.parentElement;
    if (!active) return;
    const reveal = () => active.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [tabs]);

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    const { signal } = controller;
    function outside(event) {
      if (!nav.current.contains(event.target)) expand(false);
    }
    document.addEventListener("pointerdown", outside, { signal });
    document.addEventListener("focusin", outside, { signal });
    if (!platformReader) setRecent(readList(recentKey));
    else {
      setRecent(null);
      accountFetch("/api/v1/documents?view=recent&offset=0&limit=8", { cache: "no-store", signal })
        .then(response => response.ok ? response.json() : Promise.reject())
        .then(rows => { if (!signal.aborted) setRecent(rows.map(({id, name}) => ({ id, name }))); })
        .catch(() => { if (!signal.aborted) setRecent(false); });
    }
    return () => controller.abort();
  }, [expanded, attempt]);

  async function select(item, closing = null) {
    expand(false);
    if (item.id === current?.id || !open) return;
    if (platformReader) {
      if (!open(item)) return;
      if (closing) saveList(tabKey(), tabs.filter(tab => tab.id !== closing));
    } else if (await open(item) && closing) {
      setTabs(items => items.filter(tab => tab.id !== closing));
    }
  }

  function close(item, index) {
    if (item.id === current?.id) select(tabs[index + 1] || tabs[index - 1], item.id);
    else setTabs(items => items.filter(tab => tab.id !== item.id));
  }

  return <nav ref={nav} className="document-nav" aria-label="文档导航" onKeyDown={event => {
    if (expanded && event.key === "Escape") {
      event.preventDefault();
      expand(false);
      trigger.current.focus();
    }
  }}>
    <button type="button" ref={trigger} className="recent-trigger" aria-label="打开最近文档"
      aria-expanded={expanded} aria-controls="recent-documents" onClick={() => { setRecent(null); expand(!expanded); }}>
      <History size={16} />最近文档<ChevronDown size={13} />
    </button>
    {expanded && <div id="recent-documents">
      {recent === null ? <p role="status">正在读取最近文档…</p> :
        recent === false ? <button type="button" onClick={() => retry(n => n + 1)}>读取失败，点击重试</button> :
        recent.length === 0 ? <p role="status">还没有最近阅读的文档。</p> :
        recent.map(item => <button key={item.id} type="button" onClick={() => select(item)}>
          <FileText size={15} /><span>{item.name}</span>{item.id === current?.id && <small>当前</small>}
        </button>)}
    </div>}
    <div className="document-tabs" role="group" aria-label="已打开的文档">
      {tabs.map((item, index) => <div key={item.id} className="document-tab">
        <button type="button" aria-current={item.id === current?.id ? "page" : undefined}
          title={item.name} onClick={() => select(item)}><FileText size={15} /><span>{item.name}</span></button>
        {(tabs.length > 1 || item.id !== current?.id) && <button type="button" className="tab-close"
          aria-label={"关闭标签 " + item.name} onClick={() => close(item, index)}><X size={14} /></button>}
      </div>)}
    </div>
  </nav>;
}
