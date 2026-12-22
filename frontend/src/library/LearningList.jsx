import { CheckCircle2, ChevronRight, Circle, FileText, Highlighter } from "lucide-react";
import { learning } from "../shared/learning.js";

function Match({ text, search }) {
  if (!search) return text;
  const index = text.toLowerCase().indexOf(search.toLowerCase());
  if (index < 0) return text;
  const end = index + search.length;
  return <>{text.slice(0, index)}<mark>{text.slice(index, end)}</mark>{text.slice(end)}</>;
}

export function LearningList({ view, rows, search, detail, open }) {
  const { icon: Icon, panel, empty } = learning[view];
  if (!rows.length) return <p className="empty">{search ? "没有找到匹配的记录。" : detail ? "本文档暂无记录。" : empty}</p>;
  if (!detail) return rows.map(row =>
    <button className="learning-row learning-document" type="button" key={row.documentId} onClick={() => open(row)}>
      <FileText size={20} aria-hidden="true" />
      <strong>{row.name}</strong>
      <span className="learning-count">{search && <>匹配 {row.matched} 条 · </>}共 {row.total} 条</span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>);
  return rows.map(row => {
    const params = new URLSearchParams({ panel });
    if (row.versionId) params.set("version", row.versionId);
    if (row.threadId != null) params.set("thread", row.threadId);
    if (row.answerId) params.set("answer", row.answerId);
    if (row.mark) params.set("mark", row.mark);
    if (row.todoId) params.set("todo", row.todoId);
    const Symbol = row.todoId ? (row.completed ? CheckCircle2 : Circle) : row.label ? Icon : Highlighter;
    const href = `/read/${row.documentId}?${params}`;
    return <a className="learning-row" key={href} href={href}>
      <Symbol size={19} aria-hidden="true" />
      <div>
        <strong><Match text={row.label || row.quote || "高光"} search={search} /></strong>
        {row.label && row.quote && <div className="learning-quote"><Match text={row.quote} search={search} /></div>}
        <div className="learning-meta">
          {row.todoId && <span>{row.completed ? "已完成" : "待完成"}</span>}
          {view === "notes" && <span>{row.label ? "注释" : "高光"}</span>}
          {view === "chats" && row.hit === 2 && <span>匹配到回答</span>}
          {row.createdAt && <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString("zh-CN",
            { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>}
          {!!row.historical && <span>历史版本 {row.edition}</span>}
        </div>
      </div>
      <ChevronRight size={16} aria-hidden="true" />
    </a>;
  });
}
