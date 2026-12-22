import { createPortal } from "react-dom";
import { useRef, useState } from "react";
import { ChevronDown, GitBranch, History, MessageSquare, SlidersHorizontal, SquarePen, Undo2, X } from "lucide-react";
import { updatePageView } from "../shared/page.jsx";

export const defaults = { proficiency: "auto", style: "auto", detail: "auto" };
const fields = [
  ["proficiency", "知识基础", { auto: "自动", beginner: "刚入门", intermediate: "有基础", advanced: "较熟练" }],
  ["style", "讲解方式", { auto: "自动", example: "举例子", analogy: "打比方", steps: "分步骤" }],
  ["detail", "回答详略", { auto: "自动", brief: "简洁", detailed: "详细" }],
];

function LearningDialog({ learning, save, remote, disabled }) {
  const dialog = useRef(null);
  const [values, setValues] = useState(defaults);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await save(values);
      dialog.current.close();
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  }
  return <>
    <button type="button" className="quiet" aria-label="学习偏好" title="学习偏好" disabled={disabled}
      onClick={() => { setValues(learning); setError(""); dialog.current.showModal(); }}>
      <SlidersHorizontal size={17} aria-hidden="true" />
    </button>
    {createPortal(<dialog ref={dialog} className="learning-dialog" aria-labelledby="learning-title"
      onCancel={event => { if (saving) event.preventDefault(); }}>
      <form onSubmit={submit}>
        <header><h2 id="learning-title">学习偏好</h2>
          <button type="button" className="quiet" disabled={saving} aria-label="关闭" onClick={() => dialog.current.close()}><X size={17} /></button>
        </header>
        <p>{remote ? "保存到当前账号，适用于所有文档。" : "保存在当前浏览器，适用于本机文档。"}明确告诉助手的称呼和长期偏好会在新对话中沿用。清除称呼不会删除历史问答。</p>
        <fieldset disabled={saving} className="profile-name">
          <legend>希望助手怎么称呼你？</legend>
          <div>
            <input type="text" aria-label="称呼" autoComplete="off" maxLength={40} placeholder="姓名或昵称（可选）"
              value={values.preferred_name ?? ""}
              onChange={event => setValues({ ...values, preferred_name: event.target.value })} />
            {values.preferred_name && <button type="button" className="quiet" onClick={() =>
              setValues({ ...values, preferred_name: "" })}>清除称呼</button>}
          </div>
        </fieldset>
        {fields.map(([field, label, choices]) =>
          <fieldset key={field} disabled={saving}><legend>{label}</legend>
            <div>{Object.entries(choices).map(([value, text]) =>
              <label key={value}><input type="radio" name={field} value={value} checked={values[field] === value}
                onChange={() => setValues(prev => ({ ...prev, [field]: value }))} /><span>{text}</span></label>)}</div>
          </fieldset>)}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button className="quiet" type="button" disabled={saving} onClick={() => setValues({ ...defaults, preferred_name: "" })}>恢复默认</button>
          <button className="primary" type="submit" disabled={saving}>{saving ? "保存中…" : "保存偏好"}</button>
        </footer>
      </form>
    </dialog>, document.body)}
  </>;
}

export default function ConversationBar({ state, disabled }) {
  const { current, choices, change, create, learning, save, remote, error } = state;
  const Icon = current?.parent_id != null ? GitBranch : MessageSquare;
  return <div className="conversation-bar">
    <div className="chat-heading">
      <h2 id="chat-title" className="assistant-title">helpMeRead</h2>
      <button type="button" className="quiet" title="新建对话" aria-label="新建对话" disabled={disabled} onClick={() => create()}>
        <SquarePen size={17} aria-hidden="true" />
      </button>
      <LearningDialog {...{ learning, save, remote, disabled }} />
      <button type="button" className="quiet" id="chat-history" title="历史问答" aria-label="历史问答" aria-controls="qa-records"
        disabled={disabled} onClick={() => { updatePageView({ sidebarPanel: "qa" }); document.getElementById("history-back").focus(); }}>
        <History size={17} aria-hidden="true" />
      </button>
    </div>
    {(choices?.length > 1 || current?.title) && <div className="thread-line">
      <label><Icon size={15} aria-hidden="true" />
        <select aria-label="切换对话" disabled={disabled} value={current.id} onChange={e => change(Number(e.target.value))}>
          {choices.map(item => <option key={item.id} value={item.id}>{item.parent_id != null ? "↳ " : ""}{item.title}</option>)}
        </select><ChevronDown size={14} aria-hidden="true" />
      </label>
      {current.parent_id != null && <button type="button" className="quiet" disabled={disabled}
        title="返回原对话" aria-label="返回原对话" onClick={() => change(current.parent_id)}><Undo2 size={16} /></button>}
    </div>}
    {error && <p className="thread-error" role="alert">{error}</p>}
  </div>;
}
