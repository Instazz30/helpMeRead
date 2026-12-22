import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronDown, ChevronRight, GitBranch, MessageSquare, Pencil, SquarePen, Trash2, X } from "lucide-react";
import { updatePageView } from "../shared/page.jsx";

function ThreadDialog({ item, action, edit, close }) {
  const dialog = useRef(null);
  const [title, setTitle] = useState(item.title);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const rename = action === "rename";
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    if (rename) node.querySelector("input").select();
    else node.querySelector(".cancel-thread").focus();
    return () => node.close();
  }, [rename]);

  async function submit(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await edit(item, action, title.trim());
      close();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return createPortal(<dialog ref={dialog} className="learning-dialog thread-dialog" aria-labelledby="thread-dialog-title"
    onCancel={event => { event.preventDefault(); if (!saving) close(); }}>
    <form onSubmit={submit}>
      <header><h2 id="thread-dialog-title">{rename ? "重命名对话" : "删除对话？"}</h2>
        <button className="quiet" type="button" disabled={saving} aria-label="关闭" onClick={close}><X size={17} /></button>
      </header>
      {rename ? <input aria-label="对话名称" value={title} maxLength={80} placeholder="输入对话名称" disabled={saving}
        onChange={event => setTitle(event.target.value)} /> :
        <p>将删除「{item.title}」，此操作无法撤销。{item.children.length ? "下级分支会独立保留，已继承的问答不受影响。" : "其他对话不受影响。"}</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button className="quiet cancel-thread" type="button" disabled={saving} onClick={close}>取消</button>
        <button className={rename ? "primary" : "primary delete-thread"} disabled={saving || (rename && !title.trim())}>
          {rename ? "保存" : "确认删除"}
        </button>
      </footer>
    </form>
  </dialog>, document.body);
}

export default function ConversationHistory({ state, active, disabled }) {
  // Backfill one conversation at a time on opening history, stopping when it closes.
  useEffect(() => {
    if (!active || disabled) return;
    let closed = false;
    async function fillTitles() {
      for (const item of state.choices) {
        if (closed) break;
        if (item.turns.length && !item.named) await item.suggest();
      }
    }
    void fillTitles();
    return () => { closed = true; };
  }, [active, disabled]);
  const { choices, current, change, edit, create, referenceRow, documentName, error } = state;
  const [collapsed, setCollapsed] = useState(new Set());
  const [details, setDetails] = useState(null);
  const [dialog, setDialog] = useState(null);
  const items = choices.filter(t => t.id || t.named || t.turns.length).map(t => ({ ...t, children: [] }));
  const byId = new Map(items.map(t => [t.id, t]));
  const roots = [];
  for (const item of items) (byId.get(item.parent_id)?.children || roots).push(item);

  function toggle(id) {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
  }
  function renderItem(item, depth) {
    const { id, children, title, turns } = item;
    const active = id === current.id;
    const open = !collapsed.has(id);
    const Icon = depth ? GitBranch : MessageSquare;
    return <li key={id} className="thread-item" data-thread={id}>
      <div className="thread-row" data-current={active}>
        {children.length > 0 ? <button className="quiet tree-toggle" aria-expanded={open}
          aria-label={(open ? "收起分支 " : "展开分支 ") + title} onClick={() => toggle(id)}>
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button> : <Icon className="thread-symbol" size={15} aria-hidden="true" />}
        <div className="thread-summary">
          <button className="thread-title" title={title} aria-current={active ? "true" : undefined}
            onClick={() => change(id)} disabled={disabled}>{title}</button>
          <button className="thread-turns" onClick={() => setDetails(details === id ? null : id)}
            disabled={!turns.length || disabled} aria-expanded={details === id}>
            {active && <span>当前</span>}{depth > 0 && "分支 · "}{turns.length ? turns.length + " 轮问答" : "暂无问答"}
            {!!turns.length && (details === id ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
          </button>
        </div>
        <button className="quiet thread-action" title="重命名" aria-label={"重命名 " + title} disabled={disabled}
          onClick={() => setDialog({ item, action: "rename" })}><Pencil size={14} /></button>
        <button className="quiet thread-action thread-remove" title="删除对话" aria-label={"删除对话 " + title} disabled={disabled}
          onClick={() => setDialog({ item, action: "delete" })}><Trash2 size={15} /></button>
      </div>
      {details === id && turns.length > 0 && <div className="thread-records">{turns.map(ref => referenceRow(ref, id))}</div>}
      {open && children.length > 0 && <ul className={depth < 4 ? "thread-children" : "thread-children compact-children"}>
        {children.map(child => renderItem(child, depth + 1))}
      </ul>}
    </li>;
  }

  return <>
    <div className="record-heading">
      <button type="button" id="history-back" className="quiet" aria-label="返回对话" title="返回对话"
        onClick={() => { updatePageView({ sidebarPanel: "chat" }); document.getElementById("chat-history").focus(); }}>
        <ArrowLeft size={16} aria-hidden="true" />
      </button>
      历史问答<span id="qa-count" className="record-count">{items.length}</span>
      <button className="quiet thread-add" disabled={disabled} title="新建对话" aria-label="新建对话" onClick={() => create()}>
        <SquarePen size={16} />
      </button>
    </div>
    <p className="history-document" title={documentName}>{documentName}</p>
    {error && <p className="thread-error" role="alert">{error}</p>}
    <ul id="qa-list" aria-label="对话与分支">{roots.map(item => renderItem(item, 0))}</ul>
    {!items.length && <p className="record-empty" id="qa-empty">这份文档还没有对话。划选原文，点「问这里」开始提问。</p>}
    {dialog && <ThreadDialog {...dialog} edit={edit} close={() => setDialog(null)} />}
  </>;
}
